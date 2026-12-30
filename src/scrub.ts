/**
 * One touch of two fingers, and what the thing under it made of it: did it follow, how tightly and how far behind,
 * where did it begin to resist, where did it tick, and what did it do once it was let go. The fingers' own path is known
 * to the point; the screen is the recording's rows. Pure math, no I/O (`test/scrub.mjs`).
 *
 * What follows is found, not assumed: every reading a scrub can drive (the height and width of what hangs from the top
 * edge, the edges of all that changed, the place of what moves) is held against the fingers at every delay up to 200ms,
 * and the one that goes along best is the thing. None goes along when a list scrolls inside its own frame: said so.
 */
import type { Row } from "./analyze.ts";

/** [seconds on the recording's clock, x, y], points on the trackpad, y down, from where the fingers landed. */
export type Path = number[][];
export type Lift = { t: number; v: number; coasts: boolean };
/** `k`: the axis it lies along (1 across, 2 down). `hangs`: measured for itself, not an edge of everything that changed. */
type Sig = { name: string; of: (r: Row) => number | null; k: 1 | 2; hangs?: boolean; place?: boolean };
export type Scrub = {
  /** How far they went that way, and how much of it they then came back. */
  way: string; along: number; back: number; secs: number;
  follows?: { what: string; from: number; to: number; per: number; behind: number; dead: number; resists?: { at: number; per: number } };
  /** Something changed under them, but nothing grew or moved along: where. */
  changed?: number[];
  ticks: number[]; late: number;
  /** Let go: how fast, and what the thing did then (nothing about it when no reading stands for the thing). */
  gone?: { v: number; coasts: boolean };
  after?: { at: number; rest: number; start: number; ms: number; past: number; still: boolean; verdict: "stayed" | "back" | "on" | "part" | "other" };
};

const SIGS: Sig[] = [
  { name: "height of what hangs from the top edge", of: (r) => (r.ah > 0 ? r.ah : null), k: 2, hangs: true },
  { name: "width of what hangs from the top edge", of: (r) => (r.aw > 0 ? r.aw : null), k: 1, hangs: true },
  { name: "bottom edge of what changed", of: (r) => (r.y1 > r.y0 ? r.y1 : null), k: 2 },
  { name: "top edge of what changed", of: (r) => (r.y1 > r.y0 ? r.y0 : null), k: 2 },
  { name: "right edge of what changed", of: (r) => (r.x1 > r.x0 ? r.x1 : null), k: 1 },
  { name: "left edge of what changed", of: (r) => (r.x1 > r.x0 ? r.x0 : null), k: 1 },
  { name: "place of what moves, down", of: (r) => (r.my1 > r.my0 ? (r.my0 + r.my1) / 2 : null), k: 2, place: true },
  { name: "place of what moves, across", of: (r) => (r.mx1 > r.mx0 ? (r.mx0 + r.mx1) / 2 : null), k: 1, place: true },
];
const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : 0);

/** The value of a sampled line at `t` (held before its beginning and after its end). */
function at(line: number[][], t: number, k = 1): number {
  if (!line.length) return 0;
  let lo = 0, hi = line.length - 1;
  if (t <= line[0][0]) return line[0][k];
  if (t >= line[hi][0]) return line[hi][k];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (line[m][0] <= t) lo = m; else hi = m; }
  const a = line[lo], b = line[hi];
  return a[k] + ((b[k] - a[k]) * (t - a[0])) / Math.max(1e-6, b[0] - a[0]);
}
/** How well y goes along with s, 0…1 (the square of their correlation). */
function along(s: number[], y: number[]): number {
  const n = s.length, ms = s.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
  let sy = 0, ss = 0, yy = 0;
  for (let i = 0; i < n; i++) { sy += (s[i] - ms) * (y[i] - my); ss += (s[i] - ms) ** 2; yy += (y[i] - my) ** 2; }
  return ss < 1e-9 || yy < 1e-9 ? 0 : (sy * sy) / (ss * yy);
}

