// Line / circular-arc fitting of noisy polylines.
// Three strategies share one O(1)-moment fitter so they can be compared fairly:
//   greedy     - grow a segment from the current vertex until it no longer fits
//   splitmerge - recursive split at the worst point, then merge neighbours
//   dp         - dynamic programming with bounded candidate search and penalties

import { connectSegments } from './continuity.js';

const TWO_PI = Math.PI * 2;

// Defaults are authored for a ~30 unit wide scene; `scale` params are multiplied
// by (extent / 30) when data is loaded so any unit system (m, mm, ft) works.
export const PARAM_DEFS = [
  { key: 'tol', label: 'Max deviation', min: 0.003, max: 0.3, def: 0.03, scale: true, log: true, algos: ['greedy', 'splitmerge', 'dp'], global: true, help: 'Maximum distance between a point and its fitted primitive.' },
  { key: 'outliers', label: 'Outlier allowance', min: 0, max: 0.2, def: 0.02, step: 0.005, algos: ['greedy', 'splitmerge', 'dp'], tunable: true, help: 'Fraction of points in a segment allowed to exceed the deviation.' },
  { key: 'allowArcs', label: 'Allow arcs', type: 'bool', def: true, algos: ['greedy', 'splitmerge', 'dp'], help: 'Disable to fit straight lines only.' },
  { key: 'minArcPts', label: 'Min arc points', min: 3, max: 40, def: 6, step: 1, int: true, algos: ['greedy', 'splitmerge', 'dp'], tunable: true },
  { key: 'minSweep', label: 'Min arc sweep (°)', min: 1, max: 90, def: 10, step: 1, algos: ['greedy', 'splitmerge', 'dp'], tunable: true, help: 'Flatter arcs are treated as lines.' },
  { key: 'maxRadius', label: 'Max arc radius', min: 1, max: 3000, def: 100, scale: true, log: true, algos: ['greedy', 'splitmerge', 'dp'], tunable: true },
  { key: 'patience', label: 'Patience (points)', min: 0, max: 60, def: 20, step: 1, int: true, algos: ['greedy', 'dp'], tunable: true, help: 'Consecutive failing points tolerated while growing a segment.' },
  { key: 'arcPenalty', label: 'Arc penalty', min: 0, max: 3, def: 0.5, step: 0.05, algos: ['dp', 'splitmerge'], tunable: true, help: 'Extra cost of an arc versus a line (in segments).' },
  { key: 'errWeight', label: 'Error weight', min: 0, max: 1, def: 0.1, step: 0.01, algos: ['dp'], tunable: true, help: 'Tie-breaking weight of RMS error versus segment count.' },
  { key: 'merge', label: 'Merge pass', type: 'bool', def: true, algos: ['splitmerge'], tunable: true },
];

export const ALGORITHMS = {
  greedy: { name: 'Greedy grow', blurb: 'Sequentially extends each segment as far as it fits. Fastest, not minimal.' },
  splitmerge: { name: 'Split & merge', blurb: 'Recursively splits at the farthest point, then merges neighbours that still fit.' },
  dp: { name: 'Dynamic programming', blurb: 'Searches candidate break points using weighted segment and error costs.' },
};

export function defaultParams(unit = 1) {
  const p = {};
  for (const d of PARAM_DEFS) p[d.key] = d.scale ? d.def * unit : d.def;
  return p;
}

function wrapAngle(a) {
  while (a > Math.PI) a -= TWO_PI;
  while (a <= -Math.PI) a += TWO_PI;
  return a;
}

export class Fitter {
  constructor(pts, params) {
    this.p = params;
    const n = (this.n = pts.length);
    let cx = 0, cy = 0;
    for (const q of pts) { cx += q[0]; cy += q[1]; }
    this.ox = cx / n; this.oy = cy / n;
    const X = (this.X = new Float64Array(n)), Y = (this.Y = new Float64Array(n));
    const S = {};
    for (const k of ['x', 'y', 'xx', 'xy', 'yy', 'z', 'xz', 'yz']) S[k] = new Float64Array(n + 1);
    for (let k = 0; k < n; k++) {
      const x = (X[k] = pts[k][0] - this.ox), y = (Y[k] = pts[k][1] - this.oy), z = x * x + y * y;
      S.x[k + 1] = S.x[k] + x; S.y[k + 1] = S.y[k] + y;
      S.xx[k + 1] = S.xx[k] + x * x; S.xy[k + 1] = S.xy[k] + x * y; S.yy[k + 1] = S.yy[k] + y * y;
      S.z[k + 1] = S.z[k] + z; S.xz[k + 1] = S.xz[k] + x * z; S.yz[k + 1] = S.yz[k] + y * z;
    }
    this.S = S;
    this.minSweep = (params.minSweep * Math.PI) / 180;
  }

