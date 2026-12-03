"use client";
import { useCallback, useEffect, useRef, useState } from "react";

const API = "http://localhost:4000";
const SIZE = 640;
const C = 320;
const GROUP = { A: "North–South", B: "East–West" };

// Left-hand traffic. Group A = North/South road, group B = East/West road (matches the backend).
const APPROACHES = {
  N: { name: "North", axis: "v", sign: 1, lane: 350, start: -50, stop: 232, group: "A" },
  S: { name: "South", axis: "v", sign: -1, lane: 290, start: SIZE + 50, stop: 408, group: "A" },
  W: { name: "West", axis: "h", sign: 1, lane: 290, start: -50, stop: 232, group: "B" },
  E: { name: "East", axis: "h", sign: -1, lane: 350, start: SIZE + 50, stop: 408, group: "B" },
};
const HEADS = { N: [398, 212], S: [242, 428], W: [212, 242], E: [428, 398] };
const TYPES = {
  car: { len: 30, w: 16 },
  bus: { len: 52, w: 19 },
  bike: { len: 16, w: 8 },
  amb: { len: 36, w: 18 },
};
const BODY = ["#c8452f", "#7a4fa3", "#1f8f86", "#d99a1e", "#2f6fb5", "#8d969c", "#b83d78", "#e4e7e4"];
const LIGHT = { red: "#ff4d5e", yellow: "#ffc933", green: "#2ee07a" };
const PRESETS = [
  ["Night", 10],
  ["Normal", 40],
  ["Rush hour", 85],
];

let nextId = 1;

/* ------------------------------------------------------------------ */
/* controller used when the backend is offline (mirrors main.py)       */
/* ------------------------------------------------------------------ */

function localSignal(L) {
  const now = Date.now() / 1000;
  if (L.emLane && now - L.emSeen < L.hold) {
    const other = L.emLane === "A" ? "B" : "A";
    return {
      mode: "EMERGENCY",
      lane: L.emLane,
      [L.emLane]: "green",
      [other]: "red",
      remaining: L.hold - (now - L.emSeen),
    };
  }
  if (L.override) {
    const other = L.override === "A" ? "B" : "A";
    return { mode: "MANUAL", lane: L.override, [L.override]: "green", [other]: "red" };
  }
  const t = now % (L.cycle * 2);
  const aGreen = t < L.cycle;
  const pt = t % L.cycle;
  const yellow = pt > L.cycle - 2;
  return {
    mode: "NORMAL",
    lane: null,
    A: aGreen ? (yellow ? "yellow" : "green") : "red",
    B: !aGreen ? (yellow ? "yellow" : "green") : "red",
    remaining: L.cycle - pt,
  };
}

