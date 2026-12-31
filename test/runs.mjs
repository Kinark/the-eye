// bun test/runs.mjs — which recording a name means (src/runs.ts), in a folder of its own: this session's runs before
// anyone's, a label exactly or not at all, and a run of another session said to be one. No screen, no input.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { appOf, findRun, headline, labelOf, safeLabel, writeAbout } from "../src/runs.ts";

let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${cond ? "" : ` — ${typeof got === "string" ? got : JSON.stringify(got)}`}`); };
const root = mkdtempSync(join(tmpdir(), "eye-runs-")), mine = new Set();
const mk = (hoursAgo, label, o = {}) => {
  const name = `${new Date(Date.now() - hoursAgo * 3600_000).toISOString().replace(/[:.]/g, "-")}_${safeLabel(label)}`, dir = join(root, name);
  mkdirSync(dir);
  if (!o.empty) writeFileSync(join(dir, "frames.csv"), "t\n");
  if (o.app) writeAbout(dir, { app: o.app });
  if (o.mine) mine.add(name);
  return name;
};
const isMine = (d) => mine.has(d), find = (ref) => findRun(root, ref, isMine), got = (f) => ("dir" in f ? basename(f.dir) : f.error);

const notes = mk(26, "notes-before", { app: "TextEdit" }), spaced = mk(25, "my notes before", { app: "TextEdit" });
mk(24, "before_probe");
const quietOld = mk(5, "quiet", { app: "NOOTCH!-Dev" }), quiet = mk(2, "quiet", { app: "MacBox", mine: true }), quietNew = mk(1, "quiet", { app: "Finder" });
const final = mk(0.5, "final", { app: "MacBox", mine: true }), final2 = mk(0.4, "final2", { app: "MacBox", mine: true });
mk(0.3, "glance", { empty: true, mine: true });

const f = find("before");
ok("a word inside another session's label is not that run", "error" in f, got(f));
ok("  what comes close is offered, with its app and age", f.error?.includes(`${notes} · TextEdit · 26h ago · not this session's`) && f.error.includes(spaced), f.error);
ok("  and what this session has recorded", f.error?.includes(`${final} · MacBox · 30 min ago`) && !f.error.includes("glance") && !f.error.includes("before_probe\n"), f.error);
ok("the whole name", got(find(notes)) === notes, got(find(notes)));
ok("a label exactly: final is not final2", got(find("final")) === final && got(find("final2")) === final2, got(find("final")));
ok("this session's own before a newer one of another's", got(find("quiet")) === quiet && find("quiet").also === 0, got(find("quiet")));
ok("a label as it was given, spaces and all", got(find("my notes before")) === spaced, got(find("my notes before")));
mine.clear();
const q = find("quiet");
ok("nobody's here: the newest, and how many there are", got(q) === quietNew && q.also === 2, q);
ok("the head of a report says whose it is", /^run \S+_quiet · Finder · recorded (59 min|1h) ago, before this session began · the newest of 3 with that label$/.test(headline(q.dir, false, q.also)), headline(q.dir, false, q.also));
const other = mk(-0.0001, "theirs", { app: "Finder" });
ok("  one that began since is another session's", headline(join(root, other), false) === `run ${other} · Finder · recorded just now by another session`, headline(join(root, other), false));
ok("  and leaves it out for this session's own", headline(join(root, final), true) === `run ${final} · MacBox`, headline(join(root, final), true));
ok("a folder that holds no recording is not one", "error" in find("glance"), got(find("glance")));
const heard = mk(3, "older"); writeFileSync(join(root, heard, "events.jsonl"), '{"event":"ready","apps":["Notes"],"t":1}\n{"event":"x"}\n');
ok("an older run's app, from what was listened to", appOf(join(root, heard)) === "Notes", appOf(join(root, heard)));
ok("a label without its time", labelOf(notes) === "notes-before");
ok("an empty folder of runs", /recorded nothing yet/.test(findRun(join(root, "nowhere"), "x", isMine).error));
console.log(bad ? `${bad} FAILED` : "all good");
process.exit(bad ? 1 : 0);
