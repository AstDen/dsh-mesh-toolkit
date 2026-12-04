import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  PSEUDO2D_SURFACES,
  buildPseudo2dCase,
  describeSpec,
  fluidSeedPoint,
  specFromDocument,
  stripToFluidRegion,
} from '../lib/pseudo2d.js'
import { PACKAGE_ROOT } from '../lib/common.js'

const PRESET = join(PACKAGE_ROOT, '..', 'mesh-stl', 'generators', 'presets', 'pseudo2d', 'slab-holes-exp029.json')
const document = JSON.parse(readFileSync(PRESET, 'utf8'))
const spec = specFromDocument(document)
const root = mkdtempSync(join(PACKAGE_ROOT, '.cache-pseudo2d-case-'))

test.after(() => rmSync(root, { recursive: true, force: true }))

function readDict(name) {
  return readFileSync(join(root, 'system', name), 'utf8')
}

test('the spec normalizes the exp-029 preset', () => {
  assert.equal(spec.bodies.length, 25)
  assert.equal(spec.cells.join('x'), '3x6x202')
  assert.match(describeSpec(spec), /25 bodies.*plate 0\.5 x 1\.4 x 64\.196907 mm/)
  // mm stays mm: the dictionaries are written in the case unit system, no silent scale.
  assert.equal(spec.factor.length, 1)
})

test('the fluid seed point is clear of every body', () => {
  const [x, y, z] = fluidSeedPoint(spec)
  assert.ok(x > 0 && x < spec.plate.thickness)
  assert.ok(y > 0 && y < spec.plate.width)
  assert.ok(z > 0 && z < spec.plate.length)
  for (const b of spec.bodies) {
    assert.ok(Math.hypot(y - b.y, z - b.z) > b.radius, `seed (${y}, ${z}) is inside ${b.name}`)
  }
})

test('buildPseudo2dCase writes the complete dictionary set', () => {
  const report = buildPseudo2dCase(document, root)
  assert.ok(report.files.includes('system/extrudeMeshDict'), 'the case report does not list extrudeMeshDict')
  for (const name of [
    'blockMeshDict', 'snappyHexMeshDict', 'meshQualityDict', 'surfaceFeatureExtractDict',
    'fvSchemes', 'fvSolution', 'decomposeParDict', 'controlDict', 'extrudeMeshDict',
  ]) {
    assert.ok(statSync(join(root, 'system', name)).size > 0, `${name} is missing`)
  }
  assert.match(readDict('blockMeshDict'), /hex \(0 1 2 3 4 5 6 7\) \(3 6 202\)/)
  assert.match(readDict('fvSchemes'), /limited corrected 0\.33/)
  assert.match(readDict('fvSolution'), /cellDisplacement/)
  assert.match(readDict('decomposeParDict'), /numberOfSubdomains\s+1;/)
  assert.match(readDict('extrudeMeshDict'), /mergeFaces\s+false;/)
  assert.match(readDict('blockMeshDict'), /scale\s+1;/)
})

