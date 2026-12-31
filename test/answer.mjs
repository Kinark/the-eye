// bun test/answer.mjs — was the press answered? The rules of src/answer.ts on made-up readings, and how a wing is cut
// at its presses. No screen, no input.
import { ambientBefore, binOf, dead, diffLook, diffText, isEmpty, judge, treeChanges, withoutAmbient } from "../src/answer.ts";
import { acts, parseWing, reaches, stretches } from "../src/wing.ts";

let bad = 0;
const ok = (what, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${what}${cond || got === undefined ? "" : `\n     got ${JSON.stringify(got)}`}`); };

// A 50ms bin ending at `t` with the places that changed in it (none = a still screen).
const bin = (t, ...at) => ({ t, at });
const still = (from, to) => { const L = []; for (let t = from; t < to - 1e-9; t += 0.05) L.push(bin(t)); return L; };
const T = 100;
const button = { t: T, wall: 5000, what: 'Button "Open"', role: "AXButton", label: "Open", frame: [100, 100, 80, 24] };
const own = [102, 102, 178, 122], popup = [300, 200, 600, 420];
const quiet = still(T - 0.5, T + 0.02);

ok("nothing yet: ask again", judge(button, { bins: quiet, events: [] }) === null);
{
  const v = judge(button, { bins: [...quiet, bin(T + 0.09, popup)], events: [] });
  ok("a change elsewhere is an answer, and is timed", v?.state === "answered" && Math.abs(v.ms - 90) < 1, v);
}
{
  const bins = [...quiet, bin(T + 0.07, own), bin(T + 0.12), bin(T + 0.17, own)];
  ok("a button that only lights up has not answered yet", judge(button, { bins, events: [] }) === null);
  const v = judge(button, { bins, events: [], over: true });
  ok("…and when time is up it never did", v?.state === "lit" && dead(v), v);
}
{
  const v = judge(button, { bins: [...quiet, ...still(T + 0.07, T + 0.8)], events: [], over: true });
  ok("not one pixel: no answer", v?.state === "none" && dead(v), v);
}
{
  const v = judge({ ...button, role: "AXGroup", what: "Canvas" }, { bins: [...quiet, bin(T + 0.07, own)], events: [] });
  ok("a canvas answers inside itself", v?.state === "answered", v);
}
{
  // The unhover of something crossed on the way is still fading when the finger goes down.
  const fade = [40, 60, 90, 80], bins = [...still(T - 0.5, T - 0.2), bin(T - 0.15, fade), bin(T - 0.1, fade), bin(T - 0.05, fade), bin(T + 0.0, fade), bin(T + 0.05, fade), bin(T + 0.1, fade)];
  ok("what was already moving is not an answer", judge(button, { bins, events: [] }) === null);
  const v = judge(button, { bins, events: [], over: true });
  ok("…it only says that it cannot tell, and that stops nothing", v?.state === "unclear" && !dead(v), v);
  ok("…but a change outside it is one", judge(button, { bins: [...bins, bin(T + 0.15, popup)], events: [] })?.state === "answered");
}
{
  const clock = [900, 10, 940, 24], before = [];
  for (let i = 80; i > 0; i--) before.push(i % 4 ? bin(T - i / 20) : bin(T - i / 20, clock));
  const ambient = ambientBefore(before, T, []);
  ok("one place that changes by itself is one place", ambient.length === 1, ambient);
  ok("what changed after a press is somebody's doing", ambientBefore(before, T, [[T - 5, T]]).length === 0);
  ok("a change over the whole window is not a habit", ambientBefore([bin(T - 2, [0, 0, 1000, 600])], T, [], 600000).length === 0);
  const v = judge(button, { bins: [...before, bin(T + 0.05, own, clock), bin(T + 0.3, clock)], events: [], ambient, over: true });
  ok("a clock ticking after the press is not an answer, not even together with the button's own light", v?.state === "lit" && dead(v), v);
  ok("a popup beside the clock is", judge(button, { bins: [...before, bin(T + 0.2, clock, popup)], events: [], ambient })?.state === "answered");
  const canvas = judge({ ...button, role: "AXWindow", what: "Window", frame: [0, 0, 1000, 600] }, { bins: [...before, bin(T + 0.2, clock)], events: [], ambient, over: true });
  ok("nor for a press on the empty window around it", canvas?.state !== "answered", canvas);
}
{
  const wave = [500, 300, 700, 340], bins = [...Array.from({ length: 20 }, (_, i) => bin(T - 1 + i / 20 + 0.01, wave)), bin(T + 0.04, wave), ...Array.from({ length: 12 }, (_, i) => bin(T + 0.1 + i / 20))];
  const v = judge(button, { bins, events: [], ambient: [wave], over: true });
  ok("Pause: the answer is that something stopped", v?.state === "answered" && /stopped/.test(v.why), v);
}
ok("the place that changed is named by what was there", /\(StaticText "Count: 0"\)/.test(judge(button, { bins: [...quiet, bin(T + 0.09, [518, 78, 560, 94])], events: [], look: { rows: [{ r: "Group", l: "All", f: [0, 0, 800, 600], w: 0 }, { r: "StaticText", l: "Count: 0", f: [520, 80, 60, 16], w: 0 }] } })?.why ?? ""));
ok("the display's corner is added", JSON.stringify(binOf([5, 10, 20, 30, 40, 1, 2, 3, 4], [1500, 0])) === JSON.stringify({ t: 5, at: [[1510, 20, 1530, 40], [1501, 2, 1503, 4]] }));

// What the app says.
const said = (event, dt, more = {}) => ({ event, t: 5000 + dt, text: `${event} App`, ...more });
{
  const v = judge(button, { bins: quiet, events: [said("window-opened", 0.084, { text: 'window-opened App dialog "Save as" [Cancel | Save]' })] });
  ok("a dialog is an answer, with its words", v?.state === "answered" && Math.round(v.ms) === 84 && /Save as/.test(v.why), v);
}
ok("what it said before the press is not", judge(button, { bins: quiet, events: [said("window-opened", -0.2)] }) === null);
ok("the button taking the focus is not", judge(button, { bins: quiet, events: [said("focus-moved", 0.02, { kind: "Button", title: "Open" })] }) === null);
ok("the focus going to a field is", judge(button, { bins: quiet, events: [said("focus-moved", 0.02, { kind: "TextField", title: "Name" })] })?.state === "answered");
ok("a counter that was running anyway is not", judge(button, { bins: quiet, events: [said("value-changed", -1, { el: 7 }), said("value-changed", 0.1, { el: 7 })] }) === null);
ok("a value nobody else was changing is", judge(button, { bins: quiet, events: [said("value-changed", -1, { el: 7 }), said("value-changed", 0.1, { el: 8 })] })?.state === "answered");

// The pressed thing itself.
const self = (was, now, more = {}) => ({ known: true, gone: false, was, now, ...more });
ok("its own value changed", judge(button, { bins: quiet, events: [], self: self({ value: "0" }, { value: "1" }) })?.state === "answered");
ok("it renamed itself", /Pause/.test(judge(button, { bins: quiet, events: [], self: self({ title: "Play" }, { title: "Pause" }) })?.why ?? ""));
ok("it went away", judge(button, { bins: quiet, events: [], self: self({ title: "Open" }, {}, { gone: true }) })?.state === "answered");
{
  const v = judge({ ...button, role: "AXRadioButton" }, { bins: quiet, events: [], self: self({ value: "1" }, { value: "1" }), over: true });
  ok("a tab that was already selected owes nothing", v?.state === "held" && !dead(v), v);
}
ok("a field that has the focus owes nothing", judge({ ...button, role: "AXTextField" }, { bins: quiet, events: [], self: self({ focused: true }, { focused: true }) })?.state === "held");

// Two looks at the app.
const it = (r, l, f, more = {}) => ({ r, l, f, w: 0, ...more });
const a = { rows: [it("Window", "Main", [0, 0, 800, 600]), it("Button", "Open", [100, 100, 80, 24]), it("StaticText", "Count: 1", [20, 20, 60, 16]), it("CheckBox", "Wrap", [20, 60, 60, 16], { v: "0" }), it("Button", "Undo", [200, 100, 60, 24], { d: true })] };
{
  const b = { rows: [it("Window", "Main", [0, 0, 800, 600]), it("Button", "Open", [100, 100, 80, 24]), it("StaticText", "Count: 2", [20, 20, 61, 16]), it("CheckBox", "Wrap", [20, 60, 60, 16], { v: "1" }), it("Button", "Undo", [200, 100, 60, 24]), it("Button", "Save", [400, 300, 60, 24]), it("Sheet", "Save as", [300, 200, 300, 220])] };
  const d = diffLook(a, b), t = diffText(d, [0, 0, 800, 600]);
  ok("a sheet and what is in it came, the sheet first", d.came.map((x) => x.l).join() === "Save as,Save", d.came);
  ok("a text in the same place is that text, changed", t.some((x) => /^~ StaticText "Count: 2" was "Count: 1"/.test(x)) && !d.went.length, t);
  ok("a value and a control waking up are told", t.some((x) => /CheckBox "Wrap" = "1" \(was "0"\)/.test(x)) && t.some((x) => /Button "Undo" now enabled/.test(x)), t);
  ok("and back again it all went", diffLook(b, a).went.map((x) => x.r).join() === "Sheet,Button");
}
ok("the same app is no news", isEmpty(diffLook(a, structuredClone(a))));
ok("a list that scrolled is no news", isEmpty(diffLook(a, { rows: a.rows.map((x) => ({ ...x, f: [x.f[0], x.f[1] - 200, x.f[2], x.f[3]] })) })));
ok("a look cut short is only believed about windows", isEmpty(diffLook(a, { rows: a.rows.slice(0, 3), cut: true })));
ok("a clock's text is not news to a press", isEmpty(withoutAmbient(diffLook(a, { rows: a.rows.map((x) => (x.r === "StaticText" ? { ...x, l: "Count: 9" } : x)) }), [[18, 18, 84, 40]])));
ok("a popup outside the window says the hand cannot go there", /outside the watched window/.test(diffText(diffLook(a, { rows: [...a.rows, it("Window", "Settings", [900, 100, 300, 300])] }), [0, 0, 800, 600]).join()));

// A wing is cut after each press; the waiting written after a press belongs to it.
const cut = (s) => { const w = parseWing(s); return "error" in w ? w.error : stretches(w.moves, w.words).map((x) => `${x.words.join(" ")}${x.press ? " !" : ""}`); };
const same = (what, s, want) => { const got = cut(s); ok(what, JSON.stringify(got) === JSON.stringify(want), got); };
same("each press ends a stretch", '"7" tap "Add" tap settle', ['"7" tap !', '"Add" tap settle !']);
same("the waiting after a press stays with it", '"Open" tap rest 300 settle "Save" tap', ['"Open" tap rest 300 settle !', '"Save" tap !']);
same("a drag is one stretch, let go at its end", '"Volume" down E 80 rest 200 W 30 up E 20', ['"Volume" down E 80 rest 200 W 30 up !', "E 20"]);
same("an exact word stands alone", '"A" tap until:"moving" expect:"Sheet" 900 press', ['"A" tap !', 'until:"moving"', 'expect:"Sheet" 900', "press !"]);
{
  const w = parseWing('"A" tap expect:"Sheet" gone:"B" "C" tap'), p = stretches(w.moves, w.words);
  ok("waiting acts on nothing; flying does", p.map(acts).join() === "true,false,false,true", p.map(acts));
  ok("a stretch that reaches for a name is told apart", reaches(p[3]) && !reaches(stretches([{ k: "dir", deg: 0 }], ["E"])[0]));
}
ok("tap anyway", JSON.stringify(parseWing('"Copy" tap anyway "Paste" tap').moves) === JSON.stringify([{ k: "thing", q: "Copy" }, { k: "tap", count: 1, anyway: true }, { k: "thing", q: "Paste" }, { k: "tap", count: 1 }]));
ok("anyway only after a press", /right after a press/.test(parseWing("E 20 anyway").error ?? ""));

// The clock's digits are less than its label: still the clock.
{
  const { withoutAmbient, isEmpty, diffLook } = await import("../src/answer.ts"), t = (l) => ({ rows: [{ r: "StaticText", l, f: [720, 490, 100, 20], w: 0 }] });
  const d = withoutAmbient(diffLook(t("tick 11"), t("tick 19")), [[748, 488, 772, 512]]);
  if (!isEmpty(d)) bad++; console.log(`${isEmpty(d) ? "ok  " : "FAIL"} a label whose digits tick is the clock, though more of it is still`);
}
// A click brings its own window to the front whatever it was on; another window coming to the front is an answer.
{
  const { judge, homeOf } = await import("../src/answer.ts"), look = { rows: [{ r: "Window", l: "Popup", f: [0, 0, 600, 400], w: 0 }, { r: "Button", l: "Dead", f: [20, 20, 90, 32], w: 0 }, { r: "Window", l: "Other", f: [0, 0, 90, 90], w: 1 }] };
  const p = { t: 10, wall: 100, what: 'Button "Dead"', role: "Button", frame: [20, 20, 90, 32], home: homeOf(look, [20, 20, 90, 32]) }, ev = (title) => [{ event: "window-focused", title, t: 100.01, text: `window-focused Popup "${title}"` }];
  const a = judge(p, { bins: [], events: ev("Popup"), over: true }), b = judge(p, { bins: [], events: ev("Other") });
  const c = judge(p, { bins: [], events: [{ event: "focus-moved", kind: "Window", title: "Popup", t: 100.01, text: "focus-moved" }], over: true });
  if (c.state !== "none") { bad++; console.log("FAIL the window itself taking the focus is no answer"); }
  const good = p.home === "Popup" && a.state === "none" && b?.state === "answered";
  if (!good) bad++; console.log(`${good ? "ok  " : "FAIL"} its own window taking the focus is no answer, another one's is`);
}
// On a page the finger lands on the text inside the button, and the button takes the focus: still nothing done.
{
  const { judge } = await import("../src/answer.ts"), p = { t: 10, wall: 100, what: 'StaticText "Block"', role: "StaticText", frame: [128, 203, 33, 15] }, ev = (kind, title) => [{ event: "focus-moved", kind, title, t: 100.006, text: `focus-moved ${title}` }];
  const own = judge(p, { bins: [], events: ev("Button", "Block"), over: true }), other = judge(p, { bins: [], events: ev("TextField", "Name") });
  const good = own.state === "none" && other?.state === "answered";
  if (!good) bad++; console.log(`${good ? "ok  " : "FAIL"} a web button taking the focus is no answer, the focus going elsewhere is`);
}
// ---- a scroll, a surprise, a person's misclick
{
  const S = await import("../src/answer.ts"), bin = (t, ...at) => ({ t, at });
  const eq2 = (name, cond, got) => { if (!cond) bad++; console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` — ${JSON.stringify(got)}`}`); };
  let v = S.judgeScroll(10, { bins: [bin(9.95, [0, 0, 5, 5]), bin(10.05, [100, 100, 300, 400])] });
  eq2("a scroll that moved the list is answered", v?.state === "answered" && Math.round(v.ms) === 50, v);
  v = S.judgeScroll(10, { bins: [bin(10.05, [700, 700, 760, 716])], ambient: [[700, 700, 760, 716]] });
  eq2("a clock ticking is not the list moving", v === null, v);
  v = S.judgeScroll(10, { bins: [bin(10.05)], over: true });
  eq2("nothing moved: dead", S.dead(v), v);
  const late = { was: 'Button "Keep"', was_frame: [619, 469, 92, 34], was_ms: 696, how: "moved", now_at: [719, 469, 92, 34], came: 'Button "Delete"', came_frame: [619, 469, 92, 34], land_ms: 90, away: 31, speed: 650, pressed: true };
  let t = S.misclick(late);
  eq2("a misclick names what came, what was there, until when, and where that went", ["would have pressed Button \"Delete\" [619,469 92×34]", "going for Button \"Keep\"", "Until then that place was Button \"Keep\" [619,469 92×34], for the 0.70s", "90ms before the hand was on it (31pt away, at 650pt/s)", "it moved to [719,469 92×34]", "it pressed Button \"Keep\""].every((x) => t.includes(x)), t);
  eq2("between 117 and 206ms it only may have been", /a person may well have pressed/.test(S.misclick({ ...late, land_ms: 150 })), S.misclick({ ...late, land_ms: 150 }));
  eq2("earlier than that they would have seen it", S.misclick({ ...late, land_ms: 260 }) === null);
  t = S.misclick({ ...late, how: "gone", now_at: null, came: 'Window "Popup"', came_frame: null, pressed: false });
  eq2("a thing that went away is missed, not mispressed", /missed Button "Keep" and pressed Window "Popup"/.test(t) && /it went away/.test(t) && /did not press/.test(t), t);
  t = S.misclick({ ...late, how: "covered", now_at: null, land_ms: 0, away: 0, speed: 0, was_ms: 40, pressed: false });
  eq2("covered once the hand was on it", /the hand was already on it \(40ms\) it was covered/.test(t), t);
}

// The tree a second time: only what is different from the one the caller has.
{
  const tree = ['Demo (pid 7) [4,36 1504×847]', '  Window/StandardWindow "eye" #main [4,36 1504×847] (focused)', '    Button "Save" #save [20,40 80×24]', '    Button "Save" #save [20,80 80×24]', '    StaticText "2 items" [20,120 60×16]', '    Slider "Volume" = 10 [20,160 200×20]',
    ...Array.from({ length: 30 }, (_, i) => `      StaticText "Row ${i}" [30,${200 + i * 20} 100×16]`)];
  const eq = (what, got, want) => ok(what, JSON.stringify(got) === JSON.stringify(want), got);
  eq("the same tree: nothing to print again", treeChanges(tree, [...tree]), []);
  eq("one thing deeper in the tree is the same thing", treeChanges(tree, tree.map((l) => `  ${l}`)), []);
  const now = [...tree]; now[5] = '    Slider "Volume" = 50 [20,160 200×20]'; now[4] = '    StaticText "2 items" [20,124 60×16]'; now.splice(2, 1); now.push('    Button "Undo" [120,40 80×24]');
  eq("what came, moved, changed its value, and one of two alike that went", treeChanges(tree, now), ['~ StaticText "2 items" [20,124 60×16], was [20,120 60×16]', '~ Slider "Volume" = 50 [20,160 200×20]', '+ Button "Undo" [120,40 80×24]', '− Button "Save" #save [20,40 80×24]']);
  eq("another screen altogether: print it whole", treeChanges(tree, ['Demo (pid 7)', ...Array.from({ length: 30 }, (_, i) => `  Button "Key ${i}" [0,${i} 9×9]`)]), null);
}
console.log(bad ? `\n${bad} FAILED` : "\nall good");
process.exit(bad ? 1 : 0);
