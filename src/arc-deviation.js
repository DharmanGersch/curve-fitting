import { segmentClosestPoint } from './view.js';

const TAU = 2 * Math.PI;
const wrap = (angle) => Math.atan2(Math.sin(angle), Math.cos(angle));
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];

function onSweep(angle, start, sweep) {
  const travelled = ((Math.sign(sweep) * (angle - start) % TAU) + TAU) % TAU;
  return travelled <= Math.abs(sweep) + 1e-12 || travelled >= TAU - 1e-12;
}

// Bound both directions between each input edge and its corresponding arc interval.
export function arcPolylineDeviation(arc, points, i, j, tolerance) {
  const sign = Math.sign(arc.sweep), extent = Math.abs(arc.sweep);
  let progress = 0, previousAngle = Math.atan2(points[i][1] - arc.cy, points[i][0] - arc.cx);
  let rawProgress = sign * wrap(previousAngle - arc.a0);
  let best = { distance: 0, input: points[i], fit: [arc.x0, arc.y0] };
  const update = (input, fit) => {
    const distance = Math.hypot(input[0] - fit[0], input[1] - fit[1]);
    if (distance > best.distance) best = { distance, input, fit };
  };

  for (let k = i; k < j; k++) {
    const p = points[k], q = points[k + 1];
    const angle = Math.atan2(q[1] - arc.cy, q[0] - arc.cx);
    rawProgress += sign * wrap(angle - previousAngle);
    const next = k === j - 1 ? extent : Math.max(0, Math.min(extent, rawProgress));

    const start = arc.a0 + sign * progress, sweep = sign * (next - progress);
    const a = [arc.cx + arc.r * Math.cos(start), arc.cy + arc.r * Math.sin(start)];
    const b = [arc.cx + arc.r * Math.cos(start + sweep), arc.cy + arc.r * Math.sin(start + sweep)];
    const part = { type: 'arc', cx: arc.cx, cy: arc.cy, r: arc.r, a0: start, sweep,
      x0: a[0], y0: a[1], x1: b[0], y1: b[1] };
    const line = { type: 'line', x0: p[0], y0: p[1], x1: q[0], y1: q[1] };
    const v = [q[0] - p[0], q[1] - p[1]], relative = [p[0] - arc.cx, p[1] - arc.cy];
    const length2 = v[0] * v[0] + v[1] * v[1], candidates = [0, 1];
    if (length2) candidates.push(-(relative[0] * v[0] + relative[1] * v[1]) / length2);
    for (const boundary of [start, start + sweep]) {
      const direction = [Math.cos(boundary), Math.sin(boundary)], denominator = cross(v, direction);
      if (denominator) candidates.push(-cross(relative, direction) / denominator);
    }
    const ab = [b[0] - a[0], b[1] - a[1]];
    const denominator = 2 * (v[0] * ab[0] + v[1] * ab[1]);
    if (denominator) {
      candidates.push(((b[0] - p[0]) ** 2 + (b[1] - p[1]) ** 2 -
        (a[0] - p[0]) ** 2 - (a[1] - p[1]) ** 2) / denominator);
    }
    for (const t of candidates) {
      if (t < 0 || t > 1 || !Number.isFinite(t)) continue;
      const input = [p[0] + t * v[0], p[1] + t * v[1]];
      update(input, sweep ? segmentClosestPoint(part, input) : a);
    }

    const lineAngle = Math.atan2(v[1], v[0]);
    const angles = [start, start + sweep, lineAngle + Math.PI / 2, lineAngle - Math.PI / 2];
    for (const endpoint of [p, q]) {
      const direction = Math.atan2(endpoint[1] - arc.cy, endpoint[0] - arc.cx);
      angles.push(direction, direction + Math.PI);
    }
    for (const theta of angles) {
      if (sweep && !onSweep(theta, start, sweep)) continue;
      if (!sweep && theta !== start) continue;
      const fit = [arc.cx + arc.r * Math.cos(theta), arc.cy + arc.r * Math.sin(theta)];
      update(segmentClosestPoint(line, fit), fit);
    }
    if (best.distance > tolerance) return { ...best, ok: false };
    progress = next;
    previousAngle = angle;
  }
  return { ...best, ok: true };
}
