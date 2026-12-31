// The plugin's PreToolUse hook: the screen is read through the eye's tools, in words. Two things are turned away before
// they run, each with what to do instead:
//   1. a picture of the screen: taking one, opening one, reading its pixels;
//   2. the files of a run opened by hand instead of through eye_report;
// (A call that plans too far ahead is the server's to refuse, src/course.ts, so that every client is held to it.)
// `decide` is pure (test/guard.mjs); the bottom of the file is the hook itself: JSON on stdin, a verdict on stdout.
// The user's own switches, in the environment Claude Code starts with: THE_EYE_PICTURES=1 lifts 1, THE_EYE_FILES=1
// lifts 2. A checkout of the-eye itself is exempt from 2: its analyzers are developed against those files.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Call = { tool_name?: string; tool_input?: any; cwd?: string };
export type Env = { pictures?: boolean; files?: boolean; home?: boolean };

const PICTURE = /\.(png|jpe?g|gif|webp|tiff?|bmp|heic|heif|avif|icns|psd|rgba)$/i;
/** A word where the shell runs it: at the start, or after ; & | ( ` or a newline (so `grep screencapture` passes). */
const run = (name: string) => new RegExp(`(?:^|[;&|(\`\\n]|\\$\\(|\\b(?:sudo|exec|time|xargs|env)\\s)\\s*(?:\\S*/)?${name}(?=\\s|$)`, "m");
const TAKES: [RegExp, string][] = [
  [run("screencapture"), "screencapture"],
  [new RegExp(run("eye-capture").source + "\\s+(?:snapshot|capture|raw)\\b", "m"), "eye-capture"],
  [/\b(CGWindowListCreateImage|CGDisplayCreateImage|SCScreenshotManager|CGDisplayStream|SCStream(Configuration)?\s*\()/, "a screen capture API"],
  [/\bosascript\b[^\n]*\bscreen ?shot\b/i, "a screenshot script"],
];
const READS: [RegExp, string][] = [
  [/\bfrom\s+PIL\b|\bimport\s+PIL\b|\bImage\.open\s*\(/, "PIL"],
  [/\bcv2\.imread\b|\bimageio\b[^\n]*\bimread\b|\bskimage\.io\b|\bmatplotlib\.image\b|\bplt\.imread\b/, "an image library"],
  [/\b(CGImageSourceCreateWith|NSBitmapImageRep\s*\(|NSImage\s*\(\s*contentsOf|CIImage\s*\(\s*contentsOf)/, "an image decoder"],
  [/\b(sharp|jimp|pngjs|upng|pillow)\b[^\n]*\.(png|jpe?g)\b/i, "an image library"],
];
const RUN_FILES = /Caches\/the-eye\/runs|\bTHE_EYE_(DIR|RUN_DIR|LIVE)\b|\bprobe\.ndjson\b|\bframes\.csv(\.live\.json|\.meta\.json)?\b|\bstalls\.json\b/;

const NO_PICTURE = (what: string) =>
  `the-eye: no pictures (${what}). What is on screen is read for you, in words and numbers:\n` +
  `- eye_snapshot {rect} or {app}: the text sizes, contrast, alignment, gaps and corner shapes of what is there now, with the element tree and every frame in points. shapes:true adds each flat area with its bounds and colour (how wide, how tall, where it starts).\n` +
  `- eye_inspect {rect} or {x,y}: the elements and their frames.\n` +
  `- eye_drive: what moved, how far, how fast and by what, and where each thing came to rest.\n` +
  `If none of them answers the question, say which measurement is missing and stop there.`;
const NO_FILES =
  `the-eye: a run is read with eye_report, not from its files. eye_report {} is the menu of the open session's run (run:"<name>" for another).\n` +
  `- open:"M" the motions, "S" the main-thread stalls, "F" the functions blamed, "L" the layers that moved, "C" CPU & energy, "X" the other readings; open:"L3" one of them with everything around it.\n` +
  `- find:"…" in plain words (freeze after 2s, most cpu, the layer's name).\n` +
  `- view:"timeline" the frames in bins (bin_ms, from_s, to_s) · view:"probe" every layer, layer_id one layer tick by tick · view:"stacks" what the main thread was doing from_s to to_s · view:"explain" the worst gaps with their cause · runs:[…] two runs side by side.\n` +
  `If what you need is not in there, say what is missing and stop there.`;

/** True inside a checkout of the-eye. */
export function atHome(cwd?: string): boolean {
  for (let d = cwd ?? "", n = 0; d && n < 12; n++) {
    try { if (existsSync(join(d, "swift", "EyeCapture.swift")) && JSON.parse(readFileSync(join(d, "package.json"), "utf8")).name === "the-eye") return true; } catch { /* not here */ }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return false;
}

/** The text a call would run, and the file it would open. */
function parts(c: Call): { path?: string; shell?: string } {
  const i = c.tool_input ?? {}, t = c.tool_name ?? "";
  if (t === "Read") return { path: String(i.file_path ?? "") };
  if (t === "Bash") return { shell: String(i.command ?? "") };
  if (/ctx_batch$/.test(t)) return { shell: (i.commands ?? []).join("\n") };
  if (/ctx_execute$/.test(t)) return { shell: String(i.code ?? ""), path: i.file ? String(i.file) : undefined };
  if (/ctx_index$/.test(t)) return { path: String(i.path ?? "") };
  return {};
}

/** Why this call is turned away, or null when it may run. */
export function decide(c: Call, env: Env = {}): string | null {
  const { path, shell } = parts(c);
  if (!env.pictures) {
    if (path && PICTURE.test(path)) return NO_PICTURE("a picture is not opened");
    if (shell) {
      for (const [re, what] of TAKES) if (re.test(shell)) return NO_PICTURE(`${what} takes one`);
      for (const [re, what] of READS) if (re.test(shell)) return NO_PICTURE(`${what} reads one`);
    }
  }
  if (!env.files && !(env.home ?? atHome(c.cwd))) {
    if ((path && RUN_FILES.test(path)) || (shell && RUN_FILES.test(shell))) return NO_FILES;
  }
  return null;
}

if (import.meta.main) {
  let why: string | null = null;
  try {
    const call = JSON.parse(await Bun.stdin.text()) as Call;
    why = decide(call, { pictures: process.env.THE_EYE_PICTURES === "1", files: process.env.THE_EYE_FILES === "1" });
  } catch { /* a call that cannot be read is not ours to judge */ }
  if (why) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } }));
}
