const TAU = 2 * Math.PI;
const point = (s, end) => end ? [s.x1, s.y1] : [s.x0, s.y0];
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];

function direction(s) {
  const dx = s.x1 - s.x0, dy = s.y1 - s.y0, len = Math.hypot(dx, dy);
  return len ? [dx / len, dy / len] : null;
}

function withEndpoint(s, q, end, params) {
  const next = { ...s };
  if (s.type === 'arc') {
    const radialError = Math.abs(Math.hypot(q[0] - s.cx, q[1] - s.cy) - s.r);
    const precision = 16 * Number.EPSILON * Math.max(1, Math.abs(q[0]), Math.abs(q[1]), Math.abs(s.cx), Math.abs(s.cy), s.r);
    if (radialError > precision) return null;
    const angle = Math.atan2(q[1] - s.cy, q[0] - s.cx);
    if (end) next.sweep += wrap(angle - (s.a0 + s.sweep));
    else {
      const shift = wrap(angle - s.a0);
      next.a0 += shift;
      next.sweep -= shift;
    }
    if (Math.sign(next.sweep) !== Math.sign(s.sweep) ||
        Math.abs(next.sweep) > TAU * 1.02 ||
        Math.abs(next.sweep) < params.minSweep * Math.PI / 180) return null;
  }
  if (end) { next.x1 = q[0]; next.y1 = q[1]; }
  else { next.x0 = q[0]; next.y0 = q[1]; }
  if (s.type === 'line') {
    const before = direction(s), after = direction(next);
    if (!before || !after || before[0] * after[0] + before[1] * after[1] <= 0) return null;
  }
  return next;
}

function reassess(s, f) {
  const start = f.pts[s.i], end = f.pts[s.j];
  if (distance([s.x0, s.y0], start) > f.p.tol || distance([s.x1, s.y1], end) > f.p.tol) return null;
  let dist;
  if (s.type === 'line') {
    const dx = s.x1 - s.x0, dy = s.y1 - s.y0, length2 = dx * dx + dy * dy;
    if (!length2) return null;
    dist = (k) => {
      const x = f.X[k] + f.ox, y = f.Y[k] + f.oy;
      const t = Math.max(0, Math.min(1, ((x - s.x0) * dx + (y - s.y0) * dy) / length2));
      return Math.hypot(x - s.x0 - t * dx, y - s.y0 - t * dy);
    };
  } else {
    const sign = Math.sign(s.sweep), sweep = Math.abs(s.sweep);
    dist = (k) => {
      const x = f.X[k] + f.ox, y = f.Y[k] + f.oy;
      const angle = Math.atan2(y - s.cy, x - s.cx);
      const along = ((sign * (angle - s.a0) % TAU) + TAU) % TAU;
      if (along <= sweep + 1e-10 || along >= TAU - 1e-10) {
        return Math.abs(Math.hypot(x - s.cx, y - s.cy) - s.r);
      }
      return Math.min(Math.hypot(x - s.x0, y - s.y0), Math.hypot(x - s.x1, y - s.y1));
    };
  }
  const assessment = f.assess(s.i, s.j, dist);
  return assessment.ok ? { ...s, ...assessment } : null;
}

function moveArcStart(b, q, center, f, limit) {
  if (distance(center, [b.cx, b.cy]) > limit) return null;
  const end = point(b, true);
  const endAngle = Math.atan2(end[1] - center[1], end[0] - center[0]);
  const startAngle = Math.atan2(q[1] - center[1], q[0] - center[0]);
  const sweep = b.sweep + wrap(endAngle - (b.a0 + b.sweep)) - wrap(startAngle - b.a0);
  if (Math.sign(sweep) !== Math.sign(b.sweep) || Math.abs(sweep) > TAU * 1.02 ||
      Math.abs(sweep) < f.minSweep) return null;
  return { ...b, cx: center[0], cy: center[1], a0: startAngle, sweep,
    x0: q[0], y0: q[1], x1: center[0] + b.r * Math.cos(endAngle), y1: center[1] + b.r * Math.sin(endAngle) };
}

// Keep the first primitive fixed and adjust only the not-yet-joined second one.
function tangentJoin(a, b, f, limit) {
  let q, candidate;
  if (a.type === 'line' && b.type === 'arc') {
    const t = direction(a);
    if (!t) return null;
    const n = [-t[1], t[0]], start = point(b, false);
    const d = (start[0] - a.x0) * t[0] + (start[1] - a.y0) * t[1];
    q = [a.x0 + d * t[0], a.y0 + d * t[1]];
    const side = Math.sign((b.cx - q[0]) * n[0] + (b.cy - q[1]) * n[1]) || 1;
    candidate = moveArcStart(b, q, [q[0] + side * b.r * n[0], q[1] + side * b.r * n[1]], f, limit);
  } else if (a.type === 'arc' && b.type === 'line') {
    q = point(a, true);
    const radial = [(q[0] - a.cx) / a.r, (q[1] - a.cy) / a.r];
    const t = [-radial[1], radial[0]], end = point(b, true);
    const d = (end[0] - q[0]) * t[0] + (end[1] - q[1]) * t[1];
    candidate = { ...b, x0: q[0], y0: q[1], x1: q[0] + d * t[0], y1: q[1] + d * t[1] };
    if (distance(end, point(candidate, true)) > limit) return null;
    const oldDirection = direction(b), newDirection = direction(candidate);
    if (!oldDirection || !newDirection || oldDirection[0] * newDirection[0] + oldDirection[1] * newDirection[1] <= 0) return null;
  } else if (a.type === 'arc' && b.type === 'arc') {
    q = point(a, true);
    const sign = Math.sign(a.sweep) * Math.sign(b.sweep);
    const radial = [(q[0] - a.cx) / a.r, (q[1] - a.cy) / a.r];
    candidate = moveArcStart(b, q, [q[0] - sign * b.r * radial[0], q[1] - sign * b.r * radial[1]], f, limit);
  } else return null;
  if (!candidate) return null;
  const ta = a.type === 'line' ? direction(a) : [
    -Math.sign(a.sweep) * (q[1] - a.cy) / a.r,
    Math.sign(a.sweep) * (q[0] - a.cx) / a.r,
  ];
  const tb = candidate.type === 'line' ? direction(candidate) : [
    -Math.sign(candidate.sweep) * (q[1] - candidate.cy) / candidate.r,
    Math.sign(candidate.sweep) * (q[0] - candidate.cx) / candidate.r,
  ];
  if (!ta || !tb || ta[0] * tb[0] + ta[1] * tb[1] < 0.999999) return null;
  if (distance(q, point(a, true)) > limit || distance(q, point(b, false)) > limit) return null;
  const first = withEndpoint(a, q, true, f.p), second = reassess(candidate, f);
  const checked = first && reassess(first, f);
  return checked && second ? [checked, second] : null;
}

