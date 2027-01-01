// What the main thread was doing between two moments of a recording: eye_report {view:"stacks", from_s, to_s}. A run
// knows when the app was busy (CPU per quarter second, the length of a stall); this says with what. Two sources, both
// on the frames' clock: Instruments' Time Profiler (profile.json, `profile:true`: a sample every millisecond the thread
// ran) and the probe's watchdog (probe.ndjson: a sample every 3ms or so of any run-loop turn that overran a frame).
// Pure: reads the run's files, writes nothing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * One function as it stood on the stack. `own`: the app's code. `plumbing`: true of every frame ever drawn, so it says
 * nothing. `generic`: a system function the compiler copied into the app (Collection.map): the app's, but not its name.
 */
export type Frame = { name: string; lib: string; own: boolean; plumbing: boolean; generic?: boolean };
/** Stacks are leaf first; `ms` is the main-thread time a sample stands for. */
export type Samples = { source: string; every_ms: number; app: string; frames: Frame[]; at: { t: number; ms: number; st: number[] }[];
  /** The probe only looks at turns that overran: the rest of its time is unknown, not idle. */
  onlyStalls: boolean };

/** The run loop, the commit and the layout pass around everything an app does, and what the compiler wraps around code. */
const PLUMBING = new RegExp("^($|" + [
  "0x", "closure #", "AttributeGraph\\.", "\\?", "static NSRunLoop\\.", "update #\\d", "NSHostingView\\.requestUpdate", "<deduplicated_symbol>", "start$", "main$", "static \\S+\\.\\$?main", "runApp", "__debug_main", "NSApplicationMain", "-\\[NSApplication[ (]", "__?NSApplication", "closure #1 in KitRendererCommon",
  "_*CFRunLoop", "__CFRUNLOOP", "__CFMachPort", "RunCurrentEventLoop", "ReceiveNextEvent", "_BlockUntilNextEvent", "_DPS", "_dispatch_", "NSDisplayCycle", "__NSWindowGetDisplayCycle", "__NSWindowGetDisplayCycleObserver", "stepTransactionFlush",
  "stepIdle", "CA::Transaction::", "CA::Context::commit", "UC::DriverCore", "NSPerformVisuallyAtomicChange", "\\+\\[NSAnimationContext", "_*NSViewLayout", "-\\[NSView (_layout|layoutSubtree|_updateConstraints|updateConstraints)", "-\\[NSWindow(\\(\\w+\\))? (_layout|layoutIfNeeded|_updateConstraints|updateConstraints)",
  "__\\d+-\\[", "NSHostingView\\.(layout|_layout|beginTransaction)", "ViewGraph(RootValueUpdater)?\\.", "ViewRendererHost\\.", "ViewGraphRenderHost\\.", "GraphHost\\.", "UpdateGroup\\.", "Update\\.", "static Update\\.", "AG::", "AGGraph", "AGSubgraph", "Attribute\\.", "(static )?AGAttribute\\.", "RawRepresentable\\.rawValue", "@callee", "@escaping", "block_destroy_helper", "DisplayList\\.ViewUpdater\\.(render|update|updateInheritedView)\\(", "ViewGraphRenderDelegate\\.", "mshMIGPerform", "_Xperform", "getter of superValue", "block_copy_helper", "modeEventProcessingWaitEnter", "renderOnMainThread", "CA::Display::DisplayLink", "(Dynamic|Static)Body\\.updateValue", "thunk for ", "implicit closure", "dispatch #", "protocol witness for (static )?(Rule|StatefulRule|AsyncAttribute|_AttributeBody)",
  "swift::", "swift_", "_?swift_", "static Rule\\.", "static StatefulRule\\.", "ObservationCenter\\.", "withObservationTracking", "_objc_msgSend", "objc_msgSend", "__swift", "DYLD-STUB", "outlined ",
].join("|") + ")");
const MODULE = /^((?:static )?)(?:SwiftUI|SwiftUICore|Swift|AppKit|Foundation|Combine|Observation|_Concurrency|__C)\./;
/** `name(proposal: P, subviews: S)` → `name(proposal:subviews:)`, and what has no labels → `name()`. Types say little in a stack and take a line. */
function labels(s: string): string {
  let out = "", depth = 0, arg = "", args: string[] = [];
  for (const c of s) {
    if (c === "(" && depth++ === 0) { args = []; arg = ""; continue; }
    if (c === ")" && depth > 0 && --depth === 0) {
      args.push(arg);
      // Profiles print the labels alone already: (proposal:subviews:cache:).
      const l = /^(\w+:)+$/.test(args[0]) ? [args[0]] : args.map((x) => x.trim().match(/^(\w+): /)?.[1]).filter((x) => x && x !== "_").map((x) => `${x}:`);
      out += `(${l.join("")})`;
      continue;
    }
    if (!depth) out += c; else if (c === "," && depth === 1) { args.push(arg); arg = ""; } else arg += c;
  }
  return out;
}
/**
 * A function's name without what the compiler wraps around it (closures, specializations, witnesses, private
 * discriminators, generics, types), so that all of them count as the one function a person wrote. The probe demangles
 * in full and Instruments briefly: both come out the same.
 */
