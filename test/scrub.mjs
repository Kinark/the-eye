// bun test/scrub.mjs — what a touch came to (src/scrub.ts), on made-up fingers and made-up frames whose answer is known:
// a thing that follows, a fixed time behind; one that gives way at its end; let go it goes on, back, or stays; content
// that scrolls inside its own frame; a screen that does nothing. No screen, no input.
import { scrub, scrubText } from "../src/scrub.ts";

let failed = 0, n = 0;
const want = (what, ok, got) => { n++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `  (got ${typeof got === "string" ? got : JSON.stringify(got)})`}`); if (!ok) failed++; };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const HZ = 120, ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * u * (10 - 15 * u + 6 * u * u));
/** `reach` points down in `secs`, landing at 1s. */
const stroke = (reach, secs, k = 2, hold = 0) => { const p = []; for (let i = 0; i <= (secs + hold) * HZ; i++) { const s = reach * ease(i / HZ / secs); p.push(k === 2 ? [1 + i / HZ, 0, s] : [1 + i / HZ, s, 0]); } return p; };
/** Frames of a thing hanging from the top whose height is `h(t)`; a frame is only delivered when it changed. */
const hang = (h, until, noise = 0) => { const r = []; let was = null; for (let i = 0; i < until * HZ; i++) { const t = i / HZ, v = Math.round(h(t) * 2) / 2 + (noise && i % 2 ? noise : 0); r.push({ t, s: v === was ? "i" : "c", ah: v, aw: 200, x0: 0, y0: 0, x1: 200, y1: v, mx0: 0, my0: v - 4, mx1: 200, my1: v, w: 200, h: v }); was = v; } return r; };
const at = (path, t) => { if (t <= path[0][0]) return 0; const p = path.findLast((q) => q[0] <= t); return p[2] || p[1]; };

{ // follows 0.7pt a point, 40ms behind, held, then goes on to 240 by itself
  const p = stroke(180, 0.6, 2, 0.3), tz = p[p.length - 1][0], held = 36 + 0.7 * 180;
  const rows = hang((t) => (t <= tz ? 36 + 0.7 * at(p, t - 0.04) : held + (240 - held) * ease((t - tz) / 0.4)), 4);
  const s = scrub(p, rows, [1.25, 1.31, 1.6, tz + 0.1], { t: tz, v: 0, coasts: false });
  want("the height is what follows", s.follows?.what.startsWith("height"), s.follows);
  want("0.70pt a point", near(s.follows.per, 0.7, 0.03), s.follows.per);
  want("40ms behind, to a frame", near(s.follows.behind, 40, 9), s.follows.behind);
  want("it did not resist", !s.follows.resists, s.follows);
  want("it went on by itself, to 240 in 0.4s", s.after.verdict === "on" && near(s.after.rest, 240, 1) && near(s.after.ms, 330, 70), s.after);
  want("ticks are placed on the way, those after it apart", s.ticks.length === 3 && s.ticks[2] > s.ticks[0] && s.late === 1, s);
  want("in words", /TOUCH: 180pt down in 0\.(89|90)s/.test(scrubText(s, "TOUCH")[0]) && /WENT ON by itself: 16[123] → 240pt/.test(scrubText(s, "TOUCH").join(" ")), scrubText(s, "TOUCH").join(" | "));
}
{ // a double thud is one tick, two rows passed at speed are two
  const p = stroke(200, 0.4), s = scrub(p, [], [1.02, 1.05, 1.2, 1.24]);
  want("a double thud is one tick, two rows at speed are two", s.ticks.length === 3, s.ticks);
}
{ // gives way from 100pt on, then springs back past its rest to where it began
  const p = stroke(300, 0.9), tz = p[p.length - 1][0], give = (s) => 40 + (s < 100 ? s : 100 + 30 * (1 - Math.exp(-(s - 100) / 40))), end = give(300);
  const rows = hang((t) => (t <= tz ? give(at(p, t - 0.016)) : 40 + (end - 40) * Math.exp(-(t - tz) / 0.07) * Math.cos((t - tz) * 14)), 4);
  const s = scrub(p, rows, [], { t: tz, v: 12, coasts: false });
  want("it resists from about 100pt on", near(s.follows?.resists?.at ?? 0, 110, 40) && s.follows.resists.per < 0.45, s.follows);
  want("and it went back", s.after.verdict === "back" && near(s.after.rest, 40, 2), s.after);
}
{ // a pull that did nothing for 30pt, and a thing that stays where it was left
  const p = stroke(160, 0.7), tz = p[p.length - 1][0], rows = hang((t) => 60 + Math.max(0, at(p, t - 0.02) - 30), 4);
  const s = scrub(p, rows, [], { t: tz, v: 0, coasts: false });
  want("the first 30pt did nothing", near(s.follows.dead, 32, 6), s.follows.dead);
  want("it stayed", s.after.verdict === "stayed" && near(s.after.rest, 190, 2), s.after);
}
{ // part of the way back; and up is a way too
  const p = stroke(-200, 0.6), tz = p[p.length - 1][0], rows = hang((t) => 400 + (t <= tz ? at(p, t - 0.03) : -200 + 90 * ease((t - tz) / 0.3)), 4);
  const s = scrub(p, rows, [], { t: tz, v: 0, coasts: false });
  want("upwards", s.way === "up" && s.along === 200, s);
  want("it fell back part of the way", s.after.verdict === "part" && near(s.after.rest, 290, 2), s.after);
}
{ // a wheel: the numbers move, the frame does not
  const p = stroke(120, 0.5), flat = (ch) => Array.from({ length: 300 }, (_, i) => { const t = i / HZ, on = ch && t > 1.02 && t < 1.5; return { t, s: on || i === 0 ? "c" : "i", ah: 0, aw: 0, x0: 0, y0: 0, x1: on ? 90 : 0, y1: on ? 150 : 0, mx0: 10, my0: 20, mx1: on ? 80 : 0, my1: on ? 140 : 0, w: 0, h: 0 }; });
  const s = scrub(p, flat(true)), z = scrub(p, flat(false));
  want("content that scrolls in its frame is not taken for a thing that follows", !s.follows && s.changed?.join() === "10,20,80,140" && !s.after, s);
  want("nothing at all is said to be nothing", !z.follows && !z.changed && /NOTHING on screen changed/.test(scrubText(z, "TOUCH").join(" ")), z);
}
want("a touch that went nowhere is not one", scrub([[1, 0, 0], [1.1, 1, 0], [1.2, 0, 1]], []) === null);
console.log(`\n${n - failed}/${n} ok`);
process.exit(failed ? 1 : 0);
