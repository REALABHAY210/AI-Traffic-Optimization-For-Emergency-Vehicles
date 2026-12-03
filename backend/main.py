"""
AI emergency traffic control: backend.

Camera -> YOLO (vehicles + emergency vehicles) -> signal controller -> FastAPI.

Run:   python main.py
Tweak with environment variables (all optional):
    VIDEO_SOURCE      0 for the webcam, or a video file such as demo.mp4 (loops)
    CAMERA_LANE       A (north-south) or B (east-west): the road the camera watches
    EMERGENCY_MODEL   path to the ambulance weights (default ambulance.pt)
    EMERGENCY_CONF    confidence needed to count a detection (default 0.5)
    CONFIRM_FRAMES    consecutive detections needed before the lights change (default 3)
    CORS_ORIGINS      comma separated list of allowed frontend origins
    PORT              default 4000
"""
import asyncio
import os
import threading
import time
import traceback
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime

import cv2
import numpy as np
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from ultralytics import YOLO

# --------------------------------------------------------------------------
# Settings
# --------------------------------------------------------------------------
VIDEO_SOURCE = os.getenv("VIDEO_SOURCE", "0")
CAMERA_LANE = os.getenv("CAMERA_LANE", "A").upper()
VEHICLE_MODEL = os.getenv("VEHICLE_MODEL", "yolo26n.pt")
EMERGENCY_MODEL = os.getenv("EMERGENCY_MODEL", "ambulance.pt")
VEHICLE_CONF = float(os.getenv("VEHICLE_CONF", "0.35"))
EMERGENCY_CONF = float(os.getenv("EMERGENCY_CONF", "0.5"))
CONFIRM_FRAMES = int(os.getenv("CONFIRM_FRAMES", "3"))
EMERGENCY_EVERY = max(1, int(os.getenv("EMERGENCY_EVERY", "2")))  # run the ambulance model every Nth frame
CORS_ORIGINS = [o.strip() for o in os.getenv(
    "CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000").split(",") if o.strip()]
PORT = int(os.getenv("PORT", "4000"))

# COCO classes: car, motorcycle, bus, truck
VEHICLE_IDS = {2, 3, 5, 7}

LANES = ("A", "B")
LANE_NAMES = {"A": "North-South", "B": "East-West"}
LANE_ALIASES = {"A": "A", "B": "B", "N": "A", "S": "A", "E": "B", "W": "B"}

YELLOW = 2.0      # seconds of yellow before a lane turns red
MIN_GREEN = 3.0   # a lane keeps at least this much green after an emergency or manual hold ends

if CAMERA_LANE not in LANES:
    raise SystemExit(f"CAMERA_LANE must be A or B, got {CAMERA_LANE!r}")


def other(lane):
    return "B" if lane == "A" else "A"


