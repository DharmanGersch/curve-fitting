import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSynthetic } from '../src/synthetic.js';
import { defaultParams, fitDataset, fitPolyline, Fitter, segmentPoints } from '../src/fitting.js';
import { connectSegments } from '../src/continuity.js';
import { buildShapefile, parseShp, zipShapefile, FIT_FIELDS } from '../src/shapefile.js';
import { readZip } from '../src/zip.js';
import { autotune } from '../src/tune.js';

const data = generateSynthetic();
const params = defaultParams(1);

test('all algorithms keep points within tolerance and beat raw point count', () => {
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const { stats } = fitDataset(algo, data, params);
    assert.ok(stats.maxErr <= params.tol, `${algo} maxErr ${stats.maxErr}`);
    assert.ok(stats.segs < stats.pts / 10, `${algo} segs ${stats.segs}`);
    assert.ok(stats.arcs > 0);
  }
});

test('DP is never worse than greedy in segment count', () => {
  const g = fitDataset('greedy', data, params).stats.segs;
  const d = fitDataset('dp', data, params).stats.segs;
  assert.ok(d <= g, `dp ${d} greedy ${g}`);
});

test('recovers a clean circle as a single arc', () => {
  const pts = Array.from({ length: 100 }, (_, k) => [5 + 3 * Math.cos(k / 20), 2 + 3 * Math.sin(k / 20)]);
  const r = fitPolyline('dp', pts, { ...params, tol: 1e-4, outliers: 0 });
  assert.equal(r.segs.length, 1);
  assert.equal(r.segs[0].type, 'arc');
  assert.ok(Math.abs(r.segs[0].r - 3) < 1e-6);
});

test('recording produces animation steps', () => {
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const r = fitPolyline(algo, data[0].pts, params, true);
    assert.ok(r.steps.length > 5);
    assert.equal(r.steps.at(-1).segs.length, r.segs.length);
  }
});

test('shapefile + zip round trip', async () => {
  const recs = data.map((d) => ({ parts: [d.pts], attrs: { PLINE: 1 } }));
  const zip = zipShapefile(recs, FIT_FIELDS, null, 'x');
  const files = await readZip(zip.buffer);
  assert.deepEqual(files.map((f) => f.name), ['x.shp', 'x.shx', 'x.dbf']);
  const back = parseShp(files[0].data.buffer.slice(files[0].data.byteOffset, files[0].data.byteOffset + files[0].data.byteLength));
  assert.equal(back.polylines.length, 3);
  assert.deepEqual(back.polylines[1].pts[3], data[1].pts[3]);
});

test('shapefile preserves multipart records and rejects truncated geometry', () => {
  const records = [{ parts: [[[0, 0], [1, 2]], [[3, 4], [5, 6], [7, 8]]], attrs: {} }];
  const { shp, shx } = buildShapefile(records);
  const view = new DataView(shp.buffer);
  assert.equal(view.getInt32(0), 9994);
  assert.equal(view.getInt32(24) * 2, shp.length);
  assert.equal(new DataView(shx.buffer).getInt32(100), 50);
  assert.deepEqual(parseShp(shp.buffer).polylines.map((p) => p.pts), records[0].parts);
  assert.throws(() => parseShp(shp.buffer.slice(0, -1)), /Truncated/);
});

test('zip reader rejects unsupported compression instead of silently omitting files', async () => {
  const zip = zipShapefile([{ parts: [[[0, 0], [1, 1]]], attrs: {} }], FIT_FIELDS);
  const view = new DataView(zip.buffer);
  const end = zip.length - 22;
  const directory = view.getUint32(end + 16, true);
  view.setUint16(directory + 10, 99, true);
  await assert.rejects(readZip(zip.buffer), /Unsupported zip compression method 99/);
});

test('zip reader rejects corrupted entry contents', async () => {
  const zip = zipShapefile([{ parts: [[[0, 0], [1, 1]]], attrs: {} }], FIT_FIELDS);
  const view = new DataView(zip.buffer);
  const start = 30 + view.getUint16(26, true) + view.getUint16(28, true);
  zip[start] ^= 1;
  await assert.rejects(readZip(zip.buffer), /Corrupt zip entry/);
});

test('autotune does not worsen the score', async () => {
  const small = [data[1], data[2]];
  const res = await autotune('greedy', small, params, { iterations: 20 });
  assert.ok(res.score <= res.initial);
});

test('cancelled tuning does not report completion', async () => {
  let progress;
  await autotune('greedy', [data[1]], params, { iterations: 20, shouldStop: () => true, onProgress: (p) => { progress = p; } });
  assert.equal(progress, 0);
});

