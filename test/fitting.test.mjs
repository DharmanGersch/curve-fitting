import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSynthetic } from '../src/synthetic.js';
import { defaultParams, fitDataset, fitPolyline, fittedJsonObjects, Fitter, finalizeSegments, inputSegmentCount, segmentPoints } from '../src/fitting.js';
import { connectSegments } from '../src/continuity.js';
import { arcPolylineDeviation } from '../src/arc-deviation.js';
import { segmentDistance } from '../src/view.js';
import { buildShapefile, dbfProperties, fittedShapeRecords, parseDbf, parseShp, zipInputSubset, zipShapefile, FIT_FIELDS } from '../src/shapefile.js';
import { makeZip, readZip } from '../src/zip.js';
import { autotune } from '../src/tune.js';

const data = generateSynthetic();
const params = defaultParams(1);

test('input segment counts include a closed seam exactly once', () => {
  const pts = [[0, 0], [1, 0], [1, 1]];
  assert.equal(inputSegmentCount({ pts, closed: false }), 2);
  assert.equal(inputSegmentCount({ pts, closed: true }), 3);
  assert.equal(inputSegmentCount({ pts: [...pts, pts[0]], closed: true }), 3);
  assert.equal(inputSegmentCount({ pts: [], closed: false }), 0);
});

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
  const r = fitPolyline('dp', pts, { ...params, tol: 0.001, outliers: 0 });
  assert.equal(r.segs.length, 1);
  assert.equal(r.segs[0].type, 'arc');
  assert.ok(Math.abs(r.segs[0].r - 3) < 1e-6);
});

test('arc deviation includes the chord interior and honors the exact tolerance', () => {
  const radius = 1000, sweep = 2 * Math.acos(0.98);
  for (const [direction, offset] of [[1, 0], [-1, 0], [1, 1e9]]) {
    const start = 0.1, end = start + direction * sweep;
    const points = [start, end].map((a) => [offset + radius * Math.cos(a), offset + radius * Math.sin(a)]);
    const arc = { cx: offset, cy: offset, r: radius, a0: start, sweep: direction * sweep,
      x0: points[0][0], y0: points[0][1], x1: points[1][0], y1: points[1][1] };
    const within = arcPolylineDeviation(arc, points, 0, 1, 20.0001);
    assert.ok(within.ok);
    assert.ok(Math.abs(within.distance - 20) < 1e-6);
    assert.equal(arcPolylineDeviation(arc, points, 0, 1, 19.9999).ok, false);
  }
});

test('a sparse gap cannot be fitted by an arc beyond the deviation', () => {
  const angles = [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 1.1, 1.2];
  const points = angles.map((angle) => [1000 * Math.cos(angle), 1000 * Math.sin(angle)]);
  const p = { ...params, tol: 20, outliers: 0, minArcPts: 6, maxRadius: 3000 };
  const arc = new Fitter(points, p).fitArc(0, points.length - 1);
  assert.ok(arc && !arc.ok);
  assert.ok(!new Fitter(points, { ...p, outliers: 0.2 }).fitArc(0, points.length - 1).ok);
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const result = fitPolyline(algo, points, p);
    assert.ok(!result.segs.some((s) => s.type === 'arc' && s.i <= 10 && s.j >= 11),
      `${algo} must not span the sparse gap with an arc`);
  }
});

