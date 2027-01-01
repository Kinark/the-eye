// What a recording costs the thing it records. Three parts, from the one that distorts most to the one that distorts
// least: the probe walks the app's layers on the app's own main thread every frame; the window server draws the window
// once more for the capture; and the-eye's own processes run beside it all. The first is logged tick by tick
// (probe.ndjson), the second is the window server while filming against the same window right after filming stopped,
// the third is what the kernel billed them. The last two are read with `ps`, which needs no root (self.json).
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** CPU seconds used so far, wall time `t`: the window server, and the-eye's own processes by name. */
type Cpu = { t: number; ws: number; eye: Record<string, number> };
type Self = { from?: Cpu; to?: Cpu; after?: [Cpu, Cpu] };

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
function loadSelf(dir: string): Self { try { return JSON.parse(readFileSync(join(dir, "self.json"), "utf8")); } catch { return {}; } }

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
/** `ps` counts in hundredths of a second and the window server's load wanders by itself: less than this is no difference. */
const NOISE = 10;

/**
 * The cost, in lines: the one worth a place at the top first. `restWs`: the window server's load while the recording
 * ran and nothing moved, % of a core (powermetrics); without it the whole run's average stands in.
 */
export function selfCost(dir: string, o: { restWs?: number; app?: string } = {}): { head: string; lines: string[] } | null {
  const w = loadWalks(join(dir, "probe.ndjson")), s = loadSelf(dir), L: string[] = [], H: string[] = [];
  if (w) {
    const v = w.at.map((x) => x[1]).sort((a, b) => a - b), mid = v[v.length >> 1], frame = 1000 / w.hz, part = Math.round((100 * mid) / frame);
    const what = `the probe held ${w.web ? "the page's" : `${o.app || "the app"}'s`} main thread ${ms(mid)} of every ${ms(frame)} frame (${part}%, worst ${ms(v[v.length - 1])})`;
    if (part >= 5) H.push(what);
    L.push(`${what}, walking ${w.layers} ${w.web ? "elements" : "layers"}${part >= 5 && !w.web ? `. Stalls say how much of them it was. probe:{match:["<layer or view name>"]} walks only those, probe:false none` : ""}`);
  }
  if (s.after) {
    const [a, b] = s.after, after = (100 * (b.ws - a.ws)) / (b.t - a.t);
    const during = o.restWs ?? (s.from && s.to && s.to.t > s.from.t ? (100 * (s.to.ws - s.from.ws)) / (s.to.t - s.from.t) : NaN);
    if (Number.isFinite(during) && Number.isFinite(after)) {
      const d = during - after;
      const line = `the window server used ${during.toFixed(0)}% of a core ${o.restWs === undefined ? "on average" : "at rest"} while filming, ${after.toFixed(0)}% right after: ${d >= NOISE ? `filming is about ${d.toFixed(0)} points of it` : `filming made no difference that can be told (under ${NOISE} points)`}`;
      H.push(line); L.push(line);
    }
  }
  if (s.from && s.to && s.to.t - s.from.t >= 0.3) {
    const len = s.to.t - s.from.t, by = Object.keys(s.to.eye).map((k) => [k, (100 * Math.max(0, s.to!.eye[k] - (s.from!.eye[k] ?? 0))) / len] as const).sort((x, y) => y[1] - x[1]), all = by.reduce((t, x) => t + x[1], 0);
    const line = `the-eye's own processes used ${all.toFixed(0)}% of a core`, most = by.filter((x) => x[1] >= 1).slice(0, 5).map(([k, x]) => `${k} ${x.toFixed(0)}%`).join(", ");
    H.push(line); L.push(`${line}${most ? ` (${most})` : ""}: in the whole machine's CPU and power, not in the app's own`);
  }
  return L.length ? { head: H.join(" · "), lines: L } : null;
}
