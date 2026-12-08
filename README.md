# curve-fitting

Fast, practical **minimal-segment arc and line fitting** for noisy polylines.

The input polylines are 2D plan sections (horizontal slices) through 3D scans of large architectural
spaces: long walls, rounded corners, columns and curved partitions, sampled with sensor noise and the
occasional outlier. The goal is to replace thousands of scan points with the **fewest lines and circular
arcs** that stay within a user-set deviation, subject to the selected outlier allowance.

**Live demo:** https://dharmangersch.github.io/curve-fitting/

## Algorithms compared

All three share a moment-based fitter (total least squares lines, Kasa circle fit
refined with Gauss–Newton) and the same acceptance rule (max deviation, with an outlier allowance).
Residuals are measured against the fitted infinite line or circle; reported errors exclude allowed outliers.
Adjacent primitives are joined at nearby intersections, with tangent joins attempted when they remain
within tolerance. If no suitable join is found, a straight connector bridges the endpoints. Connectors
are counted as segments but have no assigned input points and are **not** covered by the deviation test;
they are shown in red, flagged in JSON, and exported with shapefile `TYPE` set to `join`.
Closed input polylines are also joined at their seam. Animation shows the fitting steps followed by
the final continuity pass.

| Algorithm | Idea | Trade-off |
|-----------|------|-----------|
| **Greedy grow** | Extend each segment from the last vertex until it fails | Fastest, not minimal |
| **Split & merge** | Recursively split at the farthest point, then merge neighbours | Very fast, good counts |
| **Dynamic programming** | Search candidate break points using weighted segment and error costs | Often fewer segments, slowest |

The DP search uses a patience limit and pruning, and its arc and error penalties affect the result;
it does not guarantee a globally minimal segment count.

## The web app

A static site (no build step, no dependencies):

- Synthetic noisy scene loaded by default (noise, outliers, spacing and seed are adjustable).
- **Upload** `.shp` (or a `.zip` containing one) polyline/polygon shapefiles; **download** the fitted result
  as a zipped shapefile (arcs discretised, with `TYPE`/`RADIUS`/`SWEEP_DEG`/`MAX_ERR` attributes), as JSON
  with true arc parameters, or the input as a shapefile.
- Sliders for every algorithm parameter; parameter scales adapt to the data extent (any unit).
- **Auto-tune**: random search plus local refinement finds the parameters giving the fewest segments within
  your deviation budget, subject to the outlier allowance and fidelity weighting. It is a heuristic search.
- **Animation**: step through (or play) how each algorithm grows, tests, splits, merges and commits
  segments on a chosen polyline.
- Live comparison table: segments, lines/arcs, RMS and max error, time.
- **Navigation**: drag to pan, scroll to zoom at the cursor, or use the zoom buttons and **Fit view**.
  With the canvas focused, use arrow keys to pan, `+`/`-` to zoom, and `F` to fit the data.
  Click a fitted line, arc, or connector to inspect its length and (for arcs) radius; `Escape` clears
  selection. Measurements use the original input coordinate units, with no assumed metres or feet.
  Geographic coordinates remain angular units and lengths are planar, not geodesic distances.

## Run locally

```sh
npm start        # serves http://localhost:8000 (python http.server)
npm test         # node --test
```

GitHub Pages serves the files directly from the repository root; no build step is required.
Changes appear on the live site only after they reach the configured Pages source branch and deploy.

## Layout

- `src/fitting.js` – fitter and the three algorithms (with step recording)
- `src/tune.js` – auto-tuning
- `src/shapefile.js`, `src/zip.js` – shapefile/DBF/zip IO
- `src/synthetic.js` – synthetic scene generator
- `src/app.js`, `index.html`, `style.css` – UI