test('snappyHexMeshDict follows the reference contract', () => {
  const dict = readDict('snappyHexMeshDict')
  assert.match(dict, /^type castellatedBufferLayer;$/m)
  assert.match(dict, /castellatedMesh true;/)
  assert.match(dict, /addLayers true;/)
  // the buffer-layer machinery without which the run dies on snapControls
  assert.match(dict, /_meshMotionSolver/)
  assert.match(dict, /solver displacementPointSmoothing;/)
  // one geometry entry per surface, and each names itself
  for (const surface of PSEUDO2D_SURFACES) {
    assert.match(dict, new RegExp(`file "${surface.name}\\.stl";`), `${surface.name} is not in geometry`)
    assert.match(dict, new RegExp(`name ${surface.name};`), `${surface.name} does not set name`)
  }
  // levels: fluid planes 2 2, solid caps 0 0 (exp-029), interface 2 3
  assert.match(dict, /fluid_to_solid\s*\{\s*level \(2 3\);/)
  assert.match(dict, /back_side_solid\s*\{\s*level \(0 0\);/)
  assert.match(dict, /back_side_fluid\s*\{\s*level \(2 2\);/)
  assert.match(dict, /symmetry_fluid\s*\{\s*level \(0 0\);/)
  // one zone per body plus the fluid
  assert.equal(spec.expected.zones, 26)
  assert.match(dict, /fluid_zone\s*\{\s*mode inside;\s*levels \(\(2 2\)\);/)
})

test('quality thresholds are absolute volumes in the case unit system', () => {
  const quality = readDict('meshQualityDict')
  assert.match(quality, /#includeEtc "caseDicts\/meshQualityDict"/)
  assert.match(quality, /minVol 1e-07;/)
  assert.ok(spec.expected.minVol > 0)
  // the same geometry in metres carries the same physics with a 1e-9 smaller minVol
  const metres = specFromDocument({ ...document, mesh: { ...document.mesh, units: 'm' } })
  assert.equal(metres.factor.length, 0.001)
  assert.ok(Math.abs(metres.expected.minVol / spec.expected.minVol - 1e-9) / 1e-9 < 1e-3, 'minVol did not follow the units')
})

test('empty extraction writes a one-cell 2D case without a solid region', () => {
  const emptySpec = specFromDocument({ ...document, mesh: { ...document.mesh, extrusion: { mode: 'empty' } } })
  assert.equal(emptySpec.extrusion.mode, 'empty')
  assert.equal(emptySpec.cells[0], 1, 'a 2D case is one cell thick')
  assert.equal(emptySpec.domain.min[0], 0)
  assert.equal(emptySpec.domain.max[0], emptySpec.plate.thickness)
  assert.equal(emptySpec.expected.zones, 26)

  const dir = join(root, 'empty')
  const built = buildPseudo2dCase(emptySpec, dir)
  assert.ok(!built.files.includes('system/extrudeMeshDict'), 'a 2D case needs no extrusion')

  const mesh = readFileSync(join(dir, 'system', 'blockMeshDict'), 'utf8')
  assert.doesNotMatch(mesh, /world/, 'the single-region 2D case has named patches, not world')
  for (const name of ['back_side_fluid', 'front_side_fluid']) {
    assert.match(mesh, new RegExp(`${name}\\s*\\{\\s*type empty;`), `${name} must be an empty patch`)
  }
  assert.match(mesh, /inlet_fluid\s*\{\s*type patch;/)
  assert.match(mesh, /outlet_fluid\s*\{\s*type patch;/)
  assert.match(mesh, /symmetry_fluid\s*\{\s*type symmetry;/)

  const snappy = readFileSync(join(dir, 'system', 'snappyHexMeshDict'), 'utf8')
  assert.match(snappy, /addLayers false;/)
  const geometry = snappy.slice(snappy.indexOf('geometry'), snappy.indexOf('castellatedMeshControls'))
  assert.match(geometry, /fluid_to_solid/)
  for (const name of ['back_side_fluid', 'front_side_fluid', 'inlet_fluid', 'outlet_fluid', 'symmetry_fluid', 'fluid_zone']) {
    assert.doesNotMatch(geometry, new RegExp(`${name}\\s*\\{#|file "${name}\\.stl"`), `${name} must not be snapped in the 2D case`)
  }
  assert.match(snappy, /refinementRegions\n    \{\n    \}/, 'snappy reads the dictionary, so the empty block stays')
  assert.doesNotMatch(snappy, /fluid_zone\n        \{/, 'there is no solid region to protect')
  // one location only: the fluid seed
  const locations = snappy.slice(snappy.indexOf('locationsInMesh'), snappy.indexOf('allowFreeStandingZoneFaces'))
  assert.equal(locations.split('\n').filter((l) => l.trim().startsWith('(') && l.includes('fluid')).length, 1)
})

test('stripToFluidRegion keeps the fluid region and makes a real 2D boundary', () => {
  const dir = join(root, 'strip')
  for (const [region, patches] of [
    ['fluid', `    back_side_fluid\n    {\n        type            symmetry;\n        nFaces          100;\n        startFace       9;\n    }\n    front_side_fluid\n    {\n        type            symmetry;\n        nFaces          100;\n        startFace       109;\n    }\n    fluid_to_solid_particle_0_0\n    {\n        type            mappedWall;\n        sampleMode      nearestPatchFace;\n        nFaces          8;\n        startFace       209;\n    }\n`],
    ['solid_particle_0_0', `    solid_particle_0_0_to_fluid\n    {\n        type            mappedWall;\n        nFaces          8;\n        startFace       9;\n    }\n`],
  ]) {
    mkdirSync(join(dir, 'constant', region, 'polyMesh'), { recursive: true })
    writeFileSync(join(dir, 'constant', region, 'polyMesh', 'boundary'), `3\n(\n${patches})\n`)
  }
  mkdirSync(join(dir, '0', 'fluid'), { recursive: true })
  mkdirSync(join(dir, '0', 'solid_particle_0_0'), { recursive: true })
  const result = stripToFluidRegion(dir, { fluidName: 'fluid' })
  assert.deepEqual(result.removedRegions, ['solid_particle_0_0'])
  assert.equal(existsSync(join(dir, 'constant', 'solid_particle_0_0')), false, 'the solid region is gone')
  assert.equal(existsSync(join(dir, '0', 'solid_particle_0_0')), false, 'its 0/ fields are gone')
  const boundary = readFileSync(join(dir, 'constant', 'fluid', 'polyMesh', 'boundary'), 'utf8')
  assert.match(boundary, /back_side_fluid\n    \{\n        type            empty;\n        nFaces          100;/)
  assert.match(boundary, /front_side_fluid\n    \{\n        type            empty;/)
  assert.match(boundary, /fluid_to_solid_particle_0_0\n    \{\n        type            wall;\n        nFaces          8;/)
  assert.doesNotMatch(boundary, /mappedWall|sampleMode/, 'wall patches need no mapping keys')
})