async function call(path) {
  try {
    const r = await fetch(`${API}${path}`, { method: "POST" });
    return r.ok;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* simulation                                                          */
/* ------------------------------------------------------------------ */

function pickType() {
  const r = Math.random();
  return r < 0.6 ? "car" : r < 0.78 ? "bus" : "bike";
}

function spawnCar(cars, o, type) {
  const A = APPROACHES[o];
  const t = TYPES[type];
  const amb = type === "amb";
  if (!amb) {
    const blocked = cars.some(
      (c) => c.o === o && !c.amb && Math.abs(c.p - A.start) < (c.len + t.len) / 2 + 14
    );
    if (blocked) return false;
  }
  const speed = amb
    ? 155
    : type === "bus"
    ? 50 + Math.random() * 12
    : type === "bike"
    ? 85 + Math.random() * 25
    : 70 + Math.random() * 30;
  cars.push({
    id: nextId++,
    o,
    p: A.start,
    type,
    len: t.len,
    w: t.w,
    amb,
    v: speed,
    color: BODY[Math.floor(Math.random() * BODY.length)],
    stopT: 0,
    born: performance.now() / 1000,
    lat: amb ? (A.lane > C ? A.lane - 18 : A.lane + 18) : A.lane, // ambulances use the median side
  });
  return true;
}

function boxBusy(cars, me, A) {
  return cars.some(
    (x) => x !== me && APPROACHES[x.o].axis !== A.axis && Math.abs(x.p - C) < 75
  );
}

function signalLimit(cars, c, A, sig, move) {
  const front = c.p + (A.sign * c.len) / 2;
  const d = A.sign * (A.stop - front);
  if (d < -0.5) return move;
  const color = sig[A.group];
  const canGo = color === "green" || (color === "yellow" && d < 22);
  if (!canGo || boxBusy(cars, c, A)) return Math.min(move, Math.max(d, 0));
  return move;
}

function simulate(cars, sig, dt, spawnT, stats, density) {
  for (const o of Object.keys(APPROACHES)) {
    spawnT[o] -= dt;
    if (spawnT[o] <= 0) {
      const base = 5.5 - density * 0.046;
      spawnT[o] = base * (0.6 + Math.random() * 0.8);
      if (cars.length < 60) spawnCar(cars, o, pickType());
    }
  }

  const lanes = {};
  for (const c of cars) if (!c.amb) (lanes[c.o] ||= []).push(c);
  for (const o of Object.keys(lanes)) {
    const A = APPROACHES[o];
    const list = lanes[o].sort((a, b) => A.sign * (b.p - a.p));
    list.forEach((c, i) => {
      let move = c.v * dt;
      const lead = i > 0 ? list[i - 1] : null;
      if (lead) {
        const gap = A.sign * (lead.p - c.p) - (lead.len + c.len) / 2 - 8;
        move = Math.min(move, Math.max(gap, 0));
      }
      move = signalLimit(cars, c, A, sig, move);
      c.p += A.sign * move;
    });
  }
  for (const c of cars) {
    if (!c.amb) continue;
    const A = APPROACHES[c.o];
    const want = c.v * dt;
    const move = signalLimit(cars, c, A, sig, want);
    if (want > 0 && move < want * 0.3) c.stopT += dt;
    c.p += A.sign * move;
  }

  const now = performance.now() / 1000;
  for (let i = cars.length - 1; i >= 0; i--) {
    const c = cars[i];
    const A = APPROACHES[c.o];
    const out = A.sign > 0 ? c.p > SIZE + 60 : c.p < -60;
    if (!out) continue;
    if (c.amb) {
      stats.cleared += 1;
      stats.stopSum += c.stopT;
      stats.timeSum += now - c.born;
    } else {
      stats.passed += 1;
    }
    cars.splice(i, 1);
  }
}

/* ------------------------------------------------------------------ */
/* drawing                                                             */
/* ------------------------------------------------------------------ */

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

function buildBackground(dpr) {
  const cv = document.createElement("canvas");
  cv.width = SIZE * dpr;
  cv.height = SIZE * dpr;
  const g = cv.getContext("2d");
  g.scale(dpr, dpr);

  g.fillStyle = "#d9ddda";
  g.fillRect(0, 0, SIZE, SIZE);

  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const roofs = ["#b9c2bd", "#aab5af", "#c3cbc6", "#9fada6"];
  const corners = [
    [0, 0, 255, 255, "NW"],
    [385, 0, 640, 255, "NE"],
    [0, 385, 255, 640, "SW"],
    [385, 385, 640, 640, "SE"],
  ];
  for (const [x0, y0, x1, y1, k] of corners) {
    g.fillStyle = "#e3e6e3";
    g.fillRect(x0, y0, x1 - x0, y1 - y0);
    const west = k.endsWith("W");
    const north = k.startsWith("N");
    const bx0 = west ? x0 + 10 : x0 + 24;
    const bx1 = west ? x1 - 24 : x1 - 10;
    const by0 = north ? y0 + 10 : y0 + 24;
    const by1 = north ? y1 - 24 : y1 - 10;
    const cw = (bx1 - bx0 - 10) / 2;
    const ch = (by1 - by0 - 10) / 2;
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 2; c++) {
        const w = cw - rnd() * 22;
        const h = ch - rnd() * 22;
        const x = bx0 + c * (cw + 10) + rnd() * (cw - w);
        const y = by0 + r * (ch + 10) + rnd() * (ch - h);
        g.fillStyle = "rgba(0,0,0,0.12)";
        g.fillRect(x + 3, y + 4, w, h);
        g.fillStyle = roofs[Math.floor(rnd() * roofs.length)];
        g.fillRect(x, y, w, h);
        g.strokeStyle = "#8c9993";
        g.lineWidth = 1.5;
        g.strokeRect(x, y, w, h);
        g.fillStyle = "rgba(255,255,255,0.18)";
        g.fillRect(x + 6, y + 6, w - 12, h - 12);
        g.fillStyle = "#87938d";
        g.fillRect(x + 10 + rnd() * (w - 30), y + 10 + rnd() * (h - 30), 9, 9);
      }
    }
  }

  // trees along the kerbs, skipping the signal poles
  const heads = Object.values(HEADS);
  const tree = (x, y) => {
    if (heads.some(([hx, hy]) => Math.hypot(hx - x, hy - y) < 36)) return;
    const r = 7 + rnd() * 3;
    g.fillStyle = "rgba(0,0,0,0.16)";
    g.beginPath();
    g.arc(x + 2, y + 3, r, 0, 6.2832);
    g.fill();
    g.fillStyle = "#6f9d7a";
    g.beginPath();
    g.arc(x, y, r, 0, 6.2832);
    g.fill();
    g.fillStyle = "#88b592";
    g.beginPath();
    g.arc(x - 1, y - 1, r * 0.55, 0, 6.2832);
    g.fill();
  };
  for (let v = 28; v < 230; v += 42) {
    for (const kx of [244, 396]) for (const y of [v, SIZE - v]) tree(kx, y);
    for (const ky of [244, 396]) for (const x of [v, SIZE - v]) tree(x, ky);
  }

  // roads with kerbs
  g.fillStyle = "#eceeec";
  g.fillRect(255, 0, 130, SIZE);
  g.fillRect(0, 255, SIZE, 130);
  g.fillStyle = "#2c3135";
  g.fillRect(260, 0, 120, SIZE);
  g.fillRect(0, 260, SIZE, 120);

  // centre lines
  g.strokeStyle = "#e8b923";
  g.lineWidth = 2.5;
  g.setLineDash([14, 12]);
  for (const [x1, y1, x2, y2] of [
    [C, 0, C, 228],
    [C, 412, C, SIZE],
    [0, C, 228, C],
    [412, C, SIZE, C],
  ]) {
    g.beginPath();
    g.moveTo(x1, y1);
    g.lineTo(x2, y2);
    g.stroke();
  }
  g.setLineDash([]);

  // zebra crossings
  g.fillStyle = "rgba(240,243,241,0.92)";
  for (let p = 263; p < 378; p += 14) {
    g.fillRect(p, 238, 8, 16);
    g.fillRect(p, 386, 8, 16);
    g.fillRect(238, p, 16, 8);
    g.fillRect(386, p, 16, 8);
  }

  // stop lines
  g.strokeStyle = "#f1f3f1";
  g.lineWidth = 4;
  for (const [x1, y1, x2, y2] of [
    [C, 232, 380, 232],
    [260, 408, C, 408],
    [232, 260, 232, C],
    [408, C, 408, 380],
  ]) {
    g.beginPath();
    g.moveTo(x1, y1);
    g.lineTo(x2, y2);
    g.stroke();
  }
  return cv;
}