test('all algorithms keep fitted arcs within tolerance of the complete polyline', () => {
  const angles = Array.from({ length: 25 }, (_, k) => k * 0.06);
  angles.splice(12, 4);
  const points = angles.map((angle) => [1000 * Math.cos(angle), 1000 * Math.sin(angle)]);
  const p = { ...params, tol: 5, outliers: 0, minArcPts: 3, maxRadius: 3000 };
  let arcCount = 0;
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    for (const s of fitPolyline(algo, points, p).segs.filter((segment) => segment.type === 'arc')) {
      arcCount++;
      const edges = [];
      for (let k = s.i; k < s.j; k++) {
        const [a, b] = [points[k], points[k + 1]];
        edges.push({ type: 'line', x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
        for (let step = 0; step <= 20; step++) {
          const t = step / 20;
          assert.ok(segmentDistance(s, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]) <= p.tol + 1e-8);
        }
      }
      for (let step = 0; step <= 100; step++) {
        const angle = s.a0 + s.sweep * step / 100;
        const point = [s.cx + s.r * Math.cos(angle), s.cy + s.r * Math.sin(angle)];
        assert.ok(Math.min(...edges.map((edge) => segmentDistance(edge, point))) <= p.tol + 1e-8);
      }
    }
  }
  assert.ok(arcCount > 0);
});

test('noisy fitted arcs have endpoints on their circles and preserve closed seams', () => {
  const pts = Array.from({ length: 49 }, (_, k) => {
    const angle = 2 * Math.PI * k / 48, radius = 3 + 0.003 * Math.sin(5 * angle);
    return [100 + radius * Math.cos(angle), 200 + radius * Math.sin(angle)];
  });
  pts[pts.length - 1] = pts[0].slice();
  const p = { ...params, tol: 0.01, outliers: 0 };
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const { segs } = fitPolyline(algo, pts, p, true);
    assert.ok(segs.some((s) => s.type === 'arc'));
    assert.deepEqual([segs[0].x0, segs[0].y0], [segs.at(-1).x1, segs.at(-1).y1]);
    for (const s of segs.filter((segment) => segment.type === 'arc')) {
      for (const [x, y, angle] of [[s.x0, s.y0, s.a0], [s.x1, s.y1, s.a0 + s.sweep]]) {
        assert.ok(Math.abs(Math.hypot(x - s.cx, y - s.cy) - s.r) < 1e-10);
        assert.ok(Math.hypot(x - (s.cx + s.r * Math.cos(angle)), y - (s.cy + s.r * Math.sin(angle))) < 1e-10);
      }
    }
  }
});

test('joining nearby arcs never moves their endpoints off the fitted circles', () => {
  const bEnd = [1.01 + Math.sin(0.8), 1 - Math.cos(0.8)];
  const pts = [[0, -1], [Math.SQRT1_2, -Math.SQRT1_2], [1.005, 0],
    [1.01 + Math.sin(0.4), 1 - Math.cos(0.4)], bEnd];
  const p = { ...params, tol: 0.05, outliers: 0 };
  const a = { type: 'arc', i: 0, j: 2, cnt: 3, cx: 0, cy: 0, r: 1, a0: -Math.PI / 2, sweep: Math.PI / 2,
    x0: 0, y0: -1, x1: 1, y1: 0, ok: true, err: 0, rms: 0, ss: 0 };
  const b = { type: 'arc', i: 2, j: 4, cnt: 3, cx: 1.01, cy: 1, r: 1, a0: -Math.PI / 2, sweep: 0.8,
    x0: 1.01, y0: 0, x1: bEnd[0], y1: bEnd[1], ok: true, err: 0, rms: 0, ss: 0 };
  const joined = connectSegments([a, b], new Fitter(pts, p));
  for (const s of joined.filter((segment) => segment.type === 'arc')) {
    for (const [x, y] of [[s.x0, s.y0], [s.x1, s.y1]]) {
      assert.ok(Math.abs(Math.hypot(x - s.cx, y - s.cy) - s.r) < 1e-10);
    }
  }
});