  // Common acceptance test. dist(k) -> residual of point k.
  assess(i, j, dist) {
    const m = j - i + 1, allowed = Math.ceil(this.p.outliers * Math.max(m - 2, 0)), tol = this.p.tol;
    let over = 0, maxIn = 0, ss = 0, worst = 0;
    for (let k = i; k <= j; k++) {
      const d = dist(k);
      if (d > tol) {
        if (d > worst) worst = d;
        if (++over > allowed) return { ok: false, err: worst, rms: 0, ss: 0 };
      } else { if (d > maxIn) maxIn = d; ss += d * d; }
    }
    return { ok: true, err: maxIn, rms: Math.sqrt(ss / m), ss };
  }

  fitLine(i, j) {
    const S = this.S, m = j - i + 1;
    const sx = S.x[j + 1] - S.x[i], sy = S.y[j + 1] - S.y[i];
    const mx = sx / m, my = sy / m;
    const cxx = S.xx[j + 1] - S.xx[i] - m * mx * mx;
    const cxy = S.xy[j + 1] - S.xy[i] - m * mx * my;
    const cyy = S.yy[j + 1] - S.yy[i] - m * my * my;
    const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const tx = Math.cos(th), ty = Math.sin(th), nx = -ty, ny = tx, d = nx * mx + ny * my;
    const X = this.X, Y = this.Y;
    const allowed = Math.ceil(this.p.outliers * Math.max(m - 2, 0)), tol = this.p.tol;
    let over = 0, maxIn = 0, ss = 0, worst = 0, ok = true;
    for (let k = i; k <= j; k++) {
      const e = Math.abs(nx * X[k] + ny * Y[k] - d);
      if (e > tol) { if (e > worst) worst = e; if (++over > allowed) { ok = false; break; } }
      else { if (e > maxIn) maxIn = e; ss += e * e; }
    }
    const r = ok ? { ok, err: maxIn, rms: Math.sqrt(ss / m), ss } : { ok, err: worst, rms: 0, ss: 0 };
    const t0 = tx * X[i] + ty * Y[i], t1 = tx * X[j] + ty * Y[j];
    return {
      ...r, type: 'line', i, j, cnt: m,
      x0: this.ox + d * nx + t0 * tx, y0: this.oy + d * ny + t0 * ty,
      x1: this.ox + d * nx + t1 * tx, y1: this.oy + d * ny + t1 * ty,
    };
  }

  fitArc(i, j) {
    const m = j - i + 1;
    if (m < Math.max(3, this.p.minArcPts)) return null;
    const S = this.S, X = this.X, Y = this.Y;
    const a = S.xx[j + 1] - S.xx[i], b = S.xy[j + 1] - S.xy[i], c = S.x[j + 1] - S.x[i];
    const d = S.yy[j + 1] - S.yy[i], e = S.y[j + 1] - S.y[i];
    const u = S.xz[j + 1] - S.xz[i], v = S.yz[j + 1] - S.yz[i], w = S.z[j + 1] - S.z[i];
    // Kasa algebraic fit: x²+y² = A x + B y + C
    const sol = solve3([[a, b, c], [b, d, e], [c, e, m]], [u, v, w]);
    if (!sol) return null;
    let cx = sol[0] / 2, cy = sol[1] / 2;
    let r = Math.sqrt(Math.max(sol[2] + cx * cx + cy * cy, 0));
    if (!isFinite(r) || r > this.p.maxRadius * 3 || r === 0) return null;
    // Cheap rejection: refinement rarely rescues a fit that is far off
    const allowed = Math.ceil(this.p.outliers * Math.max(m - 2, 0)), lim = this.p.tol * 3;
    let bad = 0;
    for (let k = i; k <= j; k++) if (Math.abs(Math.hypot(X[k] - cx, Y[k] - cy) - r) > lim && ++bad > allowed) return null;
    // Gauss-Newton refinement of the geometric (orthogonal) error
    for (let it = 0; it < 2; it++) {
      const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], g = [0, 0, 0];
      for (let k = i; k <= j; k++) {
        const dx = X[k] - cx, dy = Y[k] - cy, dist = Math.hypot(dx, dy) || 1e-12;
        const res = dist - r, J = [-dx / dist, -dy / dist, -1];
        for (let p = 0; p < 3; p++) { g[p] += J[p] * res; for (let q = 0; q < 3; q++) A[p][q] += J[p] * J[q]; }
      }
      const delta = solve3(A, [-g[0], -g[1], -g[2]]);
      if (!delta) break;
      cx += delta[0]; cy += delta[1]; r += delta[2];
      if (!isFinite(r) || r <= 0) return null;
    }
    if (r > this.p.maxRadius) return null;
    let prev = Math.atan2(Y[i] - cy, X[i] - cx), sweep = 0;
    const a0 = prev;
    for (let k = i + 1; k <= j; k++) {
      const an = Math.atan2(Y[k] - cy, X[k] - cx);
      sweep += wrapAngle(an - prev); prev = an;
    }
    if (Math.abs(sweep) < this.minSweep || Math.abs(sweep) > TWO_PI * 1.02) return null;
    const res = this.assess(i, j, (k) => Math.abs(Math.hypot(X[k] - cx, Y[k] - cy) - r));
    return {
      ...res, type: 'arc', i, j, cnt: m, cx: this.ox + cx, cy: this.oy + cy, r, a0, sweep,
      x0: this.ox + cx + r * Math.cos(a0), y0: this.oy + cy + r * Math.sin(a0),
      x1: this.ox + cx + r * Math.cos(a0 + sweep), y1: this.oy + cy + r * Math.sin(a0 + sweep),
    };
  }

  // Best primitive for points i..j. Lines are preferred; `ok` tells whether it meets tolerance.
  fit(i, j) {
    const line = this.fitLine(i, j);
    if (line.ok || !this.p.allowArcs) return line;
    const arc = this.fitArc(i, j);
    if (arc && arc.ok) return arc;
    return line;
  }
}

