// bun test/scrub-e2e.mjs — two fingers with a goal, over test/fixtures/scrub.swift, a real recording and the real probe:
// a notch pulled until it ticks, called off, opened, thrown, closed, pulled past its end; a wheel brought to an hour (and
// to one further than a trackpad is long); a shelf that turns its page or does not; a place where nothing follows. The
// fixture says what it decided, and that is held against what the eye reported. About a minute.
//   bun test/scrub-e2e.mjs        the ghost hand: everything real but the pointer and the lock. Takes nothing from the user.
//   bun test/scrub-e2e.mjs real   the real hand. TAKES THE REAL INPUT LOCK for about 40 seconds (3·2·1 first; Esc ×6 releases).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const ROOT = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "eye-scrub-"));
const appDir = join(dir, "Scrub.app"), exe = join(appDir, "Contents", "MacOS", "Scrub"), ent = join(dir, "debug.entitlements");
mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
writeFileSync(join(appDir, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>the-eye.fixture.scrub</string><key>CFBundleName</key><string>Scrub</string>
<key>CFBundleExecutable</key><string>Scrub</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
writeFileSync(ent, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>`);
const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: "utf8" }); if (r.status !== 0) { console.error(`${cmd} failed:\n${r.stderr}`); process.exit(2); } };
sh("swiftc", ["-Onone", "-g", join(ROOT, "test", "fixtures", "scrub.swift"), "-o", exe]);
sh("codesign", ["-f", "-s", "-", "--entitlements", ent, appDir]);

const REAL = process.argv[2] === "real", pipe = join(dir, "ghost");
if (!REAL) sh("mkfifo", [pipe]);
const app = spawn(exe, [], { env: { ...process.env, ...(REAL ? {} : { QUIET: "1", GHOST: pipe }) }, stdio: ["pipe", "pipe", "ignore"] }), ran = [], phases = [];
let last = "";
const ready = new Promise((r) => createInterface({ input: app.stdout }).on("line", (l) => (l === "ready" ? r() : /^phase/.test(l) ? phases.push(l.slice(6)) : /^at /.test(l) ? (last = l) : ran.push(l))));
const client = new Client({ name: "scrub-e2e", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src", "index.ts")], env: { ...process.env, ...(REAL ? {} : { THE_EYE_GHOST: pipe, THE_EYE_LEASE_DIR: join(dir, "lease") }) } }));
let failed = 0, n = 0;
const drive = async (args) => {
  const t0 = performance.now(), r = await client.callTool({ name: "eye_drive", arguments: args }, undefined, { timeout: 90_000 });
  const t = r.content.map((c) => c.text ?? "").join("\n");
  console.log(`\n=== ${JSON.stringify(args)} (${(performance.now() - t0).toFixed(0)}ms)\n${process.env.SHOW ? t : t.split("\n").filter((l) => /^(●|  let go|STOPPED|NOT DONE|TOUCH|  it |  NOTHING|  nothing)/.test(l)).join("\n")}`);
  return t;
};
const want = (what, ok, got) => { n++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || got === undefined ? "" : ` — ${got}`}`); if (!ok) failed++; };
const did = () => ran.splice(0).join();
const num = (re, t) => Number(re.exec(t)?.[1] ?? NaN);

try {
  await ready;
  await new Promise((r) => setTimeout(r, 600));
  let t = await drive({ app: app.pid });
  want("the probe is in, so ticks are felt", /probe inside/.test(t), t.slice(0, 400));

  t = await drive({ wing: '"Notch" fingers down to:tick' });
  want("pulled until it ticks: the tick is at 150pt, the fingers stop there and stay down", Math.abs(num(/it ticked (\d+)pt on/, t) - 150) <= 8 && num(/stopped (\d+)pt past/, t) <= 30 && /TWO FINGERS DOWN/.test(t) && did() === "", t.slice(0, 500));
  want("the touch so far: what followed, by how much, how far behind", /it followed: the (height|bottom edge)/.test(t) && Math.abs(num(/pt, ([\d.]+)pt for each point/, t) - 0.68) < 0.08 && num(/fingers, (\d+)ms behind/, t) <= 90);
  t = await drive({ wing: "fingers back lift" });
  want("back to where they landed, and let go: called off", did() === "cancelled" && /WENT BACK|stayed where it was/.test(t));

  t = await drive({ wing: '"Notch" fingers down to:"a.h >= 160" lift' });
  want("until it hangs 160pt, by what the recording sees; let go it opens by itself", did() === "opened" && /WENT ON by itself/.test(t) && num(/height of what hangs from the top edge is ([\d.]+)/, t) >= 160 && num(/height of what hangs from the top edge is ([\d.]+)/, t) < 185, t.slice(0, 500));
  t = await drive({ wing: '"Notch" fingers down to:end' });
  want("an open notch gives less and less, and then no more", /gives no more from about/.test(t) && /it resisted from/.test(t));
  t = await drive({ wing: "lift" });
  want("let go it is open as before", did() === "cancelled" && /fell back|WENT BACK/.test(t));
  t = await drive({ wing: '"Notch" fingers up to:"!Settings" lift' });
  want("closed until Settings is out of sight, by hand", /Settings" went out of sight/.test(t) && /^(closed|cancelled)$/.test(ran.at(-1) ?? ""), ran.join());
  if (did() === "cancelled") { await drive({ wing: '"Notch" fingers up 200 lift' }); did(); }

  t = await drive({ wing: '"Notch" fingers down 60 flick 1600' });
  want("60pt, thrown: it opens though it was not half way", did() === "opened" && /let go at 1[4-7]\d\dpt\/s, so it was thrown/.test(t) && /WENT ON/.test(t));
  t = await drive({ wing: '"Notch" fingers up 40 lift' });
  want("40pt back up is not enough: it stays open", did() === "cancelled");
  phases.length = 0;
  t = await drive({ wing: '"Notch" fingers up to:"Notch.h <= 100" fingers down 120 lift' });
  want("there and back in one touch, one change of mind", /then 1[12]\dpt back/.test(t) && did() === "cancelled" && phases.filter((p) => p === "1 0").length === 1 && phases.filter((p) => p === "4 0").length === 1, phases.join(" · "));
  await drive({ wing: '"Notch" fingers up 220 lift' }); did();

  phases.length = 0;
  t = await drive({ wing: '"Hours" fingers up to:"Hours = 5" lift' });
  want("a wheel brought to 5, and still 5 once let go", /says 5 \(from 0\)/.test(t) && did().endsWith("hours 5") && /still says 5/.test(t));
  want("it ticked at every row, and hardly a row was passed and come back to", num(/it ticked (\d+)×/, t) >= 5 && num(/it ticked (\d+)×/, t) <= 7, /it ticked[^\n]*/.exec(t)?.[0]);
  want("at rest it is not thrown: no momentum", !phases.some((p) => /^0 [13]/.test(p)), phases.join(" · "));
  t = await drive({ wing: '"Hours" fingers up to:"Hours = 22" lift' });
  want("further than a trackpad is long: two strokes", /says 22 \(from 5\)[^\n]* in [23] strokes/.test(t) && did().endsWith("hours 22"));
  t = await drive({ wing: '"Hours" fingers down to:"Hours = 20" lift' });
  want("and back down to 20", /says 20/.test(t) && did().endsWith("hours 20"));
  t = await drive({ wing: '"Hours" fingers up to:"Hours = 40" lift' });
  want("an hour that is not there: it stops at 23, and is not let go for me", /stops at 23|says 23/.test(t) && /STOPPED/.test(t) && /STILL ON the trackpad/.test(t) && did().replace(/hours \d+,?/g, "") === "");
  await drive({ wing: "lift" }); did();

  t = await drive({ wing: '"Shelf" fingers left 50 lift' });
  want("50pt does not turn the page", did() === "page kept" && /WENT BACK/.test(t));
  t = await drive({ wing: '"Shelf" fingers left 120 lift' });
  want("120pt does", did() === "page 2");
  t = await drive({ wing: '"Shelf" fingers right 40 flick 1900' });
  want("nor does it take far when it is thrown", did() === "page 1", `the app saw it leave ${last}`);

  phases.length = 0;
  t = await drive({ wing: '"Notch" fingers land rest 150 lift' });
  want("fingers that come down and leave without moving", phases.join() === "128 0,8 0" && did() === "", phases.join(" · "));
  t = await drive({ wing: '"Shelf" S 90 fingers down 60 rest 100 "Hours" tap' });
  want("where nothing follows the fingers, the plan ends", /nothing follows the fingers here/i.test(t) && /NOT DONE: rest 100 "Hours" tap/.test(t));
  t = await drive({ end: true });
  want("the session's end keeps what each touch came to", /session/i.test(t));
} catch (e) { failed++; console.error(e); }
finally {
  app.stdin.end(); app.kill();
  await client.close();
}
console.log(`\n${n - failed}/${n} ok`);
process.exit(failed ? 1 : 0);
