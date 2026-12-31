// bun test/stacks-e2e.mjs — what a reply says and leaves out, on a real app recorded for real (test/fixtures/odd.swift): its
// tree read without a session though two frames in it are no numbers, 18 actions told once and briefly, the tree not
// printed twice, the function that held the main thread for 90ms named out of 60 calls by the probe and by Instruments,
// a trace that is kept where its owner can open and delete it, a run found by its whole label only.
// The ghost hand: nothing is held, the pointer is not moved, the window stays behind the others. About 30s.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const ROOT = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "eye-stacks-")), appDir = join(dir, "Odd.app"), exe = join(appDir, "Contents", "MacOS", "Odd");
mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
writeFileSync(join(appDir, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>the-eye.fixture.odd</string><key>CFBundleName</key><string>Odd</string>
<key>CFBundleExecutable</key><string>Odd</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
writeFileSync(join(dir, "debug.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>`);
const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: "utf8" }); if (r.status !== 0) { console.error(`${cmd} failed:\n${r.stderr}`); process.exit(2); } };
sh("swiftc", ["-Onone", "-g", join(ROOT, "test", "fixtures", "odd.swift"), "-o", exe]);
sh("codesign", ["-f", "-s", "-", "--entitlements", join(dir, "debug.plist"), appDir]);
sh("mkfifo", [join(dir, "ghost")]);
const drain = spawn("cat", [join(dir, "ghost")], { stdio: "ignore" }); // the hand's events: this app does nothing with them
const app = spawn(exe, [], { stdio: ["pipe", "pipe", "ignore"] }), tell = (l) => app.stdin.write(`${l}\n`), runs = join(dir, "runs");
const client = new Client({ name: "stacks-e2e", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "src", "index.ts")], env: { ...process.env, THE_EYE_COURSES: "1", THE_EYE_GHOST: join(dir, "ghost"), THE_EYE_LEASE_DIR: join(dir, "lease"), THE_EYE_DIR: runs } }));
let failed = 0;
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 }), t = r.content.map((c) => c.text ?? "").join("\n");
  if (process.env.SHOW) console.log(`\n=== ${name} ${JSON.stringify(args)} (${t.length} characters)\n${t}`);
  return t;
};
const want = (what, ok, got) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `\n${String(got).split("\n").slice(0, 30).map((l) => `       ${l.slice(0, 220)}`).join("\n")}`}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  await new Promise((r) => createInterface({ input: app.stdout }).on("line", (l) => l === "ready" && r()));
  await sleep(400);
  const t = await call("eye_inspect", { process: String(app.pid), tree: "full" });
  want("the tree of an app with impossible frames, without a session", /Group "Endless"/.test(t) && /Group "Tile" \[/.test(t) && !/crashed|failed/.test(t), t);
  const f = /Group "Tile" \[(-?\d+),(-?\d+) (\d+)×(\d+)\]/.exec(t).slice(1).map(Number), at = (k) => ({ x: Math.round(f[0] + f[2] * k), y: Math.round(f[1] + f[3] / 2) });

  // The probe inside.
  const o = await call("eye_drive", { app: app.pid, front: false, label: "probed", steps: [{ op: "move", ...at(0.2), ms: 0 }, { op: "wait", ms: 300 }, { op: "move", ...at(0.8), ms: 200 }, { op: "wait", ms: 200 }] });
  const over = o.split("\n").filter((l) => /· over /.test(l));
  want("the thing under the pointer is told once, its many actions in short", over.length === 4 && /Trade Places With Tile 1/.test(over[0]) && /… \d+ more\}/.test(over[0]) && over.slice(1).every((l) => /· over the same$/.test(l)) && !/Target:|Selector:/.test(o), over.join("\n") || o);
  want("the session opened with the whole tree", /in sight now/.test(o) && /Group "Endless"/.test(o), o);
  setTimeout(() => tell("work"), 300);
  await call("eye_drive", { steps: [{ op: "wait", ms: 900 }] });
  const l1 = await call("eye_drive", { look: true });
  want("look again: the same tree is not printed again", /the same \d+ lines as the tree you have/.test(l1) && !/"Endless"/.test(l1), l1);
  tell("rename"); await sleep(150);
  const l2 = await call("eye_drive", { look: true, end: true });
  want("look with end: only what changed", /what changed in the tree since you last saw it/.test(l2) && /\+ Group "Tile the second"/.test(l2) && /− Group "Tile" /.test(l2) && !/"Endless" */.test(l2.split("SESSION ENDED")[0]), l2);
  const p = await call("eye_report", { run: "probed", view: "stacks" });
  want("the probe: the function 60 calls up is named, with its time", /^run \S+_probed · Odd\n/.test(p) && /the probe, \d+ samples/.test(p) && /\d+ms\s+\d+%\s+Reel\.reload\(\)/.test(p), p);
  const H = readFileSync(join(runs, readdirSync(runs).find((d) => d.endsWith("_probed")), "probe.ndjson"), "utf8").split("\n").filter((l) => l.startsWith('{"k":"H"')).map((l) => JSON.parse(l)).sort((a, b) => b.ms - a.ms)[0];
  want("  each sample with its moment, and its whole stack", H.at?.length === H.n && H.at.every((x, i) => x <= H.ms + 1 && (!i || x > H.at[i - 1])) && Math.max(...H.s.map((x) => x.length)) > 60, JSON.stringify(H).slice(0, 600));

  // Instruments beside it, the trace kept.
  setTimeout(() => tell("work"), 400);
  await call("eye_drive", { app: app.pid, front: false, label: "profiled", probe: false, ax: false, profile: { process: String(app.pid), keep_trace: true }, steps: [{ op: "wait", ms: 300 }] });
  tell("work"); await sleep(400); tell("work");
  const e = await call("eye_drive", { steps: [{ op: "wait", ms: 600 }], end: true });
  const kept = /open or delete: (\S+\.trace)/.exec(e)?.[1];
  want("the reply says how to ask what the thread was doing", /Instruments sampled the main thread \d+×: eye_report \{view:"stacks"/.test(e), e);
  want("the kept trace is outside the runs, and the run holds none", kept && existsSync(kept) && !kept.startsWith(`${runs}/2`) && !readdirSync(runs).some((d) => /^2/.test(d) && existsSync(join(runs, d, "trace.trace"))), e);
  const s = await call("eye_report", { run: "profiled", view: "stacks" });
  want("Instruments: the same function", /Instruments, \d+ samples/.test(s) && /\d+ms\s+\d+%\s+Reel\.reload\(\)/.test(s), s);
  const m = await call("eye_report", { run: "profiled", view: "stacks", match: ["reload"] });
  want("  and followed by one word", /with "reload" on the stack: \d+ms/.test(m), m);
  if (kept) rmSync(kept, { recursive: true, force: true });
  const none = await call("eye_report", { run: "prob" });
  want("a part of a label is no run: what comes close is offered", /no run is called "prob"/.test(none) && /_probed · Odd/.test(none), none);
} catch (e) { failed++; console.error(e); } finally {
  await client.close().catch(() => {});
  app.kill("SIGKILL"); drain.kill("SIGKILL");
}
console.log(failed ? `\n${failed} FAILED` : "\nall checks pass");
process.exit(failed ? 1 : 0);
