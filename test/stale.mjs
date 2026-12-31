// bun test/stale.mjs: which copies of an app are left over from before and quit by the call that drives it, and which
// are not: copies started together, copies that host tests, copies outside build folders. In between calls nothing is quit.
// Uses window-less dummy .app bundles (a sleeping binary) under a fake DerivedData folder, so it touches no screen or input.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInstances, freshEvents, stale, watchPid } from "../src/single.ts";

const root = join(tmpdir(), `eye-stale-${process.pid}`);
const mk = (dir) => {
  const app = join(root, dir, "EyeDupProbe.app"), mac = join(app, "Contents", "MacOS");
  mkdirSync(mac, { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.eye.dupprobe</string><key>CFBundleExecutable</key><string>EyeDupProbe</string></dict></plist>`);
  writeFileSync(join(root, "s.c"), "#include <unistd.h>\nint main(){sleep(120);return 0;}\n");
  spawnSync("cc", [join(root, "s.c"), "-o", join(mac, "EyeDupProbe")]);
  return join(mac, "EyeDupProbe");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kids = [];
const run = (exe, env = {}) => { const c = spawn(exe, [], { stdio: "ignore", env: { ...process.env, ...env } }); kids.push(c); return c.pid; };
const TEST = { XCTestConfigurationFilePath: "/tmp/x.xctestconfiguration" };
let failed = 0;
const check = (name, ok, info = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${info ? ` — ${info}` : ""}`); if (!ok) failed++; };

// An installed copy started twice (`open -n`) is the user's affair, however long ago the first one was.
const twice = (app) => stale({ pid: 1, exe: `${app}/Contents/MacOS/X`, app, elapsed: 900 }, { pid: 2, exe: `${app}/Contents/MacOS/X`, app, elapsed: 5 });
check("an installed app running twice is never quit as an old copy", !twice("/Applications/X.app") && !twice("/Users/me/Applications/X.app") && twice("/Users/me/p/.build/X.app"));

try {
  const a = mk("DerivedData/X/Build/Products/Debug"), b = mk("dd-other/Build/Products/Debug");

  // 1. Two runs of the same build already up when the agent asks: the older one is quit, the call goes on.
  const p1 = run(a); await sleep(4100); const p2 = run(a); await sleep(300);
  let c = await checkInstances(p1, "ask");
  check("same build, named the OLD pid → ok, redirected to the new one", c.ok && c.pid === p2 && !alive(p1), JSON.stringify(c));

  // 2. Between calls the watcher only tells: a newer build launches, nothing is quit until a call drives the app.
  watchPid(p2);
  await sleep(4100);
  const p3 = run(b);
  await sleep(1800);
  check("a newer launch between calls: nothing is quit", alive(p2) && alive(p3), `p2 alive=${alive(p2)} p3 alive=${alive(p3)}`);
  const ev = freshEvents();
  check("…and the next tool output says a second copy is there", ev.length === 1 && ev[0].includes(`pid ${p3}`) && /another copy/.test(ev[0]), ev.join(" | "));
  c = await checkInstances(p2, "ask");
  check("…and the next call that drives quits the old one", c.ok && c.pid === p3 && !alive(p2) && /stale/.test(c.note ?? ""), JSON.stringify(c));

  // 3. A call naming the quit pid follows the handover.
  c = await checkInstances(p2, "ask");
  check("call naming the quit pid follows to the new one", c.ok && c.pid === p3 && /stale/.test(c.note ?? ""), JSON.stringify(c));

  // 3b. A test run starts four hosts at once, and the watcher is looking (it used to quit all four). Then a call.
  const T = [0, 1, 2, 3].map(() => run(a, TEST));
  await sleep(1800);
  check("four test hosts side by side: all left alone", T.every(alive) && alive(p3), T.map(alive).join(","));
  check("…without a word about them", freshEvents().length === 0);
  c = await checkInstances("EyeDupProbe", "ask");
  check("a call while they run → STOPPED, the app itself is the target, nothing quit", !c.ok && T.every(alive) && alive(p3) && new RegExp(`pid ${p3} .*← target`).test(c.error) && /hosting tests/.test(c.error) && /belong to a test run/.test(c.error), c.error);
  c = await checkInstances("EyeDupProbe", "allow");
  check("allow → the app itself, not a test host", c.ok && c.pid === p3, JSON.stringify(c));
  for (const pid of T) process.kill(pid, "SIGKILL");
  await sleep(300);

  // 3c. Two copies started together on purpose, no tests: neither is left over from before.
  const s1 = run(a), s2 = run(a);
  await sleep(300);
  process.kill(p3, "SIGKILL"); await sleep(200);
  c = await checkInstances(s1, "ask");
  check("two started together → STOPPED with the choices, nothing quit", !c.ok && alive(s1) && alive(s2), (c.error ?? "").split("\n")[0]);
  process.kill(s1, "SIGKILL"); process.kill(s2, "SIGKILL"); await sleep(300);
  const p5 = run(b); await sleep(300);

  // 4. A copy outside build folders (like /Applications) is never quit without asking.
  const appsDir = mk("Apps"); // not a build folder
  const p4 = run(appsDir); await sleep(300);
  c = await checkInstances(p5, "ask");
  check("non-build copy → STOPPED with the choices, nothing quit", !c.ok && alive(p5) && alive(p4) && /copies/.test(c.error ?? ""), (c.error ?? "").split("\n")[0]);
} finally {
  for (const k of kids) try { k.kill("SIGKILL"); } catch {}
  rmSync(root, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
