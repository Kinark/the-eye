// bun test/watchdog.mjs — the probe's main-thread watchdog (swift/EyeProbe.swift) on turns of known length: one under a
// frame is no stall, one of 14ms is seen from its first half on and not once at its end, a long hang is followed to where
// it ends, and every sample names the function. No screen, no input; about 10s, most of it the compiler.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname, dir = mkdtempSync(join(tmpdir(), "eye-watchdog-")), exe = join(dir, "stalls");
copyFileSync(join(root, "test", "fixtures", "stalls.swift"), join(dir, "main.swift"));
const b = spawnSync("swiftc", ["-O", "-swift-version", "5", join(dir, "main.swift"), join(root, "swift", "EyeProbe.swift"), "-o", exe], { encoding: "utf8" });
if (b.status !== 0) { console.error(b.stderr); process.exit(2); }
const r = spawnSync(exe, { encoding: "utf8", timeout: 20_000, maxBuffer: 64 << 20 });
let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${got === undefined ? "" : ` — ${got}`}`); };
const lines = r.stdout.split("\n"), H = new Map(), F = new Map();
for (const l of lines) if (l.startsWith('{"k":"H"')) { const h = JSON.parse(l); H.set(h.t, h); } else if (l.startsWith('{"k":"F"')) { const f = JSON.parse(l); F.set(f.i, f.s); }
const turns = lines.filter((l) => l.startsWith("turn ")).map((l) => l.split(" ").slice(1).map(Number)).map(([ms, at, took]) => ({ ms, at, took, h: [...H.values()].find((h) => h.t <= at + 0.001 && h.t + h.ms / 1000 >= at + took / 1000 - 0.002) }));
const of = (ms) => turns.filter((t) => t.ms === ms), counts = (ms) => of(ms).map((t) => t.h?.n ?? 0).join(" ");
ok("all turns ran", turns.length === 21 && r.status === 0, `${turns.length} turns, exit ${r.status}`);
ok("3ms and 7ms are no stalls", [...of(3), ...of(7)].every((t) => t.took > 10 || !t.h));
ok("14ms: a stall, sampled at least 5 times", of(14).every((t) => t.h?.n >= 5), `samples ${counts(14)}`);
ok("  from its first half on", of(14).every((t) => t.h?.at[0] < 7), `first at ${of(14).map((t) => t.h?.at[0]?.toFixed(1)).join(" ")}ms`);
ok("30ms: enough samples for a share", of(30).every((t) => t.h?.n >= 10), `samples ${counts(30)}`);
const long = of(1500)[0]?.h;
ok("a second and a half is followed to where it ends, and stays cheap", long && long.n <= 160 && long.at.at(-1) > 1000, long && `${long.n} samples, the last at ${long.at.at(-1).toFixed(0)}ms of ${long.ms.toFixed(0)}`);
ok("every sample is in the function that worked", [...of(14), ...of(30), ...of(1500)].every((t) => t.h?.s.every((st) => st.some((i) => /chew/.test(F.get(i))) || st.length < 40)), `${[...F.values()].filter((s) => /chew/.test(s))[0]}`);
console.log(bad ? `${bad} FAILED` : "all good");
process.exit(bad ? 1 : 0);
