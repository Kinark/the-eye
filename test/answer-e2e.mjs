// bun test/answer-e2e.mjs — the hand at the wheel on a real screen, over test/fixtures/popup.swift: a dead button ends
// the course and nothing after it is pressed (the fixture says which actions ran), a popup 250ms away and a sheet 1.3s
// away are waited for, a disabled button is not pressed, a ticking label is not an answer, steps follow the same rule
// and aim by name. Prints how long an answer took and how long a call inside the open session takes.
// Then what comes between the move and the click: an alert instead of the popup, a button that trades places as the hand
// arrives (the misclick is told, with what was there and what came), a slider brought to a value, a list to a thing.
//   bun test/answer-e2e.mjs        the ghost hand: everything real but the pointer and the lock. Takes nothing from the user.
//   bun test/answer-e2e.mjs real   the real hand. TAKES THE REAL INPUT LOCK for about 40 seconds (3·2·1 first; Esc ×6 releases).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const ROOT = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "eye-popup-"));
const appDir = join(dir, "Popup.app"), exe = join(appDir, "Contents", "MacOS", "Popup");
mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
writeFileSync(join(appDir, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>the-eye.fixture.popup</string><key>CFBundleName</key><string>Popup</string>
<key>CFBundleExecutable</key><string>Popup</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: "utf8" }); if (r.status !== 0) { console.error(`${cmd} failed:\n${r.stderr}`); process.exit(2); } };
sh("swiftc", ["-Onone", "-g", join(ROOT, "test", "fixtures", "popup.swift"), "-o", exe]);
sh("codesign", ["-f", "-s", "-", appDir]);