test('dataset fitting can use isolated per-object arc settings and tolerances', () => {
  const points = Array.from({ length: 60 }, (_, k) => [3 * Math.cos(k / 10), 3 * Math.sin(k / 10)]);
  const fitting = fitDataset('dp', [{ pts: points }, { pts: points }], (_, index) => ({
    ...params, tol: index ? 0.02 : 0.005, outliers: 0, allowArcs: !index, minArcPts: 3,
  }));
  assert.ok(fitting.per[0].segs.every((segment) => segment.type === 'arc'));
  assert.ok(fitting.per[0].segs.every((segment) => segment.tol === 0.005));
  assert.ok(fitting.per[1].segs.every((segment) => segment.type === 'line'));
  assert.ok(fitting.per[1].segs.every((segment) => segment.tol === 0.02));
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

function dbfText(dbf, rowIndex, name) {
  const fieldIndex = dbf.fields.findIndex((f) => f.name.toUpperCase() === name.toUpperCase());
  assert.notEqual(fieldIndex, -1, `missing DBF field ${name}`);
  const offset = 1 + dbf.fields.slice(0, fieldIndex).reduce((n, f) => n + f.length, 0);
  return new TextDecoder().decode(dbf.records[rowIndex].subarray(offset, offset + dbf.fields[fieldIndex].length)).trim();
}

test('selected input and fitted shapefiles preserve source coordinates, DBF fields, and companion metadata', async () => {
  const base = 1e12;
  const sourceRecords = [
    { parts: [
      [[base + 0.125, base + 0.25], [base + 1.125, base + 0.251], [base + 2.125, base + 0.25]],
      [[base + 10.125, base + 0.25], [base + 11.125, base + 0.25]],
    ], attrs: { PLINE: 'src-01', tYpE: 'source-type-1', LABEL: 'First source' } },
    { parts: [[[base + 20.125, base + 0.25], [base + 21.125, base + 0.25]]],
      attrs: { PLINE: 'src-02', tYpE: 'source-type-2', LABEL: 'Second source' } },
  ];
  const fields = [
    { name: 'PLINE', type: 'C', length: 10 },
    { name: 'tYpE', type: 'C', length: 16 },
    { name: 'LABEL', type: 'C', length: 20 },
  ];
  const original = zipShapefile(sourceRecords, fields, 'LOCAL_CS["test"]', 'source');
  const originalFiles = await readZip(original.buffer);
  const originalDbf = originalFiles.find((f) => f.name === 'source.dbf');
  const dbfWithUnicode = originalDbf.data.slice(), dbfView = new DataView(dbfWithUnicode.buffer);
  const headerSize = dbfView.getUint16(8, true);
  const labelOffset = headerSize + 1 + fields[0].length + fields[1].length;
  const labelBytes = new TextEncoder().encode('München');
  dbfWithUnicode.fill(32, labelOffset, labelOffset + fields[2].length);
  dbfWithUnicode.set(labelBytes, labelOffset);
  const cpg = new TextEncoder().encode('UTF-8');
  const metadata = new TextEncoder().encode('<metadata>original</metadata>');
  const staleIndex = new Uint8Array([9, 8, 7]);
  const files = await readZip(makeZip([
    ...originalFiles.map((f) => f.name === 'source.dbf' ? { ...f, data: dbfWithUnicode } : f),
    { name: 'source.cpg', data: cpg },
    { name: 'source.shp.xml', data: metadata },
    { name: 'source.qix', data: staleIndex },
  ]).buffer);
  const shpBytes = files.find((f) => f.name === 'source.shp').data;
  const sourceShape = parseShp(shpBytes.buffer.slice(shpBytes.byteOffset, shpBytes.byteOffset + shpBytes.byteLength));
  const dbfBytes = files.find((f) => f.name === 'source.dbf').data;
  const sourceDbf = parseDbf(dbfBytes.buffer.slice(dbfBytes.byteOffset, dbfBytes.byteOffset + dbfBytes.byteLength));
  const companions = files.filter((f) => f.name.startsWith('source.') && !['source.shp', 'source.shx', 'source.dbf'].includes(f.name))
    .map((f) => ({ suffix: f.name.slice('source'.length), data: f.data }));
  assert.deepEqual(dbfProperties(sourceDbf, 0, companions).properties, [
    ['PLINE', 'src-01'], ['tYpE', 'source-type-1'], ['LABEL', 'München'],
  ]);
  assert.equal(dbfProperties(sourceDbf, 1, []).assumedEncoding, true);
  assert.throws(() => dbfProperties(sourceDbf, 0, [{ suffix: '.cpg', data: new TextEncoder().encode('bad-codepage') }]),
    /Unsupported DBF text encoding/);

  const input = zipInputSubset(sourceShape, sourceDbf, sourceShape.polylines, [1, 2], companions);
  const inputFiles = await readZip(input.archive.buffer);
  const inputShapeBytes = inputFiles.find((f) => f.name === 'input.shp').data;
  const inputShape = parseShp(inputShapeBytes.buffer.slice(inputShapeBytes.byteOffset, inputShapeBytes.byteOffset + inputShapeBytes.byteLength));
  assert.deepEqual(inputShape.records.map((r) => r.parts), [[sourceRecords[0].parts[1]], sourceRecords[1].parts]);
  assert.deepEqual(inputShape.records[0].parts[0], sourceRecords[0].parts[1]);
  assert.deepEqual(inputShape.records[1].parts[0][0], [base + 20.125, base + 0.25]);
  const inputDbfBytes = inputFiles.find((f) => f.name === 'input.dbf').data;
  const inputDbf = parseDbf(inputDbfBytes.buffer.slice(inputDbfBytes.byteOffset, inputDbfBytes.byteOffset + inputDbfBytes.byteLength));
  assert.equal(dbfText(inputDbf, 0, 'LABEL'), 'München');
  assert.equal(dbfText(inputDbf, 1, 'LABEL'), 'Second source');
  assert.deepEqual([...inputFiles.find((f) => f.name === 'input.prj').data], [...originalFiles.find((f) => f.name === 'source.prj').data]);
  assert.deepEqual([...inputFiles.find((f) => f.name === 'input.cpg').data], [...cpg]);
  assert.deepEqual([...inputFiles.find((f) => f.name === 'input.shp.xml').data], [...metadata]);
  assert.ok(!inputFiles.some((f) => f.name === 'input.qix'));
  assert.match(input.warnings.join(' '), /stale \.qix/);

  const selectedLine = sourceShape.polylines[0];
  const fit = fitPolyline('greedy', selectedLine.pts, { ...params, tol: 0.01, outliers: 0, allowArcs: false });
  const fittedRecords = fit.segs.map((s) => ({
    sourceRecordIndex: selectedLine.sourceRecordIndex,
    parts: [segmentPoints(s, 0.001)],
    attrs: { PLINE: 'generated-should-not-overwrite', TYPE: 'line', MAX_ERR: s.err },
  }));
  const fitted = zipShapefile(fittedRecords, FIT_FIELDS, files.find((f) => f.name === 'source.prj').data, 'fit',
    { sourceDbf, companions, returnWarnings: true });
  const fittedFiles = await readZip(fitted.archive.buffer);
  const fittedDbfBytes = fittedFiles.find((f) => f.name === 'fit.dbf').data;
  const fittedDbf = parseDbf(fittedDbfBytes.buffer.slice(fittedDbfBytes.byteOffset, fittedDbfBytes.byteOffset + fittedDbfBytes.byteLength));
  assert.equal(new Set(fittedDbf.fields.map((f) => f.name.toUpperCase())).size, fittedDbf.fields.length);
  assert.equal(dbfText(fittedDbf, 0, 'PLINE'), 'src-01');
  assert.equal(dbfText(fittedDbf, 0, 'tYpE'), 'source-type-1');
  assert.equal(dbfText(fittedDbf, 0, 'LABEL'), 'München');
  assert.ok(fittedDbf.fields.some((f) => f.name.toUpperCase() === 'RADIUS'));
  const fittedShapeBytes = fittedFiles.find((f) => f.name === 'fit.shp').data;
  const fittedShape = parseShp(fittedShapeBytes.buffer.slice(fittedShapeBytes.byteOffset, fittedShapeBytes.byteOffset + fittedShapeBytes.byteLength));
  assert.deepEqual(fittedShape.polylines.flatMap((line) => line.pts), fittedRecords.flatMap((record) => record.parts[0]));
  assert.deepEqual([...fittedFiles.find((f) => f.name === 'fit.cpg').data], [...cpg]);
  assert.deepEqual([...fittedFiles.find((f) => f.name === 'fit.shp.xml').data], [...metadata]);
});

test('partial polygon subset fails rather than changing ring topology', () => {
  const polygon = { parts: [
    [[0, 0], [5, 0], [5, 5], [0, 0]],
    [[1, 1], [2, 1], [2, 2], [1, 1]],
  ], attrs: {} };
  const { shp } = buildShapefile([polygon], 5);
  const sourceShape = parseShp(shp.buffer);
  assert.throws(() => zipInputSubset(sourceShape, null, sourceShape.polylines, [0]), /shell\/hole topology/);
});

test('fitted polygon records retain one closed multipart object and its source metadata', async () => {
  const sourceRecords = [
    { parts: [
      [[0, 0], [8, 0], [8, 8], [0, 8], [0, 0]],
      [[2, 2], [2, 3], [3, 3], [3, 2], [2, 2]],
    ], attrs: { LABEL: 'First' } },
    { parts: [[[20, 0], [25, 0], [25, 5], [20, 5], [20, 0]]], attrs: { LABEL: 'Second' } },
  ];
  const fields = [{ name: 'LABEL', type: 'C', length: 10 }];
  const original = zipShapefile(sourceRecords, fields, null, 'source', { shapeType: 5 });
  const files = await readZip(original.buffer);
  const shapeBytes = files.find((f) => f.name === 'source.shp').data;
  const dbfBytes = files.find((f) => f.name === 'source.dbf').data;
  const sourceShape = parseShp(shapeBytes.buffer.slice(shapeBytes.byteOffset, shapeBytes.byteOffset + shapeBytes.byteLength));
  const sourceDbf = parseDbf(dbfBytes.buffer.slice(dbfBytes.byteOffset, dbfBytes.byteOffset + dbfBytes.byteLength));
  const indices = [2, 1, 0], selected = indices.map((i) => sourceShape.polylines[i]);
  const fit = fitDataset('greedy', selected, { ...params, tol: 0.02 });
  const records = fittedShapeRecords(sourceShape.polylines, indices, fit, sourceShape);
  assert.equal(records.length, 2);
  assert.equal(records[0].parts.length, 2);
  assert.equal(records[1].parts.length, 1);
  for (const record of records) for (const ring of record.parts) {
    assert.deepEqual(ring[0], ring[ring.length - 1]);
  }
  const output = zipShapefile(records, FIT_FIELDS, null, 'fit', { shapeType: 5, sourceDbf });
  const outputFiles = await readZip(output.buffer);
  const outShapeBytes = outputFiles.find((f) => f.name === 'fit.shp').data;
  const outDbfBytes = outputFiles.find((f) => f.name === 'fit.dbf').data;
  const outShape = parseShp(outShapeBytes.buffer.slice(outShapeBytes.byteOffset, outShapeBytes.byteOffset + outShapeBytes.byteLength));
  const outDbf = parseDbf(outDbfBytes.buffer.slice(outDbfBytes.byteOffset, outDbfBytes.byteOffset + outDbfBytes.byteLength));
  assert.equal(outShape.shapeType, 5);
  assert.equal(outShape.records.length, 2);
  assert.deepEqual(outShape.records.map((r) => r.parts.length), [2, 1]);
  assert.equal(dbfText(outDbf, 0, 'LABEL'), 'First');
  assert.equal(dbfText(outDbf, 1, 'LABEL'), 'Second');
  const json = fittedJsonObjects(sourceShape.polylines, indices, fit, sourceShape);
  assert.equal(json.length, 2);
  const multipart = json.find((object) => object.sourceRecordIndex === 0);
  assert.deepEqual(multipart.parts.map((part) => part.sourcePartIndex), [0, 1]);
  assert.ok(multipart.parts.every((part) => part.closed));
  const onePartFit = fitDataset('greedy', [sourceShape.polylines[0]], { ...params, tol: 0.02 });
  assert.throws(() => fittedShapeRecords(sourceShape.polylines, [0], onePartFit, sourceShape), /shell\/hole topology/);
  assert.throws(() => fittedJsonObjects(sourceShape.polylines, [0], onePartFit, sourceShape), /shell\/hole topology/);
});

test('closed polyline shapefile parts stay closed and open parts remain open', () => {
  const parts = [
    [[0, 0], [2, 0], [2, 2], [0, 0]],
    [[4, 0], [5, 0], [5, 1]],
  ];
  const sourceShape = parseShp(buildShapefile([{ parts }]).shp.buffer);
  assert.deepEqual(sourceShape.polylines.map((p) => p.closed), [true, false]);
  const fit = fitDataset('greedy', sourceShape.polylines, { ...params, tol: 0.02 });
  const [record] = fittedShapeRecords(sourceShape.polylines, [0, 1], fit, sourceShape);
  assert.equal(record.parts.length, 2);
  assert.deepEqual(record.parts[0][0], record.parts[0].at(-1));
  assert.notDeepEqual(record.parts[1][0], record.parts[1].at(-1));
});

test('partial Z/M subsets fail explicitly while complete records and fitted warnings retain source context', async () => {
  const xy = buildShapefile([{ parts: [
    [[0, 0], [1, 0]],
    [[2, 0], [3, 0]],
  ] }]).shp;
  const sourceView = new DataView(xy.buffer);
  const oldLength = sourceView.getInt32(104) * 2, pointCount = sourceView.getInt32(148, true);
  const content = xy.slice(108, 108 + oldLength), zContent = new Uint8Array(oldLength + 16 + pointCount * 8);
  zContent.set(content); const zView = new DataView(zContent.buffer);
  zView.setInt32(0, 13, true);
  zView.setFloat64(oldLength, 1, true); zView.setFloat64(oldLength + 8, 2, true);
  for (let i = 0; i < pointCount; i++) zView.setFloat64(oldLength + 16 + i * 8, i + 1, true);
  const zShp = new Uint8Array(xy.length + zContent.length - oldLength), zShpView = new DataView(zShp.buffer);
  zShp.set(xy.subarray(0, 100)); zShp.set(xy.subarray(100, 108), 100); zShp.set(zContent, 108);
  zShpView.setInt32(24, zShp.length / 2);
  zShpView.setInt32(32, 13, true);
  zShpView.setInt32(104, zContent.length / 2);
  const sourceShape = parseShp(zShp.buffer);
  assert.throws(() => zipInputSubset(sourceShape, null, sourceShape.polylines, [0]), /discard Z\/M coordinates/);
  const full = zipInputSubset(sourceShape, null, sourceShape.polylines, [0, 1]);
  const fullFiles = await readZip(full.archive.buffer), roundTrip = fullFiles.find((f) => f.name === 'input.shp').data;
  const parsed = parseShp(roundTrip.buffer.slice(roundTrip.byteOffset, roundTrip.byteOffset + roundTrip.byteLength));
  assert.deepEqual([...parsed.records[0].content], [...sourceShape.records[0].content]);
  const fitted = zipShapefile([{ parts: [[[0, 0], [1, 0]]], attrs: {} }], FIT_FIELDS, null, 'fit',
    { sourceShapeType: 13, returnWarnings: true });
  assert.match(fitted.warnings.join(' '), /XY-only.*Z\/M ordinates/);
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
        if (s.connector) { assert.equal(s.cnt, 0); assert.ok(s.err <= params.tol); continue; }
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
        assert.equal(outside, 0);
        if (s.type === 'arc') {
          assert.ok(s.err + 1e-9 >= max);
          assert.ok(Math.abs(s.err - s.deviation.distance) < 1e-9);
        } else assert.ok(s.err + 1e-9 >= max);
      }
      if (data[index].closed) assert.deepEqual([segs.at(-1).x1, segs.at(-1).y1], [segs[0].x0, segs[0].y0]);
    });
  }
});

