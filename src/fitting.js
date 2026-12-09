// Line / circular-arc fitting of noisy polylines.
// Three strategies share one O(1)-moment fitter so they can be compared fairly:
//   greedy     - grow a segment from the current vertex until it no longer fits
//   splitmerge - recursive split at the worst point, then merge neighbours
//   dp         - dynamic programming with bounded candidate search and penalties

import { connectSegments, reassessSegment } from './continuity.js';
import { arcPolylineDeviation } from './arc-deviation.js';
import { segmentClosestPoint } from './view.js';

const TWO_PI = Math.PI * 2;

// Defaults are authored for a ~30 unit wide scene; `scale` params are multiplied
// by (extent / 30) when data is loaded so any unit system (m, mm, ft) works.
export const PARAM_DEFS = [
  { key: 'tol', label: 'Max deviation (input units)', min: 0.000001, max: 0.3, def: 0.03, scale: true, log: true, algos: ['greedy', 'splitmerge', 'dp'], global: true, help: 'Distance in source coordinate units. If coordinates are metres, 0.001 units equals 1 mm.' },
  { key: 'allowArcs', label: 'Allow arcs', type: 'bool', def: true, algos: ['greedy', 'splitmerge', 'dp'], help: 'Disable to fit straight lines only.' },
  { key: 'minArcPts', label: 'Min arc points', min: 3, max: 40, def: 6, step: 1, int: true, algos: ['greedy', 'splitmerge', 'dp'], tunable: true },
  { key: 'minSweep', label: 'Min arc sweep (°)', min: 1, max: 90, def: 10, step: 1, algos: ['greedy', 'splitmerge', 'dp'], tunable: true, help: 'Flatter arcs are treated as lines.' },
  { key: 'maxRadius', label: 'Max arc radius (input units)', min: 1, max: 3000, def: 100, scale: true, log: true, algos: ['greedy', 'splitmerge', 'dp'], tunable: true },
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

function findCorners(pts, closed, tolerance) {
  const duplicateEnd = closed && pts.length > 1 &&
    pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
  const n = pts.length - (duplicateEnd ? 1 : 0), window = Math.min(3, Math.floor((n - 1) / 2));
  if (window < 1) return [];
  const angleAt = (i, span = window) => {
    const index = (k) => closed ? (k % n + n) % n : k;
    if (!closed && (i < span || i + span >= n)) return 0;
    const before = pts[index(i - span)], corner = pts[i], after = pts[index(i + span)];
    const a = [corner[0] - before[0], corner[1] - before[1]];
    const b = [after[0] - corner[0], after[1] - corner[1]];
    const al = Math.hypot(...a), bl = Math.hypot(...b);
    if (al < 1e-12 || bl < 1e-12) return 0;
    return Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1]) / (al * bl))));
  };
  const start = closed ? 0 : window, end = closed ? n : n - window;
  const candidates = [];
  for (let i = start; i < end; i++) {
    const angle = angleAt(i);
    if (angle < 35 * Math.PI / 180) continue;
    let peak = true;
    for (let d = -window; d <= window; d++) {
      if (!d) continue;
      const j = i + d;
      if (!closed && (j < start || j >= end)) continue;
      const other = closed ? (j % n + n) % n : j;
      const otherAngle = angleAt(other);
      if (otherAngle > angle || (otherAngle === angle && other < i)) { peak = false; break; }
    }
    if (peak) candidates.push([i, angle]);
  }
  const corners = new Set(candidates.map(([i]) => i));
  for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) {
    const before = pts[(i - 1 + n) % n], after = pts[(i + 1) % n], p = pts[i];
    if (Math.min(Math.hypot(p[0] - before[0], p[1] - before[1]),
      Math.hypot(after[0] - p[0], after[1] - p[1])) >= 2 * tolerance &&
      angleAt(i, 1) >= Math.PI / 3) corners.add(i);
  }
  return [...corners].sort((a, b) => a - b);
}

function wrapAngle(a) {
  while (a > Math.PI) a -= TWO_PI;
  while (a <= -Math.PI) a += TWO_PI;
  return a;
}

function arcDistance(x, y, cx, cy, r, a0, sweep, x0, y0, x1, y1) {
  const sign = Math.sign(sweep), angle = Math.atan2(y - cy, x - cx);
  const along = ((sign * (angle - a0) % TWO_PI) + TWO_PI) % TWO_PI;
  if (along <= Math.abs(sweep) + 1e-10 || along >= TWO_PI - 1e-10) {
    return Math.abs(Math.hypot(x - cx, y - cy) - r);
  }
  return Math.min(Math.hypot(x - x0, y - y0), Math.hypot(x - x1, y - y1));
}