export function bare(f: string, module = false): string {
  if (/^([-+]\[|<dedup|0x|_{2,}\d)/.test(f)) return f;
  let s = f.replace(/\((\w+) in _[0-9A-F]{8,}\)/g, "$1").replace(/\(extension in \w+\):/g, "").replace(/\(anonymous namespace\)::/g, "");
  for (let was = ""; was !== s;) {
    was = s;
    s = s.replace(/^.*?specialization <.*> of /, "")
      .replace(/^(specialized |merged |@objc |@nonobjc |partial apply (forwarder )?(for|of) |curry thunk of |reabstraction thunk helper (from|for|of) |protocol witness for |lazy protocol witness table accessor for )/, "")
      .replace(/^default argument \d+ of /, "").replace(/^(implicit )?closure #\d+ (.*? )?(in|of) /, "");
    if (!module) s = s.replace(MODULE, "$1");
  }
  for (let was = ""; was !== s;) { was = s; s = s.replace(/(?<=[\w)\]])<[^<>]*>/g, ""); }
  s = s.replace(/ in conformance .*$/, "").replace(/ -> .*$/, "").replace(/\.getter( : .*)?$/, "").replace(/\.setter( : .*)?$/, " (set)");
  return labels(s).trim();
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s[s.length >> 1] ?? 0; };
const SYSTEM = /^(lib|Swift|AttributeGraph|CoreFoundation|AppKit|QuartzCore|Foundation|Combine|CoreGraphics|Metal|dyld|HIToolbox|SkyLight|CoreAnimation|IOKit|CoreText|CoreServices|RenderBox|CoreUI|Observation|DesignLibrary|UIFoundation|UniversalControl|\?)/;
/** The app's own binary in a profile: the commonest one that is not the system's (a Debug build keeps its code in <app>.debug.dylib). */
export function appBinary(p: { frames: [string, string][]; samples: [number, number[]][] }): string {
  const c = new Map<string, number>();
  for (const [, st] of p.samples.slice(0, 5000)) for (const f of new Set(st)) {
    const b = p.frames[f]?.[1] ?? "", debug = b.endsWith(".debug.dylib");
    if (b && (debug || (!SYSTEM.test(b) && !b.endsWith(".dylib")))) c.set(b, (c.get(b) ?? 0) + 1);
  }
  return [...c].sort((x, y) => y[1] - x[1])[0]?.[0] ?? "";
}
export function frame(name: string, lib: string, own: boolean): Frame {
  const mod = lib.replace(/\.debug\.dylib$/, ""), n = bare(name).replace(new RegExp(`^((?:static )?)${mod.replace(/\W/g, "\\$&")}\\.`), "$1");
  // Two letters are what is left of a name that was cut in its middle.
  const plumbing = PLUMBING.test(n) || n.length < 3;
  return { name: n, lib, own: own && !plumbing && !/^(main|\?)/.test(n), plumbing, generic: own && MODULE.test(bare(name, true)) };
}
/**
 * Whom one stack (leaf first) points at: the deepest function the app's own people wrote, and only when there is none
 * a system function copied into the app. Neither: the frameworks worked alone, and `sys` is what they were at (the
 * outermost of theirs that says something: the leaf is told apart from it).
 */
