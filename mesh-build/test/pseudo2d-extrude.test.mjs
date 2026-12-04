import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  loadEngine,
  makeContext,
  planRoute,
  preflight,
  renderCommand,
} from '../lib/routes.js'
import { buildPseudo2dCase, specFromDocument } from '../lib/pseudo2d.js'

const here = dirname(fileURLToPath(import.meta.url))
const dataDir = join(here, '..', 'data')

const PRESET = JSON.parse(readFileSync(join(here, '..', '..', 'mesh-stl', 'generators', 'presets', 'pseudo2d', 'slab-holes-exp029.json'), 'utf8'))

function tempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'pseudo2d-extrude-'))
  return { root, done: () => rmSync(root, { recursive: true, force: true }) }
}

const ENGINE = loadEngine(dataDir)

function routeById(id) {
  return ENGINE.routes.find((route) => route.id === id)
}

test('engine.json: the pseudo2d route extrudes from the 3D case, never from the target', () => {
  const route = routeById('pseudo2d')
  assert.ok(route, 'pseudo2d route is registered')

  const extrude = route.steps.find((step) => step.name === 'extrudeMesh')
  assert.ok(extrude, 'extrudeMesh step exists')
  assert.equal(extrude.when, 'extrude')
  assert.equal(extrude.cwd, '{sourceCase}', 'extrudeMesh runs in the 3D case (N4)')
  assert.match(extrude.run, /extrudeMesh -case \{caseDir\}/)

  const split = route.steps.find((step) => step.name === 'splitMeshRegions')
  assert.equal(split.when, 'extrude')
  assert.match(split.run, /splitMeshRegions -cellZones -overwrite/)

  for (const name of ['blockMesh', 'snappyHexMesh', 'extrudeMesh', 'splitMeshRegions']) {
    assert.ok(route.requires?.includes(name) || name === 'blockMesh', `requires lists ${name}`)
  }
  const snappy = route.steps.find((step) => step.name === 'snappyHexMesh')
  assert.ok(Array.isArray(snappy.when) && snappy.when.includes('mesh'), 'mesh steps only run without extrude:true')
})

test('planRoute: extrude:true plans extrudeMesh + splitMeshRegions only, the mesh is not rebuilt', () => {
  const route = routeById('pseudo2d')
  const config = { projectRoot: '/tmp/project', caseRoot: 'cases', cwd: '/tmp/project', python: 'python3', openfoamBashrc: '', timeoutMs: 1000 }

  const meshPlan = planRoute(route, makeContext(config, { caseDir: 'cases/3d', stl: ['a.stl'] }, '/tmp/project/cases/3d'))
  assert.ok(meshPlan.some((step) => step.name === 'snappyHexMesh'))
  assert.ok(!meshPlan.some((step) => step.name === 'extrudeMesh'))

  const extrudePlan = planRoute(route, makeContext(config, {
    caseDir: 'cases/2d',
    sourceCase: '/tmp/project/cases/3d',
    extrude: true,
    stl: [],
  }, '/tmp/project/cases/2d'))
  assert.deepEqual(extrudePlan.map((step) => step.name), ['extrudeMesh', 'splitMeshRegions'])
  assert.equal(extrudePlan[0].cwd, '{sourceCase}')
})

test('makeContext/renderCommand: sourceCase is rendered into the command and the step cwd', () => {
  const config = { projectRoot: '/tmp/project', caseRoot: 'cases', cwd: '/tmp/project', python: 'python3', openfoamBashrc: '', timeoutMs: 1000 }
  const ctx = makeContext(config, { caseDir: '/tmp/project/cases/2d', sourceCase: '/tmp/project/cases/3d', extrude: true }, '/tmp/project/cases/2d')
  assert.equal(ctx.sourceCase, '/tmp/project/cases/3d')
  assert.match(renderCommand('extrudeMesh -case {caseDir}', ctx), /^extrudeMesh -case '/)
  assert.match(renderCommand('source={sourceCase}', ctx), /source='\/tmp\/project\/cases\/3d'/)
  const noSource = makeContext(config, { caseDir: '/tmp/project/cases/2d' }, '/tmp/project/cases/2d')
  assert.equal(renderCommand('{sourceCase}', noSource), '') 
})

test('preflight: extrude:true refuses without sourceCase and without its polyMesh', () => {
  const ws = tempWorkspace()
  try {
    const target = join(ws.root, 'case2d')
    mkdirSync(join(target, 'system'), { recursive: true })
    for (const dict of ['extrudeMeshDict', 'fvSchemes', 'fvSolution', 'controlDict']) {
      writeFileSync(join(target, 'system', dict), '')
    }
    const config = { projectRoot: ws.root, caseRoot: '', cwd: ws.root, python: 'python3', openfoamBashrc: '', timeoutMs: 1000 }
    const route = routeById('pseudo2d')

    const missingUser = preflight(config, route, { extrude: true }, target)
    assert.ok(missingUser.some((p) => p.includes('needs sourceCase')), 'no sourceCase is refused')

    const source = join(ws.root, 'case3d')
    mkdirSync(join(source, 'system'), { recursive: true })
    const noMesh = preflight(config, route, { extrude: true, sourceCase: source }, target)
    assert.ok(noMesh.some((p) => p.includes('no constant/polyMesh')), 'a source case without polyMesh is refused')

    mkdirSync(join(source, 'constant', 'polyMesh'), { recursive: true })
    assert.deepEqual(preflight(config, route, { extrude: true, sourceCase: source }, target), [])
  } finally {
    ws.done()
  }
})

test('pseudo2d extrudeMeshDict: sourcePatches, exposedPatchName and the thickness come from the spec', () => {
  const ws = tempWorkspace()
  try {
    const spec = specFromDocument(PRESET)
    spec.extrusion = { ...spec.extrusion, thickness: 0.1 }
    const built = buildPseudo2dCase(spec, join(ws.root, 'case3d'))
    const dict = readFileSync(join(built.caseDir, 'system', 'extrudeMeshDict'), 'utf8')
    assert.match(dict, /sourcePatches \(back_side_fluid back_side_solid\);/)
    assert.match(dict, /exposedPatchName front_side_fluid;/)
    assert.match(dict, /mergeFaces false;/)
    assert.match(dict, /thickness\s+0\.1;/)
    assert.match(dict, /nLayers\s+1;/)

    const custom = specFromDocument({ ...PRESET, extrusion: { ...PRESET.extrusion, sourcePatches: ['symmetry_fluid'], exposedPatchName: 'back_side_solid', mergeFaces: true } })
    assert.deepEqual(custom.extrusion.sourcePatches, ['symmetry_fluid'])
    assert.equal(custom.extrusion.exposedPatchName, 'back_side_solid')
    assert.equal(custom.extrusion.mergeFaces, true)
  } finally {
    ws.done()
  }
})
