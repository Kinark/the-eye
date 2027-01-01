// bun test/cost.mjs — what a recording costs what it records (src/cost.ts): on made-up readings, then the root readers for
// real: gone when a recording ends, and gone when the server is killed (powermetrics once ran on for a quarter of an
// hour per recording). No screen, no input; about 5s. The second half needs the sudo rule and is skipped without it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPs, selfCost, walked } from "../src/cost.ts";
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
const self = (after) => JSON.stringify({ from: cpu(100, 50, { server: 1, "eye-capture": 0 }), to: cpu(110, 57, { server: 1.5, "eye-capture": 1.5 }), after: [cpu(111, 60, {}), cpu(111.5, 60 + after / 200, {})] });
const heavy = selfCost(folder({ "probe.ndjson": probe, "self.json": self(40) }), { app: "MacBox", restWs: 71 });
ok("the probe's share of a frame leads", /^the probe held MacBox's main thread 2\.6ms of every 8\.3ms frame \(32%, worst 25\.4ms\)/.test(heavy.head), heavy.head);
ok("how much of the window server's load is the filming", heavy.head.includes("used 71% of a core at rest while filming, 40% right after: filming is about 31 points of it"), heavy.head);
ok("what the-eye's own processes took", heavy.head.includes("the-eye's own processes used 20% of a core") && heavy.lines.some((l) => l.includes("(eye-capture 15%, server 5%)")), heavy.lines);
ok("a difference inside the noise is not called a cost", selfCost(folder({ "self.json": self(66) }), { restWs: 71 }).head.includes("filming made no difference that can be told"), selfCost(folder({ "self.json": self(66) }), { restWs: 71 }).head);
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