export function culprit(st: (Frame | undefined)[]): { own?: string; sys?: string } {
  const own = st.find((f) => f?.own && !f.generic) ?? st.find((f) => f?.own);
  if (own) return { own: own.name };
  const sys = st.filter((f) => f && !f.plumbing && !/^(main|\?)/.test(f.name)).pop();
  return sys ? { sys: `${sys.name} [${sys.lib}]` } : {};
}
/** Under this many samples a percentage is a guess with a number on it: 3 of 4 is said as 3 of 4. */
export const ENOUGH = 10;
export const shareOf = (c: number, n: number) => (n >= ENOUGH ? `${Math.round((100 * Math.min(c, n)) / n)}%` : `${c} of ${n}`);
export const howMany = (n: number) => `${n} sample${n === 1 ? "" : "s"}${n < ENOUGH ? ", too few to tell shares" : ""}`;

const cache = new Map<string, { key: string; s: Samples[] }>();
/** Every main-thread sample of a run, one entry per source: Instruments first, it misses nothing. */
export function loadSamples(dir: string, t0Mach: number, t0Wall: number, binary?: string): Samples[] {
  const pf = join(dir, "profile.json"), nf = join(dir, "probe.ndjson"), out: Samples[] = [];
  let key = binary ?? "";
  for (const f of [pf, nf]) try { key += `|${readFileSync(f).length}`; } catch { key += "|-"; }
  const had = cache.get(dir);
  if (had?.key === key) return had.s;
  if (existsSync(pf)) try {
    const p = JSON.parse(readFileSync(pf, "utf8")) as { frames: [string, string][]; samples: [number, number[]][] };
    const app = binary ?? appBinary(p), at = p.samples.map(([w, st]) => ({ t: w - t0Wall, ms: 1, st })).sort((a, b) => a.t - b.t);
    // A thread that is waiting is not sampled, so the commonest step is the sampling interval and not a rest.
    const every = Math.max(0.5, Math.round(10 * 1000 * median(at.slice(1, 4000).map((s, i) => s.t - at[i].t).filter((x) => x > 0.0002))) / 10) || 1;
    for (const s of at) s.ms = every;
    if (at.length) out.push({ source: "Instruments", every_ms: every, app: app.replace(/\.debug\.dylib$/, ""), frames: p.frames.map(([n, b]) => frame(n, b, b === app || b === `${app}.debug.dylib`)), at, onlyStalls: false });
  } catch { /* an export cut short */ }
  if (existsSync(nf) && t0Mach) try {
    const frames: Frame[] = [], stalls = new Map<number, any>();
    let app = "the app", thr = 0;
    for (const l of readFileSync(nf, "utf8").split("\n")) {
      const k = l.slice(0, 8);
      if (k !== '{"k":"F"' && k !== '{"k":"H"' && k !== '{"k":"S"') continue;
      let r: any; try { r = JSON.parse(l); } catch { continue; }
      if (r.k === "S") thr = Number(r.stall_ms ?? 0);
      else if (r.k === "F") { frames[r.i] = frame(String(r.s), String(r.b), !!r.a); if (r.a && r.b && !r.b.endsWith(".dylib")) app = r.b; else if (r.a && /\.debug\.dylib$/.test(r.b)) app = r.b.replace(/\.debug\.dylib$/, ""); }
      else if (Array.isArray(r.s)) stalls.set(r.t, r); // a stall in progress is rewritten as it grows
    }
    const at: Samples["at"] = [];
    for (const h of stalls.values()) {
      const n = h.s.length;
      if (!n) continue;
      // When each was taken: said by the probe, or (older runs) what its schedule comes to, every poll at first, then every eighth.
      const guess = (i: number) => thr + (i < 32 ? i : 32 + (i - 32) * 8), span = Math.max(1, guess(n - 1) + 1 - thr), given = Array.isArray(h.at) && h.at.length === n;
      const when = (i: number) => (given ? Number(h.at[i]) : thr + ((guess(i) - thr) / span) * Math.max(0, h.ms - thr));
      for (let i = 0; i < n; i++) at.push({ t: h.t - t0Mach + when(i) / 1000, ms: ((i + 1 < n ? when(i + 1) : h.ms) - (i ? when(i) : 0)), st: h.s[i] });
    }
    at.sort((a, b) => a.t - b.t);
    // Every 1ms; older runs every 3.
    const gaps = at.slice(1).map((s, i) => (s.t - at[i].t) * 1000).filter((x) => x > 0.2 && x < 5);
    if (at.length) out.push({ source: "the probe", every_ms: Math.max(1, Math.round(median(gaps)) || 3), app, frames, at, onlyStalls: true });
  } catch { /* no stalls to read */ }
  cache.set(dir, { key, s: out });
  if (cache.size > 4) cache.delete(cache.keys().next().value!);
  return out;
}

