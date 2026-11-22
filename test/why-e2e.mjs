// bun test/why-e2e.mjs [jank_ms] — the whole loop on a real screen: act, see, and be told why.
// Builds test/fixtures/janky.swift as a debuggable app (ad-hoc signed, get-task-allow) and presses its button by
// name in ONE eye_drive call (the probe goes in by itself, the window is recorded, the session ends) and checks
// that the reply names the freeze AND the function that blocked the main thread.
// TAKES THE REAL INPUT LOCK for a few seconds (a small pill; Esc ×6 releases).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
const AS_ROOT = process.env.THE_EYE_ROOT !== "0" && spawnSync("/usr/bin/sudo", ["-n", "-l", "/usr/sbin/dtrace"], { stdio: "ignore" }).status === 0;
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const jank = process.argv[2] ?? "140";
const dir = mkdtempSync(join(tmpdir(), "eye-janky-"));
const appDir = join(dir, "Janky.app"), exe = join(appDir, "Contents", "MacOS", "Janky");
mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
writeFileSync(join(appDir, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>the-eye.fixture.janky</string><key>CFBundleName</key><string>Janky</string>
<key>CFBundleExecutable</key><string>Janky</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
const ent = join(dir, "ent.plist");
writeFileSync(ent, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>`);
const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: "utf8" }); if (r.status !== 0) { console.error(`${cmd} failed:\n${r.stderr}`); process.exit(2); } };
sh("swiftc", ["-Onone", "-g", join(ROOT, "test", "fixtures", "janky.swift"), "-o", exe]);
sh("codesign", ["-f", "-s", "-", "--entitlements", ent, appDir]);

const app = spawn(exe, [], { stdio: "ignore", env: { ...process.env, JANK_MS: jank } });
const client = new Client({ name: "why-e2e", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src", "index.ts")], env: process.env }));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const t = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  console.log(`\n=== ${name} ${JSON.stringify(args)}${r.isError ? "  [ERROR]" : ""}\n${t}`);
  return { t, err: !!r.isError };
};
let failed = 0;
const want = (what, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };
try {
  await new Promise((r) => setTimeout(r, 1500));
  // One call: the probe goes in by itself, the hand finds Go by its name, the session ends with the report.
  const act = await call("eye_drive", { app: app.pid, wing: '"Go" tap', steps: [{ op: "wait", ms: 1200 }], end: true });
  want("the probe went in by itself", /probe inside Janky/.test(act.t));
  want("the press landed on the button", /● tap at .* on Button "Go"/.test(act.t) && !/WING STOPPED/.test(act.t));
  want("the session ends in a menu, not a dump", /MENU \(/.test(act.t) && /eye_report \{open:/.test(act.t) && /^run: /m.test(act.t));
  const open = (id) => call("eye_report", { open: id });
  const find = (q) => call("eye_report", { find: q });
  const facts = await open("R");
  want("the press was timed", /answered [\d.]+ms after click "Go"/.test(facts.t));
  const under = await open("X1");
  if (Number(jank) >= 100) {
    want("the freeze was noticed", /N1 .*(FROZE|HUNG) \d/.test(act.t));
    want("the menu names the stall and its culprit", /S\d+ main thread blocked [\d.]+ms .*Model\.reload/.test(act.t));
    const n1 = await open("N1");
    want("the cause is the main thread", /main thread was blocked/.test(n1.t));
    want("the culprit is named", /Model\.reload/.test(n1.t));
    want("opening the freeze shows the press before it and the stall under it", /after +A\d+ +.*click "Go"/.test(n1.t) && /main thread +S\d+ +.*Model\.reload/.test(n1.t));
    // Without the probe: the same freeze, read from what AppKit and Core Animation say of themselves.
    const [, quiet, by] = n1.t.match(/the app was late: it committed nothing to Core Animation for ([\d.]+)ms \((dtrace|signposts)\)/) ?? [];
    want(`${by} agrees without the probe: no commit for ${quiet}ms of the 150ms block`, Math.abs(Number(quiet) - 150) <= 25 && by === (AS_ROOT ? "dtrace" : "signposts"));
    const cycle = Number(n1.t.match(/AppKit's update cycle ran ([\d.]+)ms/)?.[1]);
    // Signposts tick on mach_continuous_time, the capture on mach_absolute_time: after a sleep they part by hours.
    want(`AppKit's own signposts name the stalled update cycle (${cycle}ms)`, Math.abs(cycle - 150) <= 25);
    want("the time is placed outside event handling and the commit", /so it went to the app's own per-frame code/.test(n1.t));
    want("the app's own energy is priced against rest", /app energy moving: \d+ mW[\s\S]*app energy at rest: \d+ mW/.test(under.t));
    if (AS_ROOT) {
      const [, mine, wait] = under.t.match(/this app's share: (\d+) of those frames carried a change of its windows, each on the display ([\d.]+)ms after/) ?? [];
      want(`the app's own share of the display's frames is counted (${mine} frames, ${wait}ms to the display)`, Number(mine) > 10 && Number(wait) < 17);
      want("commits and display frames are counted for the motion", /under the pixels[\s\S]*the app committed \d+×[\s\S]*the display got \d+ frames/.test(under.t));
      want("moving is priced against rest", /cost while moving: app \d+ ms\/s CPU[\s\S]*cost at rest/.test(under.t));
    } else console.log("skip root readings (sudo -n dtrace is not allowed here)");
    const worst = await find("worst freeze");
    want("find \"worst freeze\" answers with the freeze", /N1 .*HUNG|N1 .*FROZE/.test(worst.t));
    const blocked = await find("what blocked");
    want("find \"what blocked\" names the function", /Model\.reload/.test(blocked.t));
    const cpu = await find("most cpu");
    want("find \"most cpu\" answers with the busiest stretch", /C\d+ .*CPU [4-9]\d%/.test(cpu.t));
    const probe = await find("from inside the app");
    want("the probe report is one open away", /X\d+ +from inside the app/.test(probe.t));
  } else want("a clean run has no freeze and no blocked main thread", /LOOKED (SMOOTH|MOSTLY SMOOTH)/.test(act.t) && !/FROZE|HUNG|main thread was blocked/.test(act.t));
  const ex = await call("eye_report", { view: "explain" });
  if (Number(jank) >= 100) want("explain (default: the last run) ties the gap to the stall", /main thread was blocked/.test(ex.t));
} catch (e) { console.error(e); failed++; }
finally { app.kill("SIGKILL"); await client.close(); }
console.log(failed ? `\n${failed} FAILED` : "\nall checks pass");
process.exit(failed ? 1 : 0);