function solve3(M, b) {
  const [[a, bb, c], [d, e, f], [g, h, i]] = M;
  const det = a * (e * i - f * h) - bb * (d * i - f * g) + c * (d * h - e * g);
  const scale = Math.abs(a * e * i) + Math.abs(bb * f * g) + Math.abs(c * d * h) + 1e-300;
  if (!isFinite(det) || Math.abs(det) < 1e-12 * scale) return null;
  const x = (b[0] * (e * i - f * h) - bb * (b[1] * i - f * b[2]) + c * (b[1] * h - e * b[2])) / det;
  const y = (a * (b[1] * i - f * b[2]) - b[0] * (d * i - f * g) + c * (d * b[2] - b[1] * g)) / det;
  const z = (a * (e * b[2] - b[1] * h) - bb * (d * b[2] - b[1] * g) + b[0] * (d * h - e * g)) / det;
  return [x, y, z];
}

class Recorder {
  constructor(enabled, cap = 4000) { this.enabled = enabled; this.cap = cap; this.steps = []; this.truncated = false; }
  add(k, i, j, m, segs, msg, extra) {
    if (!this.enabled) return;
    if (this.steps.length >= this.cap && k === 'try') { this.truncated = true; return; }
    this.steps.push({ k, i, j, m, segs: segs.slice(), msg, ...extra });
  }
}

const describe = (m) => (m.ok ? `${m.type} fits (max ${m.err.toPrecision(3)})` : 'does not fit');

function greedy(f, n, p, rec) {
  const segs = [];
  let i = 0;
  while (i < n - 1) {
    let best = null, fails = 0;
    for (let j = i + 1; j < n; j++) {
      const m = f.fit(i, j);
      rec.add('try', i, j, m, segs, `grow ${i}→${j}: ${describe(m)}`);
      if (m.ok) { best = m; fails = 0; } else if (++fails > p.patience) break;
    }
    segs.push(best);
    rec.add('accept', best.i, best.j, best, segs, `commit ${best.type} ${best.i}→${best.j}`);
    i = best.j;
  }
  return segs;
}

function splitIndex(f, i, j) {
  const X = f.X, Y = f.Y;
  const dx = X[j] - X[i], dy = Y[j] - Y[i], len = Math.hypot(dx, dy);
  let best = i + 1, bd = -1;
  for (let k = i + 1; k < j; k++) {
    const d = len > 1e-12 ? Math.abs(dx * (Y[k] - Y[i]) - dy * (X[k] - X[i])) / len : Math.hypot(X[k] - X[i], Y[k] - Y[i]);
    if (d > bd) { bd = d; best = k; }
  }
  return best;
}

