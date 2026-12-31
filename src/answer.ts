/**
 * Was the press answered? The hand does not act again until it was: a course that flies on after a button did nothing
 * is a script, not a hand. Judged from what is already being read beside the session (the recording's 50ms bins, the
 * app's accessibility events, the pressed thing itself) and, when those are silent, from two looks at the app.
 * Pure: no I/O. index.ts gathers the readings, test/answer.mjs checks the rules.
 */

/** One row of eye-capture's `look`: r role, u subrole, l label, i identifier, v value, f frame, d disabled, s selected, o focused, w window. */
export type Item = { r: string; u?: string; l?: string; i?: string; v?: string; f: number[]; d?: boolean; s?: boolean; o?: boolean; w: number };
export type Look = { rows: Item[]; cut?: boolean };
/** About 50ms of the recording: when it ended (mach s) and each place that changed in it, [x0, y0, x1, y1] in global points. */
export type Bin = { t: number; at: number[][] };
export type Press = {
  /** When the finger went down: mach seconds, and wall seconds for the events. */
  t: number; wall: number;
  what: string;
  /** Global frame of the thing pressed, when accessibility knows one. */
  frame?: number[]; role?: string; label?: string;
  /** What the window it is in is called: a click gives that window the focus whatever it was on. */
  home?: string;
};
export type Verdict = {
  state: "answered" | "held" | "lit" | "none" | "unclear";
  /** From the finger going down to the first sign of the answer. */
  ms?: number;
  why: string;
};

/** A control whose own lighting up is not an answer: what it is for happens somewhere else. */
const LIGHTS_UP = new Set(["Button", "Link", "MenuButton", "PopUpButton", "DisclosureTriangle", "MenuItem"]);
const TEXT = new Set(["TextField", "TextArea", "ComboBox", "SearchField"]);
const HOLDERS = new Set(["Window", "Sheet", "Popover", "Menu", "Drawer"]);
const bare = (role?: string) => String(role ?? "").replace(/^AX/, "");
const n0 = (v: number) => Math.round(v);
const boxText = (b: number[]) => `[${n0(b[0])},${n0(b[1])} ${n0(b[2] - b[0])}×${n0(b[3] - b[1])}]`;