function intersections(a, b) {
  if (a.type === 'line' && b.type === 'line') {
    const u = direction(a), v = direction(b);
    if (!u || !v) return [];
    const d = cross(u, v), delta = [b.x0 - a.x0, b.y0 - a.y0];
    if (Math.abs(d) < 1e-12) {
      return Math.abs(cross(u, delta)) < 1e-12 * Math.max(1, distance(point(a, true), point(b, false))) ? [point(a, true)] : [];
    }
    const t = cross(delta, v) / d;
    return [[a.x0 + t * u[0], a.y0 + t * u[1]]];
  }
  if (a.type === 'arc' && b.type === 'arc') {
    const dx = b.cx - a.cx, dy = b.cy - a.cy, d = Math.hypot(dx, dy);
    if (!d || d > a.r + b.r || d < Math.abs(a.r - b.r)) return [];
    const along = (a.r * a.r - b.r * b.r + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, a.r * a.r - along * along)), ux = dx / d, uy = dy / d;
    const x = a.cx + along * ux, y = a.cy + along * uy;
    return [[x - h * uy, y + h * ux], [x + h * uy, y - h * ux]];
  }
  const line = a.type === 'line' ? a : b, arc = a.type === 'arc' ? a : b;
  const u = direction(line);
  if (!u) return [];
  const dx = line.x0 - arc.cx, dy = line.y0 - arc.cy, t = -(dx * u[0] + dy * u[1]);
  const x = line.x0 + t * u[0], y = line.y0 + t * u[1];
  const h2 = arc.r * arc.r - ((x - arc.cx) ** 2 + (y - arc.cy) ** 2);
  if (h2 < 0) return [];
  const h = Math.sqrt(h2);
  return [[x + h * u[0], y + h * u[1]], [x - h * u[0], y - h * u[1]]];
}

function join(a, b, f, allowTangent = true) {
  const limit = Math.max(3 * f.p.tol, Number.EPSILON * 32 * Math.max(1, Math.abs(a.x1), Math.abs(a.y1)));
  const tangent = allowTangent && tangentJoin(a, b, f, limit);
  if (tangent) return tangent;
  if (a.x1 === b.x0 && a.y1 === b.y0) return [a, b];
  if (a.type === 'arc' || b.type === 'arc') {
    const endA = point(a, true), startB = point(b, false);
    if (distance(endA, startB) <= 2 * f.p.tol) {
      const q = [(endA[0] + startB[0]) / 2, (endA[1] + startB[1]) / 2];
      const first = withEndpoint(a, q, true, f.p), second = withEndpoint(b, q, false, f.p);
      const checkedA = first && reassess(first, f), checkedB = second && reassess(second, f);
      if (checkedA && checkedB) return [checkedA, checkedB];
    }
  }
  const candidates = intersections(a, b)
    .filter((q) => distance(q, point(a, true)) <= limit && distance(q, point(b, false)) <= limit)
    .sort((q, r) => distance(q, point(a, true)) + distance(q, point(b, false)) - distance(r, point(a, true)) - distance(r, point(b, false)));
  for (const q of candidates) {
    const first = withEndpoint(a, q, true, f.p), second = withEndpoint(b, q, false, f.p);
    const checkedA = first && reassess(first, f), checkedB = second && reassess(second, f);
    if (checkedA && checkedB) return [checkedA, checkedB];
  }
  return null;
}

function connector(a, b) {
  return {
    type: 'line', connector: true, i: a.j, j: b.i, cnt: 0,
    x0: a.x1, y0: a.y1, x1: b.x0, y1: b.y0, ok: true, err: 0, rms: 0, ss: 0,
  };
}

export function connectSegments(segments, fitter, closed = false) {
  const out = segments.slice();
  for (let i = 0; i + 1 < out.length;) {
    const pair = join(out[i], out[i + 1], fitter);
    if (pair) { [out[i], out[i + 1]] = pair; i++; continue; }
    out.splice(i + 1, 0, connector(out[i], out[i + 1]));
    i += 2;
  }
  if (closed && out.length) {
    const last = out[out.length - 1], first = out[0];
    if (last.x1 !== first.x0 || last.y1 !== first.y0) {
      const pair = out.length > 1 && join(last, first, fitter, false);
      if (pair) { out[out.length - 1] = pair[0]; out[0] = pair[1]; }
      else out.push(connector(last, first));
    }
  }
  return out;
}
