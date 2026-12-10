# curve-fitting

Fast, practical **minimal-segment arc and line fitting** for noisy polylines.

The input polylines are 2D plan sections (horizontal slices) through 3D scans of large architectural
spaces: long walls, rounded corners, columns and curved partitions, sampled with sensor noise and the
occasional outlier. The goal is to replace thousands of scan points with the **fewest lines and circular
arcs** that stay within a user-set deviation.

**Live demo:** https://dharmangersch.github.io/curve-fitting/

## Algorithms compared

All three share a moment-based fitter (endpoint-preserving finite line segments, Kasa circle fits
refined with Gauss–Newton). Lines and arcs are checked continuously against the input polyline,
including the gaps between vertices; no points are exempted as outliers. Arcs are checked in both
directions against each corresponding input edge. This per-edge
correspondence can reject an arc even when a different, non-adjacent input edge is nearby.
The reported maximum is a conservative deviation bound, including any connector; RMS is calculated
from vertex residuals.
Adjacent primitives are joined at nearby intersections, with tangent joins attempted when they remain
within tolerance. Arc endpoints lie on the fitted circle and may differ from the input vertices.
If no suitable join is found, a straight connector bridges the endpoints. Connectors are counted as
segments, checked against the corresponding source vertex or seam edge, shown in red, flagged in JSON,
and included in the joined output object. Noncompliant segments are refitted as source edges.
Closed input polylines are also joined at their seam.

| Algorithm | Idea | Trade-off |
|-----------|------|-----------|
| **Greedy grow** | Extend each segment from the last vertex until it fails | Fastest, not minimal |
| **Split & merge** | Recursively split at the farthest point, then merge neighbours | Very fast, good counts |
| **Dynamic programming** | Search candidate break points using weighted segment and error costs | Often fewer segments, slowest |

The DP search uses a patience limit and pruning, and its arc and error penalties affect the result;
it does not guarantee a globally minimal segment count.

## The web app

A static site (no build step or server-side dependencies):

- Follow the numbered workflow from upload through selection, algorithm, optional settings, fitting and
  download. Dynamic programming is selected by default. Open the settings menu for fitting, tuning and
  synthetic-data controls.
- Synthetic noisy scene loaded by default (noise, outliers, spacing and seed are adjustable).
- **Upload** `.shp` (or a `.zip` containing one) polyline/polygon shapefiles, or `.3dm` Rhino models; **download** fitted results
  as zipped shapefiles (arcs discretised), as native-curve 3DM files, or as JSON with true arc parameters.
  The fitted 3DM download currently requires a 3DM input; shapefile and synthetic inputs produce a
  fitted shapefile instead. Cross-format attribute-preserving 3DM conversion is not yet available.
  Each selected source object produces one joined output object; polygon records retain their rings as
  parts and open curves remain open. Shapefile `MAX_ERR` describes the maximum deviation of the
  whole fitted object. Radius and sweep metadata apply only to single arcs.
  JSON represents multipart records with a `parts` array. Selected input elements can also be exported
  in the source format. The fitting list controls fitting and every export; excluded outlines and points
  are faded in the canvas. Arc discretisation uses the remaining deviation budget and reports an error
  if too many points would be needed. Input subsets retain the
  original XY coordinates, DBF fields/values, and recognized companion metadata; fitted outputs copy the
  matching source DBF row to each generated object and add fit fields only when their names do not collide.
  `.prj`, `.qpj`, `.cpg`, `.shp.xml`, `.dbt`, `.fpt`, `.qml`, and `.sld` companions are copied unchanged.
  Spatial indexes are rebuilt or omitted with a warning, and unknown companions are named in an export
  warning. Partial polygon-ring selection and partial Z/M input export are rejected rather than exported
  with changed topology or dropped dimensions. Fitted output is XY-only; Z/M inputs are accompanied by
  an explicit warning when fitted ordinates are exported.
- For `.3dm`, horizontal line, circular-arc, polyline, and supported joined polycurve objects are selectable and fitted in their original
  project XY coordinates. Document units, source layers, and source object attributes/user strings are
  retained; fitted lines and arcs are joined into one native Rhino polycurve per input object (or a native
  circle for a complete circle). Fitted objects retain their original IDs and user strings without
  adding fit metadata. Selected-input export retains the chosen source objects and document
  context. The app is 2D: objects outside the XY plane and non-curve geometry are reported and omitted
  from exports. rhino3dm reserializes the document, so output is not byte-identical and plug-in-specific
  data not understood by rhino3dm may not survive. Fitted exports warn when a conservative floating-point
  precision estimate from large source coordinates exceeds the selected deviation. Rhino desktop
  round-tripping has not been verified.
  The browser module and WASM are statically served from the repository-relative
  `vendor/rhino3dm/` directory, so no server or build step is required on GitHub Pages; see its MIT license.