function splitMerge(f, n, p, rec) {
  const out = [];
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const m = f.fit(i, j);
    rec.add('try', i, j, m, out, `fit ${i}→${j}: ${describe(m)}`);
    if (m.ok || j - i <= 1) {
      out.push(m);
      rec.add('accept', i, j, m, out, `accept ${m.type} ${i}→${j}`);
      continue;
    }
    const k = splitIndex(f, i, j);
    rec.add('split', i, j, m, out, `split ${i}→${j} at ${k}`, { at: k });
    stack.push([k, j], [i, k]);
  }
  if (p.merge) {
    const cost = (m) => 1 + (m.type === 'arc' ? p.arcPenalty : 0);
    let changed = true;
    while (changed) {
      changed = false;
      for (let s = 0; s + 1 < out.length; ) {
        const a = out[s], b = out[s + 1], m = f.fit(a.i, b.j);
        rec.add('try', a.i, b.j, m, out, `merge ${a.i}→${b.j}: ${describe(m)}`);
        if (m.ok && cost(m) <= cost(a) + cost(b)) {
          out.splice(s, 2, m);
          rec.add('merge', m.i, m.j, m, out, `merged into ${m.type} ${m.i}→${m.j}`);
          changed = true;
        } else s++;
      }
    }
  }
  return out;
}

function dpFit(f, n, p, rec) {
  const dp = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), model = new Array(n);
  dp[0] = 0;
  let reach = 0;
  for (let i = 0; i < n - 1; i++) {
    // Dominated start: a later vertex is already reachable at no greater cost
    let dominated = false;
    for (let q = i + 1; q <= reach; q++) if (dp[q] <= dp[i]) { dominated = true; break; }
    if (dominated) continue;
    let fails = 0, far = null;
    for (let j = i + 1; j < n; j++) {
      const m = f.fit(i, j);
      if (m.ok) {
        fails = 0; far = m; if (j > reach) reach = j;
        const c = dp[i] + 1 + (m.type === 'arc' ? p.arcPenalty : 0) + p.errWeight * (m.rms / p.tol);
        if (c < dp[j]) { dp[j] = c; prev[j] = i; model[j] = m; }
      } else if (++fails > p.patience) break;
    }
    rec.add('try', i, far.j, far, [], `from ${i}: farthest fit reaches ${far.j} (cost ${dp[far.j].toFixed(2)})`);
  }
  const segs = [];
  for (let j = n - 1; j > 0; j = prev[j]) segs.push(model[j]);
  segs.reverse();
  if (rec.enabled) {
    const done = [];
    for (const m of segs) { done.push(m); rec.add('accept', m.i, m.j, m, done, `backtrack: ${m.type} ${m.i}→${m.j}`); }
  }
  return segs;
}

const RUNNERS = { greedy, splitmerge: splitMerge, dp: dpFit };

export function fitPolyline(algo, pts, params, record = false, closed = false) {
  const t0 = performance.now();
  const rec = new Recorder(record);
  if (pts.length < 2) return { segs: [], steps: [], ms: 0, truncated: false };
  const f = new Fitter(pts, params);
  const fitted = RUNNERS[algo](f, pts.length, params, rec);
  const segs = connectSegments(fitted, f, closed);
  rec.add('accept', 0, pts.length - 1, null, segs, 'join fitted segments');
  return { segs, steps: rec.steps, truncated: rec.truncated, ms: performance.now() - t0 };
}

// Fit every polyline in a dataset and summarise.
export function fitDataset(algo, polylines, params) {
  const per = polylines.map((pl) => fitPolyline(algo, pl.pts, params, false, pl.closed));
  return { per, stats: summarize(per, polylines) };
}

export function summarize(per, polylines) {
  let segs = 0, arcs = 0, connectors = 0, ss = 0, cnt = 0, maxErr = 0, ms = 0, pts = 0;
  per.forEach((r, k) => {
    pts += polylines[k].pts.length;
    ms += r.ms;
    for (const s of r.segs) {
      segs++; if (s.type === 'arc') arcs++; if (s.connector) connectors++;
      ss += s.ss; cnt += s.cnt; if (s.err > maxErr) maxErr = s.err;
    }
  });
  return { segs, arcs, lines: segs - arcs, connectors, rms: cnt ? Math.sqrt(ss / cnt) : 0, maxErr, ms, pts, ratio: segs ? pts / segs : 0 };
}

// Discretise a segment into points for display / shapefile export.
export function segmentPoints(s, sag) {
  if (s.type === 'line') return [[s.x0, s.y0], [s.x1, s.y1]];
  const step = Math.max(2 * Math.acos(Math.max(0, 1 - sag / s.r)), 1e-3);
  const n = Math.max(2, Math.ceil(Math.abs(s.sweep) / step) + 1), out = [];
  for (let k = 0; k < n; k++) {
    const a = s.a0 + (s.sweep * k) / (n - 1);
    out.push([s.cx + s.r * Math.cos(a), s.cy + s.r * Math.sin(a)]);
  }
  out[0] = [s.x0, s.y0]; out[out.length - 1] = [s.x1, s.y1];
  return out;
                                                 }
