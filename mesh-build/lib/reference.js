/**
 * mesh-build/lib/reference.js — the pseudo-2D reference (exp-029) as data, plus the
 * invariant checker that any STL package and any mesh must pass.
 *
 * The numbers live in data/reference/pseudo2d_exp029.json and are never recomputed
 * "from memory": `analytic` is derived here from `geometry`, `measured` was taken
 * from the reference STLs with stl_check. A test compares the two.
 *
 * Used by:
 *   - test/pseudo2d-reference.test.mjs (Ф0);
 *   - the STL generator check (Ф1) — the produced package must satisfy the same invariants;
 *   - mesh_interview's `reference_check` (Ф4) — only when task/dimensions match.
 * @module mesh-build/lib/reference
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const REFERENCE_SCHEMA = 'pseudo2d-reference/1'
export const REFERENCE_FILE = 'pseudo2d_exp029.json'

/** Read the reference fixture from a plugin data directory (…/data). */
export function loadPseudo2dReference(dataDir) {
  const file = join(dataDir, 'reference', REFERENCE_FILE)
  const ref = JSON.parse(readFileSync(file, 'utf8'))
  if (ref.schema !== REFERENCE_SCHEMA) {
    throw new Error(`${file}: schema ${ref.schema ?? '<none>'} is not ${REFERENCE_SCHEMA}`)
  }
  return ref
}

/**
 * Analytic values of a slab with N through-holes whose axes are normal to the plate
 * and whose centres lie on the two y planes (the exp-029 topology: half a body in
 * the plate).
 *
 * geometry: { plate:{thickness,width,length}, holes:{count,diameter} }
 */
export function analyticPseudo2d(geometry) {
  const t = geometry.plate.thickness
  const w = geometry.plate.width
  const l = geometry.plate.length
  const n = geometry.holes.count
  const r = (geometry.holes.diameter ?? 2 * geometry.holes.radius) / 2
  const plateVolume = t * w * l
  const plateArea = w * l
  const solidVolume = n * (Math.PI * r * r / 2) * t
  const wallArea = n * Math.PI * r * t
  const capArea = n * (Math.PI * r * r / 2)
  return {
    plate_volume: plateVolume,
    plane_area: plateArea,
    solid_volume: solidVolume,
    wall_area: wallArea,
    cap_area_per_plane: capArea,
    fluid_area_per_plane: plateArea - capArea,
    fluid_volume: plateVolume - solidVolume,
    inlet_area: t * w,
    symmetry_fluid_area: 2 * t * l - n * 2 * r * t,
    symmetry_solid_area: n * 2 * r * t,
    fluid_zone_area: wallArea + 2 * (plateArea - capArea) + 2 * (t * w) + (2 * t * l - n * 2 * r * t)
  }
}

function relDiff(a, b) {
  const scale = Math.max(Math.abs(a), Math.abs(b), Number.MIN_VALUE)
  return Math.abs(a - b) / scale
}

function area(ref, name) {
  const entry = ref.stl?.measured?.[name]
  if (!entry || typeof entry.area !== 'number') throw new Error(`reference: no measured area for STL "${name}"`)
  return entry.area
}

function volume(ref, name) {
  const entry = ref.stl?.measured?.[name]
  if (!entry || typeof entry.volume !== 'number') throw new Error(`reference: no measured volume for STL "${name}"`)
  return entry.volume
}

/**
 * Check the reference fixture against its own analytic values and invariants.
 * Pure arithmetic: no files, no OpenFOAM — this is the Ф0 test body and the
 * acceptance rule reused later by the STL generator.
 *
 * Returns { ok, checks:[{id, statement, ok, detail}], failures:[ids], analytic }.
 */