# --------------------------------------------------------------------------
# Signal controller
# --------------------------------------------------------------------------
class Controller:
    """
    A small state machine for a two-road junction.

    One road is green (or yellow, on its way out) and the other is red.
    Normal mode alternates the roads on a timer. An emergency vehicle or a manual
    hold names a target road: the controller shows yellow on the current road,
    then red, then gives the target road green. A lane stays green until no
    emergency vehicle has been seen for `hold` seconds.
    """

    def __init__(self, cycle=10.0, hold=5.0, clock=time.monotonic):
        self.clock = clock
        self.lock = threading.RLock()
        self.cycle = float(cycle)
        self.hold = float(hold)
        self.override = None                  # "A" / "B" / None
        self.seen = {"A": None, "B": None}    # last emergency sighting per lane
        self.source = "manual"
        self.em_lane = None
        self.em_started = 0.0
        self.green = "A"
        self.phase = "green"                  # "green" or "yellow" (for self.green)
        self.phase_start = clock()
        self.mode = "NORMAL"
        self.target = None
        self.events = deque(maxlen=60)
        self.stats = {"emergencies": 0, "last_duration": 0.0}
        self.log("info", "Controller started")

    # ---- events --------------------------------------------------------
    def log(self, kind, msg):
        self.events.appendleft({
            "time": datetime.now().strftime("%H:%M:%S"),
            "kind": kind,
            "msg": msg,
        })

    # ---- inputs --------------------------------------------------------
    def trigger(self, lane, source="manual"):
        """Report an emergency vehicle on `lane`. Call it again while it is still in view."""
        with self.lock:
            if self.em_lane is None:
                self.source = source
            self.seen[lane] = self.clock()
            self.tick()

    def clear_emergency(self):
        with self.lock:
            self.seen = {"A": None, "B": None}
            self.tick()

    def set_override(self, lane):
        with self.lock:
            if lane == self.override:
                return
            self.override = lane
            self.log("info", f"Manual hold: {LANE_NAMES[lane]} green" if lane else "Automatic control restored")
            self.tick()

    def set_config(self, cycle=None, hold=None):
        with self.lock:
            if cycle is not None:
                self.cycle = float(cycle)
            if hold is not None:
                self.hold = float(hold)
            self.log("info", f"Timing set: {self.cycle:.0f}s green, {self.hold:.0f}s emergency hold")

    # ---- state machine -------------------------------------------------
    def _fresh(self, lane, now):
        t = self.seen[lane]
        return t is not None and now - t < self.hold

    def _update_emergency(self, now):
        fresh = [l for l in LANES if self._fresh(l, now)]
        if self.em_lane in fresh:
            new = self.em_lane                      # first come, first served
        elif fresh:
            new = min(fresh, key=lambda l: self.seen[l])
        else:
            new = None
        old = self.em_lane
        if new == old:
            return
        self.em_lane = new
        if new and old is None:
            self.em_started = now
            self.stats["emergencies"] += 1
            self.log("alert", f"Emergency vehicle ({self.source}): {LANE_NAMES[new]} gets green")
        elif new:
            self.log("alert", f"Second emergency vehicle: now clearing {LANE_NAMES[new]}")
        else:
            dur = now - self.em_started
            self.stats["last_duration"] = round(dur, 1)
            self.log("ok", f"Emergency cleared after {dur:.0f}s. Normal cycle restored")

    def _begin_yellow(self, now):
        self.phase = "yellow"
        self.phase_start = now

    def tick(self):
        with self.lock:
            now = self.clock()
            self._update_emergency(now)
            target = self.em_lane or self.override
            mode = "EMERGENCY" if self.em_lane else "MANUAL" if self.override else "NORMAL"

            # leaving an emergency or manual hold: don't cut the green off instantly
            if mode == "NORMAL" and self.mode != "NORMAL" and self.phase == "green":
                self.phase_start = max(self.phase_start, now - self.cycle + MIN_GREEN)
            self.mode, self.target = mode, target

            if self.phase == "yellow":
                if target == self.green:
                    # the road that was ending needs green again, so cancel the change
                    self.phase = "green"
                    self.phase_start = now
                elif now - self.phase_start >= YELLOW:
                    self.green = other(self.green)
                    self.phase = "green"
                    self.phase_start = now
            elif target:
                if target != self.green:
                    self._begin_yellow(now)
            elif now - self.phase_start >= self.cycle:
                self._begin_yellow(now)

    def snapshot(self):
        with self.lock:
            now = self.clock()
            g = self.green
            colors = {g: "green" if self.phase == "green" else "yellow", other(g): "red"}
            elapsed = now - self.phase_start
            remaining = None
            if self.phase == "yellow":
                remaining = YELLOW - elapsed
            elif self.mode == "EMERGENCY" and self.target == g:
                remaining = self.hold - (now - self.seen[g])
            elif self.mode == "NORMAL":
                remaining = self.cycle - elapsed
            return {
                "mode": self.mode,
                "lane": self.target,
                "A": colors["A"],
                "B": colors["B"],
                "remaining": None if remaining is None else round(max(remaining, 0.0), 1),
                "cycle": self.cycle,
                "hold": self.hold,
            }


ctrl = Controller()

# --------------------------------------------------------------------------
# Video + detection
# --------------------------------------------------------------------------
class FrameStore:
    def __init__(self):
        self._lock = threading.Lock()
        self._jpeg = None
        self._id = 0

    def put(self, jpeg):
        with self._lock:
            self._jpeg = jpeg
            self._id += 1

    def get(self):
        with self._lock:
            return self._jpeg, self._id