/**
 * Of all pairs of moments in which both had moved, how many went the same way, less those that went opposite ways: 1 =
 * it always goes where the fingers go. How much it goes does not matter, so a thing that resists still follows, and one
 * that has stopped at its end is not held against it.
 */
function together(s: number[], y: number[]): number {
  const hop = Math.max(1, Math.ceil(s.length / 110));
  let yes = 0, no = 0;
  for (let i = 0; i < s.length; i += hop) for (let j = i + hop; j < s.length; j += hop) {
    const a = s[j] - s[i], b = y[j] - y[i];
    if (Math.abs(a) < 3 || Math.abs(b) < 1.5) continue;
    if (a * b > 0) yes++; else no++;
  }
  return yes + no < 8 ? 0 : Math.abs(yes - no) / (yes + no);
}

/** `rows`: the recording around the touch, up to now. `ticks`: when the app ticked. `lift`: none = the fingers are still down. */
export function scrub(path: Path, rows: Row[], ticks: number[] = [], lift?: Lift): Scrub | null {
  if (path.length < 3) return null;
  const t0 = path[0][0], tz = lift?.t ?? path[path.length - 1][0];
  // The way they went: the one of the two axes with more in it, positive the way they first set out.
  const span = (k: number) => Math.max(...path.map((p) => p[k])) - Math.min(...path.map((p) => p[k]));
  const k = span(2) >= span(1) ? 2 : 1, far = path.reduce((m, p) => (Math.abs(p[k]) > Math.abs(m) ? p[k] : m), 0);
  if (Math.abs(far) < 8) return null;
  const sg = Math.sign(far), S = path.map((p) => [p[0], p[k] * sg]);
  const out: Scrub = { way: k === 2 ? (sg > 0 ? "down" : "up") : sg > 0 ? "right" : "left", along: Math.abs(far), back: Math.abs(far) - S[S.length - 1][1], secs: tz - t0, ticks: [], late: 0 };
  // Two within 50ms over the same place are one (a double thud); with the fingers further on they are two rows.
  let was = -1;
  for (const t of ticks) {
    const one = t - was < 0.05 && Math.abs(at(S, t) - at(S, was)) < 12;
    was = t;
    if (one) continue;
    if (t >= t0 - 0.02 && t <= tz + 0.02) out.ticks.push(at(S, t)); else if (t > tz && t < tz + 2) out.late++;
  }

  const seen = rows.filter((r) => r.s === "c"), during = seen.filter((r) => r.t >= t0 - 0.02 && r.t <= tz + 0.1);
  let best: { sig: Sig; lag: number; line: number[][]; reach: number; worth: number } | null = null, quick = false;
  const zenith = S.reduce((m, p) => (p[1] > m[1] ? p : m));
  for (const sig of SIGS) {
    const line = seen.flatMap((r) => { const v = sig.of(r); return v === null ? [] : [[r.t, v]]; });
    // Up to the lift, and what was still on its way then: after that it goes where it wants.
    const upTo = (lag: number) => line.filter((p) => p[0] >= t0 && p[0] <= tz + lag), mine = upTo(0.02), y = mine.map((p) => p[1]), reach = y.length ? Math.max(...y) - Math.min(...y) : 0;
    // A throw is over before the screen has shown much: then only what is measured for itself is believed.
    if (mine.length < 8 || reach < 6 || (tz - t0 < 0.15 && !sig.hangs)) continue;
    let same = 0;
    for (const lag of [0, 0.02, 0.04, 0.06, 0.08, 0.11, 0.15]) { const v = upTo(lag); same = Math.max(same, together(v.map((p) => at(S, p[0] - lag)), v.map((p) => p[1]))); }
    if (same < (sig.place ? 0.95 : 0.9)) continue;
    // How far behind: read off the way out, before anything holds it back.
    const early = mine.filter((p) => p[0] <= zenith[0] + 0.05 && at(S, p[0]) <= zenith[1] * 0.75), from = early.length >= 8 ? early : mine;
    let top = { r2: 0, lag: 0 };
    for (let lag = 0; lag <= 0.2; lag += 0.004) { const r2 = along(from.map((p) => at(S, p[0] - lag)), from.map((p) => p[1])); if (r2 > top.r2 + 1e-4) top = { r2, lag }; }
    const worth = same + Math.min(1, reach / 40) * 0.2 + (sig.k === k ? 0.3 : 0) + (sig.hangs ? 0.1 : 0) - (sig.place ? 0.15 : 0);
    if (!best || worth > best.worth) best = { sig, lag: top.lag, line, reach, worth };
  }
  if (lift) out.gone = { v: lift.v, coasts: lift.coasts };
  // Gone before the screen had shown much of it: how it followed cannot be said, what it did then can, for a thing that
  // is measured for itself.
  if (!best && lift && tz - t0 < 0.15) for (const sig of SIGS.filter((x) => x.hangs && x.k === k)) {
    const line = seen.flatMap((r) => { const v = sig.of(r); return v === null ? [] : [[r.t, v]]; }), y = line.filter((p) => p[0] >= t0).map((p) => p[1]);
    if (y.length >= 6) { best = { sig, lag: 0.04, line, reach: Math.max(...y) - Math.min(...y), worth: 0 }; quick = true; }
  }
  if (!best) {
    const mv = during.filter((r) => r.mx1 > r.mx0 && r.my1 > r.my0);
    if (mv.length >= 2) out.changed = [Math.min(...mv.map((r) => r.mx0)), Math.min(...mv.map((r) => r.my0)), Math.max(...mv.map((r) => r.mx1)), Math.max(...mv.map((r) => r.my1))];
    return out;
  }
  const { line, lag, sig } = best;
  // On the way out, by how far the fingers were: what the thing gave for each stretch of them.
  const first = line.find((p) => p[0] >= t0 - 0.02)!, start = line.filter((p) => p[0] < t0).pop()?.[1] ?? first[1];
  const outward = line.filter((p) => p[0] >= t0 && p[0] <= zenith[0] + lag + 0.004).map((p) => [at(S, p[0] - lag), p[1]]);
  const bin = Math.max(12, zenith[1] / 14), bins: number[][] = [];
  for (let a = 0; a < zenith[1]; a += bin) { const v = outward.filter((p) => p[0] >= a && p[0] < a + bin); if (v.length) bins.push([median(v.map((p) => p[0])), median(v.map((p) => p[1]))]); }
  const steps = bins.slice(1).map((b, i) => ({ at: bins[i][0], per: (b[1] - bins[i][1]) / Math.max(1, b[0] - bins[i][0]) }));
  const size = steps.map((x) => Math.abs(x.per)).sort((a, b) => a - b), strong = size.length ? size[Math.floor(size.length * 0.75)] : 0;
  const last = steps.findLastIndex((x) => Math.abs(x.per) >= 0.5 * strong), rest = steps.slice(last + 1);
  const moved = outward.find((p) => Math.abs(p[1] - start) > Math.max(2, best.reach * 0.02));
  const end = at(line, zenith[0] + lag), dead = Math.max(0, moved?.[0] ?? 0);
  const held = rest.length >= 2 && zenith[1] - rest[0].at >= 24 ? { at: rest[0].at, per: Math.abs(median(rest.map((x) => x.per))) } : undefined;
  // What it gives for a point: the straight line through all of the way that it gave freely.
  const free = outward.filter((p) => p[0] >= (dead >= 16 ? dead : 0) && p[0] <= (held?.at ?? Infinity)), ms = free.reduce((m, p) => m + p[0], 0) / free.length, my = free.reduce((m, p) => m + p[1], 0) / free.length;
  const per = free.reduce((m, p) => m + (p[0] - ms) * (p[1] - my), 0) / Math.max(1e-6, free.reduce((m, p) => m + (p[0] - ms) ** 2, 0));
  if (!quick) out.follows = { what: sig.name, from: start, to: end, per, behind: lag * 1000, dead, ...(held ? { resists: held } : {}) };
  if (!lift) return out;

  // Let go: what it was then, and where it has come to rest since.
  const v = at(line, tz + lag), tail = line.filter((p) => p[0] > tz), now = rows[rows.length - 1]?.t ?? tz, z = tail.length ? tail[tail.length - 1][1] : v;
  const room = Math.max(3, Math.abs(v - start) * 0.06, best.reach * 0.03), dir = Math.sign(v - start) || Math.sign(per);
  const settled = tail.findLast((p) => Math.abs(p[1] - z) > Math.max(2, Math.abs(z - v) * 0.02)), d = z - v;
  const past = d === 0 || !tail.length ? 0 : Math.max(0, ...tail.map((p) => (p[1] - z) * Math.sign(d)));
  const verdict = Math.abs(d) <= room ? "stayed" : Math.abs(z - start) <= room ? "back" : Math.sign(d) === dir ? "on" : (z - start) * dir > 0 ? "part" : "other";
  out.after = { at: v, rest: z, start, ms: settled ? (settled[0] - tz) * 1000 : 0, past: past > room ? past : 0, still: !(tail.length && now - tail[tail.length - 1][0] < 0.08 && settled && now - settled[0] < 0.08), verdict };
  return out;
}

