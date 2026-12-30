/**
 * The words of a wing (eye_drive): one line of text that is one unbroken motion of the hand.
 * Parsed here into the moves eye-capture's Hand flies; `words` keeps each move as it was written, for the reply.
 */
const COMPASS: Record<string, number> = { e: 0, se: 45, s: 90, sw: 135, w: 180, nw: 225, n: 270, ne: 315, "→": 0, "↘": 45, "↓": 90, "↙": 135, "←": 180, "↖": 225, "↑": 270, "↗": 315 };
const PACE: Record<string, number> = { slow: 220, walk: 450, brisk: 700, fast: 1200 };
/** The outline only: what each word does is the manual's "wing" and "fingers" chapters (skills/the-eye/). */
export const WING_WORDS = [
  '"Name" Button:"Name" #identifier x,y', "N NE E SE S SW W NW [pt]", "tap tap2 tap3 rtap [anyway] down up", 'expect:"Name" gone:"Name"',
  "scroll up|down|left|right <px>", "fingers … flick lift", "rest <ms> settle halt", "slow walk brisk fast <n>/s",
  "pinch <scale> rotate <degrees> zoom swipe <way> press force fling <way> <px>",
  'E to:"goal" scroll down to:"Export" fingers down to:"goal" (or to:tick to:end)', 'until:"expr" check:"expr" layer:"label"', 'el:"…" type:"…" key:"…" goto:"…" reload js:"…"',
].join(" · ");
const SIDES = ["up", "down", "left", "right"];
export type Goal = { q?: string; id?: true; attr?: string; op?: string; val?: string; gone?: true; seen?: "a" | "e"; tick?: number; end?: true; ms?: number };
/**
 * What a pull or a scroll is for, watched by the hand while it goes: `Volume = 50` (a thing's value), `Sidebar.w >= 300`
 * (its x, y, w or h), `a.h >= 260` (the same of what hangs from the top edge, or `e`, all that changed, as the
 * recording measures it), `Export` (in sight), `!Export` (out of it). `#id` goes by identifier.
 */