def make_placeholder():
    img = np.full((480, 640, 3), (28, 24, 20), np.uint8)
    cv2.putText(img, "No camera signal", (150, 225), cv2.FONT_HERSHEY_SIMPLEX, 1.1, (230, 230, 230), 2)
    cv2.putText(img, "Check that the camera is connected and not used by another app.",
                (40, 265), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (170, 170, 170), 1)
    return cv2.imencode(".jpg", img)[1].tobytes()


frames = FrameStore()
PLACEHOLDER = make_placeholder()
stop = threading.Event()
vehicle_model = None
emergency_model = None
live = {"camera_ok": False, "fps": 0.0, "count": 0, "counts": {}}


def load_models():
    global vehicle_model, emergency_model
    vehicle_model = YOLO(VEHICLE_MODEL)
    try:
        emergency_model = YOLO(EMERGENCY_MODEL)
        print(f"[models] emergency model loaded: {EMERGENCY_MODEL}")
    except Exception as exc:
        emergency_model = None
        print(f"[models] {EMERGENCY_MODEL} not loaded ({exc}). "
              "Emergency vehicles can still be triggered from the dashboard.")


def open_source():
    """Returns (capture, is_file)."""
    if VIDEO_SOURCE.isdigit():
        idx = int(VIDEO_SOURCE)
        cap = cv2.VideoCapture(idx, cv2.CAP_DSHOW) if os.name == "nt" else cv2.VideoCapture(idx)
        if not cap.isOpened():
            cap = cv2.VideoCapture(idx)
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
        return cap, False
    return cv2.VideoCapture(VIDEO_SOURCE), True


def capture_loop():
    global live
    cap, is_file = open_source()
    fails = 0
    streak = 0
    frame_idx = 0
    amb_draw = []
    fps = 0.0
    last_frame = time.time()
    last_err = 0.0

    while not stop.is_set():
        started = time.time()

        if cap is None or not cap.isOpened():
            live = {**live, "camera_ok": False}
            frames.put(PLACEHOLDER)
            if stop.wait(2.0):
                break
            cap, is_file = open_source()
            continue

        ok, frame = cap.read()
        if not ok:
            fails += 1
            if is_file:
                cap.set(cv2.CAP_PROP_POS_FRAMES, 0)   # loop the demo video
            if fails > 30:
                cap.release()
                cap = None
            else:
                time.sleep(0.05)
            continue
        fails = 0

        try:
            # --- vehicles ---------------------------------------------------
            result = vehicle_model(frame, verbose=False, conf=VEHICLE_CONF)[0]
            counts = {}
            for box in result.boxes:
                cls_id = int(box.cls[0])
                if cls_id not in VEHICLE_IDS:
                    continue
                name = vehicle_model.names[cls_id]
                counts[name] = counts.get(name, 0) + 1
                x1, y1, x2, y2 = map(int, box.xyxy[0])
                cv2.rectangle(frame, (x1, y1), (x2, y2), (60, 200, 90), 2)
                cv2.putText(frame, f"{name} {float(box.conf[0]):.2f}", (x1, max(y1 - 8, 12)),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.5, (60, 200, 90), 2)
            total = sum(counts.values())

            # --- emergency vehicles ------------------------------------------
            if emergency_model is not None and frame_idx % EMERGENCY_EVERY == 0:
                amb = emergency_model(frame, verbose=False, conf=EMERGENCY_CONF)[0]
                amb_draw = []
                for box in amb.boxes:
                    amb_draw.append((tuple(map(int, box.xyxy[0])), float(box.conf[0])))
                streak = streak + 1 if amb_draw else 0
                if streak >= CONFIRM_FRAMES:
                    ctrl.trigger(CAMERA_LANE, source="camera")
            if streak > 0:
                for (x1, y1, x2, y2), conf in amb_draw:
                    cv2.rectangle(frame, (x1, y1), (x2, y2), (50, 50, 230), 3)
                    cv2.putText(frame, f"emergency {conf:.2f}", (x1, max(y1 - 8, 12)),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.6, (50, 50, 230), 2)
                if streak >= CONFIRM_FRAMES:
                    cv2.putText(frame, "EMERGENCY VEHICLE DETECTED", (10, 62),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.8, (50, 50, 230), 3)
            cv2.putText(frame, f"Vehicles: {total}", (10, 30),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.8, (240, 240, 240), 2)

            ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            if ok:
                frames.put(buf.tobytes())
            now = time.time()
            inst = 1.0 / max(now - last_frame, 1e-3)
            last_frame = now
            fps = inst if fps == 0.0 else 0.9 * fps + 0.1 * inst
            live = {"camera_ok": True, "fps": round(fps, 1), "count": total, "counts": counts}
        except Exception:
            if time.time() - last_err > 5:   # don't flood the terminal
                traceback.print_exc()
                last_err = time.time()

        frame_idx += 1
        period = 1.0 / ((cap.get(cv2.CAP_PROP_FPS) or 25) if is_file else 20)
        time.sleep(max(0.0, period - (time.time() - started)))

    if cap is not None:
        cap.release()


