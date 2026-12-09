export function fitView(polylines, width, height) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pl of polylines) for (const [x, y] of pl.pts) {
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2,
    scale: Math.min(Math.max(1, width - 40) / Math.max(maxX - minX, 1e-12),
      Math.max(1, height - 40) / Math.max(maxY - minY, 1e-12)) };
}

export function toScreen(view, p, width, height) {
  return [width / 2 + (p[0] - view.cx) * view.scale, height / 2 - (p[1] - view.cy) * view.scale];
}

export function toWorld(view, p, width, height) {
  return [view.cx + (p[0] - width / 2) / view.scale, view.cy - (p[1] - height / 2) / view.scale];
}

export function zoomView(view, factor, anchor, width, height, baseScale) {
  const before = toWorld(view, anchor, width, height);
  const scale = Math.min(baseScale * 1000, Math.max(baseScale / 20, view.scale * factor));
  return { scale, cx: before[0] - (anchor[0] - width / 2) / scale,
    cy: before[1] + (anchor[1] - height / 2) / scale };
}

export function panView(view, dx, dy) {
  return { ...view, cx: view.cx - dx / view.scale, cy: view.cy + dy / view.scale };
}

export function segmentLength(s) {
  return s.type === 'arc' ? Math.abs(s.sweep) * s.r : Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
}

export function segmentClosestPoint(s, p) {
  if (s.type === 'line') {
    const dx = s.x1 - s.x0, dy = s.y1 - s.y0, sq = dx * dx + dy * dy;
    const t = sq ? Math.max(0, Math.min(1, ((p[0] - s.x0) * dx + (p[1] - s.y0) * dy) / sq)) : 0;
    return [s.x0 + t * dx, s.y0 + t * dy];
  }
  const tau = 2 * Math.PI, angle = Math.atan2(p[1] - s.cy, p[0] - s.cx);
  const travelled = ((Math.sign(s.sweep) * (angle - s.a0)) % tau + tau) % tau;
  if (travelled <= Math.abs(s.sweep) || Math.abs(s.sweep) >= tau - 1e-12) {
    const radial = Math.hypot(p[0] - s.cx, p[1] - s.cy);
    const a = radial ? angle : s.a0;
    return [s.cx + s.r * Math.cos(a), s.cy + s.r * Math.sin(a)];
  }
  return Math.hypot(p[0] - s.x0, p[1] - s.y0) < Math.hypot(p[0] - s.x1, p[1] - s.y1)
    ? [s.x0, s.y0] : [s.x1, s.y1];
}

export function segmentDistance(s, p) {
  const q = segmentClosestPoint(s, p);
  return Math.hypot(p[0] - q[0], p[1] - q[1]);
}

export function pickSegment(segments, p, tolerance) {
  let selected = null, best = tolerance;
  for (const s of segments) {
    const distance = segmentDistance(s, p);
    if (distance <= best) { best = distance; selected = s; }
  }
  return selected;
}

function pointInBox(p, box) {
  return p[0] >= box.minX && p[0] <= box.maxX && p[1] >= box.minY && p[1] <= box.maxY;
}

function edgeIntersectsBox(a, b, box) {
  let low = 0, high = 1;
  for (const [origin, delta, min, max] of [
    [a[0], b[0] - a[0], box.minX, box.maxX],
    [a[1], b[1] - a[1], box.minY, box.maxY],
  ]) {
    if (!delta) { if (origin < min || origin > max) return false; continue; }
    let first = (min - origin) / delta, last = (max - origin) / delta;
    if (first > last) [first, last] = [last, first];
    low = Math.max(low, first); high = Math.min(high, last);
    if (low > high) return false;
  }
  return true;
}

export function objectsInWindow(polylines, first, last, crossing) {
  const box = { minX: Math.min(first[0], last[0]), maxX: Math.max(first[0], last[0]),
    minY: Math.min(first[1], last[1]), maxY: Math.max(first[1], last[1]) };
  const indices = [];
  polylines.forEach(({ pts, closed }, index) => {
    if (!pts.length) return;
    if (!crossing) {
      if (pts.every((p) => pointInBox(p, box))) indices.push(index);
      return;
    }
    if (pts.some((p) => pointInBox(p, box)) ||
        pts.some((p, k) => k && edgeIntersectsBox(pts[k - 1], p, box)) ||
        (closed && edgeIntersectsBox(pts[pts.length - 1], pts[0], box))) indices.push(index);
  });
  return indices;
}

export function pickPolyline(polylines, p, tolerance) {
  let best = -1, distance = tolerance, inside = -1, insideArea = Infinity;
  polylines.forEach(({ pts, closed }, index) => {
    if (!pts.length) return;
    let contains = false, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const count = closed ? pts.length : pts.length - 1;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k];
      minX = Math.min(minX, a[0]); minY = Math.min(minY, a[1]);
      maxX = Math.max(maxX, a[0]); maxY = Math.max(maxY, a[1]);
      if (k >= count) continue;
      const b = pts[(k + 1) % pts.length];
      const d = segmentDistance({ type: 'line', x0: a[0], y0: a[1], x1: b[0], y1: b[1] }, p);
      if (d <= distance) { distance = d; best = index; }
      if (closed && ((a[1] > p[1]) !== (b[1] > p[1])) &&
          p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) contains = !contains;
    }
    const area = (maxX - minX) * (maxY - minY);
    if (contains && area < insideArea) { inside = index; insideArea = area; }
  });
  return best >= 0 ? best : inside;
}