test('all fitted segments and closed seams join without changing the tolerance rule', () => {
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const result = fitDataset(algo, data, params);
    result.per.forEach((fit, index) => {
      const segs = fit.segs, pts = data[index].pts;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (i) assert.deepEqual([s.x0, s.y0], [segs[i - 1].x1, segs[i - 1].y1]);
        const rendered = segmentPoints(s, params.tol / 4);
        assert.deepEqual(rendered[0], [s.x0, s.y0]);
        assert.deepEqual(rendered.at(-1), [s.x1, s.y1]);
        if (s.connector) { assert.equal(s.cnt, 0); continue; }
        let outside = 0, max = 0;
        const dx = s.x1 - s.x0, dy = s.y1 - s.y0, length = Math.hypot(dx, dy);
        for (let k = s.i; k <= s.j; k++) {
          const [x, y] = pts[k];
          const t = s.type === 'arc' ? 0 : Math.max(0, Math.min(1, ((x - s.x0) * dx + (y - s.y0) * dy) / (length * length)));
          let d;
          if (s.type === 'arc') {
            const sign = Math.sign(s.sweep), angle = Math.atan2(y - s.cy, x - s.cx);
            const along = ((sign * (angle - s.a0) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
            d = along <= Math.abs(s.sweep) + 1e-10 || along >= 2 * Math.PI - 1e-10
              ? Math.abs(Math.hypot(x - s.cx, y - s.cy) - s.r)
              : Math.min(Math.hypot(x - s.x0, y - s.y0), Math.hypot(x - s.x1, y - s.y1));
          } else d = Math.hypot(x - s.x0 - t * dx, y - s.y0 - t * dy);
          if (d > params.tol + 1e-10) outside++;
          else max = Math.max(max, d);
        }
        assert.ok(outside <= Math.ceil(params.outliers * Math.max(s.cnt - 2, 0)));
        assert.ok(Math.abs(max - s.err) < 1e-9);
      }
      if (data[index].closed) assert.deepEqual([segs.at(-1).x1, segs.at(-1).y1], [segs[0].x0, segs[0].y0]);
    });
  }
});

test('nearby line and arc join tangentially when tolerance permits', () => {
  const pts = [[0, 0], [1, 0], [1.01 + Math.SQRT1_2, 1 - Math.SQRT1_2], [2.01, 1]];
  const p = { ...params, tol: 0.05, outliers: 0 };
  const f = new Fitter(pts, p);
  const line = { type: 'line', i: 0, j: 1, cnt: 2, x0: 0, y0: 0, x1: 1, y1: 0, ok: true, err: 0, rms: 0, ss: 0 };
  const arc = { type: 'arc', i: 1, j: 3, cnt: 3, cx: 1.01, cy: 1, r: 1, a0: -Math.PI / 2, sweep: Math.PI / 2,
    x0: 1.01, y0: 0, x1: 2.01, y1: 1, ok: true, err: 0, rms: 0, ss: 0 };
  const [a, b] = connectSegments([line, arc], f);
  assert.equal(b.type, 'arc');
  assert.deepEqual([a.x1, a.y1], [b.x0, b.y0]);
  assert.ok(Math.abs((a.x1 - a.x0) * (b.x0 - b.cx) + (a.y1 - a.y0) * (b.y0 - b.cy)) < 1e-10);
  assert.ok(b.err <= p.tol);
});

test('nearby arcs join tangentially when tolerance permits', () => {
  const pts = [[1, 0], [Math.SQRT1_2, Math.SQRT1_2], [0, 1],
    [-Math.SQRT1_2, 2.01 - Math.SQRT1_2], [-1, 2.01]];
  const p = { ...params, tol: 0.05, outliers: 0 };
  const f = new Fitter(pts, p);
  const a = { type: 'arc', i: 0, j: 2, cnt: 3, cx: 0, cy: 0, r: 1, a0: 0, sweep: Math.PI / 2,
    x0: 1, y0: 0, x1: 0, y1: 1, ok: true, err: 0, rms: 0, ss: 0 };
  const b = { type: 'arc', i: 2, j: 4, cnt: 3, cx: 0, cy: 2.01, r: 1, a0: -Math.PI / 2, sweep: -Math.PI / 2,
    x0: 0, y0: 1.01, x1: -1, y1: 2.01, ok: true, err: 0, rms: 0, ss: 0 };
  const joined = connectSegments([a, b], f);
  assert.equal(joined.length, 2);
  assert.deepEqual([joined[0].x1, joined[0].y1], [joined[1].x0, joined[1].y0]);
  const u = [joined[0].x1 - joined[0].cx, joined[0].y1 - joined[0].cy];
  const v = [joined[1].x0 - joined[1].cx, joined[1].y0 - joined[1].cy];
  assert.ok(Math.abs(u[0] * v[1] - u[1] * v[0]) < 1e-10);
  assert.ok(joined[1].err <= p.tol);
});

