import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import initializeRhino3dm from '../vendor/rhino3dm/rhino3dm.module.js';
import { exportFitted3dm, exportInput3dm, read3dm } from '../src/rhino3dm.js';
import { defaultParams, fitDataset } from '../src/fitting.js';

const wasm = await readFile(new URL('../vendor/rhino3dm/rhino3dm.wasm', import.meta.url));
const rhino = await initializeRhino3dm({ wasmBinary: wasm });

function createSourceModel() {
  const model = new rhino.File3dm();
  const settings = model.settings();
  settings.modelUnitSystem = rhino.UnitSystem.Millimeters;
  settings.modelAbsoluteTolerance = 0.001;
  const layer = new rhino.Layer();
  layer.name = 'Walls';
  const layerIndex = model.layers().add(layer);
  const attributes = (name, marker) => {
    const result = new rhino.ObjectAttributes();
    result.name = name;
    result.layerIndex = layerIndex;
    result.objectColor = { r: 12, g: 34, b: 56, a: 255 };
    result.colorSource = rhino.ObjectColorSource.ColorFromObject;
    result.addToGroup(4);
    result.setUserString('SourceMarker', marker);
    result.setUserString('CopilotFit.Type', 'author value');
    return result;
  };
  const base = 1e12;
  const ids = [
    model.objects().addLine([base + 0.125, base + 1, 4], [base + 5.125, base + 1, 4], attributes('Wall line', 'line')),
    model.objects().addArc(
      rhino.Arc.createFromPoints([base + 12, base, 4], [base + 10, base + 2, 4], [base + 8, base, 4]),
      attributes('Wall arc', 'arc'),
    ),
    model.objects().addCurve(
      new rhino.PolylineCurve([[base + 20, base, 4], [base + 21, base + 1, 4], [base + 22, base, 4]]),
      attributes('Wall polyline', 'polyline'),
    ),
    model.objects().addPoint([base + 30, base, 4], attributes('Marker point', 'point')),
    model.objects().addLine([base + 40, base, 0], [base + 41, base, 0.00005], attributes('Slightly tilted line', 'tilted')),
  ];
  return { model, ids, base, layerIndex };
}

function decode(bytes) {
  const file = rhino.File3dm.fromByteArray(bytes);
  assert.ok(file, '3DM output should be readable');
  return file;
}

test('3DM import extracts horizontal curves and reports unsupported geometry', () => {
  const { model, base, ids } = createSourceModel();
  const bytes = model.toByteArray().slice();
  model.destroy();

  const parsed = read3dm(rhino, bytes);
  assert.equal(parsed.unitName, 'Millimeters');
  assert.equal(parsed.polylines.length, 3);
  assert.equal(parsed.unsupportedCount, 2);
  assert.match(parsed.warnings.join(' '), /unsupported 3DM objects/);
  assert.equal(parsed.polylines[0].sourceObjectId, ids[0]);
  assert.equal(parsed.polylines[0].sourceZ, 4);
  assert.deepEqual(Object.fromEntries(parsed.polylines[0].properties), {
    'Object ID': ids[0], Name: 'Wall line', Layer: 'Walls', 'Object color': 'RGBA 12, 34, 56, 255',
    'Layer color': 'RGBA 0, 0, 0, 255',
    'Color source': 'ColorFromObject', Visible: 'true', SourceMarker: 'line', 'CopilotFit.Type': 'author value',
  });
  assert.deepEqual(parsed.polylines[0].pts[0], [base + 0.125, base + 1]);
  assert.equal(parsed.polylines[1].pts.length, 65);
  assert.equal(parsed.polylines[2].pts.length, 3);
  assert.deepEqual(parsed.polylines.map((line) => line.sourceSegmentCount), [1, 1, 2]);
});

test('3DM input subset retains exact selected objects, units, layers, and attributes', () => {
  const { model, ids, layerIndex } = createSourceModel();
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);

  const result = exportInput3dm(rhino, {
    bytes, unitName: parsed.unitName, unsupportedCount: parsed.unsupportedCount,
  }, parsed.polylines, [0, 2]);
  assert.match(result.warnings.join(' '), /2 unsupported source objects were omitted/);
  const output = decode(result.bytes);
  try {
    assert.equal(output.objects().count, 2);
    assert.deepEqual(
      [output.objects().get(0).attributes().id, output.objects().get(1).attributes().id].sort(),
      [ids[0], ids[2]].sort(),
    );
    assert.equal(output.settings().modelUnitSystem, rhino.UnitSystem.Millimeters);
    assert.equal(output.layers().get(layerIndex).name, 'Walls');
    assert.equal(output.objects().findId(ids[0]).attributes().getUserString('SourceMarker'), 'line');
    assert.equal(output.objects().findId(ids[2]).attributes().getUserString('SourceMarker'), 'polyline');
  } finally {
    output.destroy();
  }
});

