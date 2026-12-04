// PLAN-pseudo2d-route §4 (Ф1) — the STL generator of the pseudo-2D route.
//
// Runs the real CadQuery generator through `runFamily` (the same code path the
// `stl_generate` tool uses), then compares every measured sheet area with the
// exp-029 fixture in mesh-build/data/reference. The fixture is the oracle: the
// generator is allowed to differ only within the tessellation tolerance.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../lib/common.js'
import { loadRegistry, runFamily } from '../lib/generators.js'
import { loadPseudo2dReference } from '../../mesh-build/lib/reference.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = join(here, '..')
const projectRoot = join(packageRoot, '..', '..')
const python = join(projectRoot, '.venv', 'bin', 'python')
const referenceDir = join(packageRoot, '..', 'mesh-build', 'data')
const outRoot = join(projectRoot, 'stl', 'generated', `test-pseudo2d-${process.pid}`)

const config = normalizeConfig({
  projectRoot,
  python,
  workRoot: 'stl/generated',
  registry: 'stl/registry.csv',
})

/** CadQuery + trimesh live only in the project venv; skip cleanly when they do not. */
function cadqueryAvailable() {
  if (!existsSync(python)) return false
  const script = join(packageRoot, 'generators', 'pore_cell', 'gen_pseudo2d_plate.py')
  if (!existsSync(script)) return false
  const probe = spawnSync(python, ['-c', 'import cadquery, trimesh, numpy'], { timeout: 120000 })
  return probe.status === 0
}

const skip = cadqueryAvailable() ? false : 'project venv / pseudo2d generator files not available'

test('pseudo2d-slab is registered with its preset and 10 outputs', { skip }, () => {
  const registry = loadRegistry(join(config.packageRoot, 'data'))
  const family = registry.families.find((f) => f.id === 'pseudo2d-slab')
  assert.ok(family, 'family pseudo2d-slab missing from data/generators.json')
  assert.equal(family.outputs.length, 10, 'the exp-029 package has 10 STL surfaces')
  assert.equal(family.outputs.filter((o) => o.qa).length, 1, 'only fluid_zone is a closed volume')
  assert.equal(family.outputs[0].role, 'fluid')
  assert.deepEqual(family.requires, ['cadquery', 'trimesh', 'numpy'])
  assert.ok(existsSync(join(packageRoot, 'generators', 'presets', 'pseudo2d', 'slab-holes-exp029.json')))
})

test('the generator reproduces the exp-029 fixture within the tessellation tolerance', { skip }, async () => {
  const reference = loadPseudo2dReference(referenceDir)
  const registry = loadRegistry(join(config.packageRoot, 'data'))
  const family = registry.families.find((f) => f.id === 'pseudo2d-slab')
  try {
    const result = await runFamily(config, family, {
      name: 'slab-holes-exp029',
      outDir: outRoot,
      preset: 'slab-holes-exp029.json',
    })
    assert.equal(result.failure, null, `generator step failed: ${JSON.stringify(result.failure)}`)
    assert.deepEqual(result.missingOutputs, [], 'every declared STL must exist')
    assert.equal(result.files.length, 10)

    const report = JSON.parse(readFileSync(join(outRoot, 'slab-holes-exp029.generator.json'), 'utf8'))
    assert.equal(report.ok, true, `analytic invariants failed: ${JSON.stringify(report.failures)}`)
    assert.equal(report.bodies, 25, 'exp-029 has 25 half-cylinders')
    assert.equal(report.fluid_out.n_bodies, 1, 'the fluid volume is one closed shell')
    assert.equal(result.files.find((f) => f.role === 'fluid').qa.watertight, true)

    // Measured vs fixture, per surface: area is the invariant that pins the package.
    const tol = 1e-3
    for (const [name, measured] of Object.entries(reference.stl.measured)) {
      const got = report.files[name]
      assert.ok(got, `generator did not produce ${name}`)
      const rel = Math.abs(got.area_mm2 - measured.area) / Math.max(measured.area, 1e-12)
      assert.ok(rel <= tol, `${name}: area ${got.area_mm2} vs fixture ${measured.area} (rel ${rel.toExponential(2)})`)
    }
  } finally {
    rmSync(outRoot, { recursive: true, force: true })
  }
})

