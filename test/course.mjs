// bun test/course.mjs — the one rule about a call's words (src/course.ts, pastSight in src/wing.ts): no move is planned
// past what has been seen. What it hands back and what it lets through, every example the manual and the README teach,
// then the server itself: it refuses before a session opens and before the queue, whichever client asks. No screen, no input.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { course } from "../src/course.ts";

let failed = 0, n = 0;
const want = (what, ok, got) => { n++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `  (got ${JSON.stringify(got)?.slice(0, 160)})`}`); if (!ok) failed++; };
const COURSE = /this is a course, not driving/;
const no = (what, call) => { const r = course(call); want(`turned away: ${what}`, !!r && COURSE.test(r), r); };
const yes = (what, call) => { const r = course(call); want(`let through: ${what}`, r === null, r); };

// Courses: a call that plans past what its writer can have seen. The names are looked for as things are when the hand
// gets there, a place on the screen is not.
const fly = (wing, more = {}) => ({ wing, ...more });
const go = (...steps) => ({ steps });
no("a place after a press", fly('"Open" tap 400,300 tap'));
no("a place after a press, with only time in between", fly('"Open" tap rest 800 settle 400,300'));
no("stillness is not a look", fly('"Open" tap until:"!moving" 400,300 tap'));
no("a way to go after a press", fly('"Open" tap S 120 tap'));
no("a scroll in what a press brought", fly('"Open" tap scroll down 300'));
no("fingers in what a press brought", fly('"Timer" tap fingers down 60 lift'));
no("a press on a place after a scroll", fly('400,300 scroll down 600 tap'));
no("a place after a drag", fly('"Volume" down E 80 up 400,300 tap'));
no("a fourth press", fly('"7" tap "Add" tap "3" tap "Equals" tap'));
no("steps: a place after a click", go({ op: "click", x: 10, y: 10 }, { op: "wait", ms: 500 }, { op: "click", x: 40, y: 90 }));
no("a wing that presses, then steps at a place", fly('"Open" tap', { steps: [{ op: "wait", ms: 400 }, { op: "move", x: 5, y: 5 }] }));
no("a place on a page that was not seen", fly('goto:"localhost:3000/b" 400,300 tap'));
yes("one press", fly('"Open" tap'));
yes("a short plan, by name", fly('"7" tap "Add" tap "3" tap'));
yes("a place in sight", fly("400,300 tap"));
yes("a place, once what was expected came", fly('"Open" tap expect:"Save" 400,300 tap'));
yes("a place, once a state holds", go({ op: "click", x: 756, y: 14 }, { op: "wait_until", expr: "a && a.h > 200" }, { op: "move", x: 756, y: 620 }));
yes("a drag with a goal", fly('"Volume" down E to:"Volume = 50" up'));
yes("a scroll to a thing, then that thing", fly('400,300 scroll down to:"Export" "Export" tap'));
no("a scroll to a thing in what a press brought", fly('"Open" tap scroll down to:"Export"'));
yes("a drag, steered", fly('"Volume" down E 80 rest 200 W 30 up'));
yes("a press with nothing to show, then a place", fly('"Copy" tap anyway 400,300 tap'));
yes("typing into the field just pressed", fly('el:"Email" tap type:"ada@x.io" el:"Password" tap type:"x" key:"Enter"'));
yes("waiting for what a press does", fly('"Go" tap settle', { steps: [{ op: "wait", ms: 1200 }], end: true }));
yes("two fingers, stirred", fly("756,14 rest 500 fingers 6,22 -10,24 fingers orbit 22 2 fingers calm lift"));
yes("no hand at all", { guide: "wing" });
yes("a wing that cannot be read is the tool's to refuse", fly('"Open" tap wiggle'));
{
  const r = course(fly('"Open" tap settle 400,300 tap')) ?? "";
  want("the refusal hands over the part that may be sent", r.includes(`wing:'"Open" tap settle'.`) && /nothing was sent/.test(r), r);
}

// What the manual, the README and the tool descriptions teach must pass it themselves.
{
  const at = (f) => new URL(`../${f}`, import.meta.url), docs = ["README.md", "src/index.ts", ...readdirSync(at("skills/the-eye")).map((f) => `skills/the-eye/${f}`)];
  let shown = 0;
  for (const f of docs) for (const [i, l] of readFileSync(at(f), "utf8").split("\n").entries()) {
    // One example per eye_drive call on the line: its wing and its steps belong together.
    for (const part of l.split(/(?=eye_drive\s*\{)|(?=\bwing: ?')/)) {
      const wing = /\bwing: ?'([^']+)'/.exec(part)?.[1], raw = /\bsteps: ?(\[\{.*?\}\])/.exec(part)?.[1];
      if ((!wing || wing === "…") && !raw) continue;
      let steps; try { steps = raw && new Function(`return ${raw}`)(); } catch { want(`${f}:${i + 1} steps can be read`, false, raw); continue; }
      shown++;
      const r = course(fly(wing, { steps }));
      if (r) want(`${f}:${i + 1} teaches a course`, false, r);
    }
  }
  want(`none of the ${shown} examples in the docs is a course`, shown >= 15, shown);
}

// The server is who refuses.
const ask = async (env, args) => {
  const c = new Client({ name: "course", version: "1" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [new URL("../src/index.ts", import.meta.url).pathname], env: { ...process.env, THE_EYE_COURSES: "", THE_EYE_LEASE_DIR: mkdtempSync(join(tmpdir(), "eye-course-")), ...env } }));
  const r = await c.callTool({ name: "eye_drive", arguments: args });
  await c.close();
  return { bad: !!r.isError, text: r.content.map((x) => x.text ?? "").join("\n") };
};
const nobody = { app: "No such app 4711", wing: '"Open" tap 400,300 tap', end: true };
const [a, b] = await Promise.all([ask({}, nobody), ask({ THE_EYE_COURSES: "1" }, nobody)]);
want("the server refuses a course before it looks for the app", a.bad && COURSE.test(a.text) && !/4711/.test(a.text), a.text);
want("THE_EYE_COURSES=1 lifts it", !COURSE.test(b.text), b.text);

console.log(`\n${n - failed}/${n} ok`);
process.exit(failed ? 1 : 0);
