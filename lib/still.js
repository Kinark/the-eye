const SCROLL_ROLES = new Set(["AXScrollArea", "AXTable", "AXOutline", "AXList", "AXBrowser", "AXWebArea", "AXCollection", "AXGrid"]);
const TEXT_ROLES = new Set(["AXStaticText", "AXTextField", "AXTextArea", "AXHeading"]);
const short = (s, n = 28) => s.length > n ? s.slice(0, n - 1) + "…" : s;
const r1 = (v) => Math.round(v * 10) / 10;
const fmt = (v) => String(r1(v)).replace(/\.0$/, "");
export function elements(windows) {
  const out = [];
  const walk = (n, parent, win, scrolled) => {
    let me = parent;
    const f = n.frame;
    if (f && f.length === 4 && f[2] > 0 && f[3] > 0) {
      const role = n.role ?? "?";
      const label = [n.title, n.description, typeof n.value === "string" ? n.value : undefined, n.identifier].find((s) => s && s.length) ?? "";
      const kind = (n.subrole ?? role).replace(/^AX/, "");
      out.push({
        name: label ? `"${short(label)}"` : kind,
        role,
        label,
        isText: TEXT_ROLES.has(role),
        leaf: true,
        x: f[0],
        y: f[1],
        w: f[2],
        h: f[3],
        parent,
        win: win < 0 ? out.length : win,
        scrolled,
        enabled: n.enabled !== false
      });
      me = out.length - 1;
      if (parent >= 0)
        out[parent].leaf = false;
    }
    const inScroll = scrolled || SCROLL_ROLES.has(n.role ?? "");
    for (const c of n.children ?? [])
      walk(c, me, me < 0 ? -1 : out[me].win, inScroll);
  };
  for (const w of windows)
    if (w.tree)
      walk(w.tree, -1, -1, false);
  return out;
}
const lin = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
export const luminance = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
export function contrast(a, b) {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
export const hex = (c) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
function pxRect(img, e) {
  const s = img.scale;
  const X0 = Math.round((e.x - img.x) * s), Y0 = Math.round((e.y - img.y) * s);
  const X1 = Math.round((e.x + e.w - img.x) * s), Y1 = Math.round((e.y + e.h - img.y) * s);
  const x0 = Math.max(0, X0), y0 = Math.max(0, Y0), x1 = Math.min(img.w, X1), y1 = Math.min(img.h, Y1);
  const full = Math.max(1, (X1 - X0) * (Y1 - Y0));
  return { x0, y0, x1, y1, seen: Math.max(0, x1 - x0) * Math.max(0, y1 - y0) / full };
}
const at = (img, x, y) => {
  const i = (y * img.w + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
};
const far = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
function dominant(img, r) {
  const bins = new Map;
  let n = 0;
  for (let y = r.y0;y < r.y1; y++)
    for (let x = r.x0;x < r.x1; x++) {
      const i = (y * img.w + x) * 4, d = img.data;
      const k = d[i] >> 3 << 10 | d[i + 1] >> 3 << 5 | d[i + 2] >> 3;
      const b = bins.get(k);
      if (b) {
        b[0] += d[i];
        b[1] += d[i + 1];
        b[2] += d[i + 2];
        b[3]++;
      } else
        bins.set(k, [d[i], d[i + 1], d[i + 2], 1]);
      n++;
    }
  let best = [0, 0, 0, 0];
  for (const b of bins.values())
    if (b[3] > best[3])
      best = b;
  return best[3] ? { c: [best[0] / best[3], best[1] / best[3], best[2] / best[3]], share: best[3] / n } : { c: [0, 0, 0], share: 0 };
}
function glyphRise(label) {
  if (/[A-Z0-9bdfhklt]/.test(label))
    return 0.72;
  return 0.53;
}
export function readText(img, el) {
  const r = pxRect(img, el);
  if (r.seen < 0.98 || r.x1 - r.x0 < 4 || r.y1 - r.y0 < 4)
    return;
  const { c: bg, share } = dominant(img, r);
  if (share < 0.3)
    return;
  const W = r.x1 - r.x0, H = r.y1 - r.y0;
  const dist = new Uint8Array(W * H);
  const hist = new Uint32Array(256);
  for (let y = 0;y < H; y++)
    for (let x = 0;x < W; x++) {
      const d = Math.round(far(at(img, r.x0 + x, r.y0 + y), bg));
      dist[y * W + x] = d;
      hist[d]++;
    }
  let top = 255, acc = 0;
  while (top > 0 && (acc += hist[top]) < W * H * 0.02)
    top--;
  if (top < 10)
    return;
  const fgSum = [0, 0, 0];
  let fgN = 0;
  const rows = new Uint32Array(H), rowMax = new Uint8Array(H);
  for (let y = 0;y < H; y++)
    for (let x = 0;x < W; x++) {
      const d = dist[y * W + x];
      if (d > rowMax[y])
        rowMax[y] = d;
      if (d >= top * 0.5)
        rows[y]++;
      if (d >= top * 0.9) {
        const c = at(img, r.x0 + x, r.y0 + y);
        fgSum[0] += c[0];
        fgSum[1] += c[1];
        fgSum[2] += c[2];
        fgN++;
      }
    }
  if (!fgN)
    return;
  const fg = [fgSum[0] / fgN, fgSum[1] / fgN, fgSum[2] / fgN];
  const runs = [];
  for (let y = 0, s = -1;y <= H; y++) {
    const ink = y < H && rows[y] > 0;
    if (ink && s < 0)
      s = y;
    if (!ink && s >= 0) {
      if (y - s >= 3)
        runs.push([s, y]);
      s = -1;
    }
  }
  if (!runs.length)
    return;
  const rises = runs.map(([a, b]) => {
    let base = b - 1, drop = -1;
    for (let y = a + Math.floor((b - a) * 0.4);y < b; y++) {
      const d = rows[y] - (y + 1 < b ? rows[y + 1] : 0);
      if (d > drop) {
        drop = d;
        base = y;
      }
    }
    const part = (y) => y >= 0 && y < H ? Math.min(1, rowMax[y] / top) : 0;
    const topEdge = a + 1 - Math.min(1, part(a - 1) + part(a));
    const bottomEdge = base + 1 < b ? base + 1 : base + Math.min(1, part(base) + part(base + 1));
    return bottomEdge - topEdge;
  }).sort((p, q) => p - q);
  const rise = rises[rises.length >> 1] / img.scale;
  const sized = (el.label.match(/[A-Za-z0-9]/g)?.length ?? 0) >= 2;
  return { el, size_pt: sized ? rise / glyphRise(el.label) : NaN, contrast: contrast(fg, bg), fg, bg, lines: runs.length };
}
export function readCorner(img, el) {
  const got = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([fx, fy]) => readOneCorner(img, el, !!fx, !!fy)).filter((c) => !!c);
  if (!got.length)
    return;
  const kinds = new Map;
  for (const c of got)
    (kinds.get(c.kind) ?? kinds.set(c.kind, []).get(c.kind)).push(c);
  const most = [...kinds.values()].sort((a, b) => b.length - a.length)[0];
  if (most.length * 2 <= got.length && got.length > 1)
    return;
  const mid = (k) => most.map((c) => c[k]).sort((a, b) => a - b)[most.length - 1 >> 1];
  return { kind: most[0].kind, radius_pt: mid("radius_pt"), n: mid("n"), reach_pt: mid("reach_pt") };
}
function readOneCorner(img, el, fx, fy) {
  const r = pxRect(img, el);
  const px = (x, y) => at(img, fx ? r.x1 - 1 - x : r.x0 + x, fy ? r.y1 - 1 - y : r.y0 + y);
  if (r.seen < 0.98)
    return;
  const W = r.x1 - r.x0, H = r.y1 - r.y0, R = Math.min(Math.floor(Math.min(W, H) / 2), Math.round(MAX_CORNER_PT * img.scale));
  if (R < 6)
    return;
  const m = Math.max(2, Math.floor(R / 4));
  const cx = fx ? r.x1 - R : r.x0 + R, cy = fy ? r.y1 - R : r.y0 + R;
  const fill = dominant(img, { x0: cx - m, y0: cy - m, x1: cx + m, y1: cy + m });
  if (fill.share < 0.6)
    return;
  const out = px(0, 0);
  const axis = [fill.c[0] - out[0], fill.c[1] - out[1], fill.c[2] - out[2]];
  const len2 = axis[0] ** 2 + axis[1] ** 2 + axis[2] ** 2;
  if (len2 < 30 * 30) {
    if (r.x0 < 2 || r.y0 < 2 || r.x1 > img.w - 2 || r.y1 > img.h - 2)
      return;
    return far(px(-2, -2), fill.c) > 30 ? { kind: "square", radius_pt: 0, n: 1 / 0, reach_pt: 0 } : undefined;
  }
  const cover = (x, y) => {
    const c = px(x, y);
    const t = ((c[0] - out[0]) * axis[0] + (c[1] - out[1]) * axis[1] + (c[2] - out[2]) * axis[2]) / len2;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  };
  const edge = (get, lim) => {
    let e = 0;
    for (let i = 0, solid = 0;i < lim; i++) {
      const c = get(i);
      e += 1 - c;
      solid = c > 0.95 ? solid + 1 : 0;
      if (solid >= 2)
        return e;
    }
    return NaN;
  };
  const pts = [];
  let reach = 0;
  for (let i = 0;i < R; i++) {
    const ex = edge((x) => cover(x, i), W >> 1), ey = edge((y) => cover(i, y), H >> 1);
    if (ex <= i + 0.5)
      pts.push([ex, i + 0.5]);
    if (ey <= i + 0.5)
      pts.push([i + 0.5, ey]);
    if (ex > 0.35 || ey > 0.35)
      reach = i + 1;
  }
  const sideX = edge((x) => cover(x, R - 1), W >> 1), sideY = edge((y) => cover(R - 1, y), H >> 1);
  if (!(sideX < 1.5 && sideY < 1.5))
    return;
  if (pts.length < 6)
    return;
  if (reach <= 1.5)
    return { kind: "square", radius_pt: 0, n: 1 / 0, reach_pt: 0 };
  let best = { a: 0, n: 2, err: 1 / 0 };
  const amax = Math.min(Math.max(W, H) >> 1, 2 * R);
  const few = pts.filter((_, i) => i % Math.ceil(pts.length / 80) === 0);
  const score = (a, n, of = pts) => {
    let s = 0;
    for (const [x, y] of of) {
      const u = a - x, v = a - y;
      const d = u <= 0 || v <= 0 ? Math.min(x, y) : a * ((u / a) ** n + (v / a) ** n) ** (1 / n) - a;
      s += d * d;
    }
    return s / of.length;
  };
  const G = (Math.sqrt(5) - 1) / 2;
  const bestSize = (n, of) => {
    let at = 1, low = 1 / 0;
    const step = Math.max(0.5, amax / 64);
    for (let a = 1;a <= amax; a += step) {
      const e = score(a, n, of);
      if (e < low) {
        low = e;
        at = a;
      }
    }
    let lo = Math.max(1, at - step), hi = Math.min(amax, at + step);
    for (let i = 0;i < 16; i++) {
      const m1 = hi - G * (hi - lo), m2 = lo + G * (hi - lo);
      if (score(m1, n, of) < score(m2, n, of))
        hi = m2;
      else
        lo = m1;
    }
    const a = (lo + hi) / 2;
    return { a, n, err: score(a, n, of) };
  };
  for (let n = 1.6;n <= 6.01; n += 0.1) {
    const b = bestSize(n, few);
    if (b.err < best.err)
      best = b;
  }
  const n0 = best.n;
  best.err = 1 / 0;
  for (let n = Math.max(1.6, n0 - 0.1);n <= n0 + 0.1001; n += 0.02) {
    const b = bestSize(n, pts);
    if (b.err < best.err)
      best = b;
  }
  if (Math.sqrt(best.err) > Math.max(0.6, best.a * 0.05))
    return;
  const s = img.scale, a = best.a / s, half = Math.min(el.w, el.h) / 2;
  const base = { n: Math.round(best.n * 100) / 100, reach_pt: reach / s };
  if (best.n < CONTINUOUS_N) {
    return Math.abs(a - half) <= Math.max(0.75, half * 0.04) ? { kind: "capsule", radius_pt: half, ...base } : { kind: "circular", radius_pt: a, ...base };
  }
  return { kind: "continuous", radius_pt: a / CONTINUOUS_REACH, ...base };
}
const MAX_CORNER_PT = 64;
const CONTINUOUS_N = 2.25;
const CONTINUOUS_REACH = 1.35;
const NEAR = 3;
const SAME = 0.5;
const inside = (a, b) => a.x >= b.x - SAME && a.y >= b.y - SAME && a.x + a.w <= b.x + b.w + SAME && a.y + a.h <= b.y + b.h + SAME;
export function readLayout(els) {
  const out = [];
  const win = (e) => els[e.win];
  const shown = els.filter((e) => e.leaf && e.parent >= 0 && e.x < win(e).x + win(e).w && e.x + e.w > win(e).x && e.y < win(e).y + win(e).h && e.y + e.h > win(e).y);
  for (const e of shown) {
    const w = win(e);
    const over = [
      [w.x - e.x, "left"],
      [e.x + e.w - (w.x + w.w), "right"],
      [w.y - e.y, "top"],
      [e.y + e.h - (w.y + w.h), "bottom"]
    ].filter(([d]) => d >= 2);
    const hidden = (side, d) => d > 40 && d > 0.5 * (side === "left" || side === "right" ? Math.min(e.w, w.w) : Math.min(e.h, w.h));
    if (over.some(([d, side]) => hidden(side, d)))
      continue;
    if (over.length && !e.scrolled)
      out.push({ kind: "cut", text: `${e.name} runs ${over.map(([d, side]) => `${fmt(d)}pt past the window's ${side} edge`).join(" and ")}` });
  }
  const used = new Set;
  const misses = [];
  const peers = (e, p) => shown.filter((o) => o.win === e.win && Math.abs(o[p] - e[p]) < SAME).length;
  for (const axis of ["x", "y"]) {
    const [p, s, q, t] = axis === "x" ? ["x", "w", "y", "h"] : ["y", "h", "x", "w"];
    const lines = new Map;
    for (const e of shown) {
      const k = `${e.win}|${Math.round(e[q] * 2)}|${Math.round(e[t] * 2)}|${Math.round(e[s] * 2)}`;
      (lines.get(k) ?? lines.set(k, []).get(k)).push(e);
    }
    for (const row of lines.values()) {
      if (row.length < 3)
        continue;
      row.sort((a, b) => a[p] - b[p]);
      const gaps = row.slice(1).map((e, i) => e[p] - (row[i][p] + row[i][s]));
      if (gaps.some((g) => g < 0))
        continue;
      const lo = Math.min(...gaps), hi = Math.max(...gaps);
      if (hi - lo >= 0.75 && hi - lo <= Math.max(NEAR + 1, lo * 0.35)) {
        out.push({ kind: "gaps", text: `${row.map((e) => e.name).join(" · ")} (a ${axis === "x" ? "row" : "column"}): gaps ${gaps.map(fmt).join(", ")}pt` });
        row.forEach((e) => used.add(e));
      }
    }
  }
  for (let i = 0;i < shown.length; i++)
    for (let j = i + 1;j < shown.length; j++) {
      const a = shown[i], b = shown[j];
      if (a.win !== b.win || inside(a, b) || inside(b, a))
        continue;
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox >= 1 && oy >= 1) {
        const partial = ox < Math.min(a.w, b.w) - 1 && oy < Math.min(a.h, b.h) - 1;
        const bare = (e) => !e.isText && !e.label && /group|hostingview|layout|unknown/i.test(`${e.role} ${e.name}`);
        if (partial && ox >= 3 && oy >= 3 && a.parent === b.parent && !a.scrolled && !b.scrolled && !bare(a) && !bare(b)) {
          out.push({ kind: "overlap", text: `${a.name} and ${b.name} share ${fmt(ox)}×${fmt(oy)}pt` });
        }
        continue;
      }
      if (used.has(a) && used.has(b))
        continue;
      for (const axis of ["x", "y"]) {
        const [p, s, apart] = axis === "x" ? ["x", "w", -oy] : ["y", "h", -ox];
        const overlapOnAxis = axis === "x" ? ox : oy;
        if (overlapOnAxis <= 0 || apart > Math.max(40, 2 * Math.min(a.h, b.h, a.w, b.w)))
          continue;
        const lead = b[p] - a[p], trail = b[p] + b[s] - (a[p] + a[s]), mid = (lead + trail) / 2;
        const off = [Math.abs(lead), Math.abs(trail), Math.abs(mid)];
        if (Math.min(...off) < SAME)
          continue;
        if (off[0] > NEAR)
          continue;
        const same = Math.abs(b[s] - a[s]) < SAME && a.role === b.role;
        const pa = peers(a, p), pb = peers(b, p);
        const [odd, other] = pa < pb ? [a, b] : [b, a];
        if (same || Math.min(pa, pb) === 1 && Math.max(pa, pb) >= 3) {
          misses.push({ odd, other, axis, edge: axis === "x" ? "left" : "top", off: off[0], same });
        }
      }
    }
  const by = new Map;
  for (const m of misses) {
    const k = `${els.indexOf(m.odd)}|${m.axis}`;
    (by.get(k) ?? by.set(k, []).get(k)).push(m);
  }
  for (const g of by.values()) {
    const m = g[0], offs = [...new Set(g.map((x) => fmt(x.off)))];
    const twin = g.find((x) => x.same);
    out.push({ kind: "align", text: `${m.odd.name} ${m.edge} edge at ${m.axis} ${fmt(m.odd[m.axis])}, ${offs.join("/")}pt off ${g.slice(0, 3).map((x) => x.other.name).join(", ")}${g.length > 3 ? ` +${g.length - 3}` : ""}${twin ? ` (same ${m.axis === "x" ? "width" : "height"} as ${twin.other.name})` : ""}` });
  }
  return out;
}
const SMALL_PT = 10.5;
const lowContrast = (t) => t.contrast < (t.size_pt >= 18 ? 3 : 4.5);
export function readShapes(img, o = {}) {
  const { w, h, data, scale } = img, n = w * h, tol = o.tol ?? 6;
  if (!n || data.length < n * 4)
    return [];
  const up = new Int32Array(n);
  for (let i = 0;i < n; i++)
    up[i] = i;
  const root = (i) => {
    while (up[i] !== i) {
      up[i] = up[up[i]];
      i = up[i];
    }
    return i;
  };
  const like = (a, b) => Math.abs(data[a * 4] - data[b * 4]) <= tol && Math.abs(data[a * 4 + 1] - data[b * 4 + 1]) <= tol && Math.abs(data[a * 4 + 2] - data[b * 4 + 2]) <= tol;
  const join = (a, b) => {
    const ra = root(a), rb = root(b);
    if (ra !== rb)
      up[rb] = ra;
  };
  for (let y = 0, i = 0;y < h; y++)
    for (let x = 0;x < w; x++, i++) {
      if (x + 1 < w && like(i, i + 1))
        join(i, i + 1);
      if (y + 1 < h && like(i, i + w))
        join(i, i + w);
    }
  const count = new Int32Array(n);
  for (let i = 0;i < n; i++)
    count[root(i)]++;
  const minPx = (o.min_pt ?? 36) * scale * scale;
  const acc = new Map;
  for (let y = 0, i = 0;y < h; y++)
    for (let x = 0;x < w; x++, i++) {
      const r = root(i);
      if (count[r] < minPx)
        continue;
      let a = acc.get(r);
      if (!a)
        acc.set(r, a = { n: 0, x0: x, y0: y, x1: x, y1: y, r: 0, g: 0, b: 0 });
      a.n++;
      a.r += data[i * 4];
      a.g += data[i * 4 + 1];
      a.b += data[i * 4 + 2];
      if (x < a.x0)
        a.x0 = x;
      if (x > a.x1)
        a.x1 = x;
      if (y > a.y1)
        a.y1 = y;
    }
  return [...acc.values()].sort((a, b) => b.n - a.n).slice(0, o.max ?? 12).map((a) => ({
    x: img.x + a.x0 / scale,
    y: img.y + a.y0 / scale,
    w: (a.x1 - a.x0 + 1) / scale,
    h: (a.y1 - a.y0 + 1) / scale,
    color: [a.r / a.n, a.g / a.n, a.b / a.n],
    fill: a.n / ((a.x1 - a.x0 + 1) * (a.y1 - a.y0 + 1))
  }));
}
export function shapesText(shapes) {
  if (!shapes.length)
    return "";
  const f = (v) => fmt(Math.round(v * 2) / 2);
  return `## shapes (flat areas of this frame, largest first; global points)
${shapes.map((s) => `${hex(s.color)} [${f(s.x)},${f(s.y)} ${f(s.w)}×${f(s.h)}]${s.fill > 0.995 ? "" : ` fills ${Math.round(s.fill * 100)}% of that box`}`).join(`
`)}`;
}
export function still(img, windows, o = {}) {
  const els = elements(windows);
  const texts = els.filter((e) => e.isText && e.label).map((e) => readText(img, e)).filter((t) => !!t);
  const corners = [];
  for (const e of els) {
    if (corners.length >= (o.maxCorners ?? 40))
      break;
    if (e.isText || !e.leaf && e.parent >= 0 || e.w < 12 || e.h < 12)
      continue;
    const c = readCorner(img, e);
    if (c)
      corners.push({ el: e, ...c });
  }
  const findings = [];
  const names = (ts) => `${ts.slice(0, 3).map((t) => t.el.name).join(", ")}${ts.length > 3 ? ` +${ts.length - 3}` : ""}`;
  const grouped = (ts, key) => {
    const g = new Map;
    for (const t of ts)
      (g.get(key(t)) ?? g.set(key(t), []).get(key(t))).push(t);
    return [...g.values()];
  };
  const half = (v) => fmt(Math.round(v * 2) / 2);
  const small = texts.filter((t) => t.size_pt < SMALL_PT).sort((a, b) => a.size_pt - b.size_pt);
  for (const g of grouped(small, (t) => half(t.size_pt)))
    findings.push({ kind: "small", text: `≈${half(g[0].size_pt)}pt ${names(g)}` });
  const faint = texts.filter((t) => t.el.enabled && lowContrast(t)).sort((a, b) => a.contrast - b.contrast);
  for (const g of grouped(faint, (t) => [...t.fg, ...t.bg].map((v) => Math.round(v / 12)).join())) {
    findings.push({ kind: "contrast", text: `${fmt(g[0].contrast)}:1 ${hex(g[0].fg)} on ${hex(g[0].bg)} ${names(g)}` });
  }
  findings.push(...readLayout(els));
  const L = [];
  if (texts.length) {
    const sizes = texts.map((t) => Math.round(t.size_pt)).filter(Number.isFinite).sort((a, b) => a - b);
    const weakest = texts.reduce((a, b) => b.contrast < a.contrast ? b : a);
    const range = !sizes.length ? "" : `, ≈${sizes[0]}${sizes[sizes.length - 1] !== sizes[0] ? `–${sizes[sizes.length - 1]}` : ""}pt`;
    L.push(`text: ${texts.length} read${range} · weakest contrast ${fmt(weakest.contrast)}:1 (${weakest.el.name})`);
  }
  const title = { small: "small text", contrast: "low contrast", align: "almost aligned", gaps: "uneven gaps", overlap: "overlapping", cut: "cut off" };
  const cap = o.maxLines ?? 3;
  for (const k of Object.keys(title)) {
    const f = findings.filter((x) => x.kind === k);
    if (!f.length)
      continue;
    L.push(`${title[k]}: ${f.slice(0, cap).map((x) => x.text).join(" · ")}${f.length > cap ? ` · and ${f.length - cap} more` : ""}`);
  }
  if (corners.length) {
    const say = (c) => c.kind === "square" ? "square" : c.kind === "capsule" ? "capsule" : `r≈${fmt(Math.round(c.radius_pt * 2) / 2)} ${c.kind === "circular" ? "circular arc" : "continuous"}`;
    const groups = new Map;
    for (const c of corners)
      (groups.get(say(c)) ?? groups.set(say(c), []).get(say(c))).push(c.el.name);
    const shapes = [...groups];
    L.push(`corners: ${shapes.slice(0, 6).map(([k, who]) => `${k} — ${who.slice(0, 3).join(", ")}${who.length > 3 ? ` +${who.length - 3}` : ""}`).join(" · ")}${shapes.length > 6 ? ` · and ${shapes.length - 6} more shapes` : ""}`);
  }
  const text = L.length ? `## at rest (measured off this one frame: its pixels and accessibility frames; approximate)
${L.join(`
`)}` : "";
  return { elements: els.length, texts, corners, findings, text };
}