const within = (s: Samples, from: number, to: number) => s.at.filter((x) => x.t >= from && x.t < to);
const sum = (v: { ms: number }[]) => v.reduce((t, x) => t + x.ms, 0);
/** The best source for a stretch: the first that has anything in it. */
export function samplesOf(all: Samples[], from: number, to: number): { s: Samples; hits: Samples["at"] } | null {
  for (const s of all) { const hits = within(s, from, to); if (hits.length) return { s, hits }; }
  return null;
}
/** Time with a function on the stack, what it called included; a function counts once per sample, however deep it recursed. */
export function inclusive(s: Samples, hits: Samples["at"], keep: (f: Frame) => boolean): { name: string; lib: string; own: boolean; ms: number }[] {
  const by = new Map<string, { name: string; lib: string; own: boolean; ms: number }>();
  for (const h of hits) {
    const seen = new Set<string>();
    for (const i of h.st) {
      const f = s.frames[i];
      if (!f || !keep(f) || seen.has(f.name)) continue;
      seen.add(f.name);
      const e = by.get(f.name) ?? { name: f.name, lib: f.lib, own: f.own, ms: 0 };
      e.ms += h.ms; by.set(f.name, e);
    }
  }
  return [...by.values()].sort((a, b) => b.ms - a.ms);
}

/** One line on what a stretch was spent on, for whatever else is said about it ("" when nobody was looking). */
export function doingThen(all: Samples[], from: number, to: number): string {
  const f = samplesOf(all, from, to);
  if (!f) return "";
  const busy = sum(f.hits), few = f.hits.length < ENOUGH, pct = (x: number) => (few ? "" : ` ${Math.round((100 * x) / busy)}%`);
  const some = (v: ReturnType<typeof inclusive>) => distinct(v).filter((x) => x.ms >= 0.05 * busy);
  const own = some(inclusive(f.s, f.hits, (x) => x.own)).slice(0, 3), sys = some(inclusive(f.s, f.hits, (x) => !x.own && !x.plumbing)).slice(0, own.length ? 2 : 4);
  return `busy ${busy.toFixed(0)}ms of ${((to - from) * 1000).toFixed(0)}ms${f.s.onlyStalls ? " (overrunning turns alone)" : ""}${few ? ` (${howMany(f.hits.length)})` : ""}: ${[...own, ...sys].map((x) => `${cut(x.name, 60)}${pct(x.ms)}`).join(" · ") || "nothing but the frameworks' own plumbing"}`;
}
/** A caller and what it calls show the same share: one of a run of equals says it (the innermost: it is the most exact). */
function distinct(v: { name: string; lib: string; own: boolean; ms: number }[]) {
  const out: typeof v = [];
  for (const x of v) if (!out.some((y) => Math.abs(y.ms - x.ms) < 0.02 * y.ms && y.lib === x.lib)) out.push(x);
  return out;
}
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---- the paths