function drawHead(ctx, x, y, color) {
  ctx.fillStyle = "#0e1215";
  rr(ctx, x - 11, y - 30, 22, 60, 6);
  ctx.fill();
  for (const [name, dy] of [
    ["red", -19],
    ["yellow", 0],
    ["green", 19],
  ]) {
    const on = color === name;
    ctx.beginPath();
    ctx.arc(x, y + dy, 6.5, 0, 6.2832);
    ctx.fillStyle = on ? LIGHT[name] : "#252b31";
    if (on) {
      ctx.shadowColor = LIGHT[name];
      ctx.shadowBlur = 16;
    }
    ctx.fill();
    ctx.shadowBlur = 0;
  }
}

function drawVehicle(ctx, c, t, reduce) {
  const A = APPROACHES[c.o];
  const x = A.axis === "v" ? c.lat : c.p;
  const y = A.axis === "v" ? c.p : c.lat;
  const ang =
    A.axis === "h" ? (A.sign > 0 ? 0 : Math.PI) : A.sign > 0 ? Math.PI / 2 : -Math.PI / 2;
  const L = c.len;
  const W = c.w;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(ang);

  if (c.type === "amb") {
    const f = reduce ? true : Math.floor(t * 7) % 2 === 0;
    const glow = ctx.createRadialGradient(0, 0, 4, 0, 0, 52);
    glow.addColorStop(0, f ? "rgba(255,60,70,0.40)" : "rgba(60,110,255,0.40)");
    glow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(0, 0, 52, 0, 6.2832);
    ctx.fill();
  }

  ctx.fillStyle = "rgba(0,0,0,0.28)";
  rr(ctx, -L / 2 + 1.5, -W / 2 + 2.5, L, W, 4);
  ctx.fill();

  if (c.type === "bike") {
    ctx.fillStyle = "#2a2f33";
    rr(ctx, -L / 2, -2.5, L, 5, 2);
    ctx.fill();
    ctx.fillRect(L / 2 - 5, -W / 2, 2.5, W);
    ctx.fillStyle = c.color;
    ctx.beginPath();
    ctx.arc(-1, 0, 4.2, 0, 6.2832);
    ctx.fill();
  } else if (c.type === "bus") {
    ctx.fillStyle = c.color;
    rr(ctx, -L / 2, -W / 2, L, W, 4);
    ctx.fill();
    ctx.fillStyle = "#eef0ee";
    rr(ctx, -L / 2 + 3, -W / 2 + 3, L - 14, W - 6, 2);
    ctx.fill();
    ctx.fillStyle = "#cfd5d1";
    for (let i = 0; i < 3; i++) ctx.fillRect(-L / 2 + 8 + i * 12, -3, 7, 6);
    ctx.fillStyle = "rgba(10,14,20,0.8)";
    ctx.fillRect(L / 2 - 8, -W / 2 + 2, 5, W - 4);
    ctx.fillStyle = "#fff3b0";
    ctx.fillRect(L / 2 - 1.5, -W / 2 + 2, 2, 3);
    ctx.fillRect(L / 2 - 1.5, W / 2 - 5, 2, 3);
    ctx.fillStyle = "#ff3b4a";
    ctx.fillRect(-L / 2, -W / 2 + 2, 2, 3);
    ctx.fillRect(-L / 2, W / 2 - 5, 2, 3);
  } else if (c.type === "amb") {
    const f = reduce ? true : Math.floor(t * 7) % 2 === 0;
    ctx.fillStyle = "#f8faf9";
    rr(ctx, -L / 2, -W / 2, L, W, 4);
    ctx.fill();
    ctx.fillStyle = "#d7263d";
    ctx.fillRect(-L / 2 + 2, -1.6, L - 14, 3.2);
    ctx.fillRect(-4, -6, 8, 12); // roof cross
    ctx.fillRect(-8, -2, 16, 4);
    ctx.fillStyle = "#f8faf9";
    ctx.fillRect(-1.6, -4.5, 3.2, 9);
    ctx.fillRect(-6, -1.6, 12, 3.2);
    ctx.fillStyle = "rgba(10,14,20,0.8)";
    ctx.fillRect(L / 2 - 9, -W / 2 + 2, 5, W - 4);
    ctx.shadowBlur = 14;
    ctx.shadowColor = f ? "#ff3c46" : "#3c6eff";
    ctx.fillStyle = f ? "#ff3c46" : "#2a55ff";
    ctx.fillRect(L / 2 - 14, -W / 2 + 1, 4, 5);
    ctx.shadowColor = f ? "#3c6eff" : "#ff3c46";
    ctx.fillStyle = f ? "#2a55ff" : "#ff3c46";
    ctx.fillRect(L / 2 - 14, W / 2 - 6, 4, 5);
    ctx.shadowBlur = 0;
  } else {
    ctx.fillStyle = c.color;
    rr(ctx, -L / 2, -W / 2, L, W, 4);
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,0.22)";
    rr(ctx, -L / 2 + 6, -W / 2 + 3, L - 15, W - 6, 3);
    ctx.fill();
    ctx.fillStyle = "rgba(10,14,20,0.8)";
    ctx.fillRect(L / 2 - 9, -W / 2 + 2, 5, W - 4);
    ctx.fillRect(-L / 2 + 3, -W / 2 + 3, 3, W - 6);
    ctx.fillStyle = "#fff3b0";
    ctx.fillRect(L / 2 - 1.5, -W / 2 + 2, 2, 3);
    ctx.fillRect(L / 2 - 1.5, W / 2 - 5, 2, 3);
    ctx.fillStyle = "#ff3b4a";
    ctx.fillRect(-L / 2, -W / 2 + 2, 2, 3);
    ctx.fillRect(-L / 2, W / 2 - 5, 2, 3);
  }
  ctx.restore();
}