test('fitted 3DM output joins native curves and preserves source attributes and coordinate context', () => {
  const { model, base, layerIndex, ids } = createSourceModel();
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);
  const original = decode(bytes);
  const originalAttributes = original.objects().findId(ids[0]).attributes();
  const source3dm = {
    bytes, unsupportedCount: parsed.unsupportedCount, coordinatePrecision: parsed.coordinatePrecision,
  };
  const fitted = exportFitted3dm(rhino, source3dm, parsed.polylines, [0], {
    per: [{
      segs: [
        { type: 'line', x0: base + 0.125, y0: base + 1, x1: base + 5.125, y1: base + 1, err: 0.0001 },
        { type: 'arc', cx: base + 5.125, cy: base + 3, r: 2, a0: -Math.PI / 2, sweep: Math.PI / 2,
          x0: base + 5.125, y0: base + 1, x1: base + 7.125, y1: base + 3, err: 0.0002 },
      ],
    }],
  }, 0.0001);
  assert.match(fitted.warnings.join(' '), /unsupported source objects were omitted/);
  assert.match(fitted.warnings.join(' '), /estimated resolution .* exceeds the selected deviation/);

  const output = decode(fitted.bytes);
  try {
    assert.equal(output.objects().count, 1);
    assert.equal(output.settings().modelUnitSystem, rhino.UnitSystem.Millimeters);
    assert.equal(output.layers().get(layerIndex).name, 'Walls');
    const object = output.objects().get(0), curve = object.geometry();
    assert.ok(curve instanceof rhino.PolyCurve);
    assert.equal(curve.segmentCount, 2);
    assert.equal(curve.isClosed, false);
    assert.equal(curve.segmentCurve(1).isArc(), true);
    assert.equal(object.attributes().getUserString('SourceMarker'), 'line');
    assert.equal(object.attributes().getUserString('CopilotFit.Type'), 'author value');
    assert.equal(object.attributes().id, ids[0]);
    assert.equal(object.attributes().name, originalAttributes.name);
    assert.equal(object.attributes().layerIndex, originalAttributes.layerIndex);
    assert.deepEqual(object.attributes().objectColor, originalAttributes.objectColor);
    assert.equal(object.attributes().colorSource, originalAttributes.colorSource);
    assert.deepEqual(object.attributes().getGroupList(), originalAttributes.getGroupList());
    assert.deepEqual(object.attributes().getUserStrings().sort(), [
      ['CopilotFit.Type', 'author value'], ['SourceMarker', 'line'],
    ]);
    assert.equal(Number(curve.pointAtStart[0]), base + 0.125);
    assert.equal(Number(curve.pointAtStart[2]), 4);
    assert.ok(Math.abs(curve.segmentCurve(1).tryGetArc().radius - 2) < 0.005);
  } finally {
    output.destroy();
    original.destroy();
  }
});

test('fitted full circles export as native Rhino circles', () => {
  const { model, base } = createSourceModel();
  model.objects().addCircle(new rhino.Circle([base + 50, base + 50, 4], 3), new rhino.ObjectAttributes());
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);
  const fitted = exportFitted3dm(rhino, { bytes, unsupportedCount: 0 }, parsed.polylines, [3], {
    per: [{ segs: [{ type: 'arc', cx: base + 50, cy: base + 50, r: 3, a0: 0, sweep: 2 * Math.PI, err: 0,
      x0: base + 53, y0: base + 50, x1: base + 53, y1: base + 50 }]}],
  });

  const output = decode(fitted.bytes);
  try {
    assert.equal(output.objects().count, 1);
    assert.equal(output.objects().get(0).geometry().isCircle(), true);
  } finally {
    output.destroy();
  }
});

test('closed 3DM sources export as one closed polycurve and can be reimported', () => {
    const model = new rhino.File3dm(), attrs = new rhino.ObjectAttributes();
    attrs.setUserString('SourceMarker', 'closed');
    model.objects().addCurve(new rhino.PolylineCurve([[0, 0, 3], [1, 0, 3], [2, 1, 3], [0, 0, 3]]), attrs);
    const bytes = model.toByteArray().slice();
    model.destroy();
    const parsed = read3dm(rhino, bytes);
    const segments = [
      { type: 'line', x0: 0, y0: 0, x1: 1, y1: 0, err: 0 },
      { type: 'arc', cx: 1, cy: 1, r: 1, a0: -Math.PI / 2, sweep: Math.PI / 2,
        x0: 1, y0: 0, x1: 2, y1: 1, err: 0.01 },
      { type: 'line', x0: 2, y0: 1, x1: 0, y1: 0, err: 0 },
    ];
    const fitted = exportFitted3dm(rhino, { bytes, unsupportedCount: 0 }, parsed.polylines, [0], {
      per: [{ segs: segments }],
    });
    const output = decode(fitted.bytes);
    try {
      assert.equal(output.objects().count, 1);
      const object = output.objects().get(0), curve = object.geometry();
      assert.ok(curve instanceof rhino.PolyCurve);
      assert.equal(curve.segmentCount, 3);
      assert.equal(curve.isClosed, true);
      assert.equal(curve.hasGap, false);
      assert.equal(curve.segmentCurve(1).isArc(), true);
      assert.equal(object.attributes().getUserString('SourceMarker'), 'closed');
      assert.deepEqual(object.attributes().getUserStrings(), [['SourceMarker', 'closed']]);
      const reimported = read3dm(rhino, fitted.bytes);
      assert.equal(reimported.polylines.length, 1);
      assert.equal(reimported.polylines[0].closed, true);
      assert.equal(reimported.polylines[0].sourceSegmentCount, 3);
    } finally {
      output.destroy();
    }
    assert.throws(() => exportFitted3dm(rhino, { bytes }, parsed.polylines, [0], {
      per: [{ segs: segments.slice(0, 2) }],
    }), /closed input object/);
    assert.throws(() => exportFitted3dm(rhino, { bytes }, parsed.polylines, [0], {
      per: [{ segs: [segments[0], segments[2]] }],
    }), /disconnected/);
});

