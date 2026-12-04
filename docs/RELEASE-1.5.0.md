# 1.5.0 — the pseudo-2D route: describe a plate, get a 2D case

A plate with holes is the cheapest way to study a pore-scale packing, but building it by hand is a long
chain: extrude the geometry, mesh the 3D slab, extrude one layer, split the regions, retype the plate
faces. 1.5.0 turns that chain into one route plus an interview, with the exp-029 case as a byte-level
reference.

## What changed

| Area | Before | Now |
|---|---|---|
| Pseudo-2D geometry | hand-made CadQuery scripts | `stl_generate({family: "pseudo2d-slab"})` — a CadQuery package of 10 STL, verified against the exp-029 reference areas to $10^{-3}$; sections `circle`, `square`, `pentagon`, `hexagon` |
| Packings | one diameter, alternating rows | `holes.layout` — bands (`fromMm`/`toMm` are row centres, emergent thickness), per-band z window, `graded` diameter (linear / power / log / exp) and `random` radii; bodies never touch, the generator refuses otherwise |
| Route | `snappy` only | `pseudo2d` — writes `blockMeshDict`, `snappyHexMeshDict`, `meshQualityDict`, `surfaceFeatureExtractDict`, `fvSchemes`, `fvSolution`, `decomposeParDict`, `controlDict` from a spec; keeps cellZones, runs `extrudeMesh` + `splitMeshRegions` for the 2D stage |
| Interview | none | `mesh_interview` asks one question at a time (plate → task → layers → mesh → quality → extrusion), validates, refuses a touching packing, and returns a side-view SVG plus the spec for `mesh_build` |
| Empty (2D) variant | none | `mesh_build({extrude: true, empty: true})` extrudes, splits, keeps the fluid region, retypes the plate faces to `empty` and the body interfaces to `wall` — a genuine one-cell mesh (`Mesh has 2 geometric (non-empty/wedge) directions`) |

## Evidence

- Reference 3D case (exp-029 geometry, plate 0.5 × 1.4 × 64.196907 mm, 25 bodies): **249 306 cells**,
  26 cellZones, 25 faceZones, layers **17 760 / 17 760** (100 %), gate **PASS** — max non-ortho
  **48.2266°**, skewness 0.5598, min volume $1.6895\cdot10^{-5}$ mm³, 61.2 s (np 1).
- 2D stage on the same case: **21 356 cells** → 26 regions, fluid **16 846 cells / 30 patches**, gate
  **PASS** — 48.0033°, skewness 1.6369, min volume $6.0324\cdot10^{-5}$ mm³, extrude + split 2.6 s
  (exp-029: 21 362 / 16 846 cells — the 6-cell difference comes from the STL bbox pad).
- Empty variant: **16 846 cells**, two `empty` patches of 16 846 faces each, 25 `wall` hole patches,
  gate **PASS** — 48.0033°, skewness 1.6369.
- Polygon sections close the analytic package for every shape (square 5.000000, pentagon 5.944103,
  hexagon 6.495191 mm² at $r = 0.5$, wall 14.142136 / 14.632579 / 15.000000 mm).
- Suite: **145 tests, 139 pass, 6 skipped, 0 fail** (the skips are the CadQuery runs when the toolkit
  checkout has no project `.venv`).

## Known limit

A dense two-band packing (48 bodies, gap 0.4 mm, plate 12 × 30 mm) meshes to 51 778 cells but the
`project` gate still **FAILs** on quality (max non-ortho 65.52°, skewness 2.21, layer coverage 67 %).
Raising the surface level to `(2 5)` changed nothing — snappy only refines where the surface demands
it, so the cell count has to come from the background mesh. The interview and the route are unaffected;
the tuning of a dense packing is a separate study.