export class Fitter {
  constructor(pts, params, closed = false) {
    this.p = params;
    const n = (this.n = pts.length);
    this.pts = pts;
    this.corners = findCorners(pts, closed, params.tol);
    const cornerSet = new Set(this.corners);
    this.cornerPrefix = new Uint32Array(n + 1);
    for (let i = 0; i < n; i++) this.cornerPrefix[i + 1] = this.cornerPrefix[i] + (cornerSet.has(i) ? 1 : 0);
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

  hasCorner(i, j) {
    return this.cornerPrefix[j] - this.cornerPrefix[i + 1] > 0;
  }

  // Common acceptance test. dist(k) -> residual of point k.
  assess(i, j, dist) {
    const m = j - i + 1, tol = this.p.tol;
    let maxIn = 0, ss = 0, maxIndex = i;
    for (let k = i; k <= j; k++) {
      const d = dist(k);
      if (!Number.isFinite(d) || d > tol) return { ok: false, err: d, rms: 0, ss: 0 };
      if (d > maxIn) { maxIn = d; maxIndex = k; }
      ss += d * d;
    }
    return { ok: true, err: maxIn, rms: Math.sqrt(ss / m), ss, maxIndex };
  }

  assessLine(line) {
    const assessment = this.assess(line.i, line.j, (k) => {
      const p = this.pts[k], q = segmentClosestPoint(line, p);
      return Math.hypot(p[0] - q[0], p[1] - q[1]);
    });
    if (!assessment.ok) return assessment;
    let input = this.pts[assessment.maxIndex], fit = segmentClosestPoint(line, input);
    let distance = assessment.err;
    for (const [k, q] of [[line.i, [line.x0, line.y0]], [line.j, [line.x1, line.y1]]]) {
      const d = Math.hypot(this.pts[k][0] - q[0], this.pts[k][1] - q[1]);
      if (d > distance) { distance = d; input = this.pts[k]; fit = q; }
    }
    return { ...assessment, ok: distance <= this.p.tol, err: distance, deviation: { input, fit, distance } };
  }

  assessArc(arc) {
    const assessment = this.assess(arc.i, arc.j, (k) => arcDistance(
      this.pts[k][0], this.pts[k][1], arc.cx, arc.cy, arc.r, arc.a0, arc.sweep,
      arc.x0, arc.y0, arc.x1, arc.y1,
    ));
    if (!assessment.ok) return assessment;
    const deviation = arcPolylineDeviation(arc, this.pts, arc.i, arc.j, this.p.tol);
    if (!deviation.ok) return { ...assessment, ok: false };
    return { ...assessment, err: deviation.distance, deviation };
  }

  fitLine(i, j) {
    const m = j - i + 1, [x0, y0] = this.pts[i], [x1, y1] = this.pts[j];
    const line = { type: 'line', i, j, cnt: m, x0, y0, x1, y1 };
    return { ...line, ...this.assessLine(line) };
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
    const lim = this.p.tol * 3;
    for (let k = i; k <= j; k++) if (Math.abs(Math.hypot(X[k] - cx, Y[k] - cy) - r) > lim) return null;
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
    const centerX = this.ox + cx, centerY = this.oy + cy;
    const x0 = centerX + r * Math.cos(a0), y0 = centerY + r * Math.sin(a0);
    let x1 = centerX + r * Math.cos(a0 + sweep), y1 = centerY + r * Math.sin(a0 + sweep);
    if (this.pts[i][0] === this.pts[j][0] && this.pts[i][1] === this.pts[j][1] &&
        Math.abs(Math.abs(sweep) - TWO_PI) < 1e-8) {
      x1 = x0; y1 = y0;
    }
    const arc = {
      type: 'arc', i, j, cnt: m, cx: centerX, cy: centerY, r, a0, sweep,
      x0, y0, x1, y1,
    };
    return { ...arc, ...this.assessArc(arc) };
  }

  // Best primitive for points i..j. Lines are preferred; `ok` tells whether it meets tolerance.
  fit(i, j) {
    if (this.hasCorner(i, j)) return { ...this.fitLine(i, j), ok: false };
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

function greedy(f, n, p) {
  const segs = [];
  let i = 0;
  while (i < n - 1) {
    let best = null, fails = 0;
    for (let j = i + 1; j < n; j++) {
      if (f.hasCorner(i, j)) break;
      const m = f.fit(i, j);
      if (m.ok) { best = m; fails = 0; } else if (++fails > p.patience) break;
    }
    segs.push(best);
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

function splitMerge(f, n, p) {
  const out = [];
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const m = f.fit(i, j);
    if (m.ok || j - i <= 1) {
      out.push(m);
      continue;
    }
    const k = splitIndex(f, i, j);
    stack.push([k, j], [i, k]);
  }
  if (p.merge) {
    const cost = (m) => 1 + (m.type === 'arc' ? p.arcPenalty : 0);
    let changed = true;
    while (changed) {
      changed = false;
      for (let s = 0; s + 1 < out.length; ) {
        const a = out[s], b = out[s + 1], m = f.fit(a.i, b.j);
        if (f.hasCorner(a.i, b.j)) { s++; continue; }
        if (m.ok && cost(m) <= cost(a) + cost(b)) {
          out.splice(s, 2, m);
          changed = true;
        } else s++;
      }
    }
  }
  return out;
}

function dpFit(f, n, p) {
  const dp = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), model = new Array(n);
  dp[0] = 0;
  let reach = 0;
  for (let i = 0; i < n - 1; i++) {
    // Dominated start: a later vertex is already reachable at no greater cost
    let dominated = false;
    for (let q = i + 1; q <= reach; q++) if (dp[q] <= dp[i]) { dominated = true; break; }
    if (dominated) continue;
    let fails = 0;
    for (let j = i + 1; j < n; j++) {
      if (f.hasCorner(i, j)) break;
      const m = f.fit(i, j);
      if (m.ok) {
        fails = 0; if (j > reach) reach = j;
        const c = dp[i] + 1 + (m.type === 'arc' ? p.arcPenalty : 0) + p.errWeight * (m.rms / p.tol);
        if (c < dp[j]) { dp[j] = c; prev[j] = i; model[j] = m; }
      } else if (++fails > p.patience) break;
    }
  }
  const segs = [];
  for (let j = n - 1; j > 0; j = prev[j]) segs.push(model[j]);
  segs.reverse();
  return segs;
}

const RUNNERS = { greedy, splitmerge: splitMerge, dp: dpFit };

export function finalizeSegments(f, segments, closed = false) {
  const sourceEdges = (s) => {
    const edges = [];
    for (let k = s.i; k < s.j; k++) edges.push(f.fitLine(k, k + 1));
    if (!edges.length || edges.some((edge) => !edge.ok)) throw new Error('Cannot refit an invalid segment.');
    return edges;
  };
  let base = segments.flatMap((s) => {
    const checked = reassessSegment(s, f);
    return checked ? [checked] : sourceEdges(s);
  });
  for (let attempt = 0; attempt <= f.n; attempt++) {
    const joined = connectSegments(base, f, closed);
    const invalid = joined.filter((s) => s.connector ? !s.ok : !reassessSegment(s, f));
    if (!invalid.length) return joined;
    const affected = new Set();
    for (const s of invalid) {
      base.forEach((candidate, index) => {
        if (s.connector ? candidate.j === s.i || candidate.i === s.j
          : candidate.i === s.i && candidate.j === s.j) affected.add(index);
      });
    }
    let changed = false;
    base = base.flatMap((s, index) => {
      if (!affected.has(index)) return [s];
      const edges = sourceEdges(s);
      if (edges.length > 1 || s.type !== 'line' ||
          s.x0 !== edges[0].x0 || s.y0 !== edges[0].y0 ||
          s.x1 !== edges[0].x1 || s.y1 !== edges[0].y1) changed = true;
      return edges;
    });
    if (!changed) throw new Error('Cannot join the fitted segments within the deviation.');
  }
  throw new Error('Could not validate the fitted segments within the deviation.');
}

export function fitPolyline(algo, pts, params, closed = false) {
  const t0 = performance.now();
  if (pts.length < 2) return { segs: [], ms: 0 };
  const f = new Fitter(pts, params, closed);
  const fitted = RUNNERS[algo](f, pts.length, params);
  const segs = finalizeSegments(f, fitted, closed);
  for (const segment of segs) segment.tol = params.tol;
  return { segs, ms: performance.now() - t0 };
}

export function inputSegmentCount(polyline) {
  if (Number.isInteger(polyline.sourceSegmentCount) && polyline.sourceSegmentCount >= 0) {
    return polyline.sourceSegmentCount;
  }
  const pts = polyline.pts;
  if (pts.length < 2) return 0;
  const first = pts[0], last = pts[pts.length - 1];
  return pts.length - 1 + (polyline.closed && (first[0] !== last[0] || first[1] !== last[1]) ? 1 : 0);
}

// Fit every polyline in a dataset and summarise.
export function fitDataset(algo, polylines, paramsForPolyline) {
  const per = polylines.map((pl, index) => {
    const params = typeof paramsForPolyline === 'function' ? paramsForPolyline(pl, index) : paramsForPolyline;
    return fitPolyline(algo, pl.pts, params, pl.closed);
  });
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
  if (!(sag > 0) || !Number.isFinite(sag) || !(s.r > 0) || !Number.isFinite(s.r)) {
    throw new Error('Cannot discretise arc: a positive finite deviation budget and radius are required.');
  }
  const step = 4 * Math.asin(Math.sqrt(Math.min(1, sag / s.r / 2)));
  const n = Math.max(Math.abs(s.sweep) >= 2 * Math.PI - 1e-8 ? 4 : 2,
    Math.ceil(Math.abs(s.sweep) / step) + 1), out = [];
  if (!Number.isFinite(n) || n > 1000000) {
    throw new Error('Cannot discretise arc within the remaining deviation budget: too many points would be required.');
  }
  for (let k = 0; k < n; k++) {
    const a = s.a0 + (s.sweep * k) / (n - 1);
    out.push([s.cx + s.r * Math.cos(a), s.cy + s.r * Math.sin(a)]);
  }
  out[0] = [s.x0, s.y0]; out[out.length - 1] = [s.x1, s.y1];
  return out;
}

export function assertJoinedSegments(segments, closed) {
  if (!segments.length) throw new Error('Cannot export an object without fitted segments.');
  for (const segment of segments) {
    if (![segment.x0, segment.y0, segment.x1, segment.y1, segment.err].every(Number.isFinite)) {
      throw new Error('Cannot export a fitted segment with invalid coordinates or deviation.');
    }
  }

  for (let i = 1; i < segments.length; i++) {
    if (segments[i - 1].x1 !== segments[i].x0 || segments[i - 1].y1 !== segments[i].y0) {
      throw new Error('Cannot export disconnected fitted segments as one object.');
    }
  }
  const first = segments[0], last = segments[segments.length - 1];
  const joined = first.x0 === last.x1 && first.y0 === last.y1;
  if (closed && !joined) {
    throw new Error('Cannot export an open fitted curve for a closed input object.');
  }
  if (!closed && joined) throw new Error('Cannot export a closed fitted curve for an open input object.');
}

export function fittedJsonObjects(data, fitIndices, fitResult, sourceShape = null) {
  if (fitIndices.length !== fitResult.per.length) throw new Error('Fitted results do not match the selected objects.');
  const grouped = new Map(), selected = new Set();
  fitIndices.forEach((sourceIndex, fitIndex) => {
    const source = data[sourceIndex], segments = fitResult.per[fitIndex].segs;
    if (!source || selected.has(sourceIndex)) throw new Error('Invalid or duplicate selected input object.');
    selected.add(sourceIndex);
    assertJoinedSegments(segments, source.closed);
    const key = Number.isInteger(source.sourceRecordIndex) ? `record:${source.sourceRecordIndex}` : `object:${sourceIndex}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({ source, sourceIndex, segments });
  });
  return [...grouped.values()].map((parts) => {
    parts.sort((a, b) => (a.source.sourcePartIndex ?? 0) - (b.source.sourcePartIndex ?? 0));
    const { source, sourceIndex, segments } = parts[0];
    if (sourceShape && [5, 15, 25].includes(sourceShape.shapeType) &&
        parts.length !== sourceShape.records[source.sourceRecordIndex]?.parts.length) {
      throw new Error('Select all parts of a polygon record to preserve its shell/hole topology.');
    }
    const result = { name: source.name, sourceIndex, sourceRecordIndex: source.sourceRecordIndex,
      sourceObjectId: source.sourceObjectId };
    if (parts.length === 1) return { ...result, closed: source.closed, segments };
    return { ...result, parts: parts.map((part) => ({ name: part.source.name, sourceIndex: part.sourceIndex,
      sourcePartIndex: part.source.sourcePartIndex, closed: part.source.closed, segments: part.segments })) };
  });
}
