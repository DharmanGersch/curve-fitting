import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import initializeRhino3dm from '../vendor/rhino3dm/rhino3dm.module.js';
import { exportFitted3dm, exportInput3dm, read3dm } from '../src/rhino3dm.js';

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
  assert.deepEqual(parsed.polylines[0].pts[0], [base + 0.125, base + 1]);
  assert.equal(parsed.polylines[1].pts.length, 65);
  assert.equal(parsed.polylines[2].pts.length, 3);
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

test('fitted 3DM output uses native curves and preserves source attributes and coordinate context', () => {
  const { model, base, layerIndex } = createSourceModel();
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);
  const source3dm = {
    bytes, unsupportedCount: parsed.unsupportedCount, coordinatePrecision: parsed.coordinatePrecision,
  };
  const fitted = exportFitted3dm(rhino, source3dm, parsed.polylines, [0], {
    per: [{
      segs: [
        { type: 'line', x0: base + 0.125, y0: base + 1, x1: base + 5.125, y1: base + 1, err: 0.0001 },
        { type: 'arc', cx: base + 100, cy: base + 20, r: 2, a0: 0, sweep: Math.PI, err: 0.0002 },
      ],
    }],
  }, 0.0001);
  assert.match(fitted.warnings.join(' '), /unsupported source objects were omitted/);
  assert.match(fitted.warnings.join(' '), /estimated resolution .* exceeds the selected deviation/);

  const output = decode(fitted.bytes);
  try {
    assert.equal(output.objects().count, 2);
    assert.equal(output.settings().modelUnitSystem, rhino.UnitSystem.Millimeters);
    assert.equal(output.layers().get(layerIndex).name, 'Walls');
    const line = output.objects().get(0), arc = output.objects().get(1);
    assert.ok(line.geometry() instanceof rhino.LineCurve);
    assert.equal(arc.geometry().isArc(), true);
    assert.equal(line.attributes().getUserString('SourceMarker'), 'line');
    assert.equal(line.attributes().getUserString('CopilotFit.Type'), 'author value');
    assert.equal(arc.attributes().getUserString('CopilotFit.Type'), 'author value');
    assert.equal(arc.attributes().getUserString('CopilotFit.Radius'), '2');
    assert.equal(arc.attributes().getUserString('CopilotFit.SweepDegrees'), '180');
    assert.equal(Number(line.geometry().pointAtStart[0]), base + 0.125);
    assert.equal(Number(line.geometry().pointAtStart[2]), 4);
    assert.ok(Math.abs(arc.geometry().tryGetArc().radius - 2) < 0.005);
  } finally {
    output.destroy();
  }
});

test('fitted full circles export as native Rhino circles', () => {
  const { model, base } = createSourceModel();
  const bytes = model.toByteArray().slice();
  model.destroy();
  const parsed = read3dm(rhino, bytes);
  const fitted = exportFitted3dm(rhino, { bytes, unsupportedCount: 0 }, parsed.polylines, [0], {
    per: [{ segs: [{ type: 'arc', cx: base + 50, cy: base + 50, r: 3, a0: 0, sweep: 2 * Math.PI, err: 0 }]}],
  });

  const output = decode(fitted.bytes);
  try {
    assert.equal(output.objects().count, 1);
    assert.equal(output.objects().get(0).geometry().isCircle(), true);
  } finally {
    output.destroy();
  }
});

test('fitted connectors retain their maximum deviation metadata', () => {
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
    assert.equal(output.objects().get(0).attributes().getUserString('CopilotFit.MaxDeviation'), '0.015');
  } finally {
    output.destroy();
  }
});