test('the layered preset generates a two-band packing with no touching bodies', { skip }, async () => {
  const registry = loadRegistry(join(config.packageRoot, 'data'))
  const family = registry.families.find((f) => f.id === 'pseudo2d-slab')
  try {
    const result = await runFamily(config, family, {
      name: 'slab-holes-layers',
      outDir: outRoot,
      preset: 'slab-holes-layers.json',
    })
    assert.equal(result.failure, null, `generator step failed: ${JSON.stringify(result.failure)}`)
    assert.deepEqual(result.missingOutputs, [], 'every declared STL must exist')

    const report = JSON.parse(readFileSync(join(outRoot, 'slab-holes-layers.generator.json'), 'utf8'))
    assert.equal(report.ok, true, `analytic invariants failed: ${JSON.stringify(report.failures)}`)
    // 3 rows of d=1.0 (9 bodies each) + 3 rows of d=1.6 (7 bodies each).
    assert.equal(report.bodies, 48)
    assert.equal(report.fluid_out.n_bodies, 1)

    // Bands are given by centres: 0, 1.4, 2.8 for the small band and an
    // explicit from_mm = 4.8 for the big one (independently placed).
    const ys = [...new Set(report.body_centres.map((b) => Number(b.y.toFixed(6))))].sort((a, b) => a - b)
    assert.deepEqual(ys, [0, 1.4, 2.8, 4.8, 6.8, 8.8])
    assert.ok(Math.abs(ys[3] - 4.8) < 1e-9, `the big band starts at ${ys[3]}`)

    // No two bodies touch: the generator refuses before it writes anything.
    const minGap = Math.min(...report.body_centres.flatMap((a) => report.body_centres
      .filter((b) => b.index > a.index)
      .map((b) => Math.hypot(a.y - b.y, a.z - b.z) - a.radius - b.radius)))
    assert.ok(minGap >= 0.4 - 1e-9, `closest bodies are ${minGap} mm apart`)

    // fluid volume closes: plate minus the cylinders (half ones included).
    const expected = report.analytic.plate_volume - report.analytic.solid_volume
    const got = report.files.fluid_zone.volume_mm3
    assert.ok(Math.abs(got - expected) / expected < 1e-3, `fluid volume ${got} vs ${expected}`)
  } finally {
    rmSync(outRoot, { recursive: true, force: true })
  }
})

test('square, pentagon and hexagon sections close the analytic package', { skip }, async () => {
  const registry = loadRegistry(join(config.packageRoot, 'data'))
  const family = registry.families.find((f) => f.id === 'pseudo2d-slab')
  const plate = { thickness_mm: 0.5, width_mm: 6, length_mm: 12 }
  for (const shape of ['square', 'pentagon', 'hexagon']) {
    const dir = join(outRoot, shape)
    try {
      const result = await runFamily(config, family, {
        name: `slab-${shape}`,
        outDir: dir,
        preset: 'slab-holes-exp029.json',
        params: {
          plate,
          holes: { shape, radius_mm: 0.5, count: 3, first_z_mm: 2, pitch_z_mm: 3, y_rule: 'alternate', angle_deg: 0 },
          mesh: { background: [1, 6, 12] },
        },
      })
      assert.equal(result.failure, null, `${shape}: generator step failed: ${JSON.stringify(result.failure)}`)
      const report = JSON.parse(readFileSync(join(dir, `slab-${shape}.generator.json`), 'utf8'))
      assert.equal(report.ok, true, `${shape} invariants failed: ${JSON.stringify(report.failures)}`)
      assert.equal(report.bodies, 3, `${shape}: ${report.bodies} bodies`)
      // a polygon body gains area the circle does not have
      assert.ok(report.files.fluid_to_solid.area_mm2 > 0, `${shape}: no wall area`)
      assert.equal(report.files.fluid_zone.watertight, true, `${shape}: the fluid is not watertight`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