export function checkPseudo2dInvariants(ref) {
  const analytic = analyticPseudo2d(ref.geometry)
  const checks = []
  const add = (id, statement, ok, detail) => checks.push({ id, statement, ok, detail })

  // The fixture's analytic block must be the same arithmetic (no hand-typed drift).
  const analyticDrift = []
  for (const [key, value] of Object.entries(analytic)) {
    const stored = ref.analytic?.[key]
    if (typeof stored !== 'number') { analyticDrift.push(`${key} missing`); continue }
    if (relDiff(stored, value) > 1e-12) analyticDrift.push(`${key}: stored ${stored} vs derived ${value}`)
  }
  add('analytic-block', 'analytic в фикстуре = формулы из geometry', analyticDrift.length === 0,
    analyticDrift.length ? analyticDrift.join('; ') : 'совпадает')

  // The measured package must reproduce the analytic geometry within tessellation error.
  const tol = 1e-3
  const pairs = [
    ['wall-area', 'wall_area', 'fluid_to_solid'],
    ['cap-area', 'cap_area_per_plane', 'back_side_solid'],
    ['fluid-cap-area', 'fluid_area_per_plane', 'back_side_fluid'],
    ['fluid-zone-volume', 'fluid_volume', 'fluid_zone'],
    ['symmetry-fluid-area', 'symmetry_fluid_area', 'symmetry_fluid'],
    ['symmetry-solid-area', 'symmetry_solid_area', 'symmetry_solid'],
    ['inlet-area', 'inlet_area', 'inlet_fluid'],
    ['outlet-area', 'inlet_area', 'outlet_fluid']
  ]
  for (const [id, key, stl] of pairs) {
    const measured = stl === 'fluid_zone' ? volume(ref, stl) : area(ref, stl)
    const expected = analytic[key]
    const diff = relDiff(measured, expected)
    add(id, `measured ${stl} ≈ analytic ${key}`, diff <= tol,
      `${typeof measured === 'number' ? measured : '?'} vs ${expected} (rel ${diff.toExponential(2)})`)
  }

  // plate split on one plane: fluid + solid = W·L
  const split = area(ref, 'back_side_fluid') + area(ref, 'back_side_solid')
  add('plane-split', 'A(back_side_fluid) + A(back_side_solid) = W·L',
    relDiff(split, analytic.plane_area) <= tol,
    `${split} vs ${analytic.plane_area} (rel ${relDiff(split, analytic.plane_area).toExponential(2)})`)

  // both plate faces carry the same areas (up to sign in the mesh)
  for (const [a, b] of [['front_side_fluid', 'back_side_fluid'], ['front_side_solid', 'back_side_solid']]) {
    const diff = relDiff(area(ref, a), area(ref, b))
    add(`face-${a}`, `A(${a}) = A(${b})`, diff <= tol, `rel ${diff.toExponential(2)}`)
  }

  // fluid + solid = plate volume (solid from the analytic block, fluid measured)
  const total = volume(ref, 'fluid_zone') + analytic.solid_volume
  add('fluid-plus-solid', 'V(fluid_zone) + V(solid) = t·W·L',
    relDiff(total, analytic.plate_volume) <= tol,
    `${total} vs ${analytic.plate_volume} (rel ${relDiff(total, analytic.plate_volume).toExponential(2)})`)

  // two symmetry sheets together cover both y planes minus the solid cut
  const symTotal = area(ref, 'symmetry_fluid') + area(ref, 'symmetry_solid')
  add('symmetry-split', 'A(symmetry_fluid) + A(symmetry_solid) = 2·t·L',
    relDiff(symTotal, 2 * analytic.inlet_area * ref.geometry.plate.length / ref.geometry.plate.width) <= tol,
    `${symTotal} vs ${2 * ref.geometry.plate.thickness * ref.geometry.plate.length}`)

  // file contract
  const files = ref.stl?.files ?? []
  add('file-count', 'ровно 10 STL с именами из спецификации',
    files.length === 10 && new Set(files).size === 10,
    `${files.length} files`)

  // watertightness: only fluid_zone is closed
  const closed = ref.stl?.measured?.fluid_zone?.watertight === true
  add('fluid-zone-watertight', 'fluid_zone watertight', closed, `watertight=${ref.stl?.measured?.fluid_zone?.watertight}`)

  const failures = checks.filter((c) => !c.ok).map((c) => c.id)
  return { ok: failures.length === 0, checks, failures, analytic }
}