export function parseGoal(s: string): Goal {
  const m = /^(.+?)\s*(>=|<=|=|>|<)\s*(.+)$/.exec(s.trim());
  const named = (n: string) => (n.startsWith("#") && n.length > 1 ? { q: n.slice(1), id: true as const } : { q: n });
  if (!m) return /^!\s*\S/.test(s.trim()) ? { ...named(s.trim().replace(/^!\s*/, "")), gone: true } : named(s.trim());
  const a = /^(.+)\.([xywh])$/.exec(m[1]);
  if (a && (a[1] === "a" || a[1] === "e")) return { seen: a[1], attr: a[2], op: m[2], val: m[3] };
  return { ...named(a ? a[1] : m[1]), attr: a ? a[2] : "value", op: m[2], val: m[3] };
}
const GOAL = /^to:(?:"([^"]+)"|(end|tick))$/i;
/** The goal written at `i` (`to:"…"`, `to:end`, `to:tick [n]`, then how long it may take in ms), and how many words it is. */
function goalAt(tok: string[], i: number, numAt: (i: number) => number | undefined): { g: Goal; n: number; w: string } | null {
  const t = GOAL.exec(tok[i] ?? "");
  if (!t) return null;
  const kind = t[2]?.toLowerCase(), g: Goal = kind === "end" ? { end: true } : kind === "tick" ? { tick: 1 } : parseGoal(t[1]);
  let n = 1;
  if (g.tick && numAt(i + n) !== undefined) g.tick = Math.max(1, Math.round(numAt(i + n++)!));
  if (numAt(i + n) !== undefined) g.ms = numAt(i + n++);
  return { g, n, w: tok.slice(i, i + n).join(" ") };
}
export function parseWing(s: string): { moves: any[]; words: string[] } | { error: string } {
  const tok = s.match(/(?:[A-Za-z]+:)?"[^"]*"|\S+/g) ?? [];
  const moves: any[] = [], words: string[] = [];
  const numAt = (i: number) => (i < tok.length && /^-?\d+(\.\d+)?$/.test(tok[i]) ? Number(tok[i]) : undefined);
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i], l = t.toLowerCase();
    let m: any, w = t;
    const q = t.match(/^(?:([A-Za-z]+):)?"([^"]*)"$/);
    const verb = q?.[1]?.toLowerCase();
    // Exact words: the hand comes to rest and the server sends that one step the way eye_drive {steps} would.
    if (q && verb === "until") { const n = numAt(i + 1); m = { k: "exact", step: { op: "wait_until", expr: q[2], timeout_ms: n } }; if (n !== undefined) w += ` ${tok[++i]}`; }
    // A thing by name that has to come, or to go away: what a press is expected to do.
    else if (q && (verb === "expect" || verb === "gone")) { const n = numAt(i + 1); m = { k: "exact", step: { op: verb, on: q[2], timeout_ms: n } }; if (n !== undefined) w += ` ${tok[++i]}`; }
    else if (q && verb === "check") m = { k: "exact", step: { op: "assert", expr: q[2] } };
    else if (q && verb === "layer") m = { k: "exact", step: { op: "move", on: q[2], ms: 250 } };
    else if (GOAL.test(t)) return { error: `${t} says when a pull, a scroll or two fingers are there and goes right after them: "Volume" down E to:"Volume = 50" up · scroll down to:"Export" · fingers down to:tick lift` };
    // Websites: the thing found in the page itself, and what goes straight into it.
    else if (q && verb === "el") m = { k: "exact", step: { op: "move", on: q[2], ms: 250 } };
    else if (q && verb === "type") m = { k: "exact", step: { op: "type", text: q[2].replace(/\\n/g, "\n") } };
    else if (q && verb === "key") m = { k: "exact", step: { op: "key", key: q[2] } };
    else if (q && verb === "goto") m = { k: "exact", step: { op: "goto", url: q[2] } };
    else if (q && verb === "js") { const n = numAt(i + 1); m = { k: "exact", step: { op: "wait_until", js: q[2], timeout_ms: n } }; if (n !== undefined) w += ` ${tok[++i]}`; }
    else if (l === "reload") m = { k: "exact", step: { op: "reload" } };
    else if (l === "pinch" || l === "rotate") {
      const v = numAt(i + 1), ms = numAt(i + 2);
      if (v === undefined || (l === "pinch" && v <= 0)) return { error: l === "pinch" ? `"pinch" needs a zoom factor, e.g. pinch 2 (spread to double) or pinch 0.5` : `"rotate" needs degrees, e.g. rotate 45 (+ = clockwise)` };
      m = { k: "exact", step: l === "pinch" ? { op: "pinch", scale: v, ms } : { op: "rotate", degrees: v, ms } };
      w += ` ${tok[++i]}`; if (ms !== undefined) w += ` ${tok[++i]}`;
    } else if (l === "zoom") m = { k: "exact", step: { op: "smart_zoom" } };
    else if (l === "swipe" || l === "fling") {
      const dir = tok[i + 1]?.toLowerCase(), n = numAt(i + 2);
      if (!SIDES.includes(dir) || (l === "fling" && n === undefined)) return { error: l === "swipe" ? `"swipe" needs a direction: swipe left` : `"fling" needs a direction and pixels, e.g. fling down 600` };
      if (l === "swipe") { m = { k: "exact", step: { op: "swipe", direction: dir } }; w += ` ${tok[++i]}`; }
      else { m = { k: "exact", step: { op: "scroll", dy: dir === "down" ? -n! : dir === "up" ? n! : 0, dx: dir === "right" ? -n! : dir === "left" ? n! : 0, momentum: true } }; w = `fling ${dir} ${n}`; i += 2; }
    } else if (l === "press" || l === "force") {
      const ms = numAt(i + 1);
      m = { k: "exact", step: { op: l === "press" ? "press" : "force_click", ms } };
      if (ms !== undefined) w += ` ${tok[++i]}`;
    }
    else if (q) m = { k: "thing", q: q[2], role: q[1] };
    else if (t.startsWith("#") && t.length > 1) m = { k: "thing", q: t.slice(1), id: true };
    else if (/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(t)) { const [x, y] = t.split(",").map(Number); m = { k: "to", x, y }; }
    else if (l in COMPASS) {
      const d = numAt(i + 1), to = d === undefined ? goalAt(tok, i + 1, numAt) : null;
      m = { k: "dir", deg: COMPASS[l], dist: d };
      if (d !== undefined) w += ` ${tok[++i]}`;
      else if (to) { m = { k: "dir", deg: COMPASS[l], goal: to.g }; w += ` ${to.w}`; i += to.n; }
    }
    else if (/^tap[23]?$/.test(l)) m = { k: "tap", count: Number(l.slice(3) || 1) };
    else if (l === "rtap") m = { k: "tap", button: "right" };
    else if (l === "down" || l === "up" || l === "halt") m = { k: l };
    else if (l === "scroll") {
      const dir = tok[i + 1]?.toLowerCase(), n = numAt(i + 2), to = goalAt(tok, i + 2, numAt);
      if (SIDES.includes(dir) && to) {
        if (to.g.op || to.g.tick || to.g.gone) return { error: `a scroll goes to a thing, until it is in sight, or to:end: scroll ${dir} to:"${to.g.q ?? "Export"}". For the rest there are the fingers: fingers ${dir === "down" ? "up" : dir === "up" ? "down" : dir === "left" ? "right" : "left"} ${to.w}` };
        moves.push({ k: "scroll", dy: dir === "down" ? -1 : dir === "up" ? 1 : 0, dx: dir === "right" ? -1 : dir === "left" ? 1 : 0, goal: to.g }); words.push(`scroll ${dir} ${to.w}`);
        i += 1 + to.n;
        continue;
      }
      if (!["up", "down", "left", "right"].includes(dir) || n === undefined) return { error: `"scroll" needs a direction and pixels, or what it is for: scroll down 300 · scroll down to:"Export"` };
      m = { k: "scroll", dy: dir === "down" ? -n : dir === "up" ? n : 0, dx: dir === "right" ? -n : dir === "left" ? n : 0 };
      w = `scroll ${dir} ${n}`; i += 2;
    } else if (l === "fingers") {
      // Where the fingers go, in points on the trackpad, y down, from where they are. The hand turns that into the
      // scroll a real trackpad would send under the machine's Natural scrolling setting.
      const PAIR = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/;
      const d = tok[i + 1]?.toLowerCase() ?? "", n = numAt(i + 2);
      const like = /^like:"([^"]*)"$/i.exec(tok[i + 1] ?? "");
      const deg0 = SIDES.includes(d) ? { right: 0, down: 90, left: 180, up: 270 }[d as "up"] : COMPASS[d], to = deg0 === undefined ? null : goalAt(tok, i + 2, numAt);
      if (like) {
        // A touch the user made, recorded by a session that watched (its run folder, or "last"); n = which touch.
        const n1 = numAt(i + 2);
        m = { k: "fingers", like: like[1] || "last", n: n1 };
        w = `fingers ${tok[i + 1]}${n1 !== undefined ? ` ${n1}` : ""}`; i += n1 !== undefined ? 2 : 1;
      } else if (PAIR.test(d)) {
        // One stroke through every offset in turn, as a curve: it does not stop at any of them.
        const pts: number[][] = [];
        while (PAIR.test(tok[i + 1] ?? "")) { const x = PAIR.exec(tok[++i])!; pts.push([Number(x[1]), Number(x[2])]); w += ` ${tok[i]}`; }
        if (!pts.some((q) => q[0] || q[1])) return { error: `"${w}" goes nowhere` };
        m = { k: "fingers", pts };
      } else if (to) {
        // They go that way until it is so, looking the whole time, and stay down there.
        m = { k: "fingers", deg: deg0, goal: to.g };
        w = `fingers ${d} ${to.w}`; i += 1 + to.n;
      } else if (d === "back" || d === "land") {
        // Back to where they landed (a lift there calls the pull off) · down on the trackpad without moving (which
        // stops a thing that coasts).
        m = { k: "fingers", [d]: true };
        w = `fingers ${d}`; i += 1;
      } else if (d === "wave" || d === "stir" || d === "roam") {
        // Something the fingers KEEP doing where they are, until told otherwise: the wing does not wait for it to
        // end (it has none), and the next call changes it without a seam.
        if (n === undefined || n <= 0) return { error: `"fingers ${d}" needs a size in points: ${d === "wave" ? "fingers wave 45 2.6 (±45pt, 2.6 times a second; then N or S for up-and-down)" : d === "stir" ? "fingers stir 40 1.5 (a circle of 40pt, 1.5 turns a second; a negative rate turns the other way)" : "fingers roam 120 (anywhere within 120pt)"}` };
        m = { k: "fingers", motif: d, amp: n };
        w = `fingers ${d} ${n}`; i += 2;
        if (d !== "roam") {
          const hz = numAt(i + 1);
          if (hz !== undefined) { if (!hz) return { error: `"${w} 0": a ${d} that never comes round is not one` }; m.hz = hz; w += ` ${hz}`; i += 1; }
        }
        if (d === "wave") {
          const ax = tok[i + 1]?.toLowerCase() ?? "";
          const deg = SIDES.includes(ax) ? { right: 0, down: 90, left: 180, up: 270 }[ax as "up"] : ax in COMPASS ? COMPASS[ax] : undefined;
          if (deg !== undefined) { m.deg = deg; w += ` ${tok[i + 1]}`; i += 1; }
        }
        // …and meanwhile the place itself travels: fingers wave 30 3 along -200,40 [ms].
        if (tok[i + 1]?.toLowerCase() === "along") {
          const to = PAIR.exec(tok[i + 2] ?? "");
          if (!to) return { error: `"along" needs where the place goes meanwhile: ${w} along -200,40 [ms]` };
          m.along = [Number(to[1]), Number(to[2])]; w += ` along ${tok[i + 2]}`; i += 2;
          const ms = numAt(i + 1);
          if (ms !== undefined && ms > 0) { m.ms = ms; w += ` ${ms}`; i += 1; }
        }
      } else if (d === "go") {
        // They keep going that way at the pace, until the next word (or as far as a trackpad is wide, several times over).
        const way = tok[i + 2]?.toLowerCase() ?? "";
        const deg = SIDES.includes(way) ? { right: 0, down: 90, left: 180, up: 270 }[way as "up"] : way in COMPASS ? COMPASS[way] : undefined;
        if (deg === undefined) return { error: `"fingers go" needs a way: fingers go down · fingers go NW (they keep going until the next word: until:"…", another fingers move, lift)` };
        m = { k: "fingers", motif: "go", deg };
        w = `fingers go ${tok[i + 2]}`; i += 2;
      } else if (d === "play") {
        // They play by themselves until told otherwise: a stream of small strokes, each decided from what the screen
        // did under the last ones. Said again while they play, it only changes how (size, mood) or sends them a way.
        m = { k: "fingers", motif: "play" }; w = "fingers play"; i += 1;
        for (;;) {
          const x = tok[i + 1]?.toLowerCase() ?? "", size = numAt(i + 1);
          if (["gentle", "lively", "wild"].includes(x) && !m.mood) m.mood = x;
          else if (size !== undefined && size > 0 && m.amp === undefined) m.amp = size;
          else if (SIDES.includes(x) && m.deg === undefined) m.deg = { right: 0, down: 90, left: 180, up: 270 }[x as "up"];
          else break;
          w += ` ${tok[i + 1]}`; i += 1;
        }
      } else if (d === "calm") {
        // Whatever they kept doing dies away; they stay down where they are.
        m = { k: "fingers", motif: "calm" };
        w = "fingers calm"; i += 1;
      } else if (d === "orbit" || d === "wander") {
        if (n === undefined || n <= 0) return { error: d === "orbit" ? `"fingers orbit" needs a radius in points, then turns if not one (negative = the other way round): fingers orbit 30 2` : `"fingers wander" needs how far it may roam in points, then for how long in ms (default 1500): fingers wander 25 2000` };
        const x = numAt(i + 3);
        m = d === "orbit" ? { k: "fingers", orbit: n, turns: x || 1 } : { k: "fingers", wander: n, ms: x !== undefined && x > 0 ? x : 1500 };
        w = `fingers ${d} ${n}${x !== undefined ? ` ${x}` : ""}`; i += x !== undefined ? 3 : 2;
      } else if ((SIDES.includes(d) || d in COMPASS) && n !== undefined && n > 0) {
        const deg = SIDES.includes(d) ? { right: 0, down: 90, left: 180, up: 270 }[d as "up"] : COMPASS[d];
        const r = (v: number) => Math.round(v * n * 100) / 100 + 0;
        m = { k: "fingers", pts: [[r(Math.cos((deg * Math.PI) / 180)), r(Math.sin((deg * Math.PI) / 180))]] };
        w = `fingers ${d} ${n}`; i += 2;
      } else return { error: `"fingers" needs where they go: fingers down to:"Hours = 5" (until it is so; also to:"Panel.h >= 300", to:"Settings", to:tick, to:end) · fingers down 60 · fingers NE 40 · fingers 30,-12 -20,25 5,-30 (one curved stroke through those offsets, y down) · fingers orbit 30 [turns] · fingers wander 25 [ms] · or let them play by what they see: fingers play [gentle|lively|wild] [size] [up|down|left|right] · or one thing kept up: fingers wave 45 2.6 · fingers stir 40 1.5 · fingers roam 120 · fingers go W · fingers calm` };
      if (tok[i + 1]?.toLowerCase() === "flick") {
        if (m.wander) return { error: `a wander ends where it began, at rest: it cannot flick` };
        if (m.motif) return { error: `"${w}" goes on until told otherwise: it has no end to flick from. Make a stroke after it and flick that: fingers down 120 flick` };
        if (m.goal || m.land) return { error: `"${w}" comes to rest there: it cannot flick. Make a stroke after it and flick that: ${w} fingers down 60 flick` };
        m.flick = true; w += " flick"; i += 1;
        // The speed they leave at, in points a second: what a thing that is thrown goes by.
        const v = numAt(i + 1);
        if (v !== undefined) { if (v <= 0) return { error: `"${w} ${v}": the speed the fingers leave at is points a second, e.g. fingers down 60 flick 900` }; m.leave = v; w += ` ${v}`; i += 1; }
      }
    } else if (l === "lift") m = { k: "lift" };
    else if (l === "flick") return { error: `"flick" goes right after a fingers move: fingers down 120 flick` };
    else if (l === "rest" || l === "settle") {
      const n = numAt(i + 1);
      m = { k: l, ms: n ?? (l === "rest" ? 200 : 2000) };
      if (n !== undefined) w += ` ${tok[++i]}`;
    } else if (l in PACE) m = { k: "speed", v: PACE[l] };
    else if (/^\d+\/s$/.test(l)) m = { k: "speed", v: parseInt(l, 10) };
    else return { error: `"${t}" is not a move. A wing is words separated by spaces: ${WING_WORDS}` };
    // The hand waits for a press to be answered before it acts again; this one has nothing to show.
    if (tok[i + 1]?.toLowerCase() === "anyway") {
      if (!presses(m)) return { error: `"anyway" goes right after a press (tap, up, press, force): it says that press has nothing to show, so the hand goes on without its answer` };
      if (m.k === "exact") m.step.anyway = true; else m.anyway = true;
      w += " anyway"; i += 1;
    }
    moves.push(m); words.push(w);
  }
  return { moves, words };
}

