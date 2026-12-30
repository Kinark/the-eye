#!/usr/bin/env bun
// A stand-in for bin/eye-capture (THE_EYE_HELPER), for test/drive.mjs: the same subcommands and the same JSON, over a
// made-up window instead of the screen. It has the buttons of test/fixtures/popup.swift. No lock, no pointer, no
// ScreenCaptureKit. What was pressed is one log in STAND_IN_DIR that every subcommand reads, so the "screen", the
// "accessibility events" and the "app" agree.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [sub, ...argv] = process.argv.slice(2);
const arg = (k: string) => argv[argv.indexOf(k) + 1];
const log = join(process.env.STAND_IN_DIR!, "pressed.jsonl");
const wall = () => (performance.timeOrigin + performance.now()) / 1000;
const BASE = 1_700_000_000, mach = () => wall() - BASE;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type It = { r: string; l: string; f: number[]; v?: string; d?: boolean; o?: boolean; w: number };
const WIN = [200, 100, 640, 420];
const pressed = (): { t: number; l: string }[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
/** The window as it is at wall time `t`. */
function world(t: number): It[] {
  const P = pressed().filter((p) => p.t <= t), last = (l: string) => P.filter((p) => p.l === l).pop()?.t ?? -Infinity;
  const L: It[] = [{ r: "Window", l: "Popup", f: WIN, w: 0 }];
  for (const [i, l] of ["Open", "Slow", "Dead", "Copy", "Off", "Count"].entries()) L.push({ r: "Button", l, f: [220 + i * 100, 160, 90, 32], w: 0, ...(l === "Off" ? { d: true } : {}) });
  L.push({ r: "StaticText", l: `Count: ${P.filter((p) => p.l === "Count").length}`, f: [720, 200, 60, 16], w: 0 });
  L.push({ r: "StaticText", l: `tick ${Math.floor(t * 5) % 1000}`, f: [720, 490, 60, 16], w: 0 });
  if (t >= last("Open") + 0.25 && last("Open") > Math.max(last("Save"), last("Cancel"))) {
    L.push({ r: "Popover", l: "", f: [250, 200, 230, 110], w: 0 }, { r: "TextField", l: "Name", f: [270, 215, 190, 24], w: 0, o: true });
    L.push({ r: "Button", l: "Cancel", f: [270, 260, 90, 32], w: 0 }, { r: "Button", l: "Save", f: [370, 260, 90, 32], w: 0 });
  }
  if (t >= last("Slow") + 1.3 && last("Slow") > last("Done")) L.push({ r: "Sheet", l: "", f: [390, 240, 260, 120], w: 0 }, { r: "Button", l: "Done", f: [540, 310, 90, 32], w: 0 });
  return L;
}
/** The windows that are up, by number: 1 the main one. What sits in which: a thing listed after its holder. */
const HOLD: Record<string, number> = { Popover: 2, Sheet: 3 };
const winOf = (l: string) => { let n = 1; for (const x of world(wall())) { if (HOLD[x.r]) n = HOLD[x.r]; if (x.l === l) break; } return n; };
const wins = () => [1, ...world(wall()).flatMap((i) => (HOLD[i.r] ? [HOLD[i.r]] : []))];
const news = (known: number[] = []) => { const n = wins().find((x) => !known.includes(x)); return n ? { n, what: n === 2 ? "Popover [250,200 230×110]" : "Sheet [390,240 260×120]", says: n === 2 ? "[Cancel | Save]" : '"It took its time" [Done]', asks: n === 3, t: mach() } : undefined; };
const mid = (f: number[]) => [f[0] + f[2] / 2, f[1] + f[3] / 2];
/** What a touch at a point reaches: the last (topmost) thing there. */
const hit = (x: number, y: number) => world(wall()).filter((i) => x >= i.f[0] && x <= i.f[0] + i.f[2] && y >= i.f[1] && y <= i.f[1] + i.f[3]).pop();
const say = (o: object) => console.log(JSON.stringify(o));
const node = (i: It) => ({ role: `AX${i.r}`, title: i.l, frame: i.f, enabled: !i.d, focused: !!i.o, ...(i.v ? { value: i.v } : {}) });
const name = (i?: It) => (i ? `${i.r}${i.l ? ` "${i.l}"` : ""}` : "nothing");

if (sub === "displays") say({ displays: [{ id: 1, main: true, points: { x: 0, y: 0, w: 1512, h: 982 }, refresh_hz: 60 }] });
else if (sub === "lock") {
  process.stderr.write("locked for 60s\n");
  for await (const l of createInterface({ input: process.stdin })) if (l === "release") break;
  say({ ended: "released" });
  process.exit(0);
} else if (sub === "watch") {
  say({ event: "ready", apps: ["Popup"], t: wall() });
  for (let had = new Set(world(wall()).map((i) => i.r)); ; await sleep(10)) {
    const now = new Set(world(wall()).map((i) => i.r));
    if (now.has("Sheet") && !had.has("Sheet")) say({ event: "sheet-opened", app: "Popup", kind: "sheet", t: wall(), text: 'sheet-opened Popup sheet — "It took its time" [Done]' });
    had = now;
  }
} else if (sub === "capture") {
  const csv = arg("--out"), t0 = mach(), bins: number[][] = [], spots: number[][] = [], total = WIN[2] * WIN[3];
  let stop = false, frames = 1, lastMoved = -1, was = world(wall()), at = wall();
  process.on("SIGTERM", () => { stop = true; });
  const row = (rel: number, b?: number[]) => (b ? `${rel.toFixed(5)},c,16.667,1.0,${(((b[2] - b[0]) * (b[3] - b[1])) / total).toFixed(5)},120.00,${b.join(",")},${b[2] - b[0]},${b[3] - b[1]},0,0,0,${b.join(",")},${(b[0] + b[2]) / 2},${(b[1] + b[3]) / 2}\n` : `${rel.toFixed(5)},i,,,,,,,,,,,,,\n`);
  writeFileSync(csv, "t,s,interval,diff,frac,luma,x0,y0,x1,y1,w,h,aw,ah,acx,mx0,my0,mx1,my1,mcx,mcy\n" + row(0, [0, 0, 1, 1]));
  while (!stop) {
    await sleep(50);
    const t = wall(), now = world(t), rel = mach() - t0;
    // What differs from 50ms ago, and any button a finger is lighting up.
    const id = (i: It) => `${i.r}|${i.l}`, a = new Set(was.map(id)), b = new Set(now.map(id));
    const diff = [...now.filter((i) => !a.has(id(i))), ...was.filter((i) => !b.has(id(i)))].map((i) => i.f);
    for (const p of pressed()) if (p.t > at - 0.07 && p.t <= t) { const i = was.find((x) => x.l === p.l) ?? now.find((x) => x.l === p.l); if (i?.r === "Button") diff.push(i.f); }
    const box = diff.length ? [Math.min(...diff.map((f) => f[0])), Math.min(...diff.map((f) => f[1])), Math.max(...diff.map((f) => f[0] + f[2])), Math.max(...diff.map((f) => f[1] + f[3]))] : null;
    bins.push([mach(), box ? 0.01 : 0, box ? 0.01 : 0, ...(box ?? [0, 0, 0, 0]), 0, 0]);
    spots.push([mach(), ...diff.flatMap((f) => [f[0], f[1], f[0] + f[2], f[1] + f[3]])]);
    bins.splice(0, bins.length - 24); spots.splice(0, spots.length - 24);
    if (box) { frames++; lastMoved = rel; }
    appendFileSync(csv, row(rel - 0.034) + row(rel - 0.017) + row(rel, box ? box.map((v, k) => v - WIN[k % 2]) : undefined));
    const live = { t: rel, frames_total: frames, idle_total: 0, moving: lastMoved >= 0 && rel - lastMoved < 0.15, mean_luma: 120, last_1s: { new_frames: 1, idle: 59, max_gap_ms: 0, hitches: 0 },
      rect_points: { x: WIN[0], y: WIN[1], w: WIN[2], h: WIN[3] }, refresh_hz: 60, t0_mach: t0, t0_wall: t0 + BASE, anchored_screen: null, motion: bins, spots, stream_error: null, blind: [] };
    writeFileSync(`${csv}.live.json.tmp`, JSON.stringify(live)); renameSync(`${csv}.live.json.tmp`, `${csv}.live.json`);
    was = now; at = t;
  }
  writeFileSync(`${csv}.meta.json`, JSON.stringify({ refresh_hz: 60, rect_points: { x: WIN[0], y: WIN[1], w: WIN[2], h: WIN[3] }, t0_mach: t0, t0_wall: t0 + BASE }));
  process.exit(0);
} else if (sub === "input") {
  let x = 10, y = 10, down = 0, last: It | undefined, reached: It | undefined;
  const find = async (c: any) => {
    for (const t0 = mach(); ; await sleep(30)) {
      const all = world(wall()), i = all.find((k) => k.l.toLowerCase() === String(c.q).toLowerCase()), waited = (mach() - t0) * 1000;
      if (i) return { ok: true, i, waited };
      if (waited >= (c.patience_ms ?? 1500)) return { ok: false, error: `there is no thing called "${c.q}" in sight`, there: all.filter((k) => k.r === "Button").map(name) };
    }
  };
  /** The finger goes down here and up again. Why not, or "". */
  const press = (hold = 60): string | Promise<string> => {
    last = hit(x, y);
    if (last?.d) return `${name(last)} is disabled: not pressed`;
    down = mach();
    appendFileSync(log, JSON.stringify({ t: wall(), l: last?.l ?? "" }) + "\n");
    return sleep(hold).then(() => "");
  };
  for await (const line of createInterface({ input: process.stdin })) {
    const c = JSON.parse(line);
    if (c.op === "raise") say({ ok: true, title: "Popup", number: 1, frame: WIN, display: 1, display_bounds: [0, 0, 1512, 982], on_screen: true, on_top: true, already_front: true });
    else if (c.op === "look") say({ ok: true, rows: world(wall()), cut: false, ms: 1, t: mach(), wins: wins() });
    else if (c.op === "windows") say({ ok: true, wins: wins() });
    else if (c.op === "came") say({ ok: true, surprise: news(c.known) });
    else if (c.op === "find") { const r = await find(c); if (r.ok) { reached = r.i; const [mx, my] = mid(r.i!.f); say({ ok: true, x: mx, y: my, frame: r.i!.f, what: name(r.i), ties: 1, exact: true, waited_ms: r.waited, win: winOf(r.i!.l) }); } else say({ ok: false, error: r.error, in_sight: r.there }); }
    else if (c.op === "pressed") { const now = last && world(wall()).find((i) => i.l === last!.l && i.r === last!.r); say({ ok: true, known: !!last, was: last ? node(last) : {}, gone: !!last && !now, now: now ? node(now) : {} }); }
    else if (c.op === "inspect") { const h = hit(x, y); say({ ok: true, x, y, element: h ? { ...node(h), path: name(h), app: "Popup", pid: 1 } : null }); }
    else if (c.op === "move") { x = c.x; y = c.y; await sleep(Math.min(200, c.ms ?? 100)); say({ ok: true, x, y }); }
    else if (c.op === "click") {
      if (c.x !== undefined) { x = c.x; y = c.y; }
      const why = c.aimed && hit(x, y)?.l !== reached?.l ? "did not press: something else is there" : await press();
      say(why ? { ok: false, error: why } : { ok: true, x, y, down, what: name(last) });
    } else if (c.op === "wing") {
      const t0 = mach(), marks: any[] = [], met: number[] = [];
      let surprise: any;
      let stopped: string | undefined, there: string[] | undefined, done = 0;
      for (const [i, m] of c.moves.entries()) {
        if (["to", "dir", "tap"].includes(m.k) && (surprise = news([...(c.known ?? wins()), ...met]))) { stopped = "something came up"; break; }
        if (m.k === "thing") { const r = await find({ q: m.q }); if (!r.ok) { stopped = r.error; there = r.there; break; } met.push(winOf(r.i!.l)); if ((surprise = news([...(c.known ?? wins()), ...met]))) { stopped = "something came up"; break; } [x, y] = mid(r.i!.f); await sleep(80); }
        else if (m.k === "to") { x = m.x; y = m.y; await sleep(80); }
        else if (m.k === "dir" && m.dist) { x += Math.cos((m.deg * Math.PI) / 180) * m.dist; y += Math.sin((m.deg * Math.PI) / 180) * m.dist; await sleep(80); }
        else if (m.k === "rest" || m.k === "settle") await sleep(m.k === "rest" ? m.ms : 200);
        else if (m.k === "tap") { const why = await press(); if (why) { stopped = why; break; } marks.push({ i, k: "tap", t: mach(), down, wall0: down + BASE, wall1: wall(), x, y, what: name(last) }); }
        done = i + 1;
      }
      const h = hit(x, y);
      say({ ok: true, op: "wing", done, of: c.moves.length, ms: (mach() - t0) * 1000, t0, marks, trail: [], trail_dropped: 0, path_pt: 0, samples: 1, x, y, vx: 0, vy: 0, speed: 0, flying: false, edge: false,
        over: name(h), over_frame: h?.f ?? null, over_is: h ? node(h) : undefined, held: [], met, ...(surprise ? { surprise } : {}), ...(stopped ? { stopped } : {}), ...(there ? { in_sight: there } : {}) });
    } else if (c.op === "tree") say({ ok: true, text: world(wall()).map((i) => `${name(i)} [${i.f}]`).join("\n"), nodes: 1, rect: WIN });
    else say({ ok: true, x, y });
  }
} else if (sub === "fingers" || sub === "vitals") setInterval(() => {}, 1000);
