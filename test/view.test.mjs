import test from 'node:test';
import assert from 'node:assert/strict';
import { fitView, toScreen, toWorld, zoomView, panView, segmentLength, segmentDistance, pickSegment, objectsInWindow, pickPolyline } from '../src/view.js';

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const line = { type: 'line', x0: 0, y0: 0, x1: 3, y1: 4 };
const arc = { type: 'arc', cx: 0, cy: 0, r: 2, a0: 0, sweep: Math.PI / 2, x0: 2, y0: 0, x1: 0, y1: 2 };

test('zoom preserves the world point beneath the cursor and respects limits', () => {
  const view = fitView([{ pts: [[1000, 2000], [1010, 2020]] }], 800, 600);
  const anchor = [620, 120], before = toWorld(view, anchor, 800, 600);
  const zoomed = zoomView(view, 3, anchor, 800, 600, view.scale);
  const after = toWorld(zoomed, anchor, 800, 600);
  before.forEach((v, i) => close(v, after[i]));
  assert.equal(zoomView(view, 1e20, anchor, 800, 600, view.scale).scale, view.scale * 1000);
  assert.equal(zoomView(view, 1e-20, anchor, 800, 600, view.scale).scale, view.scale / 20);
});

test('pan moves geometry by the requested screen displacement', () => {
  const view = { cx: 4, cy: 8, scale: 20 }, p = [9, 12];
  const before = toScreen(view, p, 800, 600), after = toScreen(panView(view, 50, -30), p, 800, 600);
  close(after[0] - before[0], 50); close(after[1] - before[1], -30);
});

test('fit view includes data with padding and handles zero extent', () => {
  const view = fitView([{ pts: [[0, 0], [20, 1]] }], 800, 300);
  close(view.scale, 38);
  for (const p of [[0, 0], [20, 1]]) {
    const [x, y] = toScreen(view, p, 800, 300);
    assert.ok(x >= 20 && x <= 780 && y >= 20 && y <= 280);
  }
  assert.ok(Number.isFinite(fitView([{ pts: [[1, 1], [1, 1]] }], 800, 300).scale));
});

test('measurements use true arc length and input coordinates', () => {
  close(segmentLength(line), 5); close(segmentLength(arc), Math.PI);
  close(segmentLength({ ...arc, sweep: -Math.PI }), 2 * Math.PI);
});

test('picking uses finite lines and arc sweeps, including clockwise and full circles', () => {
  assert.equal(pickSegment([line], [1.5, 2.01], 0.1), line);
  assert.equal(pickSegment([line], [6, 8], 0.1), null);
  close(segmentDistance(arc, [Math.SQRT2, Math.SQRT2]), 0);
  assert.ok(segmentDistance(arc, [-2, 0]) > 2);
  const clockwise = { ...arc, a0: 0, sweep: -Math.PI / 2, x1: 0, y1: -2 };
  close(segmentDistance(clockwise, [Math.SQRT2, -Math.SQRT2]), 0);
  assert.ok(segmentDistance(clockwise, [0, 2]) > 2);
  close(segmentDistance({ ...arc, sweep: 2 * Math.PI }, [-2, 0]), 0);
  close(segmentDistance({ ...line, x1: 0, y1: 0 }, [3, 4]), 5);
});

test('window selection distinguishes containment from crossing edges', () => {
  const objects = [
    { pts: [[1, 1], [2, 2]] },
    { pts: [[-5, 1.5], [5, 1.5]] },
    { pts: [[5, 5], [6, 6]] },
    { pts: [[-2, -2], [4, -2], [4, 4], [-2, 4]], closed: true },
  ];
  assert.deepEqual(objectsInWindow(objects, [0, 0], [3, 3], false), [0]);
  assert.deepEqual(objectsInWindow(objects, [0, 0], [3, 3], true), [0, 1]);
  assert.deepEqual(objectsInWindow(objects, [-3, -1], [-1, 1], true), [3]);
});

test('click selection picks nearby edges and the smallest containing closed object', () => {
  const objects = [
    { pts: [[0, 0], [10, 0], [10, 10], [0, 10]], closed: true },
    { pts: [[2, 2], [4, 2], [4, 4], [2, 4]], closed: true },
    { pts: [[12, 0], [12, 10]] },
  ];
  assert.equal(pickPolyline(objects, [3, 3], 0.1), 1);
  assert.equal(pickPolyline(objects, [12.05, 5], 0.1), 2);
  assert.equal(pickPolyline(objects, [20, 20], 0.1), -1);
});