/** A move the app owes an answer for: it lets go of a button, or it scrolls (a scroll to a thing sees for itself). */
const presses = (m: any) => m.k === "tap" || m.k === "up" || (m.k === "scroll" && !m.goal) || (m.k === "exact" && ["press", "force_click", "scroll"].includes(m.step.op));
/** Moves that only let time pass: they run while the answer is awaited. */
const PASSIVE = new Set(["rest", "settle", "halt", "speed"]);
/** Exact steps that send nothing. */
export const PASSIVE_STEPS = new Set(["wait", "wait_until", "assert", "expect", "gone"]);
export type Stretch = { moves: any[]; words: string[]; step?: any; press?: boolean };
/**
 * A wing in stretches: what the hand flies in one motion, each exact step by itself, and a cut after every press (and
 * the waiting written after it), because what comes next is only flown once that press was answered.
 */
export function stretches(moves: any[], words: string[]): Stretch[] {
  const out: Stretch[] = [];
  moves.forEach((m, i) => {
    const last = out[out.length - 1];
    if (m.k === "exact") out.push({ moves: [], words: [words[i]], step: m.step, press: presses(m) });
    else if (last && !last.step && (!last.press || PASSIVE.has(m.k))) { last.moves.push(m); last.words.push(words[i]); last.press ||= presses(m); }
    else out.push({ moves: [m], words: [words[i]], press: presses(m) });
  });
  return out;
}
/** Does this stretch do anything the last press has to be answered for first? */
export const acts = (s: Stretch) => (s.step ? !PASSIVE_STEPS.has(s.step.op) : s.moves.some((m) => !PASSIVE.has(m.k)));
/** Does it begin by reaching for a thing by name, which may be what the press is still bringing? */
export const reaches = (s: Stretch) => (s.step ? s.step.on !== undefined : s.moves.find((m) => !PASSIVE.has(m.k))?.k === "thing");

