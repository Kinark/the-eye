// bun test/notice.mjs — the perception layer on synthetic recordings (no screen, no input). Each case writes a
// frames.csv the way eye-capture would and checks what a viewer is told they would have noticed.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze, loadRun } from "../src/analyze.ts";
import { formatSeen, notice } from "../src/notice.ts";

const HZ = 120, P = 1 / HZ;
let failed = 0;

/** frames: [{dt (refreshes since the previous new image), w, luma?, frac?}] → a run dir. */
function run(name, frames, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), `eye-notice-${name}-`));
  const L = ["t,status,interval_ms,diff,changed_frac,mean_luma,bbox_x0,bbox_y0,bbox_x1,bbox_y1,bbox_w,bbox_h,anch_w,anch_h,anch_cx"];
  let t = 0;
  // A capture always opens with one image of the region as it stands (extra.noImage: a recording that got none).
  if (!extra.noImage) L.push("0.00000,c,0.000,0.000,0.00000,100,0,0,0,0,0,0,0,0,0");
  for (let i = 0; i < 30; i++) { t += P; L.push(`${t.toFixed(5)},i,,,,,,,,,,,,,`); } // a still lead-in
  for (const f of frames) {
    t += (f.dt ?? 1) * P;
    L.push(`${t.toFixed(5)},c,${((f.dt ?? 1) * P * 1000).toFixed(3)},${f.diff ?? 1},${f.frac ?? 0.05},${f.luma ?? 100},0,0,${f.w},40,${f.w},40,0,0,0`);
    if (f.rest) for (let i = 0; i < f.rest; i++) { t += P; L.push(`${t.toFixed(5)},i,,,,,,,,,,,,,`); }
  }
  for (let i = 0; i < 40; i++) { t += P; L.push(`${t.toFixed(5)},i,,,,,,,,,,,,,`); }
  writeFileSync(join(dir, "frames.csv"), L.join("\n") + "\n");
  writeFileSync(join(dir, "frames.csv.meta.json"), JSON.stringify({ refresh_hz: HZ, t0_mach: 1000, t0_wall: 5000, ...(extra.meta ?? {}) }));
  for (const [f, body] of Object.entries(extra)) if (typeof body === "string") writeFileSync(join(dir, f), body);
  const { rows, meta } = loadRun(join(dir, "frames.csv"));
  return notice(rows, meta, analyze(rows, meta), { dir });
}
function check(name, s, grade, ...needles) {
  const out = formatSeen(s);
  const miss = needles.filter((n) => (n.startsWith("!") ? out.includes(n.slice(1)) : !out.includes(n)));
  const ok = s.grade === grade && !miss.length;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${s.grade}${ok ? "" : ` (wanted ${grade}; ${miss.map((m) => (m.startsWith("!") ? `unexpected "${m.slice(1)}"` : `missing "${m}"`)).join(", ")})`}`);
  console.log(out.split("\n").map((l) => `       ${l}`).join("\n"));
}
/** An ease-out opening 0→400pt over n frames. */
const ease = (n, to = 400) => Array.from({ length: n }, (_, i) => ({ w: +(to * (1 - Math.pow(1 - (i + 1) / n, 3))).toFixed(1) }));

check("smooth", run("smooth", ease(60)), "smooth", "LOOKED SMOOTH", "width 0pt→400pt", "!FROZE");

const frozen = ease(60); frozen[20].dt = 8;
check("freeze", run("freeze", frozen), "rough", "FROZE 66.7ms (8 refreshes", "!why:");

const hung = ease(60); hung[30].dt = 30;
check("hang + cause", run("hang", hung, { "stalls.json": JSON.stringify({ name: "Demo", pid: 1, from: 990, to: 1100, threshold_ms: 10.4, stacks: true,
  stalls: [{ t: 1000 + 30 * P + 30 * P + 0.004, ms: 240, n: 20, app: [["Model.reload()", 18]], leaf: [["usleep [libsystem_c.dylib]", 20]], stack: ["usleep [libsystem_c.dylib]", "Model.reload()", "ContentView.body.getter"] }] }) }),
  "broken", "HUNG 250ms", "why: main thread was blocked 240ms", "app: Model.reload() 90%");

check("freeze, main thread free", run("offmain", frozen, { "stalls.json": JSON.stringify({ name: "Demo", pid: 1, from: 990, to: 1100, threshold_ms: 10.4, stacks: true, stalls: [] }) }),
  "rough", "main thread was free the whole time");

check("steady 60 on 120", run("half", ease(40).map((f) => ({ ...f, dt: 2 }))), "minor", "steady 60 fps", "!FROZE", "!JUDDER");

// The same 60 fps three times: the system's readings say who lost the other half. (t0_wall is 5000; the motion starts at 0.25s.)
const half = ease(60).map((f, i) => ({ ...f, dt: i % 2 ? 1 : 3 })), every = (n, from, to, line) => Array.from({ length: Math.floor((to - from) * n) }, (_, i) => line(Math.round((5000 + from + i / n) * 1e9)));
const readings = (sent, shown) => ["X c1", ...every(sent, 0, 2, (t) => `C ${t} 2000000`), ...every(shown, 0, 2, (t) => `W ${t + 1e6} c1`), ...every(shown, 0, 2, (t) => `S ${t + 3e6} d1`), ...every(120, 0, 2, (t) => `S ${t} d2x`).slice(0, 5)].join("\n");
check("half the frames, lost after the app", run("after", half, { "under.txt": readings(120, 60) }), "minor", "WHERE THE FRAMES WENT: the app sent 12", "lost AFTER the app, in the window server", "That is where, not why", "it was filmed meanwhile, which takes frames too, and how many could not be read", "!not in the code", "!choppy", "!lost IN");
// The same, filmed until 2.58s and the window server read on for half a second: its frames (n a second, ms to render each), in
// ticks of 1/24 of a microsecond from a second after the epoch.
const long = Array.from({ length: 120 }, (_, i) => ({ w: 200 + i, dt: i % 2 ? 1 : 3 }));
const server = (...parts) => ["T 24000000", "W 1", ...parts.flatMap(([n, render, from, to]) => every(n, from, to, (t) => `F ${Math.round((t - 1e9) * 0.024)} 900000 ${render * 24000} 20000 0`))].join("\n");
const goingOn = ["X c1", ...every(120, 0, 3.1, (t) => `C ${t} 2000000`), ...every(60, 0, 3.1, (t) => `W ${t + 1e6} c1`), ...every(60, 0, 3.1, (t) => `S ${t + 3e6} d1`)].join("\n");
const readOn = (off) => ({ "under.txt": goingOn, "signs.txt": server([60, 6.7, 0, 2.6], [...off, 2.6, 3.1]), "self.json": JSON.stringify({ unfilmed: [5002.6, 5003.1] }) });
check("half the frames, and the filming took them", run("filmed", long, readOn([120, 4])), "minor", "6.7ms to draw each (a refresh is 8.3ms)", "FILMING IT IS PART OF THAT: 60 frames/s with it, 1", "FILMING COST FRAMES", "!could not be read");
check("half the frames, and the filming did not", run("notfilmed", long, readOn([60, 6.6])), "minor", "filming it took 0.1ms of each frame", "filming cost no frames that can be told", "!FILMING");
check("half the frames, never sent", run("inside", half, { "under.txt": readings(60, 60) }), "minor", "lost IN the app, before the window server", "!lost AFTER");
check("half the frames, nobody read the system", run("unread", half), "minor", "!WHERE THE FRAMES WENT", "!lost ");

// One sample is not 100%, and what the probe itself did is not the app's.
const jank = (over) => ({ "stalls.json": JSON.stringify({ name: "Demo", pid: 1, from: 990, to: 1100, threshold_ms: 10.4, stacks: true, stalls: [{ t: 1000.42, ms: 60, n: 1, app: [], leaf: [["mach_msg2_trap [libsystem_kernel.dylib]", 1]], stack: [], ...over }] }) });
check("a stall seen once", run("once", frozen, jank({ app: [["Model.reload()", 1]] })), "rough", "1 sample, too few to tell shares", "app: Model.reload() 1 of 1", "!100%");
check("a stall with none of the app's code", run("alone", frozen, jank({ n: 40, eye_ms: 5, sys: [["-[NSToolbarView layout] [AppKit]", 31]] })), "rough", "(5.0ms of it the-eye's own probe)", "no function of the app's own running: -[NSToolbarView layout] [AppKit] 78%");
check("an older run that blamed $main()", run("main", frozen, jank({ n: 40, app: [["static Demo.DemoApp.$main()", 40]] })), "rough", "!$main");

const judder = ease(60).map((f, i) => ({ ...f, dt: i % 3 === 0 ? 2 : 1 }));
check("judder", run("judder", judder), "rough", "JUDDER", "!FROZE");

const flash = ease(60); flash[25].luma = 160;
check("flash", run("flash", flash), "rough", "FLASH: the region went brighter for 1 frame");

const spring = [...ease(40, 430), ...Array.from({ length: 20 }, (_, i) => ({ w: +(430 - 30 * ((i + 1) / 20)).toFixed(1) }))];
check("spring overshoot", run("spring", spring), "smooth", "overshot by 30pt and settled");

check("pop", run("pop", [{ w: 300, frac: 0.4, rest: 60 }]), "smooth", "NO ANIMATION", "pop: 40% of the region changed");

const t0 = 5000 + 30 * P; // the motion starts on the first frame after the lead-in
check("answers a click", run("click", ease(60), { "actions.jsonl": JSON.stringify({ wall0: t0 - 0.03, wall1: t0, op: "click", ok: true }) + "\n" }),
  "smooth", "answered: 38.3ms click");
check("lags after a click", run("lag", ease(60), { "actions.jsonl": JSON.stringify({ wall0: t0 - 0.4, wall1: t0 - 0.39, op: "click", ok: true }) + "\n" }),
  "rough", "LAGGED first visible change 408ms after click");

// The capture hands over "new" images identical to the last one in the middle of a hang: still one freeze.
const hidden = ease(60);
hidden.splice(30, 0, { w: hidden[29].w, frac: 0, dt: 6 }, { w: hidden[29].w, frac: 0, dt: 7 });
hidden[32].dt = 5;
check("freeze hidden behind identical frames", run("hidden", hidden), "broken", "HUNG 150ms (18 refreshes");

// Two motions with 133ms of rest between them (measured on a real app: tiles land, a fade runs out, the next motion
// starts): not a freeze, though the silence is shorter than what splits motions by itself. The change per frame says so.
const out = [0.056, 0.045, 0.073, 0.07, 0.062, 0.075, 0.055, 0.049, 0.045, 0.037, 0.028, 0.02, 0.007], into = [0.1, 0.108, 0.112, 0.201, 0.189, 0.319, 0.457, 0.678, 0.712, 0.648, 0.665, 0.4, 0.2, 0.1];
const two = (a, b, dt = 16) => [...a.map((diff, i) => ({ diff, dt: 2, w: 200 + i })), ...b.map((diff, i) => ({ diff, dt: i ? 2 : dt, w: 260 + 20 * i }))];
check("a rest between two motions", run("rest", two(out, into)), "minor", "at rest 133ms at 0.47s, between motion 1 and motion 2", "motion 2:", "!HUNG", "!FROZE");
check("the same, a fade that ends a little higher", run("rest2", two([0.053, 0.065, 0.069, 0.067, 0.06, 0.054, 0.051, 0.048, 0.037, 0.03, 0.022, 0.012], into, 15)), "minor", "at rest 125ms", "!HUNG");
check("the same, and the second one started late", run("late", two(out, into), { "stalls.json": JSON.stringify({ name: "Demo", pid: 1, from: 990, to: 1100, threshold_ms: 10.4, stacks: true,
  stalls: [{ t: 1000.5, ms: 60, n: 9, app: [["Model.plan()", 9]], leaf: [], stack: [] }] }) }), "minor", "it may have started late: main thread was blocked 60.0ms", "!HUNG");
check("cut off at speed, then a leap to catch up: a freeze", run("cutoff", two(out.slice(0, 9), [0.6, 0.075, 0.07, 0.06, 0.05, 0.04, 0.03, 0.02, 0.01])), "broken", "HUNG 133ms", "!at rest");
check("a steady motion that stood still and went on: a freeze", run("steady", two(Array(16).fill(0.1), Array(16).fill(0.1))), "broken", "HUNG 133ms", "!at rest");
check("a flicker after the motion was over", run("flicker", [...[0.1, 0.2, 0.35, 0.34, 0.35, 0.61, 0.23, 0.22, 0.12, 0.11, 0.08, 0.049, 0.018, 0.004, 0.012].map((diff, i) => ({ diff, dt: 2, w: 200 + i })), { diff: 0.016, dt: 15, w: 215 }, { diff: 0.017, dt: 2, w: 215 }]), "minor", "!HUNG");
const beat = Array.from({ length: 28 }, (_, i) => ({ diff: [0.13, 0.54, 0.83, 0.98, 0.45][i % 5], dt: 8, w: 200 + (i % 5) }));
check("a loop of fifteen steps a second is one motion, not a row of rests", run("beat", beat), "minor", "the motion:", "!at rest", "!motion 2");
const loop = Array(30).fill(0.045); loop[24] = 2.057;
check("a small steady animation that stood still, a pop elsewhere just before: a freeze", run("loop", [...loop, 0.03, ...Array(16).fill(0.047)].map((diff, i) => ({ diff, dt: i === 30 ? 12 : 1, w: 200 }))), "broken", "HUNG 100ms", "!at rest");
check("slowing down but far from over, one image late on the way: a freeze", run("slowing", [...[0.6, 0.65, 0.73, 0.75, 0.63, 0.62, 0.6, 0.57, 0.54, 0.54, 0.35, 0.341, 0.166].map((diff, i) => ({ diff, dt: i === 11 ? 2 : 1, w: 200 + i })), ...[0.163, 0.177, 0.317, 0.485, 0.504, 0.58, 0.6, 0.59].map((diff, i) => ({ diff, dt: i ? 1 : 13, w: 220 + i }))]), "broken", "HUNG 108ms", "!at rest");
check("a tail that already came late: a freeze", run("latetail", [...two(out.slice(0, 10), []), { diff: 0.028, dt: 5, w: 210 }, { diff: 0.02, dt: 5, w: 211 }, { diff: 0.007, dt: 5, w: 212 }, ...into.map((diff, i) => ({ diff, dt: i ? 2 : 14, w: 260 + 20 * i }))]), "broken", "HUNG", "!at rest");

// A drag: the thing in the hand stands still because the hand does, or although the hand goes on. (t0_mach is 1000, the motion starts at 0.25s.)
// x(t) is where the hand is; the button is down from 0.1s to 3s.
const hand = (x) => ({ "cursor.csv": ["t_mach,x,y,buttons,ax_pid,ax_role,ax_label", ...Array.from({ length: 200 }, (_, i) => i * 0.018).map((t) => `${(1000 + t).toFixed(5)},${x(t).toFixed(1)},50.0,${t > 0.1 && t < 3 ? 1 : 0},0,,`)].join("\n") + "\n" });
const drag = [...Array(40).fill(0.5), ...Array(40).fill(0.5)].map((diff, i) => ({ diff, w: 200 + 3 * i, dt: i === 40 ? 36 : 1 })); // stands still from 0.575s to 0.875s
const pause = (a, b) => hand((t) => 300 * (t < a ? t : t < b ? a : t - (b - a)));
check("a drag that stood because the hand did", run("handrest", drag, pause(0.55, 0.85)), "smooth", "at rest 300ms at 0.58s: the hand stood still with the button down", "!stopped dead", "!HUNG");
check("the same, and the app was late to go on", run("handlate", drag, { ...pause(0.55, 0.8), "stalls.json": JSON.stringify({ name: "Demo", pid: 1, from: 990, to: 1100, threshold_ms: 10.4, stacks: true,
  stalls: [{ t: 1000.8, ms: 70, n: 9, app: [["Model.plan()", 9]], leaf: [], stack: [] }] }) }), "smooth", "it may have gone on late: main thread was blocked 70.0ms");
check("a drag that stood while the hand went on", run("handon", drag, hand((t) => 300 * t)), "broken", "stopped dead", "while the hand went on 92pt with the button down: what it holds did not follow", "!torn in two", "!at rest");
check("a hand at rest under a thing that moves by itself: still a freeze", run("handstill", drag, hand(() => 300)), "broken", "stopped dead", "torn in two", "!at rest", "!the hand");
check("the hand paused long before the freeze", run("handearly", drag, pause(0.3, 0.45)), "broken", "stopped dead", "!at rest");
check("a hand that creeps is not said to go on", run("handcreep", drag, hand((t) => 20 * t)), "broken", "torn in two", "!the hand");
const short = drag.map((f, i) => (i === 40 ? { ...f, dt: 8 } : f));
check("a stop too short to tell a pause from a freeze", run("handshort", short, pause(0.55, 0.61)), "rough", "FROZE 66.7ms", "!at rest");
const caughtUp = ease(60); caughtUp[30].dt = 30;
check("a freeze inside a drag", run("handin", caughtUp, hand((t) => 300 * t)), "broken", "HUNG 250ms", "while the hand went on 7");

check("nothing", run("still", []), "still", "NOTHING MOVED", "!pixel answered");

// Was the eye open? Steps on the recording's clock: wall = 5000 + t.
const steps = (...at) => at.map((t) => JSON.stringify({ wall0: 5000 + t, wall1: 5000 + t + 0.05, op: "click", x: 10, y: 10, ok: true })).join("\n") + "\n";
check("pressed, and nothing answered", run("deaf", [], { "actions.jsonl": steps(0.1, 0.3) }), "still", "NOTHING MOVED", "2 press / scroll steps were sent and not one pixel answered");
check("no image at all is not a still screen", run("noimage", [], { noImage: true, "actions.jsonl": steps(0.1) }), "blind", "SAW NOTHING", "!NOTHING MOVED");
check("the stream dropped and was reopened", run("blink", ease(40), { meta: { stream_error: "connection interrupted", blind: [{ from: 0.3, to: 0.5, why: "connection interrupted" }] }, "actions.jsonl": steps(0.1, 0.4) }),
  "blind", "NOT SEEN IN FULL", "THE EYE WAS SHUT for 200ms from 0.30s", "1 step ran in it unseen (click)", "!HUNG", "!FROZE");
check("the stream died for good, the steps went on (old recordings)", run("dead", ease(40), { meta: { stream_error: "connection interrupted" }, "actions.jsonl": steps(0.1, 3, 5, 9) }),
  "blind", "NOT SEEN IN FULL", "3 steps ran unseen", "THE EYE WAS SHUT for 8.");
check("a quiet stretch on a healthy stream is not blindness", run("quiet", [...ease(20), { dt: 240, w: 400, frac: 0.0001 }], { "actions.jsonl": steps(0.24) }), "smooth", "!EYE WAS SHUT", "!NOT SEEN");

console.log(failed ? `\n${failed} FAILED` : "\nall perception cases pass");
process.exit(failed ? 1 : 0);