test('nearby line and arc join tangentially when tolerance permits', () => {
  const pts = [[0, 0], [1, 0], [1.01 + Math.SQRT1_2, 1 - Math.SQRT1_2], [2.01, 1]];
  const p = { ...params, tol: 0.1, outliers: 0 };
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
  const p = { ...params, tol: 0.1, outliers: 0 };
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
  assert.equal(joined[1].err, 0.1);
  assert.equal(joined[1].deviation.distance, 0.1);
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
    const fit = fitPolyline(algo, pts, p, true), fitter = new Fitter(pts, p, true);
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

test('sharp sparse corners are retained even if an old outlier parameter is supplied', () => {
  const pts = [[0, 0], [10, 0], [10, 10], [20, 10]];
  const p = { ...params, tol: 0.2, outliers: 1, allowArcs: false };
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const segs = fitPolyline(algo, pts, p).segs;
    assert.ok(segs.some((s) => s.j === 1), `${algo} must preserve the first corner`);
    assert.ok(segs.some((s) => s.j === 2), `${algo} must preserve the second corner`);
    assert.ok(segs.every((s) => s.err <= p.tol));
  }
});

test('final validation refits a noncompliant primitive as source edges', () => {
  const pts = [[0, 0], [1, 1], [2, 0]];
  const f = new Fitter(pts, { ...params, tol: 0.1 });
  const invalid = { type: 'line', i: 0, j: 2, cnt: 3, x0: 0, y0: 0, x1: 2, y1: 0,
    ok: true, err: 0, rms: 0, ss: 0 };
  const repaired = finalizeSegments(f, [invalid]);
  assert.equal(repaired.length, 2);
  assert.deepEqual(repaired.map((s) => [s.i, s.j]), [[0, 1], [1, 2]]);
  assert.ok(repaired.every((s) => s.ok && s.err <= f.p.tol));
});

test('duplicate vertices and large coordinates preserve strict closed joins', () => {
  const base = 1e9;
  const pts = [[base, base], [base + 2, base], [base + 2, base],
    [base + 2, base + 2], [base, base + 2], [base, base]];
  const p = { ...params, tol: 0.02 };
  for (const algo of ['greedy', 'splitmerge', 'dp']) {
    const segments = fitPolyline(algo, pts, p, true).segs;
    assert.ok(segments.every((s) => s.ok && s.err <= p.tol));
    for (let i = 0; i < segments.length; i++) {
      const current = segments[i], next = segments[(i + 1) % segments.length];
      assert.deepEqual([current.x1, current.y1], [next.x0, next.y0]);
    }
  }
});

test('arc discretisation respects small sagittas and rejects impractical budgets', () => {
  const radius = 1e6, sweep = 0.1;
  const arc = { type: 'arc', cx: 0, cy: 0, r: radius, a0: 0, sweep,
    x0: radius, y0: 0, x1: radius * Math.cos(sweep), y1: radius * Math.sin(sweep) };
  const sag = 0.001;
  const points = segmentPoints(arc, sag);
  const step = sweep / (points.length - 1);
  assert.ok(2 * radius * Math.sin(step / 4) ** 2 <= sag);
  assert.throws(() => segmentPoints(arc, 0), /deviation budget/);
  assert.throws(() => segmentPoints(arc, 1e-16), /too many points/);
});
