// bun test/stacks.mjs — what the main thread was doing between two moments (src/stacks.ts), on made-up samples: the
// names both sources spell differently, busy time and its bursts, the app's own code, the paths, one word followed.
// No screen, no input.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bare, culprit, doingThen, frame, howMany, loadSamples, shareOf, stacksText } from "../src/stacks.ts";

let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${cond ? "" : ` — ${got}`}`); };
const same = (what, a, b) => ok(what, a === b, `${JSON.stringify(a)}, wanted ${JSON.stringify(b)}`);

for (const [full, short] of [
  ["closure #1 (Swift.Double) -> () in SwiftUI.NSHostingView.layout() -> ()", "NSHostingView.layout()"],
  ["closure #1 in NSHostingView.layout()", "NSHostingView.layout()"],
  ["@objc NSHostingView.layout()", "NSHostingView.layout()"],
  ["(extension in SwiftUI):SwiftUI.ViewGraphRootValueUpdater.render(interval: Swift.Double, targetTimestamp: SwiftUI.Time?) -> ()", "ViewGraphRootValueUpdater.render(interval:targetTimestamp:)"],
  ["SwiftUI.(GraphBox in _0A1B2C3D4E5F60718293A4B5C6D7E8F9).updateValue() -> ()", "GraphBox.updateValue()"],
  ["generic specialization <SwiftUI.Text> of static SwiftUI.App.main() -> ()", "static App.main()"],
  ["function signature specialization <Arg[0] = Existential To Protocol Constrained Generic> of SwiftUI.runApp<A where A: SwiftUI.App>(A) -> Swift.Never", "runApp()"],
  ["specialized ToolbarBridge.makeStorage(in:from:strategy:)", "ToolbarBridge.makeStorage(in:from:strategy:)"],
  ["protocol witness for View.body.getter in conformance InspectorStepper", "View.body"],
  ["Demo.StageLayout.sizeThatFits(proposal: SwiftUI.ProposedViewSize, subviews: SwiftUI.LayoutSubviews, cache: inout ()) -> __C.CGSize", "Demo.StageLayout.sizeThatFits(proposal:subviews:cache:)"],
  ["Demo.ValueField.body.getter : some", "Demo.ValueField.body"],
  ["-[NSToolbarView layout]", "-[NSToolbarView layout]"],
  ["AG::Graph::update_attribute(AG::data::ptr<AG::Node>, unsigned int)", "AG::Graph::update_attribute()"],
  ["<deduplicated_symbol>", "<deduplicated_symbol>"],
  ["closure #1 (__C.NSCursor) -> () in default argument 1 of Demo.WindowPointer.init(current: () -> __C.NSCursor) -> Demo.WindowPointer", "Demo.WindowPointer.init"],
]) same(`name: ${full.slice(0, 60)}`, bare(full), short);

// A run: 1s, idle but for 60ms at 0.40s (the toolbar) and 20ms at 0.70s (the app's own layout), under 60 frames of plumbing.
const deep = Array.from({ length: 60 }, (_, i) => [`AG::Graph::UpdateStack::update${i}()`, "AttributeGraph"]);
const F = [["main", "Demo"], ["-[NSApplication run]", "AppKit"], ["CA::Transaction::commit()", "QuartzCore"], ["-[NSToolbarView layout]", "AppKit"], ["-[NSToolbarView _addView:]", "AppKit"],
  ["StageLayout.sizeThatFits(proposal:subviews:cache:)", "Demo.debug.dylib"], ["swift_retain", "libswiftCore.dylib"], ...deep];
const rest = deep.map((_, i) => 7 + i), T0 = 5000;
const S = (t, inner) => [T0 + t, [6, ...rest, ...inner, 2, 1, 0]];
const samples = [];
for (let i = 0; i < 60; i++) samples.push(S(0.4 + i / 1000, i < 40 ? [4, 3] : [3]));
for (let i = 0; i < 20; i++) samples.push(S(0.7 + i / 1000, [5]));
const dir = mkdtempSync(join(tmpdir(), "eye-stacks-"));
writeFileSync(join(dir, "profile.json"), JSON.stringify({ start_wall: T0, frames: F, samples, hitches: [] }));
const run = loadSamples(dir, 1000, T0);
ok("the profile is read, the app known by its debug dylib", run.length === 1 && run[0].app === "Demo" && run[0].every_ms === 1, JSON.stringify(run.map((x) => [x.app, x.every_ms])));
const has = (what, out, ...needles) => { const miss = needles.filter((n) => (n.startsWith("!") ? out.includes(n.slice(1)) : !out.includes(n))); ok(what, !miss.length, `${miss.join(" | ")}\n${out}`); };
const a = stacksText(run, 1, { from_s: 0.35, to_s: 0.5 });
has("a stretch: how busy, when, and with what", a, "busy 60ms (40%)", "ms busy in each 5ms from 0.35s: 0 0 0 0 0 0 0 0 0 0 5", "60ms 100%  -[NSToolbarView layout] [AppKit]", "40ms  67%  -[NSToolbarView _addView:]", "own code hardly ran", "innermost: swift_retain", "!CA::Transaction");
has("another stretch: the app's own code", stacksText(run, 1, { from_s: 0.65, to_s: 0.8 }), "busy 20ms", "Demo's own code", "StageLayout.sizeThatFits(proposal:subviews:cache:)", "● StageLayout", "!NSToolbarView");
has("one word followed through all of it", stacksText(run, 1, { match: ["_addview"] }), 'with "_addview" on the stack: 40ms, 50% of that');
has("a word that is on no stack", stacksText(run, 1, { match: ["sidebar"] }), 'nothing on the stack was called "sidebar"');
has("nothing ran: said, with where it did", stacksText(run, 1, { from_s: 0.5, to_s: 0.6 }), "it did not run at all", "Last before: 0.46s", "Next: 0.70s");
has("in one line, for a menu entry", doingThen(run, 0.35, 0.5), "busy 60ms of 150ms", "-[NSToolbarView layout] 100%");
same("nothing to say when nobody was sampling", doingThen([], 0, 1), "");
has("no source at all: how to get one", stacksText([], 1, {}), "nobody was sampling it", "profile:true");

// The probe's own file: only overrunning turns, each sample with its moment (new) or without (older runs).
for (const at of [',"at":[12,20,28]', ""]) {
  const d = mkdtempSync(join(tmpdir(), "eye-stacks-probe-"));
  writeFileSync(join(d, "probe.ndjson"), ['{"k":"S","id":"p","pid":1,"t":1000,"stall_ms":12,"stacks":true}',
    '{"k":"F","i":0,"s":"swift_retain","b":"libswiftCore.dylib","a":0}', '{"k":"F","i":1,"s":"Demo.(Reel in _0A1B2C3D4E5F60718293A4B5C6D7E8F9).reload() -> ()","b":"Demo","a":1}', '{"k":"F","i":2,"s":"main","b":"Demo","a":1}',
    `{"k":"H","t":1000.5,"ms":36,"n":3${at},"s":[[0,1,2],[0,1,2],[0,1,2]]}`].join("\n"));
  const p = loadSamples(d, 1000, T0);
  has(`the probe's stalls${at ? "" : " (an older run)"}`, stacksText(p, 1, { from_s: 0.45, to_s: 0.6 }), "busy 36ms (24%)", "only of the turns that overran", "36ms       Reel.reload()", "only 3 samples, too few to tell shares", "!100%", "!Demo.Reel");
  has("  and where it saw nothing it says that is not idleness", stacksText(p, 1, { from_s: 0.1, to_s: 0.2 }), "samples nothing else", "profile:true samples the rest too");
}