/**
 * How many presses ahead a call may plan: the one at hand and two after it, about a person's own (2 to 4 in studies of
 * finger sequences and of reaching). Longer is not planning but a script of what the app was expected to do.
 * This is WHAT comes next, counted in presses. How much of a movement is already decided is another horizon and goes
 * with velocity (speed × the ~140ms a person needs to correct): it belongs to the hand in flight, not to a call's words.
 */
export const HORIZON = 3;
/** Waiting for the screen to be still says nothing about what is on it. */
const ONLY_STILL = /^\s*!\s*(live\??\.)?moving\s*;?\s*$/;
/**
 * Where a plan leaves what its writer can have seen: the first move that does, or null. After a press the screen is
 * another one, so what comes next is aimed by name (looked for as it is then) or comes after a word that says what was
 * expected (expect, gone, until, check, js). A place on the screen, a way to go, a scroll or a gesture is a guess. So
 * is a press on a place after a scroll: something else is there now. Pure: it judges the plan, not the app.
 */
export function pastSight(moves: any[]): { at: number; kind: "horizon" | "blind"; after?: string } | null {
  let since = "", place = false, held = false, touch = false, presses = 0;
  for (const [at, m] of moves.entries()) {
    const s = m.k === "exact" ? m.step : m, op: string = m.k === "exact" ? s.op : m.k;
    if (["rest", "settle", "halt", "speed", "wait"].includes(op) || (op === "fingers" && s.motif === "calm")) continue;
    // Letting go of the trackpad decides something, as a press does: it counts as one.
    if (op === "lift") { if (touch && ++presses > HORIZON) return { at, kind: "horizon" }; touch = false; continue; }
    if (op === "expect" || op === "gone" || s.js || s.guard || (["wait_until", "assert"].includes(op) && !ONLY_STILL.test(s.expr ?? ""))) { since = ""; place = false; }
    if (["expect", "gone", "wait_until", "assert"].includes(op)) continue;
    if (op === "type" || op === "key") { if (op === "key" || /\n/.test(s.text ?? "")) since = "press"; continue; }
    if (op === "goto" || op === "reload") { since = "press"; continue; }
    // Where it is aimed: by name (as things are when the hand gets there), at a place or a way, or where it already is.
    if (op === "thing" || s.on !== undefined) { since = ""; place = false; }
    else if ((op === "to" || op === "dir" || op === "move" || s.x !== undefined || s.y !== undefined) && !held) {
      if (since === "press") return { at, kind: "blind", after: "press" };
      place = since === "scroll";
    }
    if (["tap", "click", "down", "press", "force_click"].includes(op)) {
      if (place || since === "scroll") return { at, kind: "blind", after: "scroll" };
      if (++presses > HORIZON) return { at, kind: "horizon" };
    }
    if (op === "down") { held = true; continue; }
    if (op === "up") held = false;
    if (["tap", "click", "up", "press", "force_click"].includes(op)) { if (!s.anyway) since = "press"; }
    else if (["scroll", "fingers", "pinch", "rotate", "smart_zoom", "swipe"].includes(op) && !held) {
      if (since === "press") return { at, kind: "blind", after: "press" };
      since = "scroll";
      if (op === "fingers") { touch = !s.flick; if (s.flick && ++presses > HORIZON) return { at, kind: "horizon" }; }
    }
  }
  return null;
}

