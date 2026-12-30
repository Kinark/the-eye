// bun test/drive.mjs — the hand at the wheel, through the real server, over a made-up window (test/fixtures/stand-in.ts
// in place of the helper): it does not act again until a press was answered, waits for what a press is bringing,
// presses by name in steps too, and every reply leads with what each press did and what is new. No screen, no input,
// no lock. The same on a real screen: test/answer-e2e.mjs.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname, helper = `${root}test/fixtures/stand-in.ts`;
chmodSync(helper, 0o755);
let bad = 0;
const lines = [];
/** One session of its own: a server, a window, the calls in turn. */
async function session(title, calls, check) {
  const dir = mkdtempSync(join(tmpdir(), "eye-drive-")), app = spawn("sleep", ["120"]), out = [`\n## ${title}`];
  const ok = (what, cond) => { if (!cond) bad++; out.push(`${cond ? "ok  " : "FAIL"} ${what}`); return cond; };
  const client = new Client({ name: "drive", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [`${root}src/index.ts`], stderr: "ignore",
    env: { ...process.env, THE_EYE_COURSES: "1", THE_EYE_HELPER: helper, STAND_IN_DIR: dir, THE_EYE_DIR: join(dir, "runs"), THE_EYE_LEASE_DIR: join(dir, "lease"), THE_EYE_ROOT: "0" } }));
  try {
    const T = [];
    for (const [i, c] of calls.entries()) {
      const t0 = performance.now();
      const r = await client.callTool({ name: "eye_drive", arguments: { ...(i ? {} : { app: app.pid, probe: false, root: false, duplicates: "allow" }), ...c } }, undefined, { timeout: 60_000 });
      T.push({ t: r.content.map((x) => x.text ?? "").join("\n"), ms: performance.now() - t0, err: !!r.isError });
    }
    let ran = []; try { ran = readFileSync(join(dir, "pressed.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).l); } catch { /* nothing was pressed */ }
    const before = bad;
    check(ok, T, ran);
    if (bad > before || process.env.SHOW) out.push(...T.map((x, i) => `--- call ${i + 1} (${x.ms.toFixed(0)}ms)\n${x.t}`), `--- pressed: ${ran.join(", ")}`);
  } catch (e) { bad++; out.push(`FAIL ${e.stack}`); }
  finally { await client.close().catch(() => {}); app.kill("SIGKILL"); }
  lines.push(out.join("\n"));
}

// Each is on its own server, window and lease: they do not see each other.
await Promise.all([
  session("a dead button ends the course", [{ wing: '"Dead" tap 400,400 tap "Count" tap' }, { wing: '"Count" tap', end: true }], (ok, [a, b], ran) => {
    ok("nothing was pressed after it", ran.join() === "Dead,Count");
    ok("the reply says it got no answer, and why", /● tap Button "Dead" .* → ✗ NO ANSWER: it lit up under the finger/.test(a.t));
    ok("…where the hand stayed, and what was not done", /STOPPED THERE[^\n]*Button "Dead"/.test(a.t) && /NOT DONE: 400,400 tap "Count" tap/.test(a.t));
    ok("…before anything else about the flight", a.t.indexOf("NO ANSWER") < a.t.indexOf("flown:"));
    ok("the next call drives on", /● tap Button "Count" .* → answered/.test(b.t) && /~ StaticText "Count: 1" was "Count: 0"/.test(b.t));
  }),
  session("a popup is waited for, and told", [{ wing: '"Open" tap "Save" tap' }, { wing: '"Slow" tap "Done"', end: true }], (ok, [a, b], ran) => {
    ok("Open, then Save in the popup it brought", ran.join() === "Open,Save,Slow");
    ok("both were answered", (a.t.match(/→ answered/g) ?? []).length === 2);
    ok("a sheet 1.3s away is waited for", /● tap Button "Slow" .* → answered in 1[3-9]\d\dms: (sheet-opened|the screen changed at \[390,240)/.test(b.t) && !/STOPPED/.test(b.t));
    ok("what came is listed, the sheet first", /\+ Sheet [^\n]*\n +\+ Button "Done"/.test(b.t));
  }),
  session("look between the move and the click", [{ wing: '"Open"' }, { wing: "tap" }, { wing: '"Off" tap', end: true }], (ok, [a, b, c], ran) => {
    ok("a hand that only went there says what it is on, and that nothing changed", /now: at rest at [^\n]* on Button "Open"/.test(a.t) && /the same windows and the same controls|~ StaticText "tick/.test(a.t));
    ok("then the press, and the popup it brought", /● tap Button "Open" .* → answered in 2[5-9]\dms|→ answered in 3\d\dms/.test(b.t) && /\+ Popover/.test(b.t) && /\+ TextField "Name"/.test(b.t) && /\+ Button "Save"/.test(b.t));
    ok("a disabled button is not pressed", /Button "Off" is disabled: not pressed/.test(c.t) && ran.join() === "Open");
  }),
  session("steps: the same rule, and things by name", [{ steps: [{ op: "click", on: "Count" }, { op: "click", on: "Dead" }, { op: "click", on: "Open" }] },
    { steps: [{ op: "click", on: "Open" }, { op: "expect", on: "Save" }, { op: "click", on: "Cancel" }, { op: "gone", on: "Save" }], end: true }], (ok, [a, b], ran) => {
    ok("the step after the dead press was not sent", ran.join() === "Count,Dead,Open,Cancel" && /#2 click: NOT SENT\. The press on Button "Dead" got no answer/.test(a.t));
    ok("a click by name", /#0 click · Button "Count"/.test(a.t));
    ok("expect and gone", /#1 expect · Button "Save" is there/.test(b.t) && /#3 gone · Save is gone/.test(b.t) && /all 4 steps done/.test(b.t));
  }),
  session("a popup nobody named ends the plan", [{ wing: '"Open" tap rest 500 "Count" tap' }, { steps: [{ op: "click", x: 765, y: 176 }] }, { wing: '"Cancel" tap', end: true }], (ok, [a, b, c], ran) => {
    ok("the next press is not made, though its button is there", ran.join() === "Open,Count,Cancel" && /STOPPED: Popover [^\n]* came up \d+ms after the press on Button "Open": \[Cancel \| Save\]\. The plan does not name it/.test(a.t) && /NOT DONE: "Count" tap/.test(a.t));
    ok("what is in it is listed, to choose from", /\+ Button "Cancel"/.test(a.t));
    ok("the reply told of it: from then on it is known", !/NOT SENT/.test(b.t) && ran.includes("Count"));
    ok("the session's last words name it", /FOUND WHILE DRIVING \(report these\):\n +Popover/.test(c.t));
  }),
  session("steps stop for it too", [{ steps: [{ op: "click", on: "Open" }, { op: "wait", ms: 500 }, { op: "click", x: 765, y: 176 }], end: true }], (ok, [a], ran) => {
    ok("a click on a place is not sent", ran.join() === "Open" && /#2 click: NOT SENT\. Popover [^\n]* came up/.test(a.t));
  }),
  session("a session that does not look at the app", [{ ax: false, steps: [{ op: "click", x: 765, y: 176 }] }, { ax: false, wing: '265,176 tap', end: true }], (ok, [a, b], ran) => {
    ok("the app's own window is no surprise to it", ran.join() === "Count,Open" && !/came up/.test(a.t + b.t));
  }),
  session("tap anyway, and the clock is not an answer", [{ wing: '"Copy" tap anyway "Count" tap' }, { wing: 'rest 900 "Dead" tap "Count" tap', end: true }], (ok, [a, b], ran) => {
    ok("anyway goes on without an answer", ran.join().startsWith("Copy,Count") && /Copy" .*\(anyway\)/.test(a.t) && !/STOPPED/.test(a.t));
    ok("the clock ticks on and the dead press is still dead", ran.join() === "Copy,Count,Dead" && /● tap Button "Dead" .* → (✗ NO ANSWER|cannot tell)/.test(b.t));
  }),
  session("a name that is not there", [{ wing: '"Nowhere" tap "Count" tap', end: true }], (ok, [a], ran) => {
    ok("nothing is pressed, and what is there is listed", !ran.length && /STOPPED: There is no thing called "Nowhere" in sight/.test(a.t) && /in sight instead: .*Button "Open"/.test(a.t) && /NOT DONE: "Nowhere" tap "Count" tap/.test(a.t));
  }),
]);
console.log(lines.join("\n"));
console.log(bad ? `\n${bad} FAILED` : "\nall good");
process.exit(bad ? 1 : 0);
