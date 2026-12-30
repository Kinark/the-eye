// bun test/reflex.mjs — what the hand does by itself between "move" and "click", on a real app (fixtures/popup.swift) with
// the real helper and its ghost hand (`input --ghost`): events go straight into the fixture, which stays behind every
// window. The user's pointer is not moved, nothing is locked, nothing takes the focus. About 25s.
//   a window nobody asked for stops it in mid-flight; one the plan names does not; a button that trades places with
//   another as the hand arrives is told as a person's misclick, with what was there and what came; a slider is brought to
//   a value and one that is stuck is said to be; a list is scrolled until a thing is in sight.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "eye-reflex-")), exe = join(dir, "Popup"), pipe = join(dir, "ghost");
const b = spawnSync("swiftc", ["-Onone", `${root}test/fixtures/popup.swift`, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) { console.error(b.stderr); process.exit(2); }
spawnSync("mkfifo", [pipe]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${got === undefined ? "" : ` — ${typeof got === "string" ? got : JSON.stringify(got)}`}`); };

const app = spawn(exe, [], { env: { ...process.env, QUIET: "1", GHOST: pipe }, stdio: ["pipe", "pipe", "inherit"] }), ran = [];
const ready = new Promise((r) => createInterface({ input: app.stdout }).on("line", (l) => (l === "ready" ? r() : ran.push(l))));
const actor = spawn(`${root}bin/eye-capture`, ["input", "--ghost", pipe], { stdio: ["pipe", "pipe", "inherit"] });
const replies = createInterface({ input: actor.stdout })[Symbol.asyncIterator]();
const send = async (cmd) => { actor.stdin.write(`${JSON.stringify(cmd)}\n`); return JSON.parse((await replies.next()).value); };
const tell = (s) => app.stdin.write(`${s}\n`);
const did = () => ran.splice(0).filter((x) => !/^volume/.test(x)).join();
try {
  await ready; await sleep(900);
  const loc = await send({ op: "raise", locate: true, pid: app.pid }), F = loc.frame;
  let known = (await send({ op: "look", pid: app.pid, bounds: F })).wins;
  const wing = async (moves, more = {}) => {
    const r = await send({ op: "wing", moves, pid: app.pid, require_pid: app.pid, bounds: F, known, speed: 700, max_ms: 15000, ...more });
    if (process.env.SHOW) console.log(JSON.stringify({ stopped: r.stopped, surprise: r.surprise, late: r.late, marks: r.marks, met: r.met, showed: r.showed, ms: r.ms }));
    known = [...known, ...(r.met ?? [])];
    return r;
  };
  const thing = (q, more = {}) => ({ k: "thing", q, ...more }), tap = { k: "tap", count: 1 };
  const at = async (q) => (await send({ op: "find", q, pid: app.pid, bounds: F, patience_ms: 500 })).frame;
  const home = async () => { await wing([{ k: "to", x: F[0] + 30, y: F[1] + F[3] - 12 }]); did(); };

  // The ghost hand works at all: a press by name runs the button's action.
  let r = await wing([thing("Count"), tap]);
  await sleep(200);
  ok("a press by name reaches the app", did() === "ran Count" && !r.stopped, r.stopped ?? `${r.ms.toFixed(0)}ms`);

  // A window nobody asked for, while the hand is on its way: it brakes.
  await home();
  tell("alert 150");
  r = await wing([{ k: "speed", v: 300 }, thing("Count"), tap]);
  await sleep(200);
  ok("an alert in mid-flight stops the hand, and nothing is pressed", !!r.surprise && did() === "", r.surprise ? `${r.surprise.what} ${r.surprise.says}` : r.stopped ?? "it went on");
  ok("it says what it is and what can be pressed in it", /disk is full/.test(r.surprise?.says ?? "") && /OK/.test(r.surprise?.says ?? "") && r.surprise?.asks === true);
  r = await wing([thing("Count"), tap]);
  ok("it is still in the way on the next try, unless named", !!r.surprise);
  tell("press OK"); await sleep(700); did();

  // The answer to a press is not what the plan expected: the button it goes on to is not reached for in vain.
  known = (await send({ op: "look", pid: app.pid, bounds: F })).wins;
  await wing([thing("Broken"), tap]);
  let t0 = performance.now();
  r = await wing([thing("Save"), tap]);
  ok("an alert instead of the popup with Save ends the wait for Save", !!r.surprise && performance.now() - t0 < 1300, `${(performance.now() - t0).toFixed(0)}ms, ${r.surprise?.what ?? r.stopped}`);
  tell("press OK"); await sleep(700); did();

  // The same press, and a plan that names what comes: it goes on.
  known = (await send({ op: "look", pid: app.pid, bounds: F })).wins;
  await wing([thing("Open"), tap]);
  r = await wing([thing("Save"), tap]);
  await sleep(500);
  ok("a popover the plan names something in is no surprise", !r.surprise && !r.stopped && did() === "ran Open,ran Save" && r.met.length === 1, r.surprise?.what ?? r.stopped);

  // A place after the same press: the plan did not say it expected anything.
  await wing([thing("Open"), tap]); await sleep(500);
  r = await wing([{ k: "to", x: F[0] + 565, y: F[1] + 75 }, tap]);
  ok("a place, with a popover that was not named: it stops before it moves", !!r.surprise && r.done === 0 && did() === "ran Open", r.surprise?.what);
  tell("press Cancel"); await sleep(600); did();
  known = (await send({ op: "look", pid: app.pid, bounds: F })).wins;

  // Keep trades places with Delete when the pointer is 45pt from it.
  await home();
  const was = await at("Keep");
  tell("arm"); await sleep(60);
  r = await wing([thing("Keep"), tap]);
  await sleep(250);
  const l = r.late?.[0];
  ok("the hand follows Keep to its new place and presses that", /^swapped,ran Keep$/.test(did()), r.stopped);
  ok("and tells what a person would have pressed", !!l && l.how === "moved" && /Keep/.test(l.was) && /Delete/.test(l.came) && l.pressed === true, l && `${l.was} ${l.was_frame} for ${l.was_ms.toFixed(0)}ms, then ${l.came}; ${l.land_ms.toFixed(0)}ms before landing, ${l.away.toFixed(0)}pt away at ${l.speed.toFixed(0)}pt/s; Keep is at ${l.now_at}`);
  ok("what was there is where it was, and it was late", !!l && Math.abs(l.was_frame[0] - was[0]) < 2 && l.land_ms <= 206);
  // A place instead of a name, over the same trade: what was seen there is not what is there now.
  await home();
  const k2 = await at("Keep");
  tell("arm"); await sleep(60);
  r = await wing([{ k: "to", x: k2[0] + 45, y: k2[1] + 16 }, tap]);
  await sleep(200);
  ok("a place whose thing was swapped on the way is not pressed", did() === "swapped" && /Delete.* now, not .*Keep/.test(r.stopped ?? ""), r.stopped);

  // A slider, brought to a value.
  await home();
  const pull = (q, goal, deg = 0) => wing([thing(q), { k: "down" }, { k: "dir", deg, goal }, { k: "up" }]);
  const says = async (q) => Number((await send({ op: "look", pid: app.pid, bounds: F })).rows.find((x) => x.r === "Slider" && x.l === q)?.v);
  t0 = performance.now();
  r = await pull("Volume", { q: "Volume", op: "=", val: "80" });
  ok("a slider is brought to 80", !r.stopped && Math.abs((await says("Volume")) - 80) <= 0.5, `${await says("Volume")} in ${(performance.now() - t0).toFixed(0)}ms · ${r.marks.find((m) => m.k === "goal")?.what ?? r.stopped}`);
  r = await pull("Volume", { q: "Volume", op: "=", val: "25" }, 0);
  ok("and back to 25, though the plan said the other way", !r.stopped && Math.abs((await says("Volume")) - 25) <= 0.5, `${await says("Volume")} · ${r.marks.find((m) => m.k === "goal")?.what ?? r.stopped}`);
  r = await pull("Volume", { q: "Volume", op: ">=", val: "70" }, 0);
  ok("until it is at least 70", !r.stopped && (await says("Volume")) >= 70, String(await says("Volume")));
  r = await pull("Stuck", { q: "Stuck", op: "=", val: "80" });
  ok("a slider that does not follow is said not to, with the button still held", /does not follow: it still says 10/.test(r.stopped ?? "") && r.held.includes("left"), r.stopped);
  await wing([{ k: "up" }]);

  // A list, scrolled until a thing is in sight.
  const list = { k: "to", x: F[0] + 90, y: F[1] + 260 }, scroll = (dy, q) => ({ k: "scroll", dx: 0, dy, goal: { q } });
  t0 = performance.now();
  r = await wing([list, scroll(-1, "Export")]);
  ok("a list is scrolled until Export is in sight", !r.stopped && /came into sight after \d+px/.test(r.marks.find((m) => m.k === "goal")?.what ?? ""), `${(performance.now() - t0).toFixed(0)}ms · ${r.marks.find((m) => m.k === "goal")?.what ?? r.stopped}`);
  did(); r = await wing([thing("Export"), tap]); await sleep(150);
  ok("and it can be pressed there", did() === "ran Export", r.stopped);
  r = await wing([list, scroll(1, "Row 58")]);
  ok("the wrong way is said to be", /the other way/.test(r.stopped ?? ""), r.stopped);
  r = await wing([list, scroll(-1, "Nowhere")]);
  ok("a thing that is not in the list: it ends with the list", /at its end|nothing moves|did not come/.test(r.stopped ?? ""), `${r.stopped} (${r.ms.toFixed(0)}ms)`);
} catch (e) { console.error(e); bad++; }
finally { app.kill("SIGKILL"); actor.kill("SIGKILL"); }
console.log(bad ? `\n${bad} FAILED` : "\nall good");
process.exit(bad ? 1 : 0);
