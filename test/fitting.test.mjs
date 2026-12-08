import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSynthetic } from '../src/synthetic.js';
import { defaultParams, fitDataset, fitPolyline } from '../src/fitting.js';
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

test('autotune does not worsen the score', async () => {
  const small = [data[1], data[2]];
  const res = await autotune('greedy', small, params, { iterations: 20 });
  assert.ok(res.score <= res.initial);
});