def ticker():
    while not stop.wait(0.1):
        try:
            ctrl.tick()
        except Exception:
            traceback.print_exc()


# --------------------------------------------------------------------------
# API
# --------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app):
    load_models()
    frames.put(PLACEHOLDER)
    stop.clear()
    threads = [threading.Thread(target=capture_loop, daemon=True, name="capture"),
               threading.Thread(target=ticker, daemon=True, name="ticker")]
    for t in threads:
        t.start()
    print(f"[server] watching lane {CAMERA_LANE} ({LANE_NAMES[CAMERA_LANE]}) on source {VIDEO_SOURCE!r}")
    yield
    stop.set()
    for t in threads:
        t.join(timeout=3)


app = FastAPI(title="AI emergency traffic control", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
)


def parse_lane(raw):
    lane = LANE_ALIASES.get(raw.upper())
    if lane is None:
        raise HTTPException(400, "lane must be A, B, N, S, E or W")
    return lane


@app.get("/")
def root():
    return {"service": "AI emergency traffic control", "docs": "/docs", "health": "/health"}


@app.get("/signal")
def get_signal():
    return {**ctrl.snapshot(), "count": live["count"]}


@app.get("/count")
def get_count():
    return {"count": live["count"], "counts": live["counts"]}


@app.post("/emergency/clear")
def clear_emergency():
    ctrl.clear_emergency()
    return {"ok": True}


@app.post("/emergency/{lane}")
def trigger_emergency(lane: str):
    lane = parse_lane(lane)
    ctrl.trigger(lane, source="dashboard")
    return {"ok": True, "lane": lane}


@app.post("/override/{lane}")
def set_override(lane: str):
    """A or B holds that road green. AUTO goes back to the timer and the camera."""
    if lane.upper() == "AUTO":
        ctrl.set_override(None)
        return {"ok": True, "override": None}
    lane = parse_lane(lane)
    ctrl.set_override(lane)
    return {"ok": True, "override": lane}


@app.post("/config")
def set_config(cycle: float | None = Query(None, ge=6, le=30),
               hold: float | None = Query(None, ge=3, le=15)):
    ctrl.set_config(cycle, hold)
    return {"ok": True, "cycle": ctrl.cycle, "hold": ctrl.hold}


@app.get("/events")
def get_events():
    return list(ctrl.events)


@app.get("/health")
def health():
    return {
        "camera_ok": live["camera_ok"],
        "fps": live["fps"],
        "source": VIDEO_SOURCE,
        "camera_lane": CAMERA_LANE,
        "emergency_model_loaded": emergency_model is not None,
        "stats": ctrl.stats,
        "signal": ctrl.snapshot(),
    }


@app.get("/frame")
def get_frame():
    jpeg, _ = frames.get()
    if jpeg is None:
        raise HTTPException(503, "No frame available yet")
    return Response(jpeg, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.get("/video_feed")
async def video_feed(request: Request):
    async def generate():
        last = -1
        while not await request.is_disconnected():
            jpeg, fid = frames.get()
            if jpeg is not None and fid != last:
                last = fid
                yield (b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                       + str(len(jpeg)).encode() + b"\r\n\r\n" + jpeg + b"\r\n")
            await asyncio.sleep(0.03)

    return StreamingResponse(generate(),
                             media_type="multipart/x-mixed-replace; boundary=frame",
                             headers={"Cache-Control": "no-store"})


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=PORT)