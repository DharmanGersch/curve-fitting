# curve-fitting

Fast, practical **minimal-segment arc and line fitting** for noisy polylines.

The input polylines are 2D plan sections (horizontal slices) through 3D scans of large architectural
spaces: long walls, rounded corners, columns and curved partitions, sampled with sensor noise and the
occasional outlier. The goal is to replace thousands of scan points with the **fewest lines and circular
arcs** that stay within a user-set deviation, quickly enough to run interactively on whole floor plans.

**Live demo:** https://dharmangersch.github.io/curve-fitting/

## Algorithms compared

All three share one O(1)-per-candidate moment-based fitter (total least squares lines, Kasa circle fit
refined with Gauss–Newton) and the same acceptance rule (max deviation, with an outlier allowance).

| Algorithm | Idea | Trade-off |
|-----------|------|-----------|
| **Greedy grow** | Extend each segment from the last vertex until it fails | Fastest, not minimal |
| **Split & merge** | Recursively split at the farthest point, then merge neighbours | Very fast, good counts |
| **Optimal DP** | Dynamic programming over all break points | Minimal segment count, slowest |

On the built-in synthetic scene, the DP recovers the ground-truth primitive count at the default tolerance.

## The web app

A static site (no build step, no dependencies):

- Synthetic noisy scene loaded by default (noise, outliers, spacing and seed are adjustable).
- **Upload** `.shp` (or a `.zip` containing one) polyline/polygon shapefiles; **download** the fitted result
  as a zipped shapefile (arcs discretised, with `TYPE`/`RADIUS`/`SWEEP_DEG`/`MAX_ERR` attributes), as JSON
  with true arc parameters, or the input as a shapefile.
- Sliders for every algorithm parameter; parameter scales adapt to the data extent (any unit).
- **Auto-tune**: random search plus local refinement finds the parameters giving the fewest segments within
  your deviation budget.
- **Animation**: step through (or play) how each algorithm grows, tests, splits, merges and commits
  segments on a chosen polyline.
- Live comparison table: segments, lines/arcs, RMS and max error, time.

## Run locally

```sh
npm start        # serves http://localhost:8000 (python http.server)
npm test         # node --test
```

## Layout

- `src/fitting.js` – fitter and the three algorithms (with step recording)
- `src/tune.js` – auto-tuning
- `src/shapefile.js`, `src/zip.js` – shapefile/DBF/zip IO
- `src/synthetic.js` – synthetic scene generator
- `src/app.js`, `index.html`, `style.css` – UI
