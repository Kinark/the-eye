// bun test/cost.mjs — what a recording costs what it records (src/cost.ts): on made-up readings, then the root readers for
// real: gone when a recording ends, and gone when the server is killed (powermetrics once ran on for a quarter of an
// hour per recording). No screen, no input; about 5s. The second half needs the sudo rule and is skipped without it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filming, readPs, selfCost, walked } from "../src/cost.ts";
import { rootAllows, startUnder, stopUnder } from "../src/under.ts";

if (process.argv[2] === "record") { startUnder(process.argv[3], process.pid, 30); setInterval(() => {}, 1000); await new Promise(() => {}); }
let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${cond ? "" : ` — ${typeof got === "string" ? got : JSON.stringify(got)}`}`); };
const folder = (files) => { const d = mkdtempSync(join(tmpdir(), "eye-cost-")); for (const [f, s] of Object.entries(files)) writeFileSync(join(d, f), s); return d; };

const ps = readPs(["  439     1 671:12.63 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer", "  903     1   1:36.70 /usr/libexec/replayd", "  500     1   0:10.00 /opt/homebrew/bin/bun",
  "  501   500   0:02.50 /x/bin/eye-capture", "  502   500   0:00.10 /bin/sh", "  503   502   0:00.20 /usr/bin/sudo", "  504   503 1:01:01.50 /usr/bin/powermetrics", "  505   500   0:09.00 /tmp/the driver/command", "  600     1   0:05.00 /y/bin/eye-capture"].join("\n"), 500, 7);
ok("the window server's CPU time", ps.ws === 671 * 60 + 12.63, ps);
ok("the-eye's own processes, however deep, and nobody else's", JSON.stringify(ps.eye) === JSON.stringify({ replayd: 96.7, server: 10, "eye-capture": 2.5, sh: 0.1, sudo: 0.2, powermetrics: 3661.5 }), ps.eye);

const walk = [[1000, 3], [1000.1, 5]];
ok("the probe's part of a stall", Math.abs(walked(walk, 999.999, 20) - 3) < 1e-6 && walked(walk, 1000.02, 20) === 0 && Math.abs(walked(walk, 1000.102, 50) - 3) < 1e-6, [walked(walk, 999.999, 20), walked(walk, 1000.102, 50)]);

const tick = (i, us) => `{"k":"T","n":${i},"t":${1000 + i / 120},"us":${us},"v":1006}`;
const probe = ['{"k":"S","hz":120}', ...Array.from({ length: 100 }, (_, i) => tick(i, i === 50 ? 25400 : 2640))].join("\n");
const cpu = (t, ws, eye) => ({ t, ws, eye });
const self = JSON.stringify({ from: cpu(100, 50, { server: 1, "eye-capture": 0 }), to: cpu(110, 57, { server: 1.5, "eye-capture": 1.5 }) });
// Filmed until 10s, read unfilmed from 10.1 to 10.6: what the window server made of it, n frames a second of `render` ms.
const drawn = (from, to, n, render) => Array.from({ length: Math.round((to - from) * n) }, (_, i) => ({ t: from + i / n, render }));
const filmed = (on, off, sentOn = 120, sentOff = sentOn) => filming([...drawn(8, 10, ...on), ...drawn(10.1, 10.6, ...off)], [...drawn(8, 10, sentOn), ...drawn(10.1, 10.6, sentOff)], 10, [10.1, 10.6], 120);
const told = (film) => selfCost(folder({ "self.json": self }), { film, hz: 120 }).head;
const heavy = selfCost(folder({ "probe.ndjson": probe, "self.json": self }), { app: "MacBox", film: filmed([60, 6.7], [120, 4.1]), hz: 120 });
ok("the probe's share of a frame leads", /^the probe held MacBox's main thread 2\.6ms of every 8\.3ms frame \(32%, worst 25\.4ms\)/.test(heavy.head), heavy.head);
ok("frames the filming cost, counted in frames", heavy.head.includes("FILMING COST FRAMES: the window server made 60 a second while this was filmed and 120 right after, the app moving both times (6.7ms to draw one, 4.1ms without)"), heavy.head);
ok("what the-eye's own processes took", heavy.head.includes("the-eye's own processes used 20% of a core") && heavy.lines.some((l) => l.includes("(eye-capture 15%, server 5%)")), heavy.lines);
ok("  with the app at rest as well (the overlay keeps the server drawing)", told(filmed([60, 6.1], [118, 3.4], 0)).includes("FILMING COST FRAMES: the window server made 60 a second while this was filmed and 11"), told(filmed([60, 6.1], [118, 3.4], 0)));
ok("dearer frames, none lost", told(filmed([120, 4.6], [120, 3.1], 0)).includes("filming made each frame of the window server dearer (4.6ms to draw one, 3.1ms without, a refresh is 8.3ms) and lost none with the app at rest; while it moves there is less room"), told(filmed([120, 4.6], [120, 3.1], 0)));
ok("a difference inside the noise is not called a cost", told(filmed([118, 1.9], [120, 1.8])).startsWith("filming cost no frames that can be told"), told(filmed([118, 1.9], [120, 1.8])));
ok("an app that stopped as the film did is not compared", told(filmed([60, 6.7], [120, 2], 120, 0)).includes("could not be read: the app was not doing the same"), told(filmed([60, 6.7], [120, 2], 120, 0)));
ok("  nor is a screen nothing was drawn on", told(filmed([60, 6.7], [4, 2], 0)).includes("could not be read: too little was being drawn"), told(filmed([60, 6.7], [4, 2], 0)));
const light = selfCost(folder({ "probe.ndjson": probe.replaceAll('"us":2640', '"us":30') }), { app: "Demo" });
ok("a probe that costs next to nothing keeps out of the head", light.head === "" && light.lines[0].includes("(0%"), light);
ok("an older run without readings says nothing", selfCost(folder({})) === null);

// ---- the root readers, for real
const alive = () => Number(spawnSync("/bin/sh", ["-c", "pgrep -x powermetrics | wc -l"], { encoding: "utf8" }).stdout);
const until = async (f, ms) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25)); return f(); };
if (!rootAllows("/usr/bin/powermetrics")) console.log("skip the root readers: sudo asks for a password here");
else {
  const before = alive(), d = folder({}), read = () => existsSync(join(d, "cost.jsonl")) && readFileSync(join(d, "cost.jsonl"), "utf8").includes("ws_cpu");
  const u = startUnder(d, process.pid, 30);
  ok("powermetrics is read while recording", (await until(read, 5000)) && alive() === before + 1, `${alive()} running, ${before} before`);
  await stopUnder(u);
  ok("  and gone when the recording ends", await until(() => alive() === before, 1500), `${alive()} running, ${before} before`);
  const child = spawn(process.execPath, [import.meta.path, "record", folder({})], { stdio: "ignore" });
  await until(() => alive() === before + 1, 5000);
  const was = alive();
  child.kill("SIGKILL");
  ok("  and when the server is killed", was === before + 1 && (await until(() => alive() === before, 1500)), `${was} then ${alive()}, ${before} before`);
}
console.log(bad ? `${bad} FAILED` : "all good");
process.exit(bad ? 1 : 0);