const REAL = process.argv[2] === "real", pipe = join(dir, "ghost");
if (!REAL) sh("mkfifo", [pipe]);
const ghost = REAL ? {} : { QUIET: "1", GHOST: pipe };
const app = spawn(exe, [], { env: { ...process.env, ...ghost }, stdio: ["pipe", "pipe", "ignore"] }), ran = [];
const ready = new Promise((r) => createInterface({ input: app.stdout }).on("line", (l) => (l === "ready" ? r() : ran.push(l.replace("ran ", "")))));
const client = new Client({ name: "answer-e2e", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src", "index.ts")], env: { ...process.env, THE_EYE_COURSES: "1", ...(REAL ? {} : { THE_EYE_GHOST: pipe, THE_EYE_LEASE_DIR: join(dir, "lease") }) } }));
let failed = 0;
const times = [];
const drive = async (args) => {
  const t0 = performance.now();
  const r = await client.callTool({ name: "eye_drive", arguments: args }, undefined, { timeout: 60_000 });
  const t = r.content.map((c) => c.text ?? "").join("\n"), ms = performance.now() - t0;
  times.push(ms);
  console.log(`\n=== ${JSON.stringify(args)} (${ms.toFixed(0)}ms)\n${t}`);
  return t;
};
const want = (what, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };
const since = () => ran.splice(0).filter((x) => !/^volume/.test(x)).join();
const tell = (l) => app.stdin.write(`${l}\n`);

try {
  await ready;
  await new Promise((r) => setTimeout(r, 800));
  const o = await drive({ app: app.pid, probe: false });
  want("the session opens on what is in sight", /Button "Open"/.test(o) && /Button "Off"[^\n]*disabled/.test(o));

  const a = await drive({ wing: '"Dead" tap 500,500 "Count" tap' });
  want("a dead button ends the course: nothing after it ran", since() === "Dead");
  want("…and the reply opens with it", /● tap Button "Dead" .* → ✗ NO ANSWER/.test(a) && /STOPPED THERE/.test(a) && /NOT DONE: 500,500 "Count" tap/.test(a));

  const n1 = await drive({ wing: '"Broken" tap "Save" tap' });
  want("an alert instead of the popup: Save is not waited for, the alert is told", since() === "Broken" && /STOPPED: Sheet [^\n]* came up \d+ms after the press on Button "Broken": "The disk is full"[^\n]*\[OK\]/.test(n1) && /NOT DONE: "Save" tap/.test(n1));
  const n2 = await drive({ wing: '"OK" tap gone:"OK"' });
  want("then the alert is named, and dealt with", since() === "OK" && !/STOPPED/.test(n2));
  since();

  const b = await drive({ wing: '"Open" tap "Save" tap' });
  want("a popup on its way is waited for and used", since() === "Open,Save");
  want("both presses were answered", (b.match(/→ answered/g) ?? []).length === 2);

  const c = await drive({ wing: '"Open" tap' });
  want("what a press brought is listed by name", since() === "Open" && /\+ Popover/.test(c) && /\+ Button "Save"/.test(c) && /\+ TextField "Name"/.test(c));
  const c2 = await drive({ wing: '"Cancel" tap gone:"Save"' });
  want("gone", since() === "Cancel" && !/STOPPED/.test(c2) && /Save is gone/.test(c2));

  const d = await drive({ wing: '"Off" tap "Count" tap' });
  want("a disabled button is not pressed, nor what follows", since() === "" && /Button "Off" is disabled: not pressed/.test(d));

  const e = await drive({ wing: '"Slow" tap "Done" tap' });
  want("a sheet 1.3s away is waited for", since() === "Slow,Done" && !/STOPPED/.test(e));

  const f = await drive({ steps: [{ op: "click", on: "Count" }, { op: "click", on: "Dead" }, { op: "click", on: "Count" }] });
  want("steps: by name, and the one after the dead press is not sent", since() === "Count,Dead" && /NOT SENT\. The press on Button "Dead" got no answer/.test(f));
  want("a counter going up is told", /~ StaticText "Count: \d" was "Count: \d"/.test(f));

  const h0 = await drive({ wing: '"Open"' });
  want("a hand that only goes there says whether the thing answers it", /Button "Open" (answers the pointer|does not answer the pointer)/.test(h0));
  const [x, y] = /Button "Keep" [^\n]*?\[(\d+),(\d+)/.exec(o)?.slice(1).map(Number) ?? [];
  tell("arm");
  const k = await drive({ wing: '"Keep" tap' });
  want("Keep trades places with Delete under the hand: Keep is pressed where it went", since() === "swapped,Keep");
  want("…and a person's misclick is told: what came, what was there, how late", new RegExp(`✗ MISCLICK: a person (would|may well) have pressed Button "Delete" \\[${x},${y}[^\\n]*going for Button "Keep"\\. Until then that place was Button "Keep" \\[${x},${y}[^\\n]*\\d+ms before the hand was on it[^\\n]*it moved to \\[`).test(k));

  const s1 = await drive({ wing: '"Volume" down E to:"Volume = 80" up' });
  want("a slider goes to 80 and the reply says so", /● E to:"Volume = 80" → Slider "Volume" says (79\.[5-9]|80)/.test(s1) && !/STOPPED/.test(s1));
  const s2 = await drive({ wing: '"Stuck" down E to:"Stuck = 80" up' });
  want("one that is stuck: said, and still held", /STOPPED: Slider "Stuck" does not follow: it still says 10/.test(s2) && /It is HOLDING the left button/.test(s2));
  await drive({ wing: "up anyway" });

  const [lx, ly] = /StaticText "Row 3"[^\n]*?\[(\d+),(\d+)/.exec(o)?.slice(1).map(Number) ?? [];
  const l1 = await drive({ wing: `${lx + 40},${ly + 8} scroll down to:"Export" "Export" tap` });
  want("a list is scrolled until Export is in sight, and Export pressed there", since() === "Export" && /came into sight after \d+px/.test(l1));
  const l2 = await drive({ wing: `"Dead" scroll down 200 "Count" tap` });
  want("a scroll that moves nothing ends the plan", since() === "" && /scroll down 200 at [^\n]* → ✗ NO ANSWER: nothing moved/.test(l2) && /NOT DONE: "Count" tap/.test(l2));

  const g = await drive({ wing: '"Copy" tap anyway "Count" tap', end: true });
  want("the session's last words carry what was found", /FOUND WHILE DRIVING \(report these\):[\s\S]*The disk is full[\s\S]*MISCLICK/.test(g));
  want("tap anyway goes on", since() === "Copy,Count" && /SESSION ENDED/.test(g));
  const mid = times.slice(1, -1).sort((x, y) => x - y);
  console.log(`\ncalls inside the open session: ${times.slice(1, -1).map((x) => x.toFixed(0)).join(", ")}ms · median ${mid[mid.length >> 1].toFixed(0)}ms`);
} catch (e) { console.error(e); failed++; }
finally { await client.close().catch(() => {}); app.kill("SIGKILL"); }
console.log(failed ? `\n${failed} FAILED` : "\nall checks pass");
process.exit(failed ? 1 : 0);
