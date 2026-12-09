let modulePromise;

export function loadRhino3dm() {
  if (!modulePromise) {
    modulePromise = import('../vendor/rhino3dm/rhino3dm.module.js')
      .then(({ default: initialize }) => initialize({
        locateFile: (path) => path.endsWith('.wasm')
          ? new URL('../vendor/rhino3dm/rhino3dm.wasm', import.meta.url).href
          : path,
      }))
      .catch((error) => {
        modulePromise = null;
        throw error;
      });
  }
  return modulePromise;
}

function bytesOf(value) {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function layerName(model, index) {
  const layer = model.layers().get(index);
  return layer?.name || '';
}

function curvePoints(rhino, geometry) {
  if (geometry instanceof rhino.LineCurve) {
    return [geometry.pointAtStart, geometry.pointAtEnd].map((p) => [...p]);
  }
  if (geometry instanceof rhino.PolylineCurve) {
    return Array.from({ length: geometry.pointCount }, (_, i) => [...geometry.point(i)]);
  }
  if (geometry instanceof rhino.ArcCurve || (typeof geometry.isArc === 'function' && geometry.isArc())) {
    const [start, end] = geometry.domain;
    return Array.from({ length: 65 }, (_, i) => [...geometry.pointAt(start + ((end - start) * i) / 64)]);
  }
  if (typeof geometry.tryGetPolyline === 'function') {
    const [isPolyline, polyline] = geometry.tryGetPolyline();
    if (isPolyline && polyline) {
      return Array.from({ length: polyline.count }, (_, i) => [...polyline.get(i)]);
    }
  }
  return null;
}

function unitName(rhino, unitSystem) {
  return Object.entries(rhino.UnitSystem)
    .find(([key, value]) => Number.isNaN(Number(key)) && value === unitSystem)?.[0]
    || `unit code ${unitSystem}`;
}

export function read3dm(rhino, inputBytes) {
  const model = rhino.File3dm.fromByteArray(bytesOf(inputBytes));
  if (!model) throw new Error('rhino3dm could not read this 3DM file.');
  try {
    const settings = model.settings(), polylines = [], unsupported = [];
    for (let i = 0; i < model.objects().count; i++) {
      const object = model.objects().get(i), geometry = object.geometry(), attributes = object.attributes();
      const points = curvePoints(rhino, geometry);
      if (!points || points.length < 2) {
        unsupported.push(geometry?.constructor?.name || 'unknown geometry');
        continue;
      }
      if (points.some((point) => point.length < 3 || point.some((coordinate) => !Number.isFinite(coordinate)))) {
        throw new Error(`3DM object ${attributes.id} contains invalid coordinates.`);
      }
      const z = points[0][2];
      const zTolerance = Math.max(Number.EPSILON * Math.max(1, Math.abs(z)) * 4, 1e-12);
      if (points.some((point) => Math.abs(point[2] - z) > zTolerance)) {
        unsupported.push(`${geometry.constructor.name} outside the XY plane`);
        continue;
      }
      const layerIndex = attributes.layerIndex;
      polylines.push({
        name: attributes.name || layerName(model, layerIndex) || `Object ${i + 1}`,
        pts: points.map(([x, y]) => [x, y]),
        closed: Boolean(geometry.isClosed),
        sourceObjectId: attributes.id,
        sourceObjectIndex: i,
        sourceLayerIndex: layerIndex,
        sourceZ: z,
      });
    }
    const warnings = unsupported.length
      ? [`${unsupported.length} unsupported 3DM object${unsupported.length === 1 ? '' : 's'} (${[...new Set(unsupported)].join(', ')}) cannot be fitted in this 2D app and will be omitted from exports.`]
      : [];
    let maxCoordinate = 0;
    for (const polyline of polylines) {
      maxCoordinate = Math.max(maxCoordinate, Math.abs(polyline.sourceZ));
      for (const [x, y] of polyline.pts) maxCoordinate = Math.max(maxCoordinate, Math.abs(x), Math.abs(y));
    }
    return {
      polylines,
      unsupportedCount: unsupported.length,
      unitName: unitName(rhino, settings.modelUnitSystem),
      coordinatePrecision: Number.EPSILON * maxCoordinate * 8,
      warnings,
    };
  } finally {
    model.destroy();
  }
}

function openModel(rhino, inputBytes) {
  const model = rhino.File3dm.fromByteArray(bytesOf(inputBytes));
  if (!model) throw new Error('rhino3dm could not read the source 3DM file.');
  return model;
}

function finishModel(model) {
  const bytes = model.toByteArray().slice();
  if (!bytes.length) throw new Error('rhino3dm could not serialize the 3DM file.');
  return bytes;
}

function warningsFor(source3dm) {
  if (!source3dm.unsupportedCount) return [];
  const count = source3dm.unsupportedCount;
  return [`${count} unsupported source object${count === 1 ? ' was' : 's were'} omitted.`];
}

export function exportInput3dm(rhino, source3dm, data, selectedIndices) {
  const selectedIds = new Set(selectedIndices.map((index) => data[index]?.sourceObjectId).filter(Boolean));
  if (!selectedIds.size) throw new Error('Select at least one supported 3DM object to export.');
  const model = openModel(rhino, source3dm.bytes);
  try {
    const objects = model.objects();
    for (let i = objects.count - 1; i >= 0; i--) {
      const object = objects.get(i);
      if (!selectedIds.has(object.attributes().id)) objects.delete(object.attributes().id);
    }
    return { bytes: finishModel(model), warnings: warningsFor(source3dm) };
  } finally {
    model.destroy();
  }
}

function setFitUserString(attributes, key, value) {
  if (attributes.getUserStrings().some(([existingKey]) => existingKey === key)) return;
  if (!attributes.setUserString(key, String(value))) {
    throw new Error(`Could not add fit metadata "${key}" to a 3DM object.`);
  }
}

function addFittedPrimitive(rhino, model, sourceObject, source, segment) {
  const attributes = sourceObject.attributes();
  const type = segment.connector ? 'join' : segment.type;
  setFitUserString(attributes, 'CopilotFit.Type', type);
  if (segment.type === 'arc') {
    setFitUserString(attributes, 'CopilotFit.Radius', segment.r);
    setFitUserString(attributes, 'CopilotFit.SweepDegrees', segment.sweep * 180 / Math.PI);
  }
  if (!segment.connector) setFitUserString(attributes, 'CopilotFit.MaxDeviation', segment.err);

  const z = source.sourceZ;
  let id;
  if (segment.type === 'line' || segment.connector) {
    id = model.objects().addLine([segment.x0, segment.y0, z], [segment.x1, segment.y1, z], attributes);
  } else if (Math.abs(Math.abs(segment.sweep) - Math.PI * 2) < 1e-6) {
    id = model.objects().addCircle(new rhino.Circle([segment.cx, segment.cy, z], segment.r), attributes);
  } else {
    const circle = new rhino.Circle([segment.cx, segment.cy, z], segment.r);
    const sweep = Math.abs(segment.sweep);
    const start = segment.sweep < 0 ? segment.a0 + segment.sweep : segment.a0;
    const arc = new rhino.Arc(circle, sweep);
    arc.angleDomain = [start, start + sweep];
    if (segment.sweep < 0) arc.reverse();
    if (!arc?.isValid) throw new Error('Could not construct a valid native Rhino arc for a fitted segment.');
    id = model.objects().addArc(arc, attributes);
  }
  if (!id) throw new Error('rhino3dm could not add a fitted curve to the 3DM file.');
}

export function exportFitted3dm(rhino, source3dm, data, fitIndices, fitResult, tolerance) {
  if (!fitIndices.length) throw new Error('Select at least one supported 3DM object to export.');
  if (fitIndices.length !== fitResult.per.length) throw new Error('Fitted results do not match the selected 3DM objects.');
  const model = openModel(rhino, source3dm.bytes);
  try {
    const objects = model.objects(), sourceObjects = new Map();
    for (let i = 0; i < objects.count; i++) {
      const object = objects.get(i);
      sourceObjects.set(object.attributes().id, object);
    }
    fitIndices.forEach((dataIndex, fitIndex) => {
      const source = data[dataIndex], sourceObject = sourceObjects.get(source.sourceObjectId);
      if (!sourceObject) throw new Error(`Source 3DM object ${source.sourceObjectId} is missing.`);
      for (const segment of fitResult.per[fitIndex].segs) {
        addFittedPrimitive(rhino, model, sourceObject, source, segment);
      }
    });
    for (const id of sourceObjects.keys()) objects.delete(id);
    const warnings = warningsFor(source3dm);
    if (Number.isFinite(tolerance) && source3dm.coordinatePrecision > tolerance) {
      warnings.push(`Large source coordinates may limit fitted-curve precision (estimated resolution ${source3dm.coordinatePrecision} units exceeds the selected deviation ${tolerance}).`);
    }
    return { bytes: finishModel(model), warnings };
  } finally {
    model.destroy();
  }
}