- Sliders and editable numeric fields for every algorithm parameter. Maximum deviation is a distance in
  source coordinate units; values are never automatically converted. If coordinates are in metres,
  `0.001` means 1 mm. For other coordinate systems, the number means that system's units. Default
  parameter suggestions scale to the data extent, but an entered maximum-deviation value is used directly.
- The algorithm parameter scope can be set to **global defaults** or an individual input element.
  Object-specific settings (including **Allow arcs**, minimum arc sweep/points, and maximum arc radius)
  override only that object's defaults. **Tune object** stores a tuned result for that element and algorithm;
  **Reset object settings** restores the shared defaults without changing other elements.
- Sharp turns are preserved as breakpoints, so fitted arcs cannot span detected architectural corners.
  Straight simplification keeps original endpoints and is accepted only within the maximum deviation.
- Imported objects start outside the fitting list. Select the objects to fit, add them to the list,
  choose an algorithm, and press **Fit selected objects**. Fitting runs in a worker and **Stop fitting**
  cancels it; changing the list or fit settings invalidates existing results. Input subsets can be exported
  without fitting. No fitting or tuning starts automatically on import.
- **Auto-tune**: random search plus local refinement finds parameters giving few segments within your
  deviation budget and fidelity weighting. Tune an individual object to
  avoid imposing its fit settings on other objects. Search is heuristic.
- **Input vs fitted segments** compares source edge and fitted primitive counts per object and in total.
  Closed source seams and fitted connectors count as segments; native 3DM arcs count as one source
  segment even though they are sampled for fitting. The totals are also displayed above the table.
- **Properties** shows selected Rhino objects' names, layers, colors, IDs and user strings, or DBF
  fields for selected shapefile parts. DBF text uses the `.cpg` encoding when provided; without one,
  the display assumes Windows-1252 and says so. Memo fields display their references, not memo contents.
- **Selection and navigation**: drag a window in Select mode to select objects: left-to-right requires
  full containment, while right-to-left selects crossing objects. Shift/Ctrl/Meta adds to the selection;
  Alt removes from it. Use **+** and **−** to add selected objects to or remove them from the fitting list.
  Click a list row to select its object. Drag in Pan mode or use the middle mouse button to pan; scroll to
  zoom at the cursor, or use the zoom buttons, **Fit view**, and **Zoom selected**.
  With the canvas focused, use arrow keys to pan, `+`/`-` to zoom, and `F` to fit the data.
  Click a fitted line, arc, or connector to inspect its length and (for arcs) radius; `Escape` clears
  selection. Measurements use the original input coordinate units, with no assumed metres or feet.
  Geographic coordinates remain angular units and lengths are planar, not geodesic distances.
- Toggle **Show max deviation** to draw a maximum-deviation witness for each fitted object,
  including deviations between arc and input-edge interiors.

## Run locally

```sh
npm start        # serves http://localhost:8000 (python http.server)
npm test         # node --test
```

GitHub Pages serves the files directly from the repository root; no build step is required.
Changes appear on the live site only after they reach the configured Pages source branch and deploy.

## License and attribution

This project is distributed under the [MIT License](LICENSE). It includes
[rhino3dm](https://github.com/mcneel/rhino3dm), copyright 2023 Robert McNeel & Associates,
under its own [MIT license](vendor/rhino3dm/LICENSE.txt).

## Layout

- `src/fitting.js` – fitter and the three algorithms
- `src/compute-worker.js` – cancellable fitting and tuning outside the UI thread
- `src/view.js` – viewport transforms, measurements and geometry picking
- `src/tune.js` – auto-tuning
- `src/shapefile.js`, `src/zip.js` – shapefile/DBF/zip IO
- `src/rhino3dm.js`, `vendor/rhino3dm/` – browser-side Rhino 3DM import/export and WASM runtime
- `src/synthetic.js` – synthetic scene generator
- `src/app.js`, `index.html`, `style.css` – UI