test('fitted connectors do not add metadata to source attributes', () => {
  const { model, base } = createSourceModel();
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);
  const fitted = exportFitted3dm(rhino, { bytes, unsupportedCount: 0 }, parsed.polylines, [0], {
    per: [{ segs: [{ type: 'line', connector: true, x0: base, y0: base,
      x1: base + 1, y1: base, err: 0.015 }] }],
  });
  const output = decode(fitted.bytes);
  try {
    assert.deepEqual(output.objects().get(0).attributes().getUserStrings().sort(), [
      ['CopilotFit.Type', 'author value'], ['SourceMarker', 'line'],
    ]);
  } finally {
    output.destroy();
  }
});

test('fitted closed and open 3DM objects remain one-to-one after serialization', () => {
  const model = new rhino.File3dm();
  const attrs = (name) => {
    const result = new rhino.ObjectAttributes();
    result.name = name;
    result.setUserString('SourceMarker', name);
    return result;
  };
  const points = [[0, 0, 0], [1, 0, 0]];
  for (let i = 1; i <= 20; i++) {
    const theta = -Math.PI / 2 + i * Math.PI / 40;
    points.push([1 + Math.cos(theta), 1 + Math.sin(theta), 0]);
  }
  points.push([0, 0, 0]);
  model.objects().addCurve(new rhino.PolylineCurve(points), attrs('closed'));
  model.objects().addCurve(new rhino.PolylineCurve([[5, 0, 0], [6, 0, 0], [6, 1, 0]]), attrs('open'));
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);
  const fit = fitDataset('greedy', parsed.polylines, { ...defaultParams(1), tol: 0.02 });
  assert.ok(fit.per[0].segs.some((s) => s.type === 'arc'));
  const result = exportFitted3dm(rhino, { bytes }, parsed.polylines, [0, 1], fit);
  const output = decode(result.bytes);
  try {
    assert.equal(output.objects().count, 2);
    const objects = Array.from({ length: output.objects().count }, (_, i) => output.objects().get(i));
    const closed = objects.find((object) => object.attributes().getUserString('SourceMarker') === 'closed');
    const open = objects.find((object) => object.attributes().getUserString('SourceMarker') === 'open');
    assert.ok(closed && open);
    assert.equal(closed.geometry().isClosed, true);
    assert.equal(closed.geometry().hasGap, false);
    assert.equal(open.geometry().isClosed, false);
    assert.deepEqual(read3dm(rhino, result.bytes).polylines.map((line) => line.closed).sort(), [false, true]);
  } finally {
    output.destroy();
  }
});

test('joined clockwise Rhino arcs retain their direction and endpoints', () => {
  const model = new rhino.File3dm();
  model.objects().addCurve(new rhino.PolylineCurve([[1, 0, 0], [2, -1, 0], [3, -1, 0]]), new rhino.ObjectAttributes());
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);
  const fitted = exportFitted3dm(rhino, { bytes }, parsed.polylines, [0], {
    per: [{ segs: [
      { type: 'arc', cx: 1, cy: -1, r: 1, a0: Math.PI / 2, sweep: -Math.PI / 2,
        x0: 1, y0: 0, x1: 2, y1: -1, err: 0 },
      { type: 'line', x0: 2, y0: -1, x1: 3, y1: -1, err: 0 },
    ] }],
  });
  const output = decode(fitted.bytes);
  try {
    const curve = output.objects().get(0).geometry();
    assert.equal(curve.hasGap, false);
    assert.deepEqual(curve.pointAtStart, [1, 0, 0]);
    assert.deepEqual(curve.pointAtEnd, [3, -1, 0]);
    const arc = curve.segmentCurve(0);
    assert.ok(arc.tangentAtStart[0] > 0.99);
    assert.ok(arc.tangentAtEnd[1] < -0.99);
  } finally {
    output.destroy();
  }
});
