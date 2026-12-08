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
