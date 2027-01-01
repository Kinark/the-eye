// A run as a menu. Everything a recording logged (what a viewer noticed, the motions, the main thread's stalls and
// their stacks, CPU and energy, what the hand did, what the app told accessibility, the elements on screen, the
// layers that moved) is indexed once into entries with ids. A reply then shows a headline and a menu: one line per
// section, its worst few. The reader opens an id for the thing and everything around it (the stall under a freeze,
// the press before it, the layers that moved then and their tree), lists a section, or finds by words: "most cpu",
// "worst freeze", "Save button", "after 2s". Pure: reads the run's files, writes nothing.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { analyze, loadRun, type Options } from "./analyze.ts";
import { blamed, byProbe, loadActions, loadSaid, loadStalls, notice, placeSaid, sym, type Seen } from "./notice.ts";
import { ENOUGH, doingThen, howMany, inclusive, loadSamples, shareOf, type Samples } from "./stacks.ts";
import { elements, type AXWindow } from "./still.ts";
import { loadUnder } from "./under.ts";

export type Entry = {
  id: string; sec: string; kind: string;
  /** Run clock, seconds. */
  t?: number; t1?: number;
  title: string; body: string[];
  /** Ranking keys: sev, ms, cpu, energy, wake, travel, samples, latency, stutter. */
  rank: Record<string, number>;
  /** Where on screen, global points. */
  at?: [number, number, number, number];
  /** Searchable words beyond the title and body (roles, kinds). */
  tags?: string;
};
export type Index = { dir: string; built: number; key: string; span: number; hz: number; seen: Seen | null; entries: Entry[]; notes: string[];
  /** What the main thread was seen doing, when somebody sampled it (stacks.ts). */
  samples: Samples[];
  /** Per moving layer: [t, travel] per change, for "what moved then". */
  layerMoves: Map<string, number[][]> };

const SECTIONS: { k: string; name: string }[] = [
  { k: "N", name: "noticed (defects, worst first)" },
  { k: "R", name: "facts (answers, what moved each motion)" },
  { k: "M", name: "motions" },
  { k: "S", name: "main-thread stalls" },
  { k: "F", name: "functions blamed" },
  { k: "C", name: "CPU & energy" },
  { k: "A", name: "what the hand did" },
  { k: "E", name: "what the app told accessibility" },
  { k: "U", name: "elements on screen" },
  { k: "L", name: "layers that moved (probe)" },
  { k: "X", name: "more readings" },
];
const secName = (k: string) => SECTIONS.find((s) => s.k === k)?.name ?? k;

const ms = (x: number) => `${x >= 100 ? x.toFixed(0) : x.toFixed(1)}ms`;
const at = (t: number) => `${t.toFixed(2)}s`;
/** Shortened where a clause ends, so that what is left still says something. */
function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const head = s.slice(0, n - 1), end = Math.max(...[" · ", " — ", "; ", ": ", ", ", " ("].map((x) => head.lastIndexOf(x)));
  return end >= 0.5 * n ? `${head.slice(0, end)} …` : `${head}…`;
}
const lines = (f: string) => { try { return readFileSync(f, "utf8").split("\n"); } catch { return []; } };
const json = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const firstMs = (s: string) => { const m = /(\d+(?:\.\d+)?)ms/.exec(s); return m ? Number(m[1]) : 0; };

const cache = new Map<string, Index>();

/** The index of one run folder; rebuilt when its files changed (a running session is re-read every time it is asked). */
export function runIndex(dir: string, o: Options & { live?: boolean } = {}): Index {
  let key = "";
  try { key = ["frames.csv", "stalls.json", "extra.json", "ax_tree_end.json", "events.jsonl", "probe.ndjson", "profile.json", "self.json"].map((f) => { try { return statSync(join(dir, f)).mtimeMs; } catch { return 0; } }).join(","); } catch { /* */ }
  const c = cache.get(dir);
  if (c && c.key === key && !o.live) return c;
  const ix = build(dir, o);
  ix.key = key;
  cache.set(dir, ix);
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  return ix;
}