/**
 * About how long the hand needs for these moves, in ms: what decides between the "Just a sec…" pill and the full
 * lock. It leans long on purpose (a guess that is too short would hold the user without the warning), and anything
 * that goes on until told otherwise (fingers play / wave / stir / roam / go) has no end: Infinity.
 */
export function wingMs(moves: any[]): number {
  let t = 0;
  for (const m of moves) {
    if (m.k === "rest" || m.k === "settle") t += m.ms ?? 0;
    else if (m.k === "exact") t += (m.step.ms ?? 0) + (m.step.timeout_ms ?? (["wait_until", "expect", "gone"].includes(m.step.op) ? 2000 : 0)) + 400;
    else if (m.k === "fingers" && m.goal) t += 3500;
    else if (m.k === "fingers") t += m.motif && m.motif !== "calm" ? Infinity : m.wander ? m.ms ?? 1500 : m.orbit ? Math.abs(m.turns ?? 1) * 800 : m.like ? 1500 : m.pts ? 300 + 200 * m.pts.length : 200;
    else if (m.goal) t += 3500; // it takes as long as the thing takes to get there
    else if (m.k === "thing" || m.k === "to" || m.k === "dir" || m.k === "scroll") t += 400;
    else if (m.k === "tap") t += 150 * (m.count ?? 1) + 100; // and the moment its answer takes to be seen
    else if (m.k === "lift") t += 700; // and what the thing does once it is let go
    else if (m.k === "down" || m.k === "up") t += 100;
  }
  return t;
}
