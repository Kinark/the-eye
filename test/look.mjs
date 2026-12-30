// bun test/look.mjs — what the hand knows of an app before and after a press, on a real one: the helper's `look`,
// `find` and the difference of two looks (src/answer.ts), over test/fixtures/popup.swift. The fixture stays behind
// every window and is pressed through its stdin: the pointer is not moved, nothing is locked, nothing takes the focus.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { diffLook, diffText, isEmpty } from "../src/answer.ts";

const root = new URL("..", import.meta.url).pathname, exe = join(mkdtempSync(join(tmpdir(), "eye-popup-")), "Popup");
const b = spawnSync("swiftc", ["-Onone", `${root}test/fixtures/popup.swift`, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) { console.error(b.stderr); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${cond && got === undefined ? "" : ` — ${typeof got === "string" ? got : JSON.stringify(got)}`}`); };

const app = spawn(exe, [], { env: { ...process.env, QUIET: "1" }, stdio: ["pipe", "pipe", "ignore"] });
const actor = spawn(`${root}bin/eye-capture`, ["input"]);
const replies = createInterface({ input: actor.stdout })[Symbol.asyncIterator]();
const send = async (cmd) => { actor.stdin.write(`${JSON.stringify(cmd)}\n`); return JSON.parse((await replies.next()).value); };
const press = (name) => app.stdin.write(`press ${name}\n`);
try {
  await new Promise((r) => createInterface({ input: app.stdout }).on("line", (l) => l === "ready" && r()));
  await sleep(700);
  const look = () => send({ op: "look", pid: app.pid, bounds: [0, 0, 4000, 4000] });
  // The clock ticks by itself: it is not part of what is compared here.
  const calm = (l) => ({ ...l, rows: l.rows.filter((x) => !/^tick /.test(x.l ?? "")) });
  const a = calm(await look());
  const names = a.rows.map((x) => x.l);
  ok("a look has the window and its buttons", a.ok && ["Popup", "Open", "Dead", "Off", "Count"].every((n) => names.includes(n)), `${a.rows.length} rows in ${a.ms.toFixed(0)}ms`);
  ok("it knows which one is disabled", a.rows.find((x) => x.l === "Off")?.d === true && !a.rows.find((x) => x.l === "Open")?.d);
  ok("two looks at the same app are the same", isEmpty(diffLook(a, calm(await look()))));

  press("Dead"); await sleep(300);
  ok("a dead button changes nothing", isEmpty(diffLook(a, calm(await look()))));

  press("Count"); await sleep(300);
  const c = calm(await look()), dc = diffLook(a, c);
  ok("a counter is told as one text that changed", dc.changed.length === 1 && !dc.came.length && !dc.went.length, diffText(dc).join(" | "));

  press("Open"); await sleep(900);
  const o = calm(await look()), d = diffLook(c, o), t = diffText(d);
  ok("a popover came, and what is in it", d.came.some((x) => x.r === "Popover") && ["Save", "Cancel", "Name"].every((n) => d.came.some((x) => x.l === n)), t.join(" | "));
  press("Cancel"); await sleep(900);
  ok("and went", diffLook(o, calm(await look())).went.some((x) => x.r === "Popover"));

  press("Slow"); await sleep(2000);
  const s = diffLook(c, calm(await look()));
  ok("a sheet came", s.came[0]?.r === "Sheet" && s.came.some((x) => x.l === "Done"), diffText(s).join(" | "));
  press("Done"); await sleep(700);

  // Looking for a thing by name: no press, no pointer. Behind other windows it may be covered, which is also an answer.
  const room = a.rows[0].f, find = (q, ms, more = {}) => send({ op: "find", q, pid: app.pid, bounds: room, patience_ms: ms, ...more });
  const t0 = performance.now(), none = await find("Nowhere", 300);
  ok("a name that is not there is looked for as long as asked, then what is there is listed", !none.ok && /^there is no thing called "Nowhere"/.test(none.error) && performance.now() - t0 >= 300 && none.in_sight.some((x) => /Open/.test(x)), none.error);
  const f = await find("Open", 0);
  ok("a thing is found, or what covers it is named", f.ok ? /Button "Open"/.test(f.what) && f.exact : /is over it|not in sight/.test(f.error), f.ok ? f.what : f.error);
  setTimeout(() => press("Open"), 50);
  const w = await find("Save", 1500);
  ok("a popup still on its way is waited for", w.ok ? w.waited_ms > 100 : /Button "Save" is there but not in sight/.test(w.error), w.ok ? `${w.waited_ms.toFixed(0)}ms` : w.error);
} catch (e) { console.error(e); bad++; }
finally { app.kill("SIGKILL"); actor.stdin.end(); }
console.log(bad ? `\n${bad} FAILED` : "\nall good");
process.exit(bad ? 1 : 0);