type Node = { f: Frame; ms: number; kids: Map<string, Node> };
/** The calls from the outside in, plumbing left out, so that what is left reads as "this, for that". */
function tree(s: Samples, hits: Samples["at"]): Node {
  const root: Node = { f: { name: "", lib: "", own: false, plumbing: true }, ms: 0, kids: new Map() };
  for (const h of hits) {
    let at = root, last = "";
    root.ms += h.ms;
    for (let i = h.st.length - 1; i >= 0; i--) {
      const f = s.frames[h.st[i]];
      if (!f || f.plumbing || f.name === last) continue;
      last = f.name;
      let k = at.kids.get(f.name);
      if (!k) at.kids.set(f.name, (k = { f, ms: 0, kids: new Map() }));
      k.ms += h.ms; at = k;
    }
  }
  return root;
}
/** A node a line; a chain of calls that never forks is one line, its ends and the app's own functions named. */
function treeLines(root: Node, total: number, floor: number, max: number, few: boolean): string[] {
  const L: string[] = [];
  let left = 0;
  const walk = (n: Node, depth: number) => {
    for (const first of [...n.kids.values()].filter((k) => k.ms >= floor).sort((a, b) => b.ms - a.ms)) {
      const chain = [first];
      for (let k = first; ;) {
        const big = [...k.kids.values()].filter((x) => x.ms >= floor);
        if (big.length !== 1 || big[0].ms < 0.85 * k.ms) break;
        chain.push((k = big[0]));
      }
      const own = chain.filter((x) => x.f.own), ends = new Set([chain[0], ...own.slice(0, 3), ...(chain.length > 2 ? [chain[chain.length >> 1]] : []), chain[chain.length - 1]]);
      const shown = chain.filter((x) => ends.has(x)), text = shown.map((x, i) => `${i && chain.indexOf(x) - chain.indexOf(shown[i - 1]) > 1 ? "… › " : ""}${x.f.own ? "● " : ""}${cut(x.f.name, 80)}`).join(" › ");
      if (L.length < max) L.push(`${"  ".repeat(depth)}${first.ms.toFixed(0).padStart(4)}ms ${(few ? "" : `${Math.round((100 * first.ms) / total)}%`).padStart(4)}  ${text}`); else left++;
      walk(chain[chain.length - 1], depth + 1);
    }
  };
  walk(root, 0);
  if (left) L.push(`… ${left} smaller branches (narrow from_s / to_s, or match)`);
  return L;
}

