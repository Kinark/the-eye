// bun test/odd.mjs — an app whose accessibility hands out frames that are infinite or not a number, and a tile with 18
// named actions (test/fixtures/odd.swift). The helper used to die writing such a frame as JSON ("input actor exited"),
// and every step printed all 18 actions over 54 lines. No input, no focus: the window stays behind the others.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "eye-odd-")), exe = join(dir, "Odd");
const bin = process.env.THE_EYE_HELPER ?? `${root}bin/eye-capture`;
const build = [spawnSync("swiftc", ["-Onone", `${root}test/fixtures/odd.swift`, "-o", exe], { encoding: "utf8" })];
if (build[0].status !== 0) { console.error(build[0].stderr); process.exit(2); }
let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${got === undefined ? "" : ` — ${got}`}`); };

const app = spawn(exe, [], { stdio: ["ignore", "pipe", "ignore"] });
const actor = spawn(bin, ["input"], { stdio: ["pipe", "pipe", "pipe"] });
let died = "";
actor.stderr.on("data", (d) => (died += d));
const lines = createInterface({ input: actor.stdout })[Symbol.asyncIterator]();
const send = async (cmd) => {
  if (actor.exitCode !== null || actor.signalCode) return { ok: false, error: "the helper is dead" };
  actor.stdin.write(`${JSON.stringify(cmd)}\n`);
  const r = await lines.next();
  return r.done ? { ok: false, error: `the helper died: ${died.match(/reason: '([^']*)'/)?.[1] ?? died.slice(0, 200)}` } : JSON.parse(r.value);
};
try {
  await new Promise((r) => createInterface({ input: app.stdout }).on("line", (l) => l === "ready" && r()));
  for (const mode of ["basic", "full"]) {
    const out = join(dir, `${mode}.json`);
    const t = await send({ op: "tree", process: String(app.pid), rect: [0, 0, 4000, 4000], mode, out });
    ok(`the ${mode} tree is read`, t.ok, t.ok ? `${t.nodes} nodes` : t.error);
    if (!t.ok) break;
    const line = (n) => t.text.split("\n").find((l) => l.includes(`"${n}"`)) ?? "";
    ok(`  an element without a real frame is listed without one`, line("Endless") && line("Nowhere") && !/inf|nan/i.test(line("Endless") + line("Nowhere")) && !/\[/.test(line("Nowhere")), [line("Endless"), line("Nowhere")].map((x) => x.trim()).join(" | "));
    ok(`  and the file of it is JSON`, JSON.parse(readFileSync(out, "utf8")).windows.length > 0);
    if (mode === "full") {
      const l = line("Tile");
      ok("  actions are said by name, one line, the first few of many", l.includes("Trade Places With Tile 1,") && /… \d+ more/.test(l) && !/Target:|Selector:/.test(t.text), `${l.trim().slice(0, 90)}… (${l.length} characters)`);
    }
  }
  const bare = await send({ op: "tree", process: String(process.pid), mode: "basic", out: join(dir, "none.json") });
  // With the display asleep the rect is that of no display at all, which used to kill the helper.
  ok("an app without a window, and no rect given: said, not crashed", bare.ok && /no app windows|no display is awake/.test(bare.text), bare.ok ? bare.text : bare.error);
  const again = await send({ op: "pos" });
  ok("the helper is still there", again.ok, again.error);
} finally { app.kill("SIGKILL"); actor.kill("SIGTERM"); }
console.log(bad ? `${bad} FAILED` : "all good");
process.exit(bad ? 1 : 0);