function build(dir: string, o: Options & { live?: boolean }): Index {
  const csv = join(dir, "frames.csv");
  const E: Entry[] = [], notes: string[] = [];
  const ix: Index = { dir, built: Date.now(), key: "", span: 0, hz: 0, seen: null, entries: E, notes, samples: [], layerMoves: new Map() };
  const add = (sec: string, e: Omit<Entry, "id" | "sec">) => { const n = E.filter((x) => x.sec === sec).length + 1; const x = { id: `${sec}${n}`, sec, ...e }; E.push(x); return x; };
  let t0Mach = 0, t0Wall = 0;
  let segs: { start_s: number; end_s: number }[] = [];
  try {
    const { rows, meta } = loadRun(csv);
    const a = analyze(rows, meta, o);
    ix.span = a.span_s; ix.hz = a.refresh_hz;
    t0Mach = Number(meta.t0_mach ?? 0); t0Wall = Number(meta.t0_wall ?? 0);
    const s = notice(rows, meta, a, { ...o, dir, still_recording: o.live });
    ix.seen = s;
    segs = a.segments;
    for (const p of s.percepts.filter((x) => x.sev > 0)) {
      add("N", { kind: p.kind, t: p.from ?? p.t, t1: p.to, title: `${p.kind === "blind" ? "⚠" : p.sev >= 2 ? "✗" : "~"} ${p.text}`,
        body: [...(p.why ?? []).map((w) => (w.startsWith(" ") ? w : `why: ${w}`)), ...(p.more ?? [])],
        rank: { sev: p.sev, ms: p.from !== undefined && p.to !== undefined ? (p.to - p.from) * 1000 : firstMs(p.text), stutter: /judder|hitch|uneven|low-rate|sparse/.test(p.kind + p.text) ? p.sev : 0 },
        tags: { freeze: "freeze frozen hang hung stall blocked", judder: "stutter judder jank hitch uneven", jump: "jump pop", flash: "flash flicker", "no-response": "slow latency response unanswered", blind: "blind unseen", "low-rate": "stutter low fps", sparse: "stutter sparse frames", wobble: "wobble stutter", pop: "pop jump", stall: "freeze stall blocked", cut: "cut" }[p.kind] ?? p.kind });
    }
    for (const p of s.percepts.filter((x) => x.sev === 0).sort((x, y) => x.t - y.t)) {
      add("R", { kind: p.kind, t: p.from ?? p.t, t1: p.to, title: `· ${p.text}`, body: p.more ?? [],
        rank: { latency: /^answered/.test(p.text) ? firstMs(p.text) : 0, ms: p.from !== undefined && p.to !== undefined ? (p.to - p.from) * 1000 : 0 },
        tags: p.kind === "response" ? "answer response latency" : p.kind === "motion" ? "motion engine spring curve animation moved" : p.kind });
    }
    a.segments.forEach((g, i) => {
      const engine = s.percepts.find((p) => p.sev === 0 && p.kind === "motion" && (p.from ?? p.t) >= g.start_s - 0.05 && (p.from ?? p.t) <= g.end_s);
      // What drove it goes on the line itself: the answer most often wanted from a motion, without opening it.
      const by = (engine?.more ?? []).map((l) => l.trim()).find((l) => l.startsWith("moved by:"))?.replace(/^moved by: /, "").split(" — ")[0];
      add("M", { kind: "motion", t: g.start_s, t1: g.end_s,
        title: `motion ${i + 1}: ${at(g.start_s)}–${at(g.end_s)} (${ms(g.duration_ms)}) · ${by ? `${cut(by.split("): ")[0] + (by.includes("): ") ? ")" : ""), 100)} · ` : ""}${g.fps.toFixed(0)} fps of ${a.refresh_hz} · ${g.hitches} hitch${g.hitches === 1 ? "" : "es"}${g.long_hitches ? ` (${g.long_hitches} long)` : ""} · worst gap ${ms(g.gap_max_ms)}`,
        body: [
          ...(engine?.more ?? []).filter((l) => /moved by|or equally/.test(l)).map((l) => l.trim()),
          `frames: ${g.new_frames} new, ${g.stalled_refreshes} refreshes with nothing new (${g.stall_pct}%), gap p50 ${ms(g.gap_p50_ms)} · p95 ${ms(g.gap_p95_ms)} · max ${ms(g.gap_max_ms)}`,
          `extent: width ${g.extent.w_from}→${g.extent.w_to}pt (${g.extent.w_min}…${g.extent.w_max}), height ${g.extent.h_from}→${g.extent.h_to}pt (${g.extent.h_min}…${g.extent.h_max}) · ${g.velocity_jumps} abrupt speed change${g.velocity_jumps === 1 ? "" : "s"}`,
        ].filter(Boolean),
        rank: { ms: g.duration_ms, stutter: g.hitches + 2 * g.long_hitches + g.velocity_jumps + g.stall_pct / 10, sev: g.long_hitches ? 2 : g.hitches ? 1 : 0 }, tags: `motion animation ${by ?? ""}` });
    });
    if (s.under?.length) add("X", { kind: "under", title: `under the pixels: ${s.lost?.short ?? cut(s.under[1] ?? s.under[0], 90)}`, body: s.under, rank: {}, tags: "commits window server frames gpu render" });
    if (s.said?.silent) notes.push(s.said.silent);
  } catch (e: any) { notes.push(`the frames could not be read: ${e.message}`); }
  const rec = (mach: number) => mach - t0Mach;

  // The main thread, held: each stall, and the functions it was in.
  const st = loadStalls(dir);
  if (!st) notes.push(existsSync(join(dir, "probe.ndjson")) ? "the probe found no main-thread stall" : `no probe was inside the app: stalls ${existsSync(join(dir, "profile.json")) ? "are not timed (Instruments sampled the main thread: F, and view:\"stacks\")" : "and the functions that blocked are not measured (a Debug build gets one by itself; profile:true samples the main thread every millisecond)"}`);
  const fn = new Map<string, { ms: number; n: number; stalls: string[]; kind: "app" | "frameworks" | "leaf" }>();
  for (const x of st?.stalls ?? []) {
    const t = rec(x.t);
    const share = (v: [string, number][]) => { const by = new Map<string, number>(); for (const [f, c] of v) { const k = sym(f, 90, true); by.set(k, (by.get(k) ?? 0) + c); } return [...by].sort((p, q) => q[1] - p[1]); };
    const app = share(x.app), sys = share(x.sys ?? []), leaf = share(x.leaf), to = blamed(x);
    // A native stall counts samples (n of them); a page's long frame has no samples, its entries are ms of script.
    const part = (c: number) => (x.n ? c / x.n : c / Math.max(1, x.ms));
    const pct = (c: number) => (x.n ? shareOf(c, x.n) : `${Math.round(100 * Math.min(1, part(c)))}%`);
    const who = to ? `${sym(to.name, 70)}${to.own || !x.n ? "" : ", none of the app's own code"}` : leaf[0]?.[0] ?? (x.lines?.[0] ?? "");
    const e = add("S", { kind: "stall", t, t1: t + x.ms / 1000,
      title: `main thread ${x.ongoing ? "STILL blocked after" : "blocked"} ${ms(x.ms)} at ${at(t)}${byProbe(x)}${who ? ` · ${cut(who, 100)}` : x.n ? "" : " (too short to sample)"}`,
      body: [
        x.n ? howMany(x.n) : "",
        app.length ? `the app's own code: ${app.slice(0, 5).map(([f, c]) => `${sym(f, 70)} ${pct(c)}`).join(" · ")}` : "",
        sys.length ? `the frameworks alone, no function of the app's own running: ${sys.slice(0, 4).map(([f, c]) => `${sym(f, 70, true)} ${pct(c)}`).join(" · ")}` : "",
        leaf.length ? `where it was (leaf): ${leaf.slice(0, 4).map(([f, c]) => `${sym(f, 70)} ${pct(c)}`).join(" · ")}` : "",
        ...(x.lines ?? []),
        x.stack.length ? "stack (innermost first):" : "",
        ...x.stack.slice(0, 24).map((f) => `  ${sym(f, 110, true)}`),
      ].filter(Boolean),
      rank: { ms: x.ms, samples: x.n, sev: x.ms >= 100 ? 3 : x.ms >= 50 ? 2 : 1 }, tags: `stall freeze blocked hang main thread ${who}` });
    for (const [list, kind] of [[app, "app"], [sys, "frameworks"], [leaf, "leaf"]] as const) for (const [f, c] of list) {
      const k = `${kind[0]}${f}`, cur = fn.get(k) ?? { ms: 0, n: 0, stalls: [], kind };
      cur.ms += x.ms * Math.min(1, part(c)); cur.n += x.n ? c : 0; if (!cur.stalls.includes(e.id)) cur.stalls.push(e.id);
      fn.set(k, cur);
    }
  }
  // Instruments, when the session recorded with profile: every main-thread sample, not only the stalls.
  ix.samples = loadSamples(dir, t0Mach, t0Wall);
  const prof = ix.samples.find((x) => !x.onlyStalls), profMs = prof ? prof.at.reduce((s, x) => s + x.ms, 0) : 0;
  // The app's own first, then what the frameworks did alone; where the thread stood (a wait, a retain) blames nobody and comes last.
  const order = { app: 0, frameworks: 1, leaf: 2 };
  for (const [k, v] of [...fn].sort((p, q) => order[p[1].kind] - order[q[1].kind] || q[1].ms - p[1].ms)) {
    const name = k.slice(1);
    const stalls = `${v.stalls.length} stall${v.stalls.length === 1 ? "" : "s"}`;
    add("F", { kind: v.kind, title: `${sym(name, 90, v.kind === "frameworks")} — ${v.n && v.n < ENOUGH ? `seen in ${v.n} sample${v.n === 1 ? "" : "s"} of ${stalls}, too few to time` : `~${ms(v.ms)} of main-thread blocking in ${stalls}`} (${{ app: "the app's own code", frameworks: "the frameworks alone, none of the app's own code", leaf: "where the thread was" }[v.kind]})`,
      body: [`${v.n ? `samples: ${v.n} · ` : ""}in ${v.stalls.join(", ")}`],
      rank: { cpu: v.ms, ms: v.ms, samples: v.n }, tags: `function blame culprit cpu heavy ${v.kind === "app" ? "app code" : "library"}` });
  }
  // The run loop and the graph updates are under everything: they blame nobody and are left out (stacks.ts).
  if (prof) for (const own of [true, false]) {
    for (const x of inclusive(prof, prof.at, (y) => (own ? y.own : !y.own && !y.plumbing)).slice(0, 20)) {
      if (x.ms / profMs < 0.02) continue;
      add("F", { kind: own ? "app" : "profile", title: `${sym(x.name, 90)} — ${x.ms.toFixed(0)}ms with it on the main thread's stack, ${Math.round((100 * x.ms) / profMs)}% of its time (${own ? "the app's own code" : `${x.lib}`}, Instruments)`, body: [],
        rank: { cpu: x.ms, samples: x.ms / prof.every_ms }, tags: `function cpu heavy instruments profile ${own ? "app code" : "library"}` });
    }
  }

  // What the recording itself cost: beside the CPU it is part of.
  const selfE = () => { if (ix.seen?.cost) add("C", { kind: "self", title: `the recording's own cost: ${ix.seen.cost.head || ix.seen.cost.lines[0]}`, body: ix.seen.cost.lines, rank: {}, tags: "overhead the-eye probe filming recording cost window server" }); };
  // CPU and energy, in quarter seconds, from rusage (and powermetrics as root).
  const u = t0Wall ? loadUnder(dir, t0Wall, t0Mach) : null;
  if (u?.vitals.length || u?.cost.length) {
    const B = 0.25, bins = new Map<number, { s: number; cpu: number; mj: number; wk: number; app: number[]; gpu: number[]; ws: number[] }>();
    const bin = (t: number) => { const k = Math.floor(t / B); if (!bins.has(k)) bins.set(k, { s: 0, cpu: 0, mj: 0, wk: 0, app: [], gpu: [], ws: [] }); return bins.get(k)!; };
    for (const v of u.vitals) { if (v.t < 0) continue; const b = bin(v.t); b.s += v.s; b.cpu += v.cpu; b.mj += v.mj; b.wk += v.wk; }
    for (const c of u.cost) { if (c.t < 0) continue; const b = bin(c.t); if (c.app_cpu !== undefined) b.app.push(c.app_cpu / 10); if (c.gpu_mw !== undefined) b.gpu.push(c.gpu_mw); if (c.ws_cpu !== undefined) b.ws.push(c.ws_cpu / 10); }
    const avg = (v: number[]) => (v.length ? v.reduce((p, q) => p + q, 0) / v.length : NaN);
    const pctOf = (b: { s: number; cpu: number; app: number[] }) => (b.s > 0 ? (100 * b.cpu) / b.s : avg(b.app));
    const all = [...bins.values()], tot = { s: 0, cpu: 0, mj: 0, wk: 0 };
    for (const b of all) { tot.s += b.s; tot.cpu += b.cpu; tot.mj += b.mj; tot.wk += b.wk; }
    const peak = Math.max(...all.map(pctOf).filter((x) => !Number.isNaN(x)), 0);
    add("C", { kind: "total", t: 0, t1: ix.span, title: `the whole run: CPU ${tot.s ? ((100 * tot.cpu) / tot.s).toFixed(0) : "?"}% on average (peak ${peak.toFixed(0)}% in a quarter second) · ${tot.mj.toFixed(0)} mJ · ${tot.wk} wakeups`,
      body: [`100% = one core busy · from ${[...u.by.own, ...u.by.root].join(", ")}`], rank: { cpu: tot.s ? (100 * tot.cpu) / tot.s : 0, energy: tot.mj, wake: tot.wk }, tags: "cpu energy power total average" });
    selfE();
    for (const [k, b] of [...bins].sort((p, q) => p[0] - q[0])) {
      const pct = pctOf(b);
      if (!(pct > 0) && !(b.mj > 0)) continue;
      const gpu = avg(b.gpu), ws = avg(b.ws);
      add("C", { kind: "stretch", t: k * B, t1: (k + 1) * B,
        title: `${at(k * B)}–${at((k + 1) * B)}: CPU ${Number.isNaN(pct) ? "?" : pct.toFixed(0)}% · ${b.mj.toFixed(1)} mJ · ${b.wk} wakeups${Number.isNaN(gpu) ? "" : ` · GPU ${gpu.toFixed(0)} mW`}${Number.isNaN(ws) ? "" : ` · window server ${ws.toFixed(0)}%`}`,
        body: ix.samples.length ? [] : ["what it was busy with was not sampled: profile:true on the session does"], rank: { cpu: Number.isNaN(pct) ? 0 : pct, energy: b.mj, wake: b.wk }, tags: "cpu energy power busy heavy wakeups" });
    }
  }

  if (!ix.entries.some((e) => e.kind === "self")) selfE();

  // What the hand did.
  const acts = loadActions(dir, t0Wall);
  for (const x of acts) {
    if ((x.op === "move" || x.op === "wait") && !x.note) continue;
    const a: any = x;
    add("A", { kind: x.op, t: x.t0, t1: x.t1, title: `${at(x.t0)} ${x.op}${x.note ? ` "${cut(x.note, 60)}"` : ""}${a.x !== undefined ? ` at (${Number(a.x).toFixed(0)},${Number(a.y).toFixed(0)})` : ""}${x.ok === false ? " · FAILED" : ""}`,
      body: [], rank: { ms: (x.t1 - x.t0) * 1000 }, at: a.x !== undefined ? [a.x, a.y, 0, 0] : undefined, tags: `action step hand press ${x.op === "click" ? "tap click" : ""}` });
  }

  // What the app said.
  const heard = loadSaid(dir, t0Wall);
  for (const e of heard?.events ?? []) add("E", { kind: e.event, t: e.t, t1: e.last, title: `${at(e.t)} ${cut(e.text, 120)}${placeSaid(e, segs, acts) ? ` · ${placeSaid(e, segs, acts)}` : ""}`, body: [], rank: { samples: e.n }, tags: "event accessibility announce said value" });

  // The elements on screen: the tree at the end (else at the start), with what the hand did over each.
  const treeFile = ["ax_tree_end.json", "ax_tree_start.json"].map((f) => join(dir, f)).find(existsSync);
  const trail = lines(join(dir, "trail.jsonl")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as any[];
  if (treeFile) {
    const wins: AXWindow[] = json(treeFile)?.windows ?? [];
    const els = elements(wins);
    const path = (i: number) => { const p: string[] = []; for (let k = els[i].parent, n = 0; k >= 0 && n < 8; k = els[k].parent, n++) p.push(`${els[k].role.replace(/^AX/, "")}${els[k].label ? ` "${cut(els[k].label, 30)}"` : ""}`); return p; };
    els.forEach((el, i) => {
      if (!el.label && !el.leaf) return;
      const kind = el.role.replace(/^AX/, "");
      const inside = (x: number, y: number) => x >= el.x && x <= el.x + el.w && y >= el.y && y <= el.y + el.h;
      const pressed = acts.filter((x: any) => x.x !== undefined && el.leaf && inside(x.x, x.y) && x.op !== "move" && x.op !== "wait");
      const crossed = trail.filter((s) => el.label && String(s.label).includes(`"${el.label}"`));
      add("U", { kind, title: `${kind}${el.label ? ` "${cut(el.label, 60)}"` : ""} [${el.x.toFixed(0)},${el.y.toFixed(0)} ${el.w.toFixed(0)}×${el.h.toFixed(0)}]${el.enabled ? "" : " (disabled)"}`,
        body: [path(i).length ? `inside: ${path(i).join(" ← ")}` : "", pressed.length ? `the hand did here: ${pressed.map((x) => `${x.op} at ${at(x.t0)}`).join(", ")}` : "",
          crossed.length ? `the hand passed over it at ${crossed.slice(0, 6).map((s) => at(s.t)).join(", ")}` : ""].filter(Boolean),
        rank: { samples: pressed.length + crossed.length }, at: [el.x, el.y, el.w, el.h], tags: `element ui ${kind} ${el.role} ${el.isText ? "text label" : ""}` });
    });
    notes.push(`elements: the tree ${treeFile.endsWith("end.json") ? "as the session ended" : "as the recording started"}`);
  }

  // The layers that moved, from the probe inside the app (or the page): what each did, and where it sits in the tree.
  const pf = join(dir, "probe.ndjson");
  if (existsSync(pf)) {
    const L = new Map<number, any>(), last = new Map<number, number[]>(), moves = new Map<number, number[][]>(), anims = new Map<number, any[]>();
    let web = false;
    for (const l of lines(pf)) {
      if (!l) continue;
      let r: any; try { r = JSON.parse(l); } catch { continue; }
      if (r.k === "S") web = !!r.web;
      else if (r.k === "L") L.set(r.id, r);
      else if (r.k === "A") { if (!anims.has(r.id)) anims.set(r.id, []); anims.get(r.id)!.push(r); }
      else if (r.k === "T") {
        for (const g of r.g ?? []) last.delete(g);
        for (const c of r.c ?? []) {
          const [id, ...v] = c, prev = last.get(id);
          last.set(id, v);
          if (!prev) continue;
          let d = 0;
          for (let k = 0; k < 4; k++) d += Math.abs((v[k] ?? 0) - (prev[k] ?? 0));
          if (!moves.has(id)) moves.set(id, []);
          moves.get(id)!.push([rec(r.t), d]);
        }
      }
    }
    const label = (id: number) => { const l = L.get(id); return l ? [l.cls, l.view, l.name].filter((x, i, v) => x && v.indexOf(x) === i).join(" ") : `#${id}`; };
    const chain = (id: number) => { const p: string[] = []; for (let k = L.get(id)?.p, n = 0; k && L.has(k) && n < 10; k = L.get(k)?.p, n++) p.push(`#${k} ${cut(label(k), 40)}`); return p; };
    const ranked = [...moves].map(([id, m]) => ({ id, m, travel: m.reduce((s, x) => s + x[1], 0) })).filter((x) => x.travel > 0.5).sort((p, q) => q.travel - p.travel).slice(0, 200);
    for (const { id, m, travel } of ranked) {
      const v = last.get(id) ?? [], decl = (anims.get(id) ?? []).map((a) => `declared: "${String(a.key).replace(/[-_]?\d+$/, "")}" ${a.type ?? ""} ${a.dur ? `${Number(a.dur).toFixed(2)}s` : ""}`.trim());
      const e = add("L", { kind: web ? "element" : "layer", t: m[0][0], t1: m[m.length - 1][0],
        title: `#${id} ${cut(label(id), 70)} moved ${travel.toFixed(0)}pt in ${m.length} updates, ${at(m[0][0])}–${at(m[m.length - 1][0])}`,
        body: [chain(id).length ? `tree (parent first): ${chain(id).join(" ← ")}` : "", v.length >= 4 ? `last frame [${v.slice(0, 4).map((n) => Number(n).toFixed(0)).join(",")}]` : "", ...[...new Set(decl)].slice(0, 4)].filter(Boolean),
        rank: { travel, samples: m.length }, at: v.length >= 4 ? [v[0], v[1], v[2], v[3]] : undefined, tags: `layer view moved animated ${L.get(id)?.cls ?? ""}` });
      ix.layerMoves.set(e.id, m);
    }
  }

  // What the session's end handed over besides: the probe's own report, the page's, the touches, the command's output.
  const extra = json(join(dir, "extra.json"));
  for (const x of (extra?.items ?? []) as { title: string; text: string; tags?: string }[]) {
    if (!x.text) continue;
    const ls = x.text.split("\n");
    add("X", { kind: "reading", title: `${x.title}: ${cut(ls.find((l) => l.trim()) ?? "", 90)}`, body: ls, rank: {}, tags: x.tags ?? x.title });
    // What a page said went wrong is a defect in its own right, not a line deep in a report.
    for (const l of ls) {
      const m = l.match(/^\s*([\d.]+)s ((console\.(error|warn)|uncaught \w+|unhandled rejection)\b.*)$/);
      if (!m) continue;
      const err = !/console\.warn/.test(m[2]);
      add("N", { kind: "said", t: Number(m[1]), title: `${err ? "✗" : "~"} the page said ${cut(m[2], 140)}`, body: [], rank: { sev: err ? 2 : 1 },
        tags: "error exception console warning threw crash page said" });
    }
  }
  return ix;
}

// ---- the menu

/** The headline and the menu: what a reply ends with instead of the whole report. */
export function menuText(ix: Index, o: { title?: string } = {}): string {
  const s = ix.seen, L: string[] = [];
  if (o.title) L.push(o.title);
  L.push(s ? s.verdict : "could not read the frames");
  // Whether the app or what comes after it lost the frames decides where to look: before any defect, and in full.
  if (s?.lost) L.push(`WHERE THE FRAMES WENT: ${s.lost.text}`);
  const worst = ix.entries.filter((e) => e.sec === "N").sort((a, b) => (b.kind === "blind" ? 9 : b.rank.sev) - (a.kind === "blind" ? 9 : a.rank.sev)).slice(0, 3);
  for (const e of worst) L.push(`  ${e.id} ${cut(e.title, 150)}${e.body[0] && !(s?.lost && e.body[0].includes(s.lost.text.replace(/^motion \d+: /, ""))) ? `\n       ${cut(e.body[0].trim(), 140)}` : ""}`);
  if (s?.cost?.head) L.push(`THE RECORDING'S OWN COST: ${s.cost.head}`);
  L.push(`MENU (${ix.span.toFixed(1)}s recorded at ${ix.hz}Hz) · eye_report {open:"S"} lists a section · {open:"S1"} opens one thing with everything around it · {find:"…"} searches it all`);
  for (const sec of SECTIONS) {
    const es = ix.entries.filter((e) => e.sec === sec.k);
    if (!es.length) continue;
    L.push(`  ${sec.k}  ${sec.name} · ${es.length}${preview(sec.k, es)}`);
  }
  for (const n of ix.notes) L.push(`  · ${n}`);
  L.push(`  find: "worst freeze" · "most cpu" · "stutter" · "what blocked" · "after 2s" · "<a name on screen>" · "button"`);
  return L.join("\n");
}
function preview(k: string, es: Entry[]): string {
  const top = (key: string, n: number) => [...es].filter((e) => (e.rank[key] ?? 0) > 0).sort((a, b) => b.rank[key] - a.rank[key]).slice(0, n);
  const show = (v: Entry[], w = 70) => (v.length ? `: ${v.map((e) => `${e.id} ${cut(e.title, w)}`).join(" · ")}` : "");
  switch (k) {
    case "N": return ""; // the worst stand right above
    case "S": return show(top("ms", 2), 110);
    case "F": { const own = es.filter((e) => e.kind === "app"), rest = es.filter((e) => e.kind !== "app" && e.kind !== "leaf"); return show([...own.slice(0, rest.length ? 1 : 2), ...rest.slice(0, own.length ? 1 : 2)], 120); }
    case "C": return show(top("cpu", 2).filter((e) => e.kind !== "total").slice(0, 1).concat(es.filter((e) => e.kind === "total")), 80);
    case "M": return show(top("stutter", 1));
    case "L": return show(top("travel", 2), 60);
    case "R": return es.length <= 2 ? show(es) : "";
    case "A": case "E": return es.length <= 3 ? show(es, 50) : `: ${es[0].id}…${es[es.length - 1].id}`;
    case "U": return "";
    default: return show(es.slice(0, 1), 130);
  }
}

/** A section, or one entry with everything around it on the same clock and the same screen. */
export function openText(ix: Index, id: string, o: { top?: number } = {}): string {
  const q = id.trim().toUpperCase();
  if (/^[A-Z]$/.test(q)) {
    const es = ix.entries.filter((e) => e.sec === q);
    if (!es.length) return `${q} (${secName(q)}): nothing in this run`;
    const n = o.top ?? 40;
    return [`${q} — ${secName(q)} · ${es.length}`, ...es.slice(0, n).map((e) => `  ${e.id}  ${cut(e.title, 170)}`), es.length > n ? `  … ${es.length - n} more: find:"…" narrows, top:${es.length} lists all` : "", `open:"${es[0].id}" for one`].filter(Boolean).join("\n");
  }
  const e = ix.entries.find((x) => x.id === q);
  if (!e) return `no ${id} in this run. The menu: eye_report {} · sections: ${[...new Set(ix.entries.map((x) => x.sec))].join(" ")}`;
  const L = [`${e.id} — ${secName(e.sec)}`, e.title, ...e.body.map((b) => `  ${b}`)];
  const near = around(ix, e);
  if (near.length) L.push("around it:", ...near);
  const sib = ix.entries.filter((x) => x.sec === e.sec), i = sib.indexOf(e);
  L.push(`next: ${[sib[i - 1] ? `open:"${sib[i - 1].id}" ←` : "", sib[i + 1] ? `→ open:"${sib[i + 1].id}"` : "", `open:"${e.sec}" all of ${secName(e.sec)}`].filter(Boolean).join(" · ")}`);
  return L.join("\n");
}

/** What else happened then (and there): the cause, the press, the motion, the cost, the layers, the element. */
function around(ix: Index, e: Entry): string[] {
  const L: string[] = [];
  // Each thing once, and never the thing itself: the first reason it is listed is the one shown.
  const shown = new Set<Entry>([e]);
  const one = (x: Entry, why: string) => { if (shown.has(x)) return; shown.add(x); L.push(`  ${why.padEnd(14)} ${x.id}  ${cut(x.title, 150)}`); };
  if (e.t !== undefined && e.sec !== "U") {
    const a = e.t, b = Math.max(e.t1 ?? e.t, a);
    const over = (x: Entry, pad = 0.004) => x !== e && x.t !== undefined && x.t <= b + pad && (x.t1 ?? x.t) >= a - pad;
    const wide = e.kind === "total";
    if (!wide) {
      const press = ix.entries.filter((x) => x.sec === "A" && x.t! <= a + 0.05 && a - x.t! < 2 && x !== e).pop();
      if (press && e.sec !== "A") one(press, "after");
      for (const x of ix.entries.filter((x) => x.sec === "S" && over(x, 0.02)).slice(0, 3)) one(x, "main thread");
      for (const x of ix.entries.filter((x) => x.sec === "N" && over(x, 0.02)).slice(0, 3)) one(x, "noticed");
      for (const x of ix.entries.filter((x) => x.sec === "M" && over(x, 0.02)).slice(0, 2)) one(x, "during");
      for (const x of ix.entries.filter((x) => x.sec === "R" && over(x, 0.02)).slice(0, 2)) one(x, "fact");
      const cpu = ix.entries.filter((x) => x.sec === "C" && x.kind === "stretch" && over(x)).sort((p, q) => q.rank.cpu - p.rank.cpu)[0];
      if (cpu) one(cpu, "cost");
      // Busy with what: a stall says it itself.
      const doing = e.sec === "S" ? "" : doingThen(ix.samples, a, Math.max(b, a + 0.02));
      if (doing) L.push(`  ${"doing then".padEnd(14)} ${doing}`, `                   all of it: eye_report {view:"stacks", from_s:${a.toFixed(2)}, to_s:${Math.max(b, a + 0.02).toFixed(2)}}`);
      for (const x of ix.entries.filter((x) => x.sec === "E" && x.t! >= a - 0.05 && x.t! <= b + 0.5).slice(0, 3)) one(x, "app said");
      if (e.sec === "A") for (const x of ix.entries.filter((x) => (x.sec === "N" || x.sec === "R") && x.t! >= a - 0.01 && x.t! <= (e.t1 ?? a) + 1).slice(0, 3)) one(x, "then");
      // The layers that moved in this stretch, by how far, with their place in the tree.
      if (e.sec !== "L") {
        const moved = [...ix.layerMoves].map(([id, m]) => ({ id, d: m.filter((x) => x[0] >= a - 0.02 && x[0] <= b + 0.02).reduce((s, x) => s + x[1], 0) })).filter((x) => x.d > 0.5).sort((p, q) => q.d - p.d).slice(0, 4);
        for (const m of moved) {
          const x = ix.entries.find((y) => y.id === m.id)!;
          one(x, `moved ${m.d.toFixed(0)}pt`);
          const tree = x.body.find((l) => l.startsWith("tree"));
          if (tree) L.push(`                   ${cut(tree, 160)}`);
        }
      }
      // Who was blamed for this stretch: the functions of the stalls in it.
      if (e.sec === "N" || e.sec === "M" || e.sec === "S") {
        const ids = new Set(ix.entries.filter((x) => x.sec === "S" && (x === e || over(x, 0.02))).map((x) => x.id));
        const fs = ix.entries.filter((x) => x.sec === "F" && x.kind === "app" && x.body.some((l) => [...ids].some((i) => new RegExp(`\\b${i}\\b`).test(l)))).slice(0, 3);
        for (const f of fs) one(f, "blamed");
      }
    }
  }
  if (e.at) {
    const [x, y, w, h] = e.at, cx = x + w / 2, cy = y + h / 2;
    const inside = (r: number[]) => cx >= r[0] - 1 && cx <= r[0] + r[2] + 1 && cy >= r[1] - 1 && cy <= r[1] + r[3] + 1;
    if (e.sec !== "U") {
      const el = ix.entries.filter((u) => u.sec === "U" && u.at && inside(u.at)).sort((p, q) => p.at![2] * p.at![3] - q.at![2] * q.at![3])[0];
      if (el) { one(el, "element there"); const i = el.body.find((l) => l.startsWith("inside")); if (i) L.push(`                   ${cut(i, 160)}`); }
    }
    if (e.sec !== "L") for (const l of ix.entries.filter((u) => u.sec === "L" && u.at && inside(u.at)).slice(0, 2)) one(l, "layer there");
  }
  return L;
}

// ---- find

const STOP = new Set("a an the of in on at to is was are were what which who where when how did do does that this it its for with me show find list all any thing things some please there by from".split(" "));
/** Words that pick sections (and leave the text match). */
const KINDS: [RegExp, string[], string?][] = [
  [/^(freez\w*|froze|frozen|hang|hung|hangs|stalls?|stalled|block\w*|beachball)$/, ["N", "S"], "freeze"],
  [/^(stutter\w*|judder\w*|jank\w*|hitch\w*|choppy|drops?|dropped|uneven|smooth\w*|fps)$/, ["N", "M"], "stutter"],
  [/^(jumps?|pops?|flash\w*|flicker\w*|glitch\w*)$/, ["N"]],
  [/^(cpu|heavy|heaviest|expensive|costly|energy|power|battery|busy|busiest|wakeups?|cost)$/, ["C", "F"], "cpu"],
  [/^(functions?|stacks?|blame\w*|culprits?|cause\w*|why|code|symbols?)$/, ["F", "S"], "blame"],
  [/^(elements?|buttons?|fields?|labels?|texts?|controls?|ui|menus?|images?|checkbox\w*|sliders?|lists?|rows?|cells?|windows?|tabs?)$/, ["U"]],
  [/^(events?|announce\w*|accessibility|said|told|notifications?|values?)$/, ["E"]],
  [/^(taps?|clicks?|press\w*|actions?|steps?|hand|scrolls?|drags?|typed|keys?)$/, ["A"]],
  [/^(motions?|animations?|animated|springs?|curves?|engines?|moved|moves|moving)$/, ["M", "R", "L"]],
  [/^(layers?|views?|trees?|hierarchy)$/, ["L"]],
  [/^(slow\w*|latency|response\w*|answer\w*|lag\w*|late)$/, ["R", "N"], "latency"],
];
const SORTS: [RegExp, string][] = [[/^(most|worst|biggest|largest|longest|heaviest|highest|slowest|top|max\w*|greatest|busiest)$/, "desc"], [/^(least|smallest|shortest|lowest|fastest|min\w*)$/, "asc"], [/^(first|earliest)$/, "early"], [/^(last|latest|final)$/, "late"]];
/** The key a section is ranked by when the words ask for "most" without saying of what. */
const KEY_OF: Record<string, string> = { N: "sev", S: "ms", F: "cpu", C: "cpu", M: "stutter", L: "travel", R: "latency", A: "ms", E: "samples", U: "samples", X: "" };

export function findText(ix: Index, query: string, o: { top?: number } = {}): string {
  const raw = query.toLowerCase();
  // Time: "at 2.3s", "after 1s", "before 3s", "between 1 and 2s", "around 2s".
  let from = -Infinity, to = Infinity;
  const num = "(\\d+(?:\\.\\d+)?)\\s*(ms|s|sec\\w*)?";
  const sec = (v: string, u?: string) => (u === "ms" ? Number(v) / 1000 : Number(v));
  let m: RegExpExecArray | null;
  let q = raw;
  if ((m = new RegExp(`between ${num} and ${num}`).exec(q))) { from = sec(m[1], m[2] ?? m[4]); to = sec(m[3], m[4]); q = q.replace(m[0], " "); }
  if ((m = new RegExp(`\\bafter ${num}`).exec(q))) { from = sec(m[1], m[2]); q = q.replace(m[0], " "); }
  if ((m = new RegExp(`\\bbefore ${num}`).exec(q))) { to = sec(m[1], m[2]); q = q.replace(m[0], " "); }
  if ((m = new RegExp(`\\b(?:at|around|near) ${num}`).exec(q)) && (m[2] || /\./.test(m[1]))) { const c = sec(m[1], m[2]); from = c - 0.25; to = c + 0.25; q = q.replace(m[0], " "); }
  const phrases = [...q.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  q = q.replace(/"[^"]+"/g, " ");
  const words = q.split(/[^\p{L}\p{N}_.#-]+/u).filter((w) => w && !STOP.has(w));
  const secs = new Set<string>(), free: string[] = [];
  let sort = "", key = "";
  for (const w of words) {
    const s = SORTS.find(([r]) => r.test(w));
    if (s) { sort = s[1]; continue; }
    const k = KINDS.find(([r]) => r.test(w));
    if (k) {
      k[1].forEach((x) => secs.add(x));
      if (k[2] && !key) key = k[2];
      // A role word stays a word to match: "save button" is the button called Save.
      if (k[1][0] === "U" || k[1][0] === "A") free.push(w.replace(/s$/, ""));
      continue;
    }
    free.push(w);
  }
  // "what blocked", "who froze it": a question about a freeze asks for the culprit, the functions first.
  if (key === "freeze" && /\b(what|who|which|why)\b/.test(raw)) { secs.add("F"); key = "blame"; }
  const hay = (e: Entry) => `${e.id} ${e.title} ${e.body.join(" ")} ${e.tags ?? ""}`.toLowerCase();
  const score = (e: Entry) => {
    const h = hay(e);
    let s = 0;
    for (const p of phrases) { if (!h.includes(p)) return 0; s += 3; }
    for (const w of free) {
      // A word matches at a word start, and so does its singular: "errors" finds "error", "stalls" finds "stall".
      const forms = [w, ...(w.length > 3 && w.endsWith("s") ? [w.slice(0, -1), ...(w.endsWith("es") ? [w.slice(0, -2)] : [])] : [])];
      const f = forms.find((x) => new RegExp(`(^|[^\\p{L}\\p{N}])${x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u").test(h));
      if (f) s += e.title.toLowerCase().includes(f) ? 2 : 1;
      else if (secs.size === 0) s -= 0.5;
    }
    return s;
  };
  const inTime = (e: Entry) => from === -Infinity && to === Infinity ? true : e.t !== undefined && e.t <= to && (e.t1 ?? e.t) >= from;
  const timed = from > -Infinity || to < Infinity;
  let pool = ix.entries.filter(inTime).filter((e) => !(timed && e.kind === "total"));
  if (secs.size) pool = pool.filter((e) => secs.has(e.sec));
  // "worst freeze" is about freezes: of what was noticed, only those.
  if (key && key !== "cpu") pool = pool.filter((e) => e.sec !== "N" || hay(e).includes(key === "latency" ? "latency" : key));
  const needText = free.length > 0 || phrases.length > 0;
  let hits = pool.map((e) => ({ e, s: needText ? score(e) : 1 })).filter((x) => x.s > 0);
  // The words named a section but nothing in it matched them: the words alone, everywhere.
  if (!hits.length && secs.size && needText) hits = ix.entries.filter(inTime).map((e) => ({ e, s: score(e) })).filter((x) => x.s > 0);
  if (!hits.length && secs.size && !ix.entries.some((e) => secs.has(e.sec))) {
    const why: Record<string, string> = { U: "the element tree is read as a session on an app ends", C: "CPU and energy are read for an app, not a bare region", S: "stalls need the probe inside the app (a Debug build)", F: "functions are blamed from the probe's stalls", L: "layers need the probe inside the app", E: "the app told accessibility nothing", A: "the hand did nothing" };
    return `nothing of ${[...secs].map((k) => `${k} (${secName(k)})`).join(", ")} in this run: ${[...secs].map((k) => why[k]).filter(Boolean).join("; ")}. The menu: eye_report {}`;
  }
  if (!hits.length) return `nothing matches "${query}"${from > -Infinity || to < Infinity ? ` between ${from > -Infinity ? at(from) : "the start"} and ${to < Infinity ? at(to) : "the end"}` : ""}. The menu: eye_report {} · try a section word (freeze, stutter, cpu, function, element, event, tap, motion, layer) or a name on screen`;
  const by = new Map<string, { e: Entry; s: number }[]>();
  for (const h of hits) { if (!by.has(h.e.sec)) by.set(h.e.sec, []); by.get(h.e.sec)!.push(h); }
  const top = o.top ?? 6;
  const L = [`find "${query}"${from > -Infinity || to < Infinity ? ` (${from > -Infinity ? at(Math.max(0, from)) : "0s"}–${to < Infinity ? at(to) : "end"})` : ""}: ${hits.length} match${hits.length === 1 ? "" : "es"}`];
  const order = SECTIONS.map((s) => s.k).filter((k) => by.has(k));
  // The section the words were about comes first: "most cpu" opens on CPU, "slowest" on the answers.
  if (key) { const want = KINDS.find((k) => k[2] === key)![1], pos = (x: string) => (want.includes(x) ? want.indexOf(x) : 99); order.sort((a, b) => pos(a) - pos(b)); }
  for (const k of order) {
    const list = by.get(k)!;
    const rk = key === "blame" && (k === "F" || k === "S") ? "ms" : key === "cpu" && (k === "C" || k === "F") ? "cpu" : key === "freeze" && (k === "S" || k === "N") ? (k === "S" ? "ms" : "sev") : key === "latency" && k === "R" ? "latency" : key === "stutter" ? "stutter" : KEY_OF[k];
    if (sort === "early") list.sort((a, b) => (a.e.t ?? 0) - (b.e.t ?? 0));
    else if (sort === "late") list.sort((a, b) => (b.e.t ?? 0) - (a.e.t ?? 0));
    else if (sort || key) list.sort((a, b) => (sort === "asc" ? -1 : 1) * ((b.e.rank[rk] ?? 0) - (a.e.rank[rk] ?? 0)) || (needText ? b.s - a.s : 0) || (b.e.rank.ms ?? 0) - (a.e.rank.ms ?? 0));
    else if (needText) list.sort((a, b) => b.s - a.s);
    // A total is not a stretch: "most cpu" ranks the quarter seconds, the total stays beside them.
    if (k === "C" && (sort || key === "cpu")) { const t = list.findIndex((x) => x.e.kind === "total"); if (t > 0) list.unshift(...list.splice(t, 1)); }
    L.push(`${k} — ${secName(k)}${list.length > top ? ` (${top} of ${list.length})` : ""}${rk && (sort || key) && !["early", "late"].includes(sort) ? `, by ${rk}` : ""}:`);
    for (const { e } of list.slice(0, top)) L.push(`  ${e.id}  ${cut(e.title, 160)}`);
  }
  const a = Math.max(0, from), b = Math.min(to, ix.span), doing = timed && b > a ? doingThen(ix.samples, a, b) : "";
  if (doing) L.push(`the main thread then: ${doing} · all of it: eye_report {view:"stacks", from_s:${a.toFixed(2)}, to_s:${b.toFixed(2)}}`);
  L.push(`open:"<id>" for one with everything around it`);
  return L.join("\n");
}