export type StackOptions = { from_s?: number; to_s?: number; top?: number; match?: string[]; bin_ms?: number; kinds?: (names: string[]) => Set<string> };
/** eye_report {view:"stacks"}: when the main thread was busy in a stretch, and with what. */
export function stacksText(all: Samples[], span: number, o: StackOptions = {}): string {
  const from = o.from_s ?? 0, to = o.to_s ?? span, len = (to - from) * 1000, head = `on the main thread, ${from.toFixed(2)}s–${to.toFixed(2)}s (${len.toFixed(0)}ms)`;
  const how = `profile:true on the session samples it every millisecond (Instruments), the probe samples the turns that overran a frame`;
  if (!(to > from)) return `to_s must come after from_s`;
  if (!all.length) return `${head}: nobody was sampling it in this run. ${how}. Record it again with one of them.`;
  const f = samplesOf(all, from, to);
  if (!f) {
    const s = all[0], near = s.at.map((x) => x.t).filter((t) => t < from).pop(), next = s.at.find((x) => x.t >= to)?.t;
    return `${head}: ${s.onlyStalls ? `the probe saw no turn over a frame here, and it samples nothing else: whatever the app did, no single turn of it was long. profile:true samples the rest too` : "it did not run at all: not one sample (Instruments)"}.${near !== undefined ? ` Last before: ${near.toFixed(2)}s.` : ""}${next !== undefined ? ` Next: ${next.toFixed(2)}s.` : ""}`;
  }
  const words = (o.match ?? []).map((w) => w.toLowerCase());
  const has = (h: Samples["at"][0]) => h.st.some((i) => { const n = f.s.frames[i]; return n && words.some((w) => n.name.toLowerCase().includes(w)); });
  const busyAll = sum(f.hits), hits = words.length ? f.hits.filter(has) : f.hits;
  const L = [head];
  L.push(`busy ${busyAll.toFixed(0)}ms (${Math.round((100 * busyAll) / len)}%) · ${f.s.source}, ${f.hits.length} sample${f.hits.length === 1 ? "" : "s"}${f.s.onlyStalls ? ", only of the turns that overran a frame: the rest of the time is not known to be idle" : `, one per ${f.s.every_ms}ms it ran`}`);
  if (words.length) {
    if (!hits.length) return [...L, `nothing on the stack was called ${words.map((w) => `"${w}"`).join(" or ")} in this stretch`].join("\n");
    L.push(`with ${words.map((w) => `"${w}"`).join(" or ")} on the stack: ${sum(hits).toFixed(0)}ms, ${Math.round((100 * sum(hits)) / busyAll)}% of that. Everything below is of these alone`);
  }
  const busy = sum(hits), few = hits.length < ENOUGH, pct = (x: number) => (few ? "" : `${Math.round((100 * x) / busy)}%`);
  if (few) L.push(`only ${howMany(hits.length)}: what was seen is below, how much of the time it took is not known`);
  // When: enough bins to see the bursts, few enough to read.
  const bin = o.bin_ms ?? ([5, 10, 20, 25, 50, 100, 250, 500, 1000].find((b) => len / b <= 40) ?? 1000), cells = new Array(Math.max(1, Math.ceil(len / bin - 1e-6))).fill(0);
  for (const h of hits) cells[Math.min(cells.length - 1, Math.floor(((h.t - from) * 1000) / bin + 1e-6))] += h.ms;
  if (cells.length > 1) L.push(`ms busy in each ${bin}ms from ${from.toFixed(2)}s: ${cells.map((c) => c.toFixed(0)).join(" ")}`);
  const n = o.top ?? 10, row = (x: { name: string; lib: string; own: boolean; ms: number }) => `  ${x.ms.toFixed(0).padStart(4)}ms ${pct(x.ms).padStart(4)}  ${cut(x.name, 110)}${x.own ? "" : ` [${x.lib}]`}`;
  const floor = Math.max(0.02 * busy, Math.min(1.5 * f.s.every_ms, busy / 2)), own = inclusive(f.s, hits, (x) => x.own).filter((x) => x.ms >= floor);
  const little = own.length ? [] : inclusive(f.s, hits, (x) => x.own);
  L.push(own.length ? `${f.s.app}'s own code (time with it on the stack, what it called included):`
    : `${f.s.app}'s own code hardly ran${little.length ? ` (${cut(little[0].name, 80)}, ${little[0].ms.toFixed(0)}ms)` : ": it was never on the stack"}. The frameworks were at work, on what it had changed before`, ...own.slice(0, n).map(row));
  if (own.length > n) L.push(`  … ${own.length - n} more (top)`);
  const sys = distinct(inclusive(f.s, hits, (x) => !x.own && !x.plumbing)).filter((x) => x.ms >= floor);
  if (sys.length) L.push(`the frameworks, for what (the run loop, commits and graph updates around everything left out):`, ...sys.slice(0, n).map(row));
  const paths = treeLines(tree(f.s, hits), busy, Math.max(0.05 * busy, Math.min(2 * f.s.every_ms, busy / 2)), 24, few);
  if (paths.length) L.push(`the paths, outermost first (● = ${f.s.app}'s own; a branch under 5% is left out):`, ...paths.map((x) => `  ${x}`));
  const leaf = new Map<string, number>();
  for (const h of hits) { const x = f.s.frames[h.st[0]]; if (x) { const k = `${cut(x.name, 90)} [${x.lib}]`; leaf.set(k, (leaf.get(k) ?? 0) + h.ms); } }
  L.push(`innermost: ${[...leaf].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${pct(v)}`.trim()).join(" · ")}`);
  if (o.kinds) {
    const k = new Map<string, number>();
    for (const h of hits) for (const c of o.kinds(h.st.map((i) => f.s.frames[i]?.name ?? "?"))) k.set(c, (k.get(c) ?? 0) + h.ms);
    if (k.size) L.push(`kinds of work (they nest): ${[...k].sort((a, b) => b[1] - a[1]).slice(0, 7).map(([x, v]) => `${x} ${pct(v)}`.trim()).join(" · ")}`);
  }
  L.push(`match:["<word>"] keeps the samples with that word on the stack`);
  return L.join("\n");
}