test('intersecting lines join at a corner without adding a connector', () => {
  const pts = [[0, 0], [1, 0], [1, 1]], f = new Fitter(pts, params);
  const a = { type: 'line', i: 0, j: 1, cnt: 2, x0: 0, y0: 0, x1: 0.99, y1: 0, ok: true, err: 0, rms: 0, ss: 0 };
  const b = { type: 'line', i: 1, j: 2, cnt: 2, x0: 1, y0: 0.01, x1: 1, y1: 1, ok: true, err: 0, rms: 0, ss: 0 };
  const joined = connectSegments([a, b], f);
  assert.equal(joined.length, 2);
  assert.deepEqual([joined[0].x1, joined[0].y1], [1, 0]);
  assert.deepEqual([joined[1].x0, joined[1].y0], [1, 0]);
});

test('parallel disjoint fits use an explicit connector without changing the fits', () => {
  const pts = [[0, 0], [1, 0], [2, 0.1]];
  const p = { ...params, tol: 0.2 };
  const f = new Fitter(pts, p);
  const a = { type: 'line', i: 0, j: 1, cnt: 2, x0: 0, y0: 0, x1: 1, y1: 0, ok: true, err: 0, rms: 0, ss: 0 };
  const b = { type: 'line', i: 1, j: 2, cnt: 2, x0: 1, y0: 0.1, x1: 2, y1: 0.1, ok: true, err: 0.1, rms: 0, ss: 0 };
  const joined = connectSegments([a, b], f);
  assert.equal(joined.length, 3);
  assert.equal(joined[1].connector, true);
  assert.deepEqual([joined[1].x0, joined[1].y0], [a.x1, a.y1]);
  assert.deepEqual([joined[1].x1, joined[1].y1], [b.x0, b.y0]);
});

test('architectural right-angle walls retain their corners instead of becoming arcs', () => {
  const pts = [];
  for (let x = 0; x <= 10; x += 0.2) pts.push([x, 0.001 * Math.sin(x * 13)]);
  for (let y = 0.2; y <= 8; y += 0.2) pts.push([10 + 0.001 * Math.sin(y * 11), y]);
  for (let x = 9.8; x >= 0; x -= 0.2) pts.push([x, 8 + 0.001 * Math.sin(x * 9)]);
  for (let y = 7.8; y > 0; y -= 0.2) pts.push([0.001 * Math.sin(y * 7), y]);
  pts.push(pts[0]);
  const polygon = { name: 'orthogonal room', pts, closed: true };
  const p = { ...params, tol: 0.01, outliers: 0, minArcPts: 6 };
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const fit = fitPolyline(algo, pts, p, false, true), fitter = new Fitter(pts, p, true);
    assert.ok(fitter.corners.length >= 4, `${algo} detected corners: ${fitter.corners}`);
    assert.ok(fit.segs.every((s) => s.type === 'line'), `${algo} must not round square corners`);
    assert.ok(!fit.segs.some((s) => fitter.hasCorner(s.i, s.j)), `${algo} segment crosses a corner`);
    assert.ok(!fit.segs.some((s) => s.connector), `${algo} should join the true vertices directly`);
    for (const s of fit.segs) {
      assert.deepEqual([s.x0, s.y0], pts[s.i]);
      assert.deepEqual([s.x1, s.y1], pts[s.j]);
      assert.ok(s.err <= p.tol);
    }
    assert.deepEqual([fit.segs.at(-1).x1, fit.segs.at(-1).y1], [fit.segs[0].x0, fit.segs[0].y0]);
  }
});

test('line fitting preserves source endpoints and simplifies only within deviation tolerance', () => {
  const pts = [[2, 5], [2.5, 5.0008], [3, 5]];
  const p = { ...params, tol: 0.001, outliers: 0, allowArcs: false };
  const result = fitPolyline('dp', pts, p);
  assert.equal(result.segs.length, 1);
  assert.deepEqual([result.segs[0].x0, result.segs[0].y0], pts[0]);
  assert.deepEqual([result.segs[0].x1, result.segs[0].y1], pts.at(-1));
  assert.ok(result.segs[0].err <= p.tol);
  assert.equal(p.tol, 0.001);
});
