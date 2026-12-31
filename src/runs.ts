// Which recording a name means. Runs of every session on this machine lie in one folder, so a word that merely occurs
// in a label ("before" in "notes-before") can belong to another project, a day ago: it is offered, never taken. A run
// that is taken says whose it is.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const STAMP = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z_/;
/** What a run was called when it was recorded: its folder's name without the time in front. */
export const labelOf = (name: string) => name.replace(STAMP, "");
/** A label as it can stand in a folder's name. */
export const safeLabel = (label?: string) => (label ?? "run").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 60);
const startedAt = (name: string) => { const m = STAMP.exec(name); return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN; };
export function ago(ms: number): string {
  const m = ms / 60_000;
  return m < 1 ? "just now" : m < 60 ? `${Math.floor(m)} min ago` : m < 48 * 60 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)} days ago`;
}

/** Left in a run as it starts: what was recorded. */
export function writeAbout(dir: string, about: { app?: string; what?: string }) {
  try { writeFileSync(join(dir, "about.json"), JSON.stringify(about)); } catch { /* run dir gone */ }
}
/** The app a run is of, "" when it does not say (a bare rect; older runs say it only where the app was listened to or probed). */
export function appOf(dir: string): string {
  try { const a = JSON.parse(readFileSync(join(dir, "about.json"), "utf8")); return a.app ?? a.what ?? ""; } catch { /* an older run */ }
  try { const l = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n", 1)[0]; const a = JSON.parse(l).apps?.[0]; if (a) return String(a); } catch { /* not listened to */ }
  try { return String(/"name":"([^"]+)"/.exec(readFileSync(join(dir, "stalls.json"), "utf8").slice(0, 300))?.[1] ?? ""); } catch { return ""; }
}
/** When this server came up: a run older than that may be the same agent's, from before a restart. */
const SINCE = Date.now() - process.uptime() * 1000;
/** One line for the head of a report: the run's name, its app, and, when this session did not record it, that and when it was. */
export function headline(dir: string, mine: boolean, also = 0): string {
  const name = basename(dir), app = appOf(dir), t = startedAt(name);
  return [`run ${name}`, app, mine ? "" : `recorded ${Number.isNaN(t) ? "earlier" : ago(Date.now() - t)}${t > SINCE ? " by another session" : ", before this session began"}`, also > 0 ? `the newest of ${also + 1} with that label` : ""].filter(Boolean).join(" · ");
}

export type Found = { dir: string; also: number } | { error: string };
/**
 * The run a caller names: the name a reply gave, a label exactly as it was given (this session's own runs first, then
 * the newest of anyone's), or a path (the tests, and the-eye's own development). Anything less is an error that lists
 * what comes close and what this session has recorded.
 */
export function findRun(root: string, ref: string, mine: (name: string) => boolean): Found {
  if (ref.includes("/")) return existsSync(ref) ? { dir: ref.endsWith(".csv") ? dirname(ref) : ref, also: 0 } : { error: `nothing at ${ref}` };
  let all: string[] = [];
  try { all = readdirSync(root).filter((d) => STAMP.test(d)).sort().reverse(); } catch { /* nothing recorded yet */ }
  if (all.includes(ref)) return { dir: join(root, ref), also: 0 };
  // A probe's own folder (<label>_probe) and the folder of a still look hold no recording.
  const recorded = (d: string) => existsSync(join(root, d, "frames.csv"));
  const want = safeLabel(ref).toLowerCase(), hits = all.filter((d) => labelOf(d).toLowerCase() === want && (recorded(d) || ref.endsWith("_probe")));
  const own = hits.filter(mine), use = own.length ? own : hits;
  if (use.length) return { dir: join(root, use[0]), also: use.length - 1 };
  const line = (d: string) => `  ${d}${appOf(join(root, d)) ? ` · ${appOf(join(root, d))}` : ""} · ${ago(Date.now() - startedAt(d))}${mine(d) ? "" : " · not this session's"}`;
  const near = all.filter((d) => labelOf(d).toLowerCase().includes(want) && !d.endsWith("_probe") && recorded(d)).slice(0, 5), here = all.filter((d) => mine(d) && !near.includes(d) && !d.endsWith("_probe") && recorded(d)).slice(0, 8);
  return { error: [`no run is called "${ref}".`, near.length ? `close to it (name one in full to open it):\n${near.map(line).join("\n")}` : "",
    here.length ? `this session's runs, newest first:\n${here.map(line).join("\n")}` : "this session has recorded nothing yet"].filter(Boolean).join("\n") };
}