// Whom a stack points at (leaf first). Every main-thread stack of a SwiftUI app begins in $main(): that blames nobody.
const APP = "Demo.debug.dylib", root = [["-[NSApplication run]", "AppKit"], ["static SwiftUI.App.main() -> ()", "SwiftUI"], ["static Demo.DemoApp.$main() -> ()", APP], ["__debug_main_executable_dylib_entry_point", APP], ["main", "Demo"], ["start", "dyld"]];
const who = (...top) => JSON.stringify(culprit([...top, ...root].map(([s, b]) => frame(s, b, b === APP || b === "Demo"))));
const squircle = ["closure #1 (Swift.Int) -> __C.CGPoint in Demo.StageSquircle.path(in: __C.CGRect) -> SwiftUI.Path", APP], map = ["generic specialization <Swift.Int, __C.CGPoint> of (extension in Swift):Swift.Collection.map<A, B>((A.Element) throws(B) -> A) throws(B) -> [A]", APP];
same("the deepest function of the app's own", who(["swift_retain", "libswiftCore.dylib"], squircle, ["Demo.Stage.body.getter : some", APP]), '{"own":"StageSquircle.path(in:)"}');
same("  not the system's code the compiler copied into the app", who(map, squircle), '{"own":"StageSquircle.path(in:)"}');
same("  unless there is nothing else of the app's", who(map), '{"own":"Collection.map"}');
same("none of the app's own: what the frameworks were at, never $main()", who(["swift_retain", "libswiftCore.dylib"], ["-[NSToolbarView _addView:]", "AppKit"], ["-[NSToolbarView layout]", "AppKit"], ["CA::Transaction::commit()", "QuartzCore"]), '{"sys":"-[NSToolbarView layout] [AppKit]"}');
same("nothing but plumbing: nobody", who(["CA::Transaction::commit()", "QuartzCore"]), "{}");
same("one of one is not 100%", shareOf(1, 1), "1 of 1");
same("  nor one of three 33%", shareOf(1, 3), "1 of 3");
same("  ten are enough", shareOf(4, 10), "40%");
same("too few is said", `${howMany(1)} / ${howMany(12)}`, "1 sample, too few to tell shares / 12 samples");
console.log(bad ? `${bad} FAILED` : "all good");
process.exit(bad ? 1 : 0);
