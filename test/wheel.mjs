// bun test/wheel.mjs [rounds] — how well two fingers bring a wheel to a row: test/fixtures/scrub.swift's Hours (34pt a
// row), the real helper and its ghost hand, no recording, nothing taken from the user. The app says where it was let go,
// in rows: a whole number is the middle of one, .5 the edge of two. About 40s for 14 rounds.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "eye-wheel-")), exe = join(dir, "Scrub"), pipe = join(dir, "ghost");
const b = spawnSync("swiftc", ["-Onone", `${root}test/fixtures/scrub.swift`, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) { console.error(b.stderr); process.exit(2); }
spawnSync("mkfifo", [pipe]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const app = spawn(exe, [], { env: { ...process.env, QUIET: "1", GHOST: pipe }, stdio: ["pipe", "pipe", "inherit"] }), said = [];
const ready = new Promise((r) => createInterface({ input: app.stdout }).on("line", (l) => (l === "ready" ? r() : said.push(l))));
const actor = spawn(`${root}bin/eye-capture`, ["input", "--ghost", pipe], { stdio: ["pipe", "pipe", "inherit"] });
const replies = createInterface({ input: actor.stdout })[Symbol.asyncIterator]();
const send = async (cmd) => { actor.stdin.write(`${JSON.stringify(cmd)}\n`); return JSON.parse((await replies.next()).value); };
let bad = 0;
const off = [], ms = [];
try {
  await ready; await sleep(700);
  const F = (await send({ op: "raise", locate: true, pid: app.pid })).frame, N = Number(process.argv[2] ?? 14);
  const targets = [5, 9, 7, 22, 20, 0, 3, 23, 12, 13, 11, 1, 2, 17, 4, 21, 6, 18, 10, 8];
  let from = 0;
  for (let i = 0; i < N; i++) {
    const to = targets[i % targets.length];
    said.length = 0;
    const r = await send({ op: "wing", moves: [{ k: "thing", q: "Hours" }, { k: "fingers", deg: to > from ? 270 : 90, goal: { q: "Hours", attr: "value", op: "=", val: String(to) } }, { k: "lift" }], pid: app.pid, require_pid: app.pid, bounds: F, speed: 700, max_ms: 20000 });
    await sleep(120);
    const at = parseFloat(said.findLast((l) => l.startsWith("at"))?.slice(3)), end = said.findLast((l) => l.startsWith("hours"));
    const ok = !r.stopped && end === `hours ${to}` && Math.abs(at - to) <= 0.3;
    if (!ok) bad++;
    off.push(Math.abs(at - to)); ms.push(r.ms);
    console.log(`${ok ? "ok  " : "FAIL"} ${from} → ${to}: let go at ${said.findLast((l) => l.startsWith("at"))?.slice(3)} (${r.ms.toFixed(0)}ms) ${r.stopped ?? ""}`);
    from = Number(end?.slice(6) ?? to);
  }
} finally { app.kill(); actor.kill(); }
off.sort((a, b) => a - b); ms.sort((a, b) => a - b);
console.log(`\noff the middle of the row: median ${off[off.length >> 1].toFixed(2)}, worst ${off.at(-1).toFixed(2)} rows · median ${ms[ms.length >> 1].toFixed(0)}ms · ${bad ? `${bad} FAILED` : "all good"}`);
process.exit(bad ? 1 : 0);
