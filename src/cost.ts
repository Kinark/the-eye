// What a recording costs the thing it records. Three parts, from the one that distorts most to the one that distorts
// least: the probe walks the app's layers on the app's own main thread every frame; the window server draws the window
// once more for the capture; and the-eye's own processes run beside it all. The first is logged tick by tick
// (probe.ndjson), the second is the window server's own account of its frames (signposts, no root) while filming against
// the same window right after filming stopped, the third is what the kernel billed them, read with `ps` (self.json).
//
// The second is counted in frames and in ms a frame, never in CPU load. A window server that cannot draw a frame within
// a refresh draws every other one, and its load FALLS: a dot shown 57 times a second while filmed and 119 when not read as
// 79% of a core against 90%, "no difference".
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** CPU seconds used so far, wall time `t`: the window server, and the-eye's own processes by name. */
type Cpu = { t: number; ws: number; eye: Record<string, number> };
/** `unfilmed`: from when to when (Unix s) the readers went on with the window in place and nobody filming it. */
type Self = { from?: Cpu; to?: Cpu; unfilmed?: [number, number] };

/** What the server starts for a recording. Whatever else it started (a driver command, a browser) is not the recording's cost. */
const OURS = /^(eye-capture|log|sudo|dtrace|powermetrics|script|sh|cat|xctrace)$/;
/** `ps -Ao pid=,ppid=,time=,comm=`, read for the descendants of `me`. */
export function readPs(out: string, me: number, t: number): Cpu {
  const rows = out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)\s+(.+)$/.exec(l)).filter((m) => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), s: Number(m[3] ?? 0) * 86400 + Number(m[4] ?? 0) * 3600 + Number(m[5]) * 60 + Number(m[6].replace(",", ".")), name: m[7].split("/").pop()!.trim() }));
  const parent = new Map(rows.map((r) => [r.pid, r.ppid])), c: Cpu = { t, ws: 0, eye: {} };
  const mine = (pid: number) => { for (let p = pid, n = 0; p > 1 && n < 12; p = parent.get(p) ?? 0, n++) if (p === me) return true; return false; };
  for (const r of rows) {
    if (r.name === "WindowServer") c.ws += r.s;
    // replayd is ScreenCaptureKit's daemon: it works for whoever records.
    else if (r.pid === me || r.name === "replayd" || (OURS.test(r.name) && mine(r.pid))) { const n = r.pid === me ? "server" : r.name; c.eye[n] = (c.eye[n] ?? 0) + r.s; }
  }
  return c;
}
export function cpuNow(): Promise<Cpu | undefined> {
  return new Promise((res) => {
    const t = Date.now() / 1000;
    execFile("/bin/ps", ["-Ao", "pid=,ppid=,time=,comm="], { timeout: 2000, maxBuffer: 8 << 20, env: { ...process.env, LC_ALL: "C" } }, (e, out) => res(e ? undefined : readPs(out, process.pid, t)));
  });
}
export function keepSelf(dir: string, part: Self) {
  try { writeFileSync(join(dir, "self.json"), JSON.stringify({ ...loadSelf(dir), ...part })); } catch { /* run dir gone */ }
}
export function loadSelf(dir: string): Self { try { return JSON.parse(readFileSync(join(dir, "self.json"), "utf8")); } catch { return {}; } }

/** The probe's walks: when each began (mach s) and how long it held the main thread (ms). */
export type Walks = { hz: number; layers: number; web: boolean; at: [number, number][] };
export function loadWalks(file: string): Walks | null {
  if (!existsSync(file)) return null;
  const w: Walks = { hz: 120, layers: 0, web: false, at: [] }, seen: number[] = [];
  for (const l of readFileSync(file, "utf8").split("\n")) {
    if (l.startsWith('{"k":"S"')) { try { const s = JSON.parse(l); w.hz = Number(s.hz) || 120; w.web = !!s.web; } catch { /* torn line */ } continue; }
    if (!l.startsWith('{"k":"T"')) continue;
    const t = /"t":([\d.]+)/.exec(l), us = /"us":(\d+)/.exec(l), v = /"v":(\d+)/.exec(l);
    if (t && us) w.at.push([Number(t[1]), Number(us[1]) / 1000]);
    if (v) seen.push(Number(v[1]));
  }
  w.layers = median(seen);
  return w.at.length ? w : null;
}
/** How much of a stretch of the main thread (mach seconds, ms) was the probe walking. */
export function walked(at: [number, number][], from: number, ms: number): number {
  const to = from + ms / 1000;
  let sum = 0;
  for (const [t, x] of at) if (t < to && t + x / 1000 > from) sum += (Math.min(to, t + x / 1000) - Math.max(from, t)) * 1000;
  return sum;
}