function pill(ctx, text, x, y, align) {
  ctx.font = "600 13px Overpass, system-ui, sans-serif";
  const w = ctx.measureText(text).width + 14;
  const left = align === "right" ? x - w : x;
  ctx.fillStyle = "rgba(255,255,255,0.88)";
  rr(ctx, left, y - 15, w, 22, 5);
  ctx.fill();
  ctx.fillStyle = "#14181b";
  ctx.textAlign = "left";
  ctx.fillText(text, left + 7, y);
}

function drawScene(ctx, bg, cars, sig, t, reduce) {
  ctx.drawImage(bg, 0, 0, SIZE, SIZE);

  if (sig.mode === "EMERGENCY" || sig.mode === "MANUAL") {
    const em = sig.mode === "EMERGENCY";
    const a = em ? 0.12 + (reduce ? 0 : 0.05 * Math.sin(t * 5)) : 0.08;
    ctx.fillStyle = em ? `rgba(46,224,122,${a})` : `rgba(242,183,5,${a})`;
    if (sig.lane === "A") ctx.fillRect(260, 0, 120, SIZE);
    else ctx.fillRect(0, 260, SIZE, 120);
  }

  drawHead(ctx, HEADS.N[0], HEADS.N[1], sig.A);
  drawHead(ctx, HEADS.S[0], HEADS.S[1], sig.A);
  drawHead(ctx, HEADS.W[0], HEADS.W[1], sig.B);
  drawHead(ctx, HEADS.E[0], HEADS.E[1], sig.B);

  const ordered = [...cars].sort((a, b) => (a.amb ? 1 : 0) - (b.amb ? 1 : 0));
  for (const c of ordered) drawVehicle(ctx, c, t, reduce);

  const queue = { N: 0, S: 0, W: 0, E: 0 };
  for (const c of cars) {
    if (c.amb) continue;
    const A = APPROACHES[c.o];
    const front = c.p + (A.sign * c.len) / 2;
    const d = A.sign * (A.stop - front);
    if (d >= -0.5 && d < 230) queue[c.o] += 1;
  }
  const txt = (o) => (queue[o] === 0 ? `${APPROACHES[o].name}: clear` : `${APPROACHES[o].name}: ${queue[o]} waiting`);
  pill(ctx, txt("N"), 246, 28, "right");
  pill(ctx, txt("S"), 394, 622, "left");
  pill(ctx, txt("W"), 14, 236, "left");
  pill(ctx, txt("E"), 626, 414, "right");

  if (sig.mode === "EMERGENCY") {
    ctx.strokeStyle = `rgba(215,38,61,${0.55 + (reduce ? 0 : 0.3 * Math.sin(t * 6))})`;
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, SIZE - 6, SIZE - 6);
  } else if (sig.mode === "MANUAL") {
    ctx.strokeStyle = "rgba(242,183,5,0.9)";
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, SIZE - 6, SIZE - 6);
  }
}

/* ------------------------------------------------------------------ */
/* small UI pieces                                                     */
/* ------------------------------------------------------------------ */

function Mini({ color }) {
  return (
    <span className="tc-mini" aria-label={`signal ${color}`}>
      {["red", "yellow", "green"].map((n) => (
        <i key={n} style={color === n ? { background: LIGHT[n], boxShadow: `0 0 6px ${LIGHT[n]}` } : null} />
      ))}
    </span>
  );
}

function phaseText(sig) {
  const rem = typeof sig.remaining === "number" ? Math.max(sig.remaining, 0).toFixed(0) : null;
  if (sig.mode === "EMERGENCY") {
    return `${GROUP[sig.lane]} held green${rem !== null ? ` · ${rem}s after last sighting` : ""}`;
  }
  if (sig.mode === "MANUAL") return `${GROUP[sig.lane]} held green by the operator`;
  const g = sig.A !== "red" ? "A" : "B";
  const col = sig[g];
  return `${GROUP[g]} ${col}${rem !== null ? ` · ${rem}s left` : ""}`;
}

const densityLabel = (d) => (d < 20 ? "Light" : d < 60 ? "Normal" : "Heavy");

/* ------------------------------------------------------------------ */
/* page                                                                */
/* ------------------------------------------------------------------ */

