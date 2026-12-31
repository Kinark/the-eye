// bun test/guard.mjs — the plugin's hook (hooks/guard.ts): what it turns away and what it lets through, then the
// hook as Claude Code runs it (JSON on stdin, a verdict on stdout). No screen, no input.
import { spawnSync } from "node:child_process";
import { decide } from "../hooks/guard.ts";

let failed = 0, n = 0;
const want = (what, ok, got) => { n++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `  (got ${JSON.stringify(got)?.slice(0, 160)})`}`); if (!ok) failed++; };
const sh = (command) => ({ tool_name: "Bash", tool_input: { command } });
const read = (file_path) => ({ tool_name: "Read", tool_input: { file_path } });
const away = { home: false }, home = { home: true };
const no = (what, call, env = away, re = /no pictures/) => { const r = decide(call, env); want(`turned away: ${what}`, !!r && re.test(r), r); };
const yes = (what, call, env = away) => { const r = decide(call, env); want(`let through: ${what}`, r === null, r); };

// Pictures: taking one, opening one, reading its pixels. The same in a checkout of the-eye.
no("Read of a png", read("/tmp/peek0.png"));
no("Read of a JPG", read("/Users/x/Desktop/shot.JPG"), home);
no("screencapture", sh("screencapture -x -R606,0,300,50 /tmp/peek0.png"));
no("screencapture after other commands", sh("swift /tmp/chord.swift 18; sleep 1.5; /usr/sbin/screencapture -x /tmp/a.png"), home);
no("screencapture in a script being written", sh("cat > shots.sh <<'EOF'\nfor n in 1 2; do\n  screencapture -x $n.png\ndone\nEOF"));
no("the helper asked for a frame", sh("bin/eye-capture snapshot --rect 0,0,10,10 --out /tmp/a.png"));
no("PIL", sh("python3 - <<'E'\nfrom PIL import Image\nim = Image.open('/tmp/a.png')\nE"));
no("PIL through context-mode", { tool_name: "mcp__context-mode__ctx_execute", tool_input: { language: "python", code: "from PIL import Image" } });
no("a capture API in a Swift script", sh("cat > /tmp/g.swift <<'EOF'\nlet i = CGWindowListCreateImage(.null, .optionAll, 0, [])\nEOF"));
no("a batch that takes one", { tool_name: "mcp__plugin_context-mode_context-mode__ctx_batch", tool_input: { commands: ["ls", "screencapture -x /tmp/a.png"], queries: ["x"] } });
yes("grep for the word", sh("grep -n screencapture src/index.ts"));
yes("the helper's other subcommands", sh("bin/eye-capture displays"));
yes("an ordinary Read", read("/Users/x/app/Sources/View.swift"));
yes("an ordinary build", sh("xcodebuild -scheme Nootch build 2>&1 | tail -5"));
yes("resizing an icon", sh("sips -z 64 64 icon.png --out icon64.png"));
yes("a picture, with the user's switch", read("/tmp/peek0.png"), { pictures: true, home: false });

// The files of a run: eye_report reads them, except in a checkout of the-eye.
const runs = "/Users/x/Library/Caches/the-eye/runs/2026-11-27T06-51-07-700Z_nook";
no("a run folder listed", sh(`cd ${runs} && ls | head`), away, /eye_report/);
no("probe.ndjson parsed by hand", sh(`python3 -c "import json; [json.loads(l) for l in open('probe.ndjson')]"`), away, /eye_report/);
no("frames.csv through awk", sh("awk -F, 'NR>1 {print $1,$11}' frames.csv | head"), away, /eye_report/);
no("Read of a run file", read(`${runs}/under.txt`), away, /eye_report/);
no("a run file through context-mode", { tool_name: "mcp__context-mode__ctx_execute", tool_input: { language: "python", code: "print(1)", file: `${runs}/frames.csv` } }, away, /eye_report/);
yes("a trace the caller asked to keep", sh(`xcrun xctrace export --input "/Users/x/Library/Caches/the-eye/traces/2026-12-31T00-37-04-462Z_land.trace" --toc`));
yes("and deleting it", sh("rm -rf ~/Library/Caches/the-eye/traces/2026-12-31T00-37-04-462Z_land.trace"));
yes("a run folder, in a checkout of the-eye", sh(`cd ${runs} && head -3 frames.csv`), home);
yes("a run folder, with the user's switch", sh(`cd ${runs} && ls`), { files: true, home: false });
yes("the repo is recognised as home", { ...sh("head -3 frames.csv"), cwd: new URL("../src", import.meta.url).pathname }, {});
no("another folder is not", { ...sh("head -3 frames.csv"), cwd: "/tmp" }, {}, /eye_report/);

// As Claude Code runs it.
const hook = (call, env = {}) => spawnSync(process.execPath, [new URL("../hooks/guard.ts", import.meta.url).pathname], { input: JSON.stringify(call), encoding: "utf8", env: { ...process.env, THE_EYE_PICTURES: "", THE_EYE_FILES: "", ...env } });
let r = hook({ ...read("/tmp/a.png"), cwd: "/tmp", hook_event_name: "PreToolUse" });
let o = {}; try { o = JSON.parse(r.stdout); } catch { /* shown below */ }
want("the hook denies with a reason", r.status === 0 && o.hookSpecificOutput?.permissionDecision === "deny" && /eye_snapshot/.test(o.hookSpecificOutput.permissionDecisionReason), r.stdout + r.stderr);
r = hook({ ...sh("ls -la"), cwd: "/tmp" });
want("the hook is silent on anything else", r.status === 0 && r.stdout === "", r.stdout + r.stderr);
r = hook({ ...read("/tmp/a.png"), cwd: "/tmp" }, { THE_EYE_PICTURES: "1" });
want("THE_EYE_PICTURES=1 lifts it", r.status === 0 && r.stdout === "", r.stdout);
r = spawnSync(process.execPath, [new URL("../hooks/guard.ts", import.meta.url).pathname], { input: "not json", encoding: "utf8" });
want("a call it cannot read passes", r.status === 0 && r.stdout === "", r.stdout + r.stderr);

console.log(`\n${n - failed}/${n} ok`);
process.exit(failed ? 1 : 0);