const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : 0);
const ms = (x: number) => `${x >= 100 ? x.toFixed(0) : x.toFixed(1)}ms`;
/** What the window server did in a stretch: frames a second, ms to render one, and the updates a second the app sent. */
type Drew = { fps: number; render: number; sent: number };
/** What filming cost: the same picture drawn while filmed and right after. `why` when the two cannot be compared. */
export type Filming = { on?: Drew; off?: Drew; lost: number; added: number; why?: string };
/**
 * `end`: the last filmed frame, `off`: the unfilmed stretch after it (both run clock, s). Only like is compared with like:
 * an app that went on moving, or one that was at rest before and after (the lock's overlay keeps the server drawing).
 */
export function filming(frames: { t: number; render: number }[], commits: { t: number }[], end: number, off: [number, number], hz: number): Filming {
  const drew = (a: number, b: number): Drew & { n: number } => {
    const f = frames.filter((x) => x.t >= a && x.t < b);
    return { n: f.length, fps: f.length / (b - a), render: median(f.map((x) => x.render)), sent: commits.filter((c) => c.t >= a && c.t < b).length / (b - a) };
  };
  // The stream's own end costs a frame or two: neither side counts it.
  const on = drew(end - 0.6, end - 0.05), un = drew(off[0] + 0.05, off[1]);
  const no = (why: string): Filming => ({ lost: 0, added: 0, why });
  if (off[1] - off[0] < 0.2 || on.n < 8 || un.n < 8) return no("too little was being drawn when it stopped to compare with");
  if (on.sent >= 10 !== un.sent >= 10 || (on.sent >= 10 && Math.abs(on.sent - un.sent) > 0.35 * Math.max(on.sent, un.sent))) return no("the app was not doing the same before and after it stopped");
  return { on, off: un, lost: Math.max(0, Math.min(hz, un.fps) - on.fps), added: on.render - un.render };
}
/** Fewer frames a second than this, or less added to a frame (ms), is no difference: the server's pace wanders by itself. */
const FEW = 0.08, LITTLE = 0.5;
export const filmingLost = (f: Filming | undefined, hz: number) => !!f?.on && f.lost >= FEW * hz;
function filmingText(f: Filming, hz: number): string {
  if (!f.on || !f.off) return `what filming cost in frames could not be read: ${f.why}`;
  const r = (x: number) => x.toFixed(0), each = `${ms(f.on.render)} to draw one, ${ms(f.off.render)} without`, state = f.on.sent >= 10 ? "moving" : "at rest";
  return filmingLost(f, hz) ? `FILMING COST FRAMES: the window server made ${r(f.on.fps)} a second while this was filmed and ${r(f.off.fps)} right after, the app ${state} both times (${each}): the frame rates here are lower than what a person sees without the recording`
    : f.added >= LITTLE ? `filming made each frame of the window server dearer (${each}, a refresh is ${ms(1000 / hz)}) and lost none with the app ${state}${state === "at rest" ? "; while it moves there is less room" : ""}`
    : `filming cost no frames that can be told (the app ${state}: ${r(f.on.fps)} a second with it, ${r(f.off.fps)} without; ${each})`;
}

/** The cost, in lines: the ones worth a place at the top first. */
export function selfCost(dir: string, o: { film?: Filming; hz?: number; app?: string } = {}): { head: string; lines: string[] } | null {
  const w = loadWalks(join(dir, "probe.ndjson")), s = loadSelf(dir), L: string[] = [], H: string[] = [];
  if (w) {
    const v = w.at.map((x) => x[1]).sort((a, b) => a - b), mid = v[v.length >> 1], frame = 1000 / w.hz, part = Math.round((100 * mid) / frame);
    const what = `the probe held ${w.web ? "the page's" : `${o.app || "the app"}'s`} main thread ${ms(mid)} of every ${ms(frame)} frame (${part}%, worst ${ms(v[v.length - 1])})`;
    if (part >= 5) H.push(what);
    L.push(`${what}, walking ${w.layers} ${w.web ? "elements" : "layers"}${part >= 5 && !w.web ? `. Stalls say how much of them it was. probe:{match:["<layer or view name>"]} walks only those, probe:false none` : ""}`);
  }
  if (o.film) { const line = filmingText(o.film, o.hz ?? 120); H.push(line); L.push(line); }
  if (s.from && s.to && s.to.t - s.from.t >= 0.3) {
    const len = s.to.t - s.from.t, by = Object.keys(s.to.eye).map((k) => [k, (100 * Math.max(0, s.to!.eye[k] - (s.from!.eye[k] ?? 0))) / len] as const).sort((x, y) => y[1] - x[1]), all = by.reduce((t, x) => t + x[1], 0);
    const line = `the-eye's own processes used ${all.toFixed(0)}% of a core`, most = by.filter((x) => x[1] >= 1).slice(0, 5).map(([k, x]) => `${k} ${x.toFixed(0)}%`).join(", ");
    H.push(line); L.push(`${line}${most ? ` (${most})` : ""}: in the whole machine's CPU and power, not in the app's own`);
  }
  return L.length ? { head: H.join(" · "), lines: L } : null;
}