export default function Home() {
  const canvasRef = useRef(null);
  const carsRef = useRef([]);
  const sigRef = useRef({ A: "red", B: "red", mode: "NORMAL", lane: null });
  const onlineRef = useRef(false);
  const statsRef = useRef({ cleared: 0, stopSum: 0, timeSum: 0, passed: 0 });
  const spawnRef = useRef({ N: 0.3, S: 1.0, W: 0.6, E: 1.4 });
  const prevModeRef = useRef("NORMAL");
  const pausedRef = useRef(false);
  const densityRef = useRef(40);
  const localRef = useRef({ override: null, emLane: null, emSeen: 0, cycle: 10, hold: 5 });
  const cfgTimer = useRef(null);
  const actions = useRef({});

  const [sig, setSig] = useState({ A: "red", B: "red", mode: "NORMAL", lane: null, count: 0 });
  const [online, setOnline] = useState(false);
  const [log, setLog] = useState([]);
  const [stats, setStats] = useState({ cleared: 0, avgStop: 0, avgTime: 0, passed: 0 });
  const [density, setDensity] = useState(40);
  const [paused, setPaused] = useState(false);
  const [cycle, setCycle] = useState(10);
  const [hold, setHold] = useState(5);
  const [ctl, setCtl] = useState("auto");
  const [mirror, setMirror] = useState(false);
  const [flipV, setFlipV] = useState(false);
  const [camErr, setCamErr] = useState(false);
  const [clock, setClock] = useState("");

  const addLog = useCallback((kind, msg) => {
    const t = new Date().toLocaleTimeString([], { hour12: false });
    setLog((l) => [{ id: nextId++, t, kind, msg }, ...l].slice(0, 40));
  }, []);

  /* ---- signal polling ---- */
  const applySignal = useCallback(
    (s) => {
      sigRef.current = s;
      setSig(s);
      if (onlineRef.current) {
        if (s.mode === "NORMAL") setCtl("auto");
        else if (s.mode === "MANUAL") setCtl(s.lane);
      }
      const prev = prevModeRef.current;
      if (s.mode !== prev) {
        if (s.mode === "EMERGENCY") {
          addLog("alert", `Emergency override on. ${GROUP[s.lane]} has green and the cross road is held at red.`);
          if (!carsRef.current.some((c) => c.amb)) spawnCar(carsRef.current, s.lane === "A" ? "N" : "W", "amb");
        } else if (prev === "EMERGENCY") {
          addLog("ok", `Emergency cleared. ${s.mode === "MANUAL" ? "Manual hold resumed." : "Normal signal cycle restored."}`);
        }
        prevModeRef.current = s.mode;
      }
    },
    [addLog]
  );

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      let s;
      try {
        const r = await fetch(`${API}/signal`, { cache: "no-store" });
        if (!r.ok) throw new Error("bad status");
        s = await r.json();
        onlineRef.current = true;
        if (alive) setOnline(true);
      } catch {
        onlineRef.current = false;
        if (alive) setOnline(false);
        s = { ...localSignal(localRef.current), count: 0 };
      }
      if (alive) applySignal(s);
    };
    poll();
    const id = setInterval(poll, 300);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [applySignal]);

  /* ---- animation loop ---- */
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = SIZE * dpr;
    canvas.height = SIZE * dpr;
    const bg = buildBackground(dpr);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let last = performance.now();
    let raf;
    const loop = (now) => {
      const dt = pausedRef.current ? 0 : Math.min((now - last) / 1000, 0.05);
      last = now;
      const effective = onlineRef.current ? sigRef.current : localSignal(localRef.current);
      if (dt > 0) simulate(carsRef.current, effective, dt, spawnRef.current, statsRef.current, densityRef.current);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawScene(ctx, bg, carsRef.current, effective, now / 1000, reduce);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  /* ---- actions ---- */
  const refreshEmergency = useCallback((group) => {
    const L = localRef.current;
    L.emLane = group;
    L.emSeen = Date.now() / 1000;
    if (onlineRef.current) call(`/emergency/${group}`);
  }, []);

  const dispatch = useCallback(
    (o) => {
      const A = APPROACHES[o];
      spawnCar(carsRef.current, o, "amb");
      addLog("alert", `Ambulance sent in from the ${A.name}.`);
      refreshEmergency(A.group);
    },
    [addLog, refreshEmergency]
  );

  const setControl = useCallback(
    async (v) => {
      if (onlineRef.current) {
        const ok = await call(`/override/${v === "auto" ? "AUTO" : v}`);
        if (!ok) {
          addLog("warn", "The backend has no manual hold yet. Add the override code to main.py to use this control.");
          return;
        }
      }
      localRef.current.override = v === "auto" ? null : v;
      setCtl(v);
      addLog("info", v === "auto" ? "Automatic control restored." : `${GROUP[v]} held green by the operator.`);
    },
    [addLog]
  );

  const changeTiming = (nextCycle, nextHold) => {
    setCycle(nextCycle);
    setHold(nextHold);
    localRef.current.cycle = nextCycle;
    localRef.current.hold = nextHold;
    clearTimeout(cfgTimer.current);
    cfgTimer.current = setTimeout(async () => {
      if (!onlineRef.current) return;
      const ok = await call(`/config?cycle=${nextCycle}&hold=${nextHold}`);
      if (!ok) addLog("warn", "The backend ignored the timing change. Add the config code to main.py.");
    }, 350);
  };

  const changeDensity = (v) => {
    setDensity(v);
    densityRef.current = v;
  };

  const togglePause = useCallback(() => {
    setPaused((p) => {
      pausedRef.current = !p;
      return !p;
    });
  }, []);

  actions.current = { dispatch, setControl, togglePause };

  /* keep the green alive until the ambulance has crossed */
  useEffect(() => {
    const id = setInterval(() => {
      for (const c of carsRef.current) {
        if (!c.amb) continue;
        const A = APPROACHES[c.o];
        if (A.sign * (c.p - C) < 100) refreshEmergency(A.group);
      }
    }, 700);
    return () => clearInterval(id);
  }, [refreshEmergency]);

  /* stats, clock, title, saved camera flips */
  useEffect(() => {
    document.title = "Emergency corridor control";
    try {
      setMirror(localStorage.getItem("tc-mirror") === "1");
      setFlipV(localStorage.getItem("tc-flipv") === "1");
    } catch {}
    const id = setInterval(() => {
      const s = statsRef.current;
      setStats({
        cleared: s.cleared,
        avgStop: s.cleared ? s.stopSum / s.cleared : 0,
        avgTime: s.cleared ? s.timeSum / s.cleared : 0,
        passed: s.passed,
      });
      setClock(new Date().toLocaleTimeString([], { hour12: false }));
    }, 500);
    return () => clearInterval(id);
  }, []);

  useEffect(() => setCamErr(false), [online]);

  /* keyboard shortcuts */
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea") return;
      const k = e.key.toLowerCase();
      if (k.length === 1 && "nesw".includes(k)) actions.current.dispatch(k.toUpperCase());
      else if (k === "a") actions.current.setControl("auto");
      else if (k === " " && tag !== "button") {
        e.preventDefault();
        actions.current.togglePause();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const setFlip = (key, setter) => (e) => {
    setter(e.target.checked);
    try {
      localStorage.setItem(key, e.target.checked ? "1" : "0");
    } catch {}
  };

  const emergency = sig.mode === "EMERGENCY";
  const plateClass = emergency ? "tc-plate tc-plate--em" : sig.mode === "MANUAL" ? "tc-plate tc-plate--man" : "tc-plate";
  const plateText = emergency
    ? `Emergency: clearing ${GROUP[sig.lane]}`
    : sig.mode === "MANUAL"
    ? `Manual: ${GROUP[sig.lane]} held green`
    : "Normal operation";

  return (
    <main className="tc">
      <style>{CSS}</style>

      <header className="tc-sign">
        <div>
          <h1>Emergency corridor control</h1>
          <p>Camera-based signal override for ambulances, fire engines and police vehicles.</p>
        </div>
        <div className="tc-status">
          <div className={plateClass} role="status">{plateText}</div>
          <div className="tc-conn">
            <span className="tc-dot" style={{ background: online ? "#2ee07a" : "#ffc933" }} />
            {online ? "Backend connected" : "Backend offline. Running the built-in simulation."}
          </div>
        </div>
      </header>

      <div className="tc-grid">
        {/* ---------------- controls ---------------- */}
        <aside className="tc-panel tc-controls" aria-label="Controls">
          <div className="tc-ph"><h2>Controls</h2></div>

          <section className="tc-sec">
            <h3>Signal mode</h3>
            {[
              ["auto", "Automatic", "camera and timer"],
              ["A", "North–South green", "hold"],
              ["B", "East–West green", "hold"],
            ].map(([v, label, small]) => (
              <button key={v} className="tc-btn tc-opt" aria-pressed={ctl === v} onClick={() => setControl(v)}>
                <span>{label}</span>
                <small>{small}</small>
              </button>
            ))}
            <p className="tc-hint">An emergency vehicle always overrides a manual hold.</p>
          </section>

          <section className="tc-sec">
            <h3>Send an ambulance</h3>
            <div className="tc-pad">
              <button className="tc-btn tc-amb n" onClick={() => dispatch("N")}>North</button>
              <button className="tc-btn tc-amb w" onClick={() => dispatch("W")}>West</button>
              <div className="tc-pad-c"><span className={emergency ? "tc-siren on" : "tc-siren"} /></div>
              <button className="tc-btn tc-amb e" onClick={() => dispatch("E")}>East</button>
              <button className="tc-btn tc-amb s" onClick={() => dispatch("S")}>South</button>
            </div>
            <p className="tc-hint">Keys N, E, S, W send one. A returns to automatic. Space pauses.</p>
          </section>

          <section className="tc-sec">
            <h3>Traffic</h3>
            <div className="tc-chips">
              {PRESETS.map(([name, v]) => (
                <button key={name} className="tc-btn" aria-pressed={density === v} onClick={() => changeDensity(v)}>
                  {name}
                </button>
              ))}
            </div>
            <div className="tc-row">
              <label htmlFor="density">Vehicles arriving</label>
              <b>{densityLabel(density)}</b>
            </div>
            <input id="density" type="range" min="0" max="100" value={density} onChange={(e) => changeDensity(+e.target.value)} />
            <div className="tc-two">
              <button className="tc-btn" aria-pressed={paused} onClick={togglePause}>
                {paused ? "Resume" : "Pause"}
              </button>
              <button className="tc-btn" onClick={() => (carsRef.current.length = 0)}>Clear vehicles</button>
            </div>
          </section>

          <section className="tc-sec">
            <h3>Signal timing</h3>
            <div className="tc-row">
              <label htmlFor="cycle">Green time per road</label>
              <b>{cycle} s</b>
            </div>
            <input id="cycle" type="range" min="6" max="30" value={cycle} onChange={(e) => changeTiming(+e.target.value, hold)} />
            <div className="tc-row">
              <label htmlFor="hold">Emergency green hold</label>
              <b>{hold} s</b>
            </div>
            <input id="hold" type="range" min="3" max="15" value={hold} onChange={(e) => changeTiming(cycle, +e.target.value)} />
            <p className="tc-hint">The hold is how long green stays after the ambulance was last seen.</p>
          </section>

          <section className="tc-sec tc-last">
            <h3>Camera image</h3>
            <label className="tc-check">
              <input type="checkbox" checked={mirror} onChange={setFlip("tc-mirror", setMirror)} />
              Mirror left to right
            </label>
            <label className="tc-check">
              <input type="checkbox" checked={flipV} onChange={setFlip("tc-flipv", setFlipV)} />
              Flip upside down
            </label>
          </section>
        </aside>

        {/* ---------------- junction ---------------- */}
        <section className="tc-panel tc-center" aria-label="Junction">
          <div className="tc-ph">
            <h2>Junction</h2>
            <span className="tc-meta">{phaseText(sig)}</span>
          </div>
          <canvas ref={canvasRef} className="tc-canvas" role="img" aria-label="Top-down view of the junction with live signals and vehicles" />
          <div className="tc-stats">
            <div className="tc-stat"><div className="tc-v">{stats.cleared}</div><div className="tc-l">Ambulances cleared</div></div>
            <div className="tc-stat"><div className="tc-v">{stats.avgStop.toFixed(1)} s</div><div className="tc-l">Average stop at red</div></div>
            <div className="tc-stat"><div className="tc-v">{stats.avgTime.toFixed(1)} s</div><div className="tc-l">Average time in view</div></div>
            <div className="tc-stat"><div className="tc-v">{stats.passed}</div><div className="tc-l">Other vehicles passed</div></div>
          </div>
        </section>

        {/* ---------------- camera + log ---------------- */}
        <div className="tc-right">
          <section className="tc-panel" aria-label="Camera">
            <div className="tc-ph">
              <h2>Camera</h2>
              <span className="tc-meta">YOLO detection</span>
            </div>
            <div className="tc-monitor">
              <div className="tc-screen">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  key={online ? "on" : "off"}
                  src={`${API}/video_feed`}
                  alt="Live camera feed with detections"
                  onError={() => setCamErr(true)}
                  onLoad={() => setCamErr(false)}
                  style={{ transform: `scale(${mirror ? -1 : 1}, ${flipV ? -1 : 1})`, visibility: camErr ? "hidden" : "visible" }}
                />
                {camErr && (
                  <div className="tc-nocam">
                    <span>No camera feed. Start the backend with <b>python main.py</b> and allow camera access.</span>
                  </div>
                )}
                <span className="tc-ov" style={{ left: 8, top: 8 }}>Camera 1 · approach A</span>
                <span className="tc-ov" style={{ right: 8, bottom: 8 }}>{clock}</span>
              </div>
            </div>
            <div className="tc-rows">
              <div><span>Vehicles in view</span><b>{sig.count ?? 0}</b></div>
              <div><span>North–South</span><Mini color={sig.A} /></div>
              <div><span>East–West</span><Mini color={sig.B} /></div>
            </div>
          </section>

          <section className="tc-panel" aria-label="Event log">
            <div className="tc-ph">
              <h2>Event log</h2>
              <button className="tc-link" onClick={() => setLog([])}>Clear</button>
            </div>
            {log.length === 0 ? (
              <p className="tc-empty">Nothing yet. Send an ambulance to see the controller react.</p>
            ) : (
              <ul className="tc-log">
                {log.map((e) => (
                  <li key={e.id} className={`k-${e.kind}`}>
                    <time>{e.t}</time>
                    <span>{e.msg}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="tc-panel tc-how" aria-label="How it works">
            <div className="tc-ph"><h2>How it works</h2></div>
            <ol>
              <li>The camera watches the approach and YOLO looks for emergency vehicles.</li>
              <li>When one appears, its road gets green and the cross road gets red.</li>
              <li>Green holds until the vehicle has crossed the junction.</li>
              <li>The normal timer then takes over again.</li>
            </ol>
          </section>
        </div>
      </div>
    </main>
  );
}

/* ------------------------------------------------------------------ */
/* styles                                                              */
/* ------------------------------------------------------------------ */

const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Overpass:wght@400;600;800&display=swap');
body{margin:0;background:#e3e8e6}
.tc{--board:#0b5d3b;--ink:#14181b;--mute:#586461;--line:#c3cbc8;--panel:#f6f8f7;--red:#d7263d;--amber:#f2b705;
  font-family:Overpass,system-ui,sans-serif;color:var(--ink);background:#e3e8e6;min-height:100vh;
  padding:20px 24px 44px;font-size:15px;line-height:1.4}
.tc *{box-sizing:border-box}
.tc button:focus-visible,.tc input:focus-visible{outline:3px solid #1d6fd8;outline-offset:2px}

.tc-sign{display:flex;justify-content:space-between;align-items:center;gap:20px;flex-wrap:wrap;
  background:var(--board);color:#fff;border-radius:14px;padding:20px 30px;margin:0 auto 18px;max-width:1380px;
  box-shadow:inset 0 0 0 3px var(--board),inset 0 0 0 6px #fff}
.tc-sign h1{margin:0;font-size:30px;font-weight:800;letter-spacing:.2px;line-height:1.15}
.tc-sign p{margin:4px 0 0;font-size:15px;opacity:.88;max-width:56ch}
.tc-status{text-align:right}
.tc-plate{display:inline-block;background:#fff;color:var(--ink);border-radius:6px;padding:9px 16px;font-weight:800;font-size:18px;
  transition:background .2s,color .2s}
.tc-plate--em{background:var(--red);color:#fff}
.tc-plate--man{background:var(--amber);color:var(--ink)}
.tc-conn{margin-top:7px;font-size:13px;opacity:.92}
.tc-dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:7px}

.tc-grid{display:grid;grid-template-columns:300px minmax(0,1fr) 340px;gap:18px;align-items:start;max-width:1380px;margin:0 auto}
.tc-panel{background:var(--panel);border:1px solid var(--line);border-radius:6px;overflow:hidden}
.tc-ph{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line)}
.tc-ph h2{margin:0;font-size:17px;font-weight:800}
.tc-meta{font-size:13.5px;color:var(--mute)}

.tc-sec{padding:14px 16px;border-bottom:1px solid var(--line)}
.tc-last{border-bottom:0}
.tc-sec h3{margin:0 0 10px;font-size:14.5px;font-weight:800}
.tc-hint{margin:8px 0 0;font-size:12.5px;color:var(--mute)}

.tc-btn{font:inherit;font-weight:600;font-size:14.5px;border:1px solid #9aa6a2;background:#fff;color:var(--ink);
  border-radius:5px;padding:9px 12px;cursor:pointer;transition:background .12s,border-color .12s,color .12s}
.tc-btn:hover{background:#eaf0ed}
.tc-btn[aria-pressed="true"]{background:var(--ink);border-color:var(--ink);color:#fff}
.tc-opt{display:flex;justify-content:space-between;align-items:center;width:100%;text-align:left;margin-bottom:6px}
.tc-opt small{font-weight:400;opacity:.75;font-size:12.5px}
.tc-amb,.tc-amb:hover{border-color:#a81c2f;color:#fff}
.tc-amb{background:var(--red)}
.tc-amb:hover{background:#bd2036}

.tc-pad{display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:repeat(3,46px);gap:6px}
.tc-pad .n{grid-column:2;grid-row:1}
.tc-pad .w{grid-column:1;grid-row:2}
.tc-pad .e{grid-column:3;grid-row:2}
.tc-pad .s{grid-column:2;grid-row:3}
.tc-pad-c{grid-column:2;grid-row:2;display:grid;place-items:center}
.tc-siren{width:20px;height:20px;border-radius:50%;background:#c3cbc8}
.tc-siren.on{background:var(--red);animation:tcblink .7s steps(2,start) infinite}
@keyframes tcblink{50%{background:#3c6eff}}

.tc-chips{display:flex;gap:6px}
.tc-chips .tc-btn{flex:1;padding:7px 4px;font-size:13.5px}
.tc-row{display:flex;justify-content:space-between;gap:8px;font-size:13.5px;margin:12px 0 4px}
.tc input[type=range]{width:100%;margin:0;accent-color:var(--board)}
.tc-two{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:12px}
.tc-check{display:flex;gap:9px;align-items:center;margin:7px 0;font-size:14.5px;cursor:pointer}
.tc-check input{width:17px;height:17px;accent-color:var(--board)}

.tc-canvas{display:block;width:100%;aspect-ratio:1/1;background:#d9ddda}
.tc-stats{display:grid;grid-template-columns:repeat(4,1fr);border-top:1px solid var(--line)}
.tc-stat{padding:12px 16px;border-left:1px solid var(--line)}
.tc-stat:first-child{border-left:0}
.tc-v{font-size:26px;font-weight:800;line-height:1.1}
.tc-l{font-size:12.5px;color:var(--mute);margin-top:2px}

.tc-right{display:grid;gap:18px}
.tc-monitor{background:#12161a;padding:10px;border-radius:8px;margin:14px}
.tc-screen{position:relative;aspect-ratio:4/3;background:#000;overflow:hidden;border-radius:3px}
.tc-screen img{width:100%;height:100%;object-fit:cover;display:block}
.tc-ov{position:absolute;font-size:12px;color:#fff;background:rgba(0,0,0,.58);padding:3px 7px;border-radius:3px}
.tc-nocam{position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:20px;color:#c9d2ce;font-size:14px}
.tc-rows{margin:0 16px 12px}
.tc-rows>div{display:flex;justify-content:space-between;align-items:center;padding:7px 0;border-top:1px solid var(--line);font-size:14.5px}
.tc-mini{display:inline-flex;gap:4px;background:#0e1215;padding:4px 7px;border-radius:10px}
.tc-mini i{display:block;width:10px;height:10px;border-radius:50%;background:#2a3036}

.tc-link{font:inherit;font-size:13.5px;font-weight:600;background:none;border:0;color:var(--board);cursor:pointer;padding:0;text-decoration:underline}
.tc-empty{margin:0;padding:14px 16px;color:var(--mute);font-size:14px}
.tc-log{list-style:none;margin:0;padding:0;max-height:230px;overflow:auto}
.tc-log li{display:grid;grid-template-columns:62px 1fr;gap:10px;padding:8px 16px;border-top:1px solid var(--line);
  border-left:4px solid transparent;font-size:14px}
.tc-log li:first-child{border-top:0}
.tc-log time{color:var(--mute);font-size:13px;font-variant-numeric:tabular-nums}
.tc-log li.k-alert{border-left-color:var(--red)}
.tc-log li.k-ok{border-left-color:#1f9d57}
.tc-log li.k-warn{border-left-color:var(--amber)}
.tc-how ol{margin:0;padding:12px 16px 12px 38px;font-size:14px}
.tc-how li{margin-bottom:6px}

@media (max-width:1180px){
  .tc-grid{grid-template-columns:300px minmax(0,1fr)}
  .tc-right{grid-column:1 / -1;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
}
@media (max-width:760px){
  .tc{padding:12px 12px 32px}
  .tc-sign{padding:16px 18px}
  .tc-sign h1{font-size:24px}
  .tc-status{text-align:left}
  .tc-grid{grid-template-columns:1fr}
  .tc-center{order:-1}
  .tc-stats{grid-template-columns:1fr 1fr}
  .tc-stat:nth-child(3){border-left:0}
  .tc-stat:nth-child(n+3){border-top:1px solid var(--line)}
}
@media (prefers-reduced-motion:reduce){
  .tc *{transition:none!important;animation:none!important}
}
`;