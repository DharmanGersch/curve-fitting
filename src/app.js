import { ALGORITHMS, PARAM_DEFS, defaultParams, fittedJsonObjects, inputSegmentCount } from './fitting.js';
import { generateSynthetic } from './synthetic.js';
import { FIT_FIELDS, parseDbf, parseShp, dbfProperties, fittedShapeRecords, zipInputSubset, zipShapefile } from './shapefile.js';
import { readZip } from './zip.js';
import { exportFitted3dm, exportInput3dm, loadRhino3dm, read3dm } from './rhino3dm.js';
import { fitView, toWorld, zoomView, panView, segmentLength, pickSegment, objectsInWindow, pickPolyline } from './view.js';

const $ = (id) => document.getElementById(id);
const canvas = $('view'), ctx = canvas.getContext('2d');
let data = [], results = {}, algorithm = 'dp', params = defaultParams(), paramsByAlgo = {}, paramsByObject = new Map(), parameterObjectIndex = null, unit = 1, prj = null;
let sourceShape = null, sourceDbf = null, sourceCompanions = [], source3dm = null, sourceWarnings = [];
let tuning = false, fitting = false, revision = 0, activeWorker = null, rejectWorker = null;
let viewport = null, baseScale = 1, selected = null, drag = null;
let included = new Set(), selectedObjects = new Set(), fitIndices = [], canvasMode = 'select';
const synth = { seed: 7, sigma: 0.008, outlierRate: 0.003, spacing: 0.05 };
const message = (text) => { $('msg').textContent = text; };

function control(parent, label, value, min, max, step, change, allowExpand = false) {
  const row = document.createElement('div');
  row.className = 'sl';
  const top = document.createElement('div'), title = document.createElement('span'), output = document.createElement('output');
  title.textContent = label; output.textContent = String(value); top.append(title, output);
  const controls = document.createElement('div'); controls.className = 'sl-controls';
  let sliderMin = min, sliderMax = max;
  const slider = document.createElement('input');
  slider.type = 'range'; slider.min = min; slider.max = max; slider.step = step; slider.value = value;
  const number = document.createElement('input');
  number.type = 'number'; number.min = allowExpand ? 1e-12 : min;
  if (!allowExpand) number.max = max;
  number.step = step === 1 ? 1 : 'any'; number.value = value;
  number.setAttribute('aria-label', label);
  const update = (raw) => {
    const v = Number(raw);
    if (!Number.isFinite(v) || (allowExpand ? v <= 0 : v < min || v > max)) return false;
    if (allowExpand) {
      sliderMin = Math.min(sliderMin, v); sliderMax = Math.max(sliderMax, v);
      slider.min = sliderMin; slider.max = sliderMax;
    }
    slider.value = v; number.value = v; output.textContent = String(v); change(v); return true;
  };
  slider.addEventListener('input', () => update(slider.value));
  number.addEventListener('change', () => {
    if (!update(number.value)) number.value = slider.value;
  });
  controls.append(slider, number);
  row.append(top, controls); parent.append(row);
}

function setupSynthetic() {
  const el = $('synthControls'); el.replaceChildren();
  for (const [key, label, min, max, step] of [
    ['sigma', 'Noise', 0, 0.05, 0.001], ['outlierRate', 'Outlier rate', 0, 0.03, 0.001],
    ['spacing', 'Point spacing', 0.03, 0.2, 0.01], ['seed', 'Seed', 1, 100, 1],
  ]) control(el, label, synth[key], min, max, step, (v) => { synth[key] = v; });
}

function objectParams(index, key) {
  let perAlgorithm = paramsByObject.get(index);
  if (!perAlgorithm) { perAlgorithm = {}; paramsByObject.set(index, perAlgorithm); }
  if (!perAlgorithm[key]) perAlgorithm[key] = { ...paramsByAlgo[key] };
  return perAlgorithm[key];
}

function paramsForScope() {
  return parameterObjectIndex === null
    ? paramsByAlgo[algorithm]
    : paramsByObject.get(parameterObjectIndex)?.[algorithm] || paramsByAlgo[algorithm];
}

function renderParameterScopes() {
  const select = $('paramScope'); select.replaceChildren();
  const global = document.createElement('option'); global.value = ''; global.textContent = 'All objects (global defaults)'; select.append(global);
  for (const index of selectedIndices()) {
    const polyline = data[index];
    const option = document.createElement('option');
    option.value = String(index);
    const customized = paramsByObject.has(index) ? ' — custom settings' : '';
    option.textContent = `${polyline.name || `Polyline ${index + 1}`} (${index + 1})${customized}`;
    select.append(option);
  }
  select.value = parameterObjectIndex === null ? '' : String(parameterObjectIndex);
}

function setupParameters() {
  params = paramsForScope();
  $('paramScope').value = parameterObjectIndex === null ? '' : String(parameterObjectIndex);
  $('tuneObject').disabled = parameterObjectIndex === null || tuning;
  $('resetObject').disabled = parameterObjectIndex === null || !paramsByObject.has(parameterObjectIndex) || tuning;
  $('algoTabs').replaceChildren();
  for (const [key, info] of Object.entries(ALGORITHMS)) {
    const b = document.createElement('button'); b.textContent = info.name;
    b.classList.toggle('on', key === algorithm);
    b.addEventListener('click', () => { algorithm = key; params = paramsForScope(); setupParameters(); updateMessage(); updateControls(); draw(); table(); });
    $('algoTabs').append(b);
  }
  $('algoBlurb').textContent = ALGORITHMS[algorithm].blurb;
  $('sliders').replaceChildren();
  for (const def of PARAM_DEFS.filter((d) => d.algos.includes(algorithm))) {
    if (def.type === 'bool') {
      const label = document.createElement('label'), input = document.createElement('input');
      label.className = 'row'; input.type = 'checkbox'; input.checked = params[def.key];
      input.addEventListener('change', () => {
        const hadObjectSettings = parameterObjectIndex !== null && paramsByObject.has(parameterObjectIndex);
        const target = parameterObjectIndex === null ? paramsByAlgo[algorithm] : objectParams(parameterObjectIndex, algorithm);
        target[def.key] = input.checked; params = target;
        if (parameterObjectIndex !== null && !hadObjectSettings) {
          renderParameterScopes();
          $('resetObject').disabled = false;
        }
        invalidateFits();
      });
      label.append(input, document.createTextNode(def.label)); $('sliders').append(label);
    } else {
      const min = def.min * (def.scale ? unit : 1), max = def.max * (def.scale ? unit : 1);
      const step = def.step || (max - min) / 200;
      control($('sliders'), def.label, params[def.key], min, max, step, (v) => {
        const hadObjectSettings = parameterObjectIndex !== null && paramsByObject.has(parameterObjectIndex);
        const target = parameterObjectIndex === null ? paramsByAlgo[algorithm] : objectParams(parameterObjectIndex, algorithm);
        target[def.key] = v;
        params = target;
        if (def.global) {
          const targets = parameterObjectIndex === null
            ? Object.values(paramsByAlgo)
            : Object.keys(ALGORITHMS).map((key) => objectParams(parameterObjectIndex, key));
          for (const target of targets) target[def.key] = v;
        }
        if (parameterObjectIndex !== null && !hadObjectSettings) {
          renderParameterScopes();
          $('resetObject').disabled = false;
        }
        invalidateFits();
      }, def.key === 'tol');
    }
  }
}

function setData(next, name, projection = null, originalShape = null, originalDbf = null, companions = [], original3dm = null) {
  cancelWorker();
  revision++;
  data = next; prj = projection;
  sourceShape = originalShape; sourceDbf = originalDbf; sourceCompanions = companions;
  source3dm = original3dm; sourceWarnings = original3dm?.warnings || [];
  paramsByObject = new Map(); parameterObjectIndex = null;
  viewport = null; selected = null;
  included = new Set();
  selectedObjects = new Set();
  fitIndices = []; results = {};
  let pointCount = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const polyline of data) for (const [x, y] of polyline.pts) {
    pointCount++; minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  unit = Math.max(maxX - minX, maxY - minY) / 30 || 1;
  paramsByAlgo = Object.fromEntries(Object.keys(ALGORITHMS).map((key) => [key, defaultParams(unit)]));
  params = paramsByAlgo[algorithm];
  renderParameterScopes();
  $('dataInfo').textContent = original3dm
    ? `${name}: ${data.length} supported objects, ${pointCount} points, ${original3dm.unitName}`
    : `${name}: ${data.length} polylines, ${pointCount} points`;
  $('dlFit').textContent = original3dm ? '⬇ Fitted (.3dm)' : '⬇ Fitted (.zip shp)';
  $('dlIn').textContent = original3dm ? '⬇ Input subset (.3dm)' : '⬇ Input (.zip shp)';
  renderElements(); setupParameters(); updateMessage(); updateControls(); table(); draw();
}

function selectedIndices() {
  return [...included].sort((a, b) => a - b);
}

function renderElements() {
  const list = $('elements'); list.replaceChildren();
  data.forEach((pl, i) => {
    if (!included.has(i)) return;
    const item = document.createElement('button'); item.type = 'button'; item.className = 'element';
    item.setAttribute('aria-pressed', String(selectedObjects.has(i)));
    item.addEventListener('click', (event) => {
      selectObjects([i], event.shiftKey || event.ctrlKey || event.metaKey, event.altKey);
    });
    const name = document.createElement('span'); name.textContent = pl.name || `Polyline ${i + 1}`;
    const count = document.createElement('span'); count.className = 'element-count'; count.textContent = `${pl.pts.length} pts`;
    item.append(name, count); list.append(item);
  });
  $('addSelected').disabled = ![...selectedObjects].some((i) => !included.has(i));
  $('removeSelected').disabled = ![...selectedObjects].some((i) => included.has(i));
  $('zoomSelected').disabled = !selectedObjects.size;
  renderProperties();
}

function renderProperties() {
  const target = $('properties'); target.replaceChildren();
  for (const index of [...selectedObjects].sort((a, b) => a - b)) {
    const item = data[index], section = document.createElement('section');
    const heading = document.createElement('h3');
    heading.textContent = item.name || `Object ${index + 1}`;
    section.append(heading);
    let properties = item.properties || [];
    if (sourceDbf && item.sourceRecordIndex != null) {
      try {
        const decoded = dbfProperties(sourceDbf, item.sourceRecordIndex, sourceCompanions);
        properties = decoded.properties;
        if (decoded.assumedEncoding) {
          const note = document.createElement('p'); note.className = 'note';
          note.textContent = `No .cpg supplied; displaying DBF text as ${decoded.encoding}.`;
          section.append(note);
        }
      } catch (error) {
        const note = document.createElement('p'); note.textContent = `Could not read DBF properties: ${error.message}`;
        section.append(note); target.append(section); continue;
      }
    }
    if (!properties.length) {
      const note = document.createElement('p'); note.className = 'note';
      note.textContent = 'No text properties available.'; section.append(note);
    } else {
      const list = document.createElement('dl');
      for (const [key, value] of properties) {
        const term = document.createElement('dt'), description = document.createElement('dd');
        term.textContent = key; description.textContent = value; list.append(term, description);
      }
      section.append(list);
    }
    target.append(section);
  }
}

function selectObjects(indices, additive = false, subtract = false) {
  const next = additive || subtract ? new Set(selectedObjects) : new Set();
  for (const index of indices) {
    if (subtract) next.delete(index);
    else next.add(index);
  }
  selectedObjects = next;
  renderElements(); draw();
}

function setIncluded(next) {
  included = next;
  if (parameterObjectIndex !== null && !included.has(parameterObjectIndex)) parameterObjectIndex = null;
  selected = null; renderElements(); renderParameterScopes(); setupParameters(); invalidateFits();
}

function selectedPolylines() {
  return selectedIndices().map((i) => data[i]);
}

function runWorker(kind, payload, onProgress) {
  if (activeWorker) return Promise.reject(new Error('Another computation is already running.'));
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(new URL('./compute-worker.js', import.meta.url), { type: 'module' }); }
    catch (error) { reject(error); return; }
    activeWorker = worker; rejectWorker = reject;
    const finish = () => { if (activeWorker === worker) { activeWorker = null; rejectWorker = null; } worker.terminate(); };
    worker.onmessage = ({ data: result }) => {
      if (activeWorker !== worker) return;
      if (result.type === 'progress') onProgress?.(result.value);
      else if (result.type === 'result') { finish(); resolve(result.value); }
      else if (result.type === 'error') { finish(); reject(new Error(result.message)); }
    };
    worker.onerror = (event) => { if (activeWorker === worker) { finish(); reject(new Error(event.message || 'The compute worker failed.')); } };
    worker.onmessageerror = () => { if (activeWorker === worker) { finish(); reject(new Error('The compute worker returned an invalid message.')); } };
    try { worker.postMessage({ kind, ...payload }); }
    catch (error) { finish(); reject(error); }
  });
}

function cancelWorker() {
  if (!activeWorker) return;
  const worker = activeWorker, reject = rejectWorker;
  activeWorker = null; rejectWorker = null;
  worker.terminate(); reject(new Error('Stopped'));
}

function invalidateFits() {
  revision++;
  cancelWorker();
  fitIndices = selectedIndices();
  results = {};
  updateMessage(); updateControls(); table(); draw();
}

async function compute() {
  if (!fitIndices.length || fitting || tuning) return;
  const current = revision, key = algorithm, indices = fitIndices.slice();
  const polylines = indices.map((i) => ({ pts: data[i].pts, closed: data[i].closed }));
  const settings = indices.map((i) => ({ ...(paramsByObject.get(i)?.[key] || paramsByAlgo[key]) }));
  delete results[key]; fitting = true; updateControls(); table(); draw();
  message(`Fitting ${ALGORITHMS[key].name}: 0/${indices.length} objects…`);
  let succeeded = false;
  try {
    const result = await runWorker('fit', { algorithm: key, polylines, params: settings },
      (progress) => message(`Fitting ${ALGORITHMS[key].name}: ${Math.round(progress * indices.length)}/${indices.length} objects…`));
    if (current !== revision) return;
    results[key] = result; succeeded = true; table(); draw();
  } catch (e) {
    if (current === revision) message(e.message === 'Stopped' ? 'Fitting stopped.' : `Fitting failed: ${e.message}`);
  } finally {
    fitting = false;
    if (succeeded || current !== revision) updateMessage();
    updateControls();
  }
}

function updateMessage() {
  if (fitting || tuning) return;
  const notices = sourceWarnings.slice();
  if (!fitIndices.length) {
    notices.push('Select objects on the canvas and add them to the fitting list.');
  } else if (!results[algorithm]) {
    notices.push('Press Fit selected objects to compute the chosen algorithm.');
  }
  message(notices.join(' '));
}

function updateControls() {
  const busy = fitting || tuning, hasObjects = fitIndices.length > 0;
  $('fit').disabled = busy || !hasObjects;
  $('fitStop').disabled = !fitting;
  $('tuneSel').disabled = $('tuneAll').disabled = busy || !hasObjects;
  $('tuneStop').disabled = !tuning;
  $('tuneObject').disabled = busy || parameterObjectIndex === null;
  $('resetObject').disabled = busy || parameterObjectIndex === null || !paramsByObject.has(parameterObjectIndex);
  $('dlIn').disabled = busy || !hasObjects;
  $('dlFit').disabled = $('dlJson').disabled = busy || !results[algorithm];
}

function table() {
  const el = $('cmp'); el.replaceChildren();
  const head = document.createElement('tr');
  for (const text of ['Object', 'Input segments', 'Fitted segments', 'Change']) {
    const th = document.createElement('th'); th.textContent = text; head.append(th);
  }
  const thead = document.createElement('thead'); thead.append(head); el.append(thead);
  const result = results[algorithm], body = document.createElement('tbody');
  let inputTotal = 0, outputTotal = 0;
  const change = (input, output) => input ? `${((output - input) * 100 / input).toFixed(1)}%` : '—';
  fitIndices.forEach((index, i) => {
    const input = inputSegmentCount(data[index]), output = result?.per[i].segs.length;
    inputTotal += input; if (output != null) outputTotal += output;
    const row = document.createElement('tr');
    for (const value of [data[index].name || `Polyline ${index + 1}`, input, output ?? 'Not fitted', output == null ? '—' : change(input, output)]) {
      const td = document.createElement('td'); td.textContent = value; row.append(td);
    }
    body.append(row);
  });
  el.append(body);
  if (fitIndices.length) {
    const foot = document.createElement('tfoot'), row = document.createElement('tr');
    for (const value of ['Total', inputTotal, result ? outputTotal : 'Not fitted', result ? change(inputTotal, outputTotal) : '—']) {
      const td = document.createElement('td'); td.textContent = value; row.append(td);
    }
    foot.append(row); el.append(foot);
  }
  $('cmpSummary').textContent = !fitIndices.length ? 'Add objects to the fitting list to compare them.'
    : result ? `${ALGORITHMS[algorithm].name}: ${inputTotal} input segments → ${outputTotal} fitted segments (including connectors). Max deviation ${result.stats.maxErr.toPrecision(3)} input units.`
      : `${inputTotal} input segments across ${fitIndices.length} selected objects. Choose an algorithm and press Fit selected objects.`;
  $('inputTotal').textContent = inputTotal.toLocaleString();
  $('fittedTotal').textContent = result ? outputTotal.toLocaleString() : '—';
}

function draw() {
  const width = canvas.clientWidth, height = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
  if (!width || !height || !data.length) return;
  canvas.width = width * dpr; canvas.height = height * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!viewport) { viewport = fitView(data, width, height); baseScale = viewport.scale; }
  const x = (v) => width / 2 + (v - viewport.cx) * viewport.scale;
  const y = (v) => height / 2 - (v - viewport.cy) * viewport.scale;
  data.forEach((pl, i) => {
    ctx.globalAlpha = selectedObjects.has(i) ? 0.7 : included.has(i) ? 0.22 : 0.1;
    ctx.beginPath();
    pl.pts.forEach(([px, py], k) => k ? ctx.lineTo(x(px), y(py)) : ctx.moveTo(x(px), y(py)));
    if (pl.closed) { ctx.closePath(); ctx.fillStyle = '#4c9aff'; ctx.fill(); }
    ctx.strokeStyle = selectedObjects.has(i) ? '#54d4db' : '#78b5ff'; ctx.lineWidth = selectedObjects.has(i) ? 2 : 1;
    ctx.stroke();
  });
  ctx.globalAlpha = 1;
  if ($('showPoints').checked) {
    for (let i = 0; i < data.length; i++) {
      ctx.globalAlpha = included.has(i) ? 0.55 : 0.07;
      ctx.fillStyle = '#c4ccd5';
      for (const p of data[i].pts) ctx.fillRect(x(p[0]) - 1, y(p[1]) - 1, 2, 2);
    }
  }
  ctx.globalAlpha = 1;
  const segments = visibleSegments();
  if (selected && !segments.includes(selected)) selected = null;
  for (const s of segments) {
    ctx.strokeStyle = s === selected ? '#ffffff' : s.connector ? '#e27070' : s.type === 'arc' ? '#f5ae50' : '#4c9aff';
    ctx.lineWidth = s === selected ? 4 : 2;
    ctx.beginPath();
    if (s.type === 'arc') ctx.arc(x(s.cx), y(s.cy), s.r * viewport.scale, -s.a0, -(s.a0 + s.sweep), s.sweep > 0);
    else { ctx.moveTo(x(s.x0), y(s.y0)); ctx.lineTo(x(s.x1), y(s.y1)); }
    ctx.stroke();
  }
  const deviations = $('showDeviation').checked ? objectDeviations() : [];
  $('deviationInfo').hidden = !deviations.length;
  for (const deviation of deviations) {
    ctx.strokeStyle = '#fff06a'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x(deviation.input[0]), y(deviation.input[1]));
    ctx.lineTo(x(deviation.fit[0]), y(deviation.fit[1])); ctx.stroke();
    ctx.fillStyle = '#fff06a'; ctx.beginPath();
    ctx.arc(x(deviation.input[0]), y(deviation.input[1]), 4, 0, Math.PI * 2); ctx.fill();
    const label = Number(deviation.distance.toPrecision(4)).toLocaleString(undefined, { maximumSignificantDigits: 4 });
    ctx.font = '12px system-ui'; ctx.lineWidth = 3; ctx.strokeStyle = '#0f1318';
    ctx.strokeText(label, x(deviation.fit[0]) + 6, y(deviation.fit[1]) - 6);
    ctx.fillText(label, x(deviation.fit[0]) + 6, y(deviation.fit[1]) - 6);
  }
  if (deviations.length) $('deviationInfo').textContent =
    `Maximum deviation for ${deviations.length} object${deviations.length === 1 ? '' : 's'} (input units)`;
  if (drag?.mode === 'select' && drag.moved) {
    const [sx, sy] = drag.start, [ex, ey] = drag.current;
    ctx.strokeStyle = ex < sx ? '#54d4db' : '#4c9aff'; ctx.fillStyle = ex < sx ? '#54d4db22' : '#4c9aff22';
    ctx.lineWidth = 1; ctx.setLineDash(ex < sx ? [5, 3] : []);
    ctx.fillRect(sx, sy, ex - sx, ey - sy); ctx.strokeRect(sx, sy, ex - sx, ey - sy); ctx.setLineDash([]);
  }
  $('legend').textContent = 'Points · blue: lines · orange: arcs · red: connectors';
  const measure = (v) => Number(v.toPrecision(6)).toLocaleString(undefined, { maximumSignificantDigits: 6 });
  $('selection').textContent = selected
    ? `${selected.connector ? 'Connector' : selected.type === 'arc' ? 'Arc' : 'Line'} | Length: ${measure(segmentLength(selected))} input units${selected.type === 'arc' ? ` | Radius: ${measure(selected.r)} input units` : ''} | Max deviation: ${measure(selected.err)}`
    : `${selectedObjects.size} object${selectedObjects.size === 1 ? '' : 's'} selected. Drag a window; Shift adds, Alt removes.`;
  $('selection').title = 'Planar measurements in the original coordinate units, not converted to metres or geodesic distances.';
}

function visibleSegments() {
  return results[algorithm]?.per.flatMap((result) => result.segs) || [];
}

function objectDeviations() {
  const deviations = [];
  for (let i = 0; i < fitIndices.length; i++) {
    const fitted = results[algorithm]?.per[i];
    if (!fitted) continue;
    let best = null;
    for (const s of fitted.segs) {
      if (s.deviation && (!best || s.deviation.distance > best.distance)) best = s.deviation;
    }
    if (best) deviations.push(best);
  }
  return deviations;
}

function zoom(factor, anchor = [canvas.clientWidth / 2, canvas.clientHeight / 2]) {
  if (!viewport) return;
  viewport = zoomView(viewport, factor, anchor, canvas.clientWidth, canvas.clientHeight, baseScale);
  draw();
}

function canvasPoint(event) {
  const box = canvas.getBoundingClientRect();
  return [event.clientX - box.left, event.clientY - box.top];
}

canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1);
  zoom(Math.exp(-Math.max(-500, Math.min(500, delta)) * 0.002), canvasPoint(event));
}, { passive: false });
canvas.addEventListener('pointerdown', (event) => {
  if ((event.button !== 0 && event.button !== 1) || drag || !viewport) return;
  event.preventDefault();
  canvas.focus(); canvas.setPointerCapture(event.pointerId);
  const start = canvasPoint(event);
  drag = { id: event.pointerId, start, current: start, view: viewport, moved: false,
    mode: event.button === 1 ? 'pan' : canvasMode,
    additive: event.shiftKey || event.ctrlKey || event.metaKey, subtract: event.altKey };
});
canvas.addEventListener('pointermove', (event) => {
  if (!drag || drag.id !== event.pointerId) return;
  const p = canvasPoint(event), dx = p[0] - drag.start[0], dy = p[1] - drag.start[1];
  drag.current = p;
  if (Math.hypot(dx, dy) > 4) drag.moved = true;
  if (drag.moved) {
    if (drag.mode === 'pan') { viewport = panView(drag.view, dx, dy); canvas.classList.add('dragging'); }
    draw();
  }
});
canvas.addEventListener('pointerup', (event) => {
  if (!drag || drag.id !== event.pointerId) return;
  const current = canvasPoint(event), finished = drag;
  drag = null; canvas.classList.remove('dragging'); canvas.releasePointerCapture(event.pointerId);
  if (finished.mode === 'select') {
    const world = (p) => toWorld(viewport, p, canvas.clientWidth, canvas.clientHeight);
    if (finished.moved) {
      selectObjects(objectsInWindow(data, world(finished.start), world(current), current[0] < finished.start[0]),
        finished.additive, finished.subtract);
    } else {
      const p = world(current), index = pickPolyline(data, p, 8 / viewport.scale);
      selected = pickSegment(visibleSegments(), p, 8 / viewport.scale);
      selectObjects(index < 0 ? [] : [index], finished.additive, finished.subtract);
    }
  } else draw();
});
const cancelDrag = () => { if (drag) { drag = null; canvas.classList.remove('dragging'); draw(); } };
canvas.addEventListener('pointercancel', cancelDrag);
canvas.addEventListener('lostpointercapture', cancelDrag);
$('zoomIn').onclick = () => zoom(1.5);
$('zoomOut').onclick = () => zoom(1 / 1.5);
$('fitView').onclick = () => { viewport = null; draw(); };
$('zoomSelected').onclick = () => {
  if (!selectedObjects.size) return;
  viewport = fitView([...selectedObjects].map((index) => data[index]), canvas.clientWidth, canvas.clientHeight);
  baseScale = viewport.scale;
  draw();
};
$('showDeviation').onchange = draw;
$('selectMode').onclick = () => setCanvasMode('select');
$('panMode').onclick = () => setCanvasMode('pan');
function setCanvasMode(mode) {
  canvasMode = mode;
  canvas.classList.toggle('pan-mode', mode === 'pan');
  $('selectMode').setAttribute('aria-pressed', String(mode === 'select'));
  $('panMode').setAttribute('aria-pressed', String(mode === 'pan'));
}
canvas.addEventListener('keydown', (event) => {
  if (!viewport) return;
  const pans = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] };
  if (event.key === '+' || event.key === '=') zoom(1.5);
  else if (event.key === '-') zoom(1 / 1.5);
  else if (event.key.toLowerCase() === 'f') { viewport = null; draw(); }
  else if (event.key === 'Escape') { selected = null; selectObjects([]); }
  else if (pans[event.key]) { viewport = panView(viewport, ...pans[event.key]); draw(); }
  else return;
  event.preventDefault();
});

function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type })), a = document.createElement('a');
  a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function exportAction(fn, requireFit = true) {
  try {
    if (!fitIndices.length) throw new Error('Select at least one input element to export.');
    if (requireFit && !results[algorithm]) throw new Error('Fit the selected objects before exporting.');
    const warning = await fn(); if (warning) message(warning); else updateMessage();
  }
  catch (e) { message(`Export failed: ${e.message}`); }
}
$('dlJson').onclick = () => exportAction(() => download(JSON.stringify({
  algorithm, params, polylines: fittedJsonObjects(data, fitIndices, results[algorithm], sourceShape),
}, null, 2), 'fit.json', 'application/json'));
$('dlIn').onclick = () => exportAction(() => {
  if (source3dm) {
    return loadRhino3dm().then((rhino) => {
      const result = exportInput3dm(rhino, source3dm, data, fitIndices);
      download(result.bytes, 'input-subset.3dm', 'application/octet-stream');
      return result.warnings.join(' ');
    });
  }
  if (sourceShape) {
    const result = zipInputSubset(sourceShape, sourceDbf, data, fitIndices, sourceCompanions, 'input');
    download(result.archive, 'input.zip', 'application/zip');
    return result.warnings.join(' ');
  }
  download(zipShapefile(fitIndices.map((i) => ({ parts: [data[i].pts], attrs: { PLINE: i + 1 } })), FIT_FIELDS, null, 'input'), 'input.zip', 'application/zip');
}, false);
$('dlFit').onclick = () => exportAction(() => {
  if (source3dm) {
    return loadRhino3dm().then((rhino) => {
      const result = exportFitted3dm(rhino, source3dm, data, fitIndices, results[algorithm], params.tol);
      download(result.bytes, 'fitted.3dm', 'application/octet-stream');
      return result.warnings.join(' ');
    });
  }
  const records = fittedShapeRecords(data, fitIndices, results[algorithm], sourceShape);
  const result = zipShapefile(records, FIT_FIELDS, prj, 'fit', {
    sourceDbf, companions: sourceCompanions, sourceShapeType: sourceShape?.shapeType,
    shapeType: sourceShape && [5, 15, 25].includes(sourceShape.shapeType) ? 5 : 3, returnWarnings: true,
  });
  download(result.archive, 'fit.zip', 'application/zip');
  return result.warnings.join(' ');
});

$('file').addEventListener('change', async (event) => {
  try {
    const files = Array.from(event.target.files), zip = files.find((f) => f.name.toLowerCase().endsWith('.zip'));
    let entries;
    if (zip) entries = await readZip(await zip.arrayBuffer());
    else entries = await Promise.all(files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
    const threeDmFiles = entries.filter((f) => f.name.toLowerCase().endsWith('.3dm'));
    const shapes = entries.filter((f) => f.name.toLowerCase().endsWith('.shp'));
    if (threeDmFiles.length) {
      if (threeDmFiles.length !== 1 || shapes.length) throw new Error('Select one 3DM file or one shapefile, not both.');
      const file = threeDmFiles[0], rhino = await loadRhino3dm(), parsed = read3dm(rhino, file.data);
      if (!parsed.polylines.length) {
        throw new Error(parsed.warnings.join(' ') || 'This 3DM file has no supported horizontal curves to fit.');
      }
      setData(parsed.polylines, file.name, null, null, null, [], {
        bytes: file.data.slice(), unitName: parsed.unitName, unsupportedCount: parsed.unsupportedCount,
        coordinatePrecision: parsed.coordinatePrecision, warnings: parsed.warnings,
      });
      return;
    }
    if (shapes.length !== 1) throw new Error('Select exactly one .shp file (or a zip containing one).');
    const shp = shapes[0], stem = shp.name.slice(0, -4), lowerStem = stem.toLowerCase();
    const sourceShape = parseShp(shp.data.buffer.slice(shp.data.byteOffset, shp.data.byteOffset + shp.data.byteLength));
    const dbfEntry = entries.find((f) => f.name.toLowerCase() === `${lowerStem}.dbf`);
    const sourceDbf = dbfEntry
      ? parseDbf(dbfEntry.data.buffer.slice(dbfEntry.data.byteOffset, dbfEntry.data.byteOffset + dbfEntry.data.byteLength))
      : null;
    if (sourceDbf && sourceDbf.records.length !== sourceShape.records.length) {
      throw new Error(`The DBF has ${sourceDbf.records.length} rows but the SHP has ${sourceShape.records.length} records; their attributes cannot be safely matched.`);
    }
    const companions = entries.filter((f) => f.name.toLowerCase().startsWith(`${lowerStem}.`))
      .filter((f) => !['.shp', '.shx', '.dbf'].includes(f.name.slice(stem.length).toLowerCase()))
      .map((f) => ({ suffix: f.name.slice(stem.length), data: f.data }));
    const projection = companions.find((f) => f.suffix.toLowerCase() === '.prj');
    setData(sourceShape.polylines, shp.name, projection?.data || null, sourceShape, sourceDbf, companions);
  } catch (e) { message(`Upload failed: ${e.message}`); }
  finally { event.target.value = ''; }
});
document.querySelector('.upload').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    $('file').click();
  }
});

async function tune(keys, objectIndex = null) {
  if (tuning || fitting) return;
  if (objectIndex === null && !fitIndices.length) { $('tuneMsg').textContent = 'Select at least one input element to tune.'; return; }
  tuning = true; updateControls();
  const startRevision = revision;
  const targets = objectIndex === null ? selectedPolylines() : [data[objectIndex]];
  const tuned = [];
  try {
    for (const key of keys) {
      const objectName = objectIndex === null ? '' : `${data[objectIndex].name || `Polyline ${objectIndex + 1}`} · `;
      $('tuneMsg').textContent = `Tuning ${objectName}${ALGORITHMS[key].name}…`;
      const base = objectIndex === null ? paramsByAlgo[key] : (paramsByObject.get(objectIndex)?.[key] || paramsByAlgo[key]);
      const result = await runWorker('tune', { algorithm: key, polylines: targets, params: { ...base }, unit },
        (progress) => { $('tuneProg').value = progress; });
      if (revision !== startRevision) return;
      tuned.push({ key, result });
    }
    for (const { key, result } of tuned) {
      if (objectIndex === null) paramsByAlgo[key] = result.params;
      else { objectParams(objectIndex, key); paramsByObject.get(objectIndex)[key] = result.params; }
      if (key === algorithm && (objectIndex === null ? parameterObjectIndex === null : parameterObjectIndex === objectIndex)) {
        params = result.params;
      }
    }
    if (objectIndex === null) $('tuneMsg').textContent = 'Tuning complete. Press Fit selected objects to apply the new settings.';
    else $('tuneMsg').textContent = `${data[objectIndex].name || `Polyline ${objectIndex + 1}`} tuned; press Fit selected objects to apply the new settings.`;
    renderParameterScopes(); setupParameters(); invalidateFits();
  } catch (e) { $('tuneMsg').textContent = e.message === 'Stopped' ? 'Tuning stopped.' : `Tuning failed: ${e.message}`; }
  finally {
    tuning = false; updateMessage(); updateControls();
  }
}
$('btnSynth').onclick = () => setData(generateSynthetic(synth), 'Synthetic');
$('addSelected').onclick = () => setIncluded(new Set([...included, ...selectedObjects]));
$('removeSelected').onclick = () => setIncluded(new Set([...included].filter((i) => !selectedObjects.has(i))));
$('selectAll').onclick = () => setIncluded(new Set(data.map((_, i) => i)));
$('selectNone').onclick = () => setIncluded(new Set());
$('fit').onclick = compute;
$('fitStop').onclick = cancelWorker;
$('paramScope').onchange = () => {
  parameterObjectIndex = $('paramScope').value === '' ? null : Number($('paramScope').value);
  params = paramsForScope(); setupParameters(); updateControls();
};
$('btnReset').onclick = () => {
  if (parameterObjectIndex === null) {
    params = defaultParams(unit); paramsByAlgo[algorithm] = params;
  } else {
    const overrides = paramsByObject.get(parameterObjectIndex);
    if (overrides) {
      delete overrides[algorithm];
      if (!Object.keys(overrides).length) paramsByObject.delete(parameterObjectIndex);
    }
    params = paramsForScope();
  }
  renderParameterScopes(); setupParameters(); invalidateFits();
};
$('tuneSel').onclick = () => tune([algorithm]);
$('tuneAll').onclick = () => tune(Object.keys(ALGORITHMS));
$('tuneObject').onclick = () => {
  if (parameterObjectIndex === null) { $('tuneMsg').textContent = 'Choose an object in “Fit settings for” before tuning one object.'; return; }
  tune([algorithm], parameterObjectIndex);
};
$('resetObject').onclick = () => {
  if (parameterObjectIndex === null) return;
  paramsByObject.delete(parameterObjectIndex); params = paramsForScope();
  $('tuneMsg').textContent = 'Object-specific settings cleared; global defaults are restored for this object.';
  renderParameterScopes(); setupParameters(); invalidateFits();
};
$('tuneStop').onclick = cancelWorker;
$('showPoints').onchange = draw;
for (const tab of [$('comparisonTab'), $('propertiesTab')]) {
  tab.onclick = () => {
    for (const other of [$('comparisonTab'), $('propertiesTab')]) {
      const active = other === tab;
      other.setAttribute('aria-selected', String(active)); other.tabIndex = active ? 0 : -1;
      $(other.getAttribute('aria-controls')).hidden = !active;
    }
  };
  tab.onkeydown = (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const other = tab === $('comparisonTab') ? $('propertiesTab') : $('comparisonTab');
    other.click(); other.focus();
  };
}
window.addEventListener('resize', draw);
setupSynthetic(); setData(generateSynthetic(synth), 'Synthetic');