const n0 = (v: number) => v.toFixed(0);
/** The touch in words, one line for each thing worth knowing. */
export function scrubText(s: Scrub, head: string): string[] {
  const L = [`${head}: ${n0(s.along)}pt ${s.way}${s.back >= 10 ? `, then ${n0(s.back)}pt back,` : ""} in ${s.secs.toFixed(2)}s`], f = s.follows, a0 = s.after;
  if (f) {
    L.push(`  it followed: the ${f.what} went ${n0(f.from)} → ${n0(f.to)}pt, ${Math.abs(f.per).toFixed(2)}pt for each point of the fingers, ${n0(f.behind)}ms behind them${f.dead >= 16 ? `; the first ${n0(f.dead)}pt did nothing` : ""}`);
    if (f.resists) L.push(`  it resisted from ${n0(f.resists.at)}pt on: ${f.resists.per.toFixed(2)}pt for each point there`);
  } else if (a0) L.push("  gone too quickly to say how it followed");
  else L.push(s.changed ? `  nothing grew or moved along with them; what changed is inside ${n0(s.changed[0])},${n0(s.changed[1])} ${n0(s.changed[2] - s.changed[0])}×${n0(s.changed[3] - s.changed[1])} of the window (a list or a wheel that scrolls in its own frame reads like this)` : "  NOTHING on screen changed under them");
  if (s.ticks.length) L.push(`  it ticked ${s.ticks.length}×, with the fingers at ${s.ticks.slice(0, 14).map((t) => n0(t)).join(", ")}${s.ticks.length > 14 ? ", …" : ""}pt`);
  const g = s.gone, a = s.after;
  if (g) {
    const how = `let go ${g.v < 30 ? "at rest" : `at ${n0(g.v)}pt/s${g.coasts ? ", so it was thrown" : ""}`}`, more = s.late ? ` · ${s.late} more tick${s.late === 1 ? "" : "s"} after that` : "";
    const by = a ? `${n0(a.at)} → ${n0(a.rest)}pt in ${(a.ms / 1000).toFixed(2)}s${a.past ? `, ${n0(a.past)}pt past it first` : ""}` : "";
    L.push(`  ${how}${!a ? "" : ` → ${a.verdict === "stayed" ? `it stayed where it was let go (${n0(a.rest)}pt)` : a.verdict === "back" ? `it WENT BACK to where it began: ${by}` : a.verdict === "on" ? `it WENT ON by itself: ${by}` : a.verdict === "part" ? `it fell back part of the way: ${by} (it began at ${n0(a.start)})` : `it came to rest beyond where it began: ${by} (it began at ${n0(a.start)})`}${a.still ? "" : ", and it is still moving"}`}${more}`);
  }
  return L;
}