/** One entry of the live file's `spots` as a bin. `off`: the recorded display's corner in global points. */
export function binOf(v: number[], off: number[] = [0, 0]): Bin {
  const at: number[][] = [];
  for (let i = 1; i + 3 < v.length; i += 4) at.push([v[i] + off[0], v[i + 1] + off[1], v[i + 2] + off[0], v[i + 3] + off[1]]);
  return { t: v[0], at };
}
const within = (b: number[], a: number[], slack: number) => b[0] >= a[0] - slack && b[1] >= a[1] - slack && b[2] <= a[2] + slack && b[3] <= a[3] + slack;
const union = (a: number[], b: number[]) => ([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
/** Changes come in 8pt tiles, so a box may stick out of what it belongs to by one. */
const SLACK = 10;

/**
 * What the pixels and the app's own words say, `now` or `over` (no more waiting). null = nothing yet, ask again.
 * `self`: the pressed thing, before and now.
 * `ambient`: the places that change by themselves while nobody touches anything (a clock, a spinner, a waveform).
 */
export function judge(p: Press, o: { bins: Bin[]; events: any[]; self?: { known?: boolean; gone?: boolean; was?: any; now?: any }; ambient?: number[][]; look?: Look | null; over?: boolean }): Verdict | null {
  const role = bare(p.role);
  const said = eventAnswer(p, o.events);
  if (said) return said;
  // The thing itself: gone, or not what it was.
  const s = o.self;
  if (s?.known) {
    if (s.gone) return { state: "answered", why: `${p.what} went away` };
    for (const k of ["value", "title", "description", "selected", "enabled"]) {
      const a = s.was?.[k], b = s.now?.[k];
      if (String(a ?? "") !== String(b ?? "") && !(k === "selected" && a === undefined && b === false)) return { state: "answered", why: `its ${k} went from ${JSON.stringify(a ?? "")} to ${JSON.stringify(b ?? "")}` };
    }
    if (TEXT.has(role) && s.now?.focused === true) return { state: "held", why: "it has the keyboard focus" };
  }
  // The pixels. What was already moving when the finger went down proves nothing by moving on, nor does what moves by itself.
  const f = p.frame?.length === 4 ? [p.frame[0], p.frame[1], p.frame[0] + p.frame[2], p.frame[1] + p.frame[3]] : null;
  const going = o.bins.filter((b) => b.t < p.t && b.t > p.t - 0.15).flatMap((b) => b.at);
  let own = false, inNoise = false;
  for (const b of o.bins) {
    if (b.t < p.t + 0.012) continue; // no app answers within a frame: what is in there was before
    for (const box of b.at) {
      const mine = f && within(box, f, SLACK);
      if (o.ambient?.some((a) => within(box, a, SLACK))) continue;
      if (going.some((a) => within(box, a, SLACK))) { if (!mine) inNoise = true; continue; }
      if (mine) { own = true; continue; }
      return { state: "answered", ms: Math.max(0, (b.t - p.t) * 1000), why: `the screen changed at ${boxText(box)}${called(box, o.look)}` };
    }
  }
  // A canvas, a list, a slider, a field: what happens inside it IS its answer.
  if (own && !LIGHTS_UP.has(role)) return { state: "answered", why: "it changed where it was pressed" };
  if (!o.over) return null;
  // Pause: the answer is that something stops.
  const was = o.bins.filter((b) => b.t < p.t && b.t > p.t - 1), after = o.bins.filter((b) => b.t > p.t).slice(-8);
  if (was.filter((b) => b.at.length).length >= 10 && after.length === 8 && after.every((b) => !b.at.length)) return { state: "answered", why: "what had been moving on the screen stopped" };
  if (s?.known && (s.now?.selected === true || (/^(RadioButton|Tab)$/.test(role) && /^(1|true)$/.test(String(s.now?.value ?? ""))))) return { state: "held", why: "it was already selected" };
  if (inNoise) return { state: "unclear", why: "the screen was already moving there before the press, so its moving on says nothing" };
  if (own) return { state: "lit", why: "it lit up under the finger and nothing else happened: nothing else on the screen changed by it and the app said nothing" };
  return { state: "none", why: `${o.ambient?.length ? "nothing on the screen changed by it" : "not one pixel changed"} and the app said nothing` };
}

/** A scroll is answered by anything moving that does not move by itself. */
export function judgeScroll(t: number, o: { bins: Bin[]; ambient?: number[][]; over?: boolean }): Verdict | null {
  for (const b of o.bins) if (b.t >= t + 0.012) for (const box of b.at) if (!o.ambient?.some((a) => within(box, a, SLACK))) return { state: "answered", ms: Math.max(0, (b.t - t) * 1000), why: `the screen moved at ${boxText(box)}` };
  return o.over ? { state: "none", why: "nothing moved: it is at its end, or nothing scrolls here" } : null;
}

// ---- what comes between the move and the click

/** A window that came up and that the plan did not name: what it is, what it says, what can be pressed in it. */
export type Surprise = { n: number; what: string; says: string; asks: boolean; t: number };
export const surpriseText = (s: Surprise, when: string) => `${s.what} came up ${when}${s.says ? `: ${s.says}` : ""}. The plan does not name it, so the hand did nothing more.`;

/** What was where the hand was going, what is there now, and how late that changed (EyeCapture's Hand.Late). */
export type Late = { was: string; was_frame: number[] | null; was_ms: number; how: "moved" | "covered" | "gone"; now_at: number[] | null; came: string; came_frame: number[] | null;
  land_ms: number; away: number; speed: number; pressed: boolean };
/** A person corrects a reach 117 to 160ms after something changed (Saunders & Knill 2003, 2005) and calls a press off after about 206 (Mirabella et al. 2006). */
const CORRECTS = 117, CALLS_OFF = 206;
const boxed = (f: number[] | null) => (f ? ` ${place({ f } as Item)}` : "");
/** Would a person have pressed something else here? null = they would have seen it in time. */
export function misclick(l: Late): string | null {
  if (l.land_ms > CALLS_OFF) return null;
  const empty = /^(nothing|Window|Group|SplitGroup|ScrollArea|Unknown|List|Sheet|Popover)\b/.test(l.came), sure = l.land_ms <= CORRECTS ? "would" : "may well";
  const became = l.how === "moved" ? `it moved${l.now_at ? ` to${boxed(l.now_at)}` : ""}` : l.how === "gone" ? "it went away" : "it was covered";
  const on = `(${l.away.toFixed(0)}pt away, at ${l.speed.toFixed(0)}pt/s)`;
  const when = l.land_ms < 1 && l.away < 1 ? `the hand was already on it (${l.was_ms.toFixed(0)}ms)` : l.land_ms < 5 ? `just as the hand came onto it ${on}` : `${l.land_ms.toFixed(0)}ms before the hand was on it ${on}`;
  return `✗ MISCLICK: a person ${sure} have ${empty ? `missed ${l.was} and pressed ${l.came}` : `pressed ${l.came}${boxed(l.came_frame)}`} here, going for ${l.was}.`
    + ` Until then that place was ${l.was}${boxed(l.was_frame)}${l.was_ms >= 1 && l.away >= 1 ? `, for the ${(l.was_ms / 1000).toFixed(2)}s the hand was on its way` : ""}; ${when} ${became}, and ${l.came} was there.`
    + ` A person needs ${CORRECTS}–160ms to correct a reach.`
    + (l.pressed ? ` This hand looks until the last moment: it pressed ${l.was}.` : " This hand did not press.");
}

/**
 * The places that change by themselves: whatever changed in the last 20 seconds before `t` while nobody was doing
 * anything. `busy` = the stretches [from, to] in which something was (a press and the moment after it, a scroll, a
 * window brought forward). A change over most of the window is an event, not a habit, and is left out.
 */
export function ambientBefore(bins: Bin[], t: number, busy: number[][], area = Infinity): number[][] {
  const L: number[][] = [];
  for (const b of bins) {
    if (b.t >= t || b.t < t - 20 || busy.some(([a, z]) => b.t >= a && b.t - 0.05 <= z)) continue;
    for (const box of b.at) {
      if ((box[2] - box[0]) * (box[3] - box[1]) > area * 0.25) continue;
      const i = L.findIndex((a) => within(box, a, 0) || !(box[0] > a[2] || box[2] < a[0] || box[1] > a[3] || box[3] < a[1]));
      if (i >= 0) L[i] = union(L[i], box); else if (L.length < 24) L.push(box);
    }
  }
  return L;
}

/** The name of the window a thing at `frame` is in, by the last look; the only window's, when there is one. */
export function homeOf(look: Look | null | undefined, frame?: number[]): string | undefined {
  const at = frame && look?.rows.find((x) => x.f.every((v, i) => Math.abs(v - frame[i]) < 2)), up = look?.rows.filter((x) => x.r === "Window") ?? [];
  return (at ? up.find((x) => x.w === at.w) : up.length === 1 ? up[0] : undefined)?.l;
}

/** What was in the place that changed, by the last look: the smallest named thing around it. */
function called(box: number[], look?: Look | null): string {
  let best: Item | undefined;
  for (const x of look?.rows ?? []) if (x.l && !HOLDERS.has(x.r) && within(box, [x.f[0], x.f[1], x.f[0] + x.f[2], x.f[1] + x.f[3]], SLACK) && (!best || x.f[2] * x.f[3] < best.f[2] * best.f[3])) best = x;
  return best ? ` (${name(best)})` : "";
}

/** The first thing the app told accessibility after the press that can be its answer. */
function eventAnswer(p: Press, events: any[]): Verdict | null {
  // An element that was changing its value anyway (a clock, a progress bar) is not answering anybody.
  const chatty = new Set(events.filter((e) => e.event === "value-changed" && e.t < p.wall && e.t > p.wall - 2.5).map((e) => e.el));
  for (const e of events) {
    if (!(e.t >= p.wall - 0.004) || !e.event || /^(ready|app-focused|app-launched|already-)/.test(e.event)) continue;
    if (e.event === "value-changed" && chatty.has(e.el)) continue;
    if ((e.event === "window-focused" || (e.event === "focus-moved" && e.kind === "Window")) && p.home !== undefined && e.title === p.home) continue;
    // A button that takes the focus because it was clicked has not done anything yet. On a page the finger is on the
    // text in it, and the button is called the same.
    if (e.event === "focus-moved" && LIGHTS_UP.has(e.kind) && (!e.title ? bare(p.role) === e.kind : e.title === p.label || p.what.endsWith(`"${e.title}"`))) continue;
    return { state: "answered", ms: Math.max(0, (e.t - p.wall) * 1000), why: short(String(e.text ?? e.event), 150) };
  }
  return null;
}
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

// ---- two looks at the app

const key = (x: Item) => `${x.r}|${x.l ?? ""}|${x.i ?? ""}`;
const name = (x: Item) => `${x.r}${x.l ? ` "${short(x.l, 48)}"` : ""}`;
const place = (x: Item) => `[${x.f.map(n0).slice(0, 2).join(",")} ${n0(x.f[2])}×${n0(x.f[3])}]`;
const rank = (x: Item) => (HOLDERS.has(x.r) ? 0 : /Button|Field|CheckBox|Link|MenuItem|Tab|Slider|TextArea|ComboBox/.test(x.r) ? 1 : 2);
export type Diff = { came: Item[]; went: Item[]; changed: { a: Item; b: Item; how: string }[]; partial: boolean };

/** What is there now that was not, what is not any more, and what is there but different. Things that only moved are not news. */
export function diffLook(a: Look, b: Look): Diff {
  const partial = !!(a.cut || b.cut);
  const pool = new Map<string, Item[]>();
  for (const x of a.rows) { const k = key(x); pool.set(k, [...(pool.get(k) ?? []), x]); }
  let came: Item[] = [];
  const changed: Diff["changed"] = [];
  const how = (x: Item, y: Item) => {
    const L: string[] = [];
    if ((x.v ?? "") !== (y.v ?? "") && y.v !== y.l) L.push(`= ${JSON.stringify(short(y.v ?? "", 60))} (was ${JSON.stringify(short(x.v ?? "", 60))})`);
    if (!!x.d !== !!y.d) L.push(y.d ? "now disabled" : "now enabled");
    if (!!x.s !== !!y.s) L.push(y.s ? "now selected" : "no longer selected");
    if (!x.o && y.o) L.push("now has the focus");
    return L.join(", ");
  };
  for (const y of b.rows) {
    const same = pool.get(key(y));
    if (!same?.length) { came.push(y); continue; }
    // Several alike: the one nearest to where it was.
    let k = 0;
    same.forEach((x, i) => { if (Math.hypot(x.f[0] - y.f[0], x.f[1] - y.f[1]) < Math.hypot(same[k].f[0] - y.f[0], same[k].f[1] - y.f[1])) k = i; });
    const h = how(same[k], y);
    if (h) changed.push({ a: same[k], b: y, how: h });
    same.splice(k, 1);
  }
  let went = [...pool.values()].flat();
  // One thing in the same place under another name is that thing, renamed ("Count: 1" → "Count: 2", Play → Pause).
  came = came.filter((y) => {
    const i = went.findIndex((x) => x.r === y.r && !HOLDERS.has(x.r) && (Math.hypot(x.f[0] - y.f[0], x.f[1] - y.f[1]) < 3 || Math.hypot(x.f[0] + x.f[2] / 2 - y.f[0] - y.f[2] / 2, x.f[1] + x.f[3] / 2 - y.f[1] - y.f[3] / 2) < 3));
    if (i < 0) return true;
    changed.push({ a: went[i], b: y, how: `was ${JSON.stringify(short(went[i].l ?? "", 48))}` });
    went.splice(i, 1);
    return false;
  });
  // A look that ran out of time stops somewhere else each time: only whole windows and popups can be believed then.
  if (partial) { came = came.filter((x) => HOLDERS.has(x.r)); went = went.filter((x) => HOLDERS.has(x.r)); }
  came.sort((x, y) => rank(x) - rank(y)); went.sort((x, y) => rank(x) - rank(y));
  return { came, went, changed, partial };
}
export const isEmpty = (d: Diff) => !d.came.length && !d.went.length && !d.changed.length;
/** The same without what changes by itself (a clock's text), so that it cannot pass for an answer. */
export function withoutAmbient(d: Diff, ambient: number[][]): Diff {
  // A text is the clock when what ticks is in it: only its digits change, which is less than its frame.
  const by = (x: Item) => { const f = [x.f[0], x.f[1], x.f[0] + x.f[2], x.f[1] + x.f[3]]; return ambient.some((a) => within(f, a, 12) || (x.r === "StaticText" && within(a, f, 12))); };
  return { ...d, came: d.came.filter((x) => !by(x)), went: d.went.filter((x) => !by(x)), changed: d.changed.filter((c) => !by(c.b)) };
}

/** The difference in a few lines: what a person would say had happened since they last looked. */
export function diffText(d: Diff, room?: number[], max = 14): string[] {
  const L: string[] = [];
  const out = (x: Item) => room && (x.f[0] + x.f[2] / 2 < room[0] || x.f[1] + x.f[3] / 2 < room[1] || x.f[0] + x.f[2] / 2 > room[0] + room[2] || x.f[1] + x.f[3] / 2 > room[1] + room[3]) ? " (outside the watched window: the hand cannot go there)" : "";
  const line = (x: Item) => `${name(x)} ${place(x)}${x.d ? " (disabled)" : ""}${x.i && x.i !== x.l ? ` #${x.i}` : ""}${out(x)}`;
  const some = (v: string[], n: number, sign: string) => { L.push(...v.slice(0, n).map((x) => `${sign} ${x}`)); if (v.length > n) L.push(`${sign} … ${v.length - n} more`); };
  some(d.came.map(line), max, "+");
  some(d.changed.map((c) => `${name(c.b)} ${c.how}`), 8, "~");
  some(d.went.map((x) => name(x)), 6, "−");
  return L;
}
/** The one piece of a difference worth saying in half a line. */
export function diffHead(d: Diff): string {
  if (d.came.length) return `${name(d.came[0])} appeared${d.came.length > 1 ? ` (and ${d.came.length - 1} more)` : ""}`;
  if (d.changed.length) return `${name(d.changed[0].b)} ${d.changed[0].how}`;
  return d.went.length ? `${name(d.went[0])} went away${d.went.length > 1 ? ` (and ${d.went.length - 1} more)` : ""}` : "";
}

/** One press and what came of it, for the reply. */
export function pressLine(p: Press, how: string, v: Verdict | null): string {
  const at = p.frame ? ` ${place({ f: p.frame } as Item)}` : "";
  const ms = v?.ms !== undefined ? ` in ${v.ms.toFixed(0)}ms` : "";
  const said = !v ? "not judged"
    : v.state === "answered" ? `answered${ms}: ${v.why}`
    : v.state === "held" ? `nothing to do: ${v.why}`
    : v.state === "unclear" ? `cannot tell: ${v.why}`
    : `✗ NO ANSWER: ${v.why}`;
  return `● ${how} ${p.what}${at} → ${said}`;
}
export const dead = (v: Verdict | null) => v?.state === "lit" || v?.state === "none";

/**
 * Two printings of an element tree: what came, went and changed, one line each. [] = the same. null = so much of it is
 * different that the whole new one is the shorter thing to read. A line that differs only in where it is or in its value
 * is one thing that changed.
 */
export function treeChanges(was: string[], now: string[]): string[] | null {
  const count = (v: string[]) => { const m = new Map<string, number>(); for (const l of v) m.set(l.trim(), (m.get(l.trim()) ?? 0) + 1); return m; };
  const a = count(was), b = count(now), only = (v: string[], other: Map<string, number>) => {
    const left = new Map(other), out: string[] = [];
    for (const l of v.map((x) => x.trim())) { const n = left.get(l) ?? 0; if (n > 0) left.set(l, n - 1); else out.push(l); }
    return out;
  };
  const went = only(was, b), came = only(now, a), name = (l: string) => l.replace(/ = .*?(?= \[-?\d|$)/, "").replace(/ \[-?\d[^\]]*\]/, "").replace(/ \((?:disabled|focused|selected|,)+\)/, "");
  const L: string[] = [];
  for (const l of came) {
    const i = went.findIndex((x) => name(x) === name(l));
    if (i < 0) { L.push(`+ ${l}`); continue; }
    const at = / \[-?\d[^\]]*\]/.exec(went.splice(i, 1)[0])?.[0] ?? "", here = / \[-?\d[^\]]*\]/.exec(l)?.[0] ?? "";
    L.push(`~ ${l}${at && at !== here ? `, was${at}` : ""}`);
  }
  L.push(...went.map((l) => `− ${l}`));
  return L.length > Math.max(12, 0.5 * now.length) ? null : L;
}
