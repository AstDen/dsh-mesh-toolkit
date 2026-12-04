import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import {
  REFERENCE_SCHEMA,
  analyticPseudo2d,
  checkPseudo2dInvariants,
  loadPseudo2dReference,
} from '../lib/reference.js'
import { PACKAGE_ROOT } from '../lib/common.js'

const DATA = join(PACKAGE_ROOT, 'data')
const ref = loadPseudo2dReference(DATA)

test('reference fixture declares its schema and the exp-029 source', () => {
  assert.equal(ref.schema, REFERENCE_SCHEMA)
  assert.equal(ref.units, 'mm')
  assert.match(ref.source.experiment, /exp-029_pseudo2d-slab$/)
  assert.equal(ref.geometry.plate.thickness, 0.5)
  assert.equal(ref.geometry.plate.width, 1.4)
  assert.equal(ref.geometry.plate.length, 64.196907)
  assert.equal(ref.geometry.holes.count, 25)
  assert.equal(ref.geometry.holes.diameter, 2)
})

test('analytic values follow from the geometry (no hand-typed drift)', () => {
  const a = analyticPseudo2d(ref.geometry)
  // plate 0.5 x 1.4 x 64.196907 mm
  assert.ok(Math.abs(a.plate_volume - 44.9378349) < 1e-9)
  assert.ok(Math.abs(a.plane_area - 89.8756698) < 1e-9)
  // 25 half-cylinders r = 1, height = 0.5
  assert.ok(Math.abs(a.solid_volume - 19.634954084936208) < 1e-12)
  assert.ok(Math.abs(a.wall_area - 39.269908169872416) < 1e-12)
  assert.ok(Math.abs(a.cap_area_per_plane - 39.269908169872416) < 1e-12)
  assert.ok(Math.abs(a.fluid_area_per_plane - 50.605761630127584) < 1e-12)
  assert.ok(Math.abs(a.fluid_volume - 25.302880815063784) < 1e-12)
  // two symmetry sheets = 2·t·L − N·d·t ; the solid cut is N·d·t
  assert.ok(Math.abs(a.symmetry_fluid_area - 39.196907) < 1e-9)
  assert.ok(Math.abs(a.symmetry_solid_area - 25) < 1e-12)
  assert.ok(Math.abs(a.inlet_area - 0.7) < 1e-12)
})

test('all reference invariants pass on the measured exp-029 package', () => {
  const result = checkPseudo2dInvariants(ref)
  assert.deepEqual(result.failures, [], `failed invariants: ${result.failures.join(', ')}`)
  assert.equal(result.ok, true)
  assert.ok(result.checks.length >= 15, `expected the full check set, got ${result.checks.length}`)
})

test('the 10 STL names and the watertight contract are the ones exp-029 shipped', () => {
  assert.equal(ref.stl.files.length, 10)
  assert.deepEqual(ref.stl.files.slice().sort(), [
    'back_side_fluid', 'back_side_solid',
    'fluid_to_solid', 'fluid_zone',
    'front_side_fluid', 'front_side_solid',
    'inlet_fluid', 'outlet_fluid',
    'symmetry_fluid', 'symmetry_solid',
  ])
  assert.equal(ref.stl.measured.fluid_zone.watertight, true)
  for (const name of ref.stl.files.filter((n) => n !== 'fluid_zone')) {
    assert.equal(ref.stl.measured[name].watertight, false, `${name} must be an open sheet`)
  }
})

test('the mesh reference numbers are the measured exp-029 ones', () => {
  assert.equal(ref.mesh3d.cells, 249404)
  assert.equal(ref.mesh3d.layers_extruded, 17760)
  assert.equal(ref.mesh3d.layers_total, 17760)
  assert.equal(ref.mesh3d.illegal_faces, 0)
  assert.equal(ref.mesh3d.gate.verdict, 'PASS')
  assert.ok(Math.abs(ref.mesh3d.max_non_ortho_deg - 48.07394696) < 1e-6)

  assert.equal(ref.mesh2d.extruded_cells, 21362)
  assert.equal(ref.mesh2d.regions, 26)
  assert.equal(ref.mesh2d.fluid.cells, 16846)
  assert.equal(ref.mesh2d.fluid.patches, 30)
  assert.equal(ref.mesh2d.fluid.gate, 'PASS')
  assert.ok(Math.abs(ref.mesh2d.fluid.max_non_ortho_deg - 47.99128) < 1e-6)
})

test('a deliberately broken measurement is reported, not ignored', () => {
  const broken = JSON.parse(JSON.stringify(ref))
  broken.stl.measured.back_side_fluid.area *= 1.2
  const result = checkPseudo2dInvariants(broken)
  assert.equal(result.ok, false)
  assert.ok(result.failures.includes('plane-split'), result.failures.join(','))
})
