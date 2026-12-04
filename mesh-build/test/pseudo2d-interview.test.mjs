import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  INTERVIEW_SCHEMA, emptyDocument, formulaModel, interview, mergeDocument, renderSideView,
  specFromInterview, validateDocument,
} from '../lib/pseudo2d-interview.js'
import { deriveBodies, normalizeSpec } from '../lib/pseudo2d.js'

const document = () => ({
  task: 'layered-packing',
  plate: { thicknessMm: 0.5, lengthMm: 30, widthMm: 12 },
  holes: {
    shape: 'circle', angleDeg: 0, minGapMm: 0.4,
    layers: [
      { fromMm: 0, toMm: 4.2, startMm: 2, endMm: 28, diameterMm: 1.0, gapMm: 0.4, pitchZm: 3 },
      { fromMm: 4.8, toMm: 11.5, startMm: 3, endMm: 27, diameterMm: 1.6, gapMm: 0.4, pitchZm: 4 },
    ],
  },
  mesh: { background: [2, 6, 40] },
  quality: { snappyMinVolMm3: 1e-7 },
  extrusion: { thicknessMm: 0.1 },
})

test('an empty interview starts at the task question', () => {
  const state = interview({}, { maxSteps: 3 })
  assert.equal(state.schema, INTERVIEW_SCHEMA)
  assert.equal(state.stage, 'task')
  assert.equal(state.ready, false)
  assert.equal(state.questions.length, 3)
  assert.equal(state.questions[0].id, 'task')
  assert.equal(state.spec, null)
})

test('answers walk the interview to a ready spec', () => {
  let document = emptyDocument()
  const answers = {
    task: 'слоистая засыпка',
    'plate.thicknessMm': 0.5,
    'plate.lengthMm': 30,
    'plate.widthMm': 12,
    'holes.shape': 'circle',
    'layer.0.fromMm': 0,
    'layer.0.toMm': 4.2,
    'layer.0.startMm': 2,
    'layer.0.endMm': 28,
    'layer.0.diameterMm': 1.0,
    'layer.0.gapMm': 0.4,
    'layer.0.pitchZm': 3,
    'layer.1.fromMm': 4.8,
    'layer.1.toMm': 11.5,
    'layer.1.startMm': 3,
    'layer.1.endMm': 27,
    'layer.1.diameterMm': 1.6,
    'layer.1.gapMm': 0.4,
    'layer.1.pitchZm': 4,
    'mesh.background': '2 6 40',
    'quality.snappyMinVolMm3': 1e-7,
    'extrusion.thicknessMm': 0.1,
  }
  document = mergeDocument(document, answers)
  const state = interview(document)
  assert.equal(state.stage, 'review')
  assert.equal(state.ready, true)
  assert.equal(state.questions.length, 0)
  assert.equal(state.issues.filter((issue) => issue.severity === 'error').length, 0)
  assert.equal(state.drawing.bodies, 48)
})

test('bands are centre coordinates: fromMm = 0 is a body sitting on the wall', () => {
  const validation = validateDocument(document())
  assert.equal(validation.ok, true)
  const rows = [...new Set(validation.bodies.map((body) => body.y))].sort((a, b) => a - b)
  assert.deepEqual(rows, [0, 1.4, 2.8, 4.8, 6.8, 8.8])
  assert.equal(validation.bodies.length, 48)
  const height = Math.max(...validation.bodies.map((b) => b.y + b.radius))
  assert.ok(height <= 12 + 1e-9, `packing reaches ${height} mm, the plate is 12 mm`)
})

test('the jitting window startMm/endMm sets the count along z', () => {
  const validation = validateDocument(document())
  const layer0 = validation.bodies.filter((body) => body.layer === 0)
  const layer1 = validation.bodies.filter((body) => body.layer === 1)
  assert.deepEqual(layer0.filter((b) => b.y === 0).map((b) => b.z), [2, 5, 8, 11, 14, 17, 20, 23, 26])
  assert.deepEqual(layer1.filter((b) => b.y === 4.8).map((b) => b.z), [3, 7, 11, 15, 19, 23, 27])
})

test('a gap below minGap is refused: pseudo-2D bodies never touch', () => {
  const doc = document()
  doc.holes.layers[0].pitchZm = 1.2
  doc.holes.layers[0].endMm = 3
  doc.holes.layers[0].gapMm = 0.1
  const validation = validateDocument(doc)
  assert.equal(validation.ok, false)
  const codes = validation.issues.map((issue) => issue.code)
  assert.ok(codes.includes('mingap') || codes.includes('geometry'), `codes: ${codes.join(',')}`)
})

test('an inside layer that touches a wall is refused', () => {
  const doc = document()
  doc.holes.layers[0].inside = true
  const validation = validateDocument(doc)
  assert.equal(validation.ok, false)
  assert.ok(validation.issues.some((issue) => issue.code === 'layer0.inside'))
})

test('overlapping bands and a band above the plate are refused', () => {
  const overlap = document()
  overlap.holes.layers[1].fromMm = 2.8
  assert.equal(validateDocument(overlap).ok, false)
  assert.ok(validateDocument(overlap).issues.some((issue) => issue.code === 'layer1.overlap'))

  const tooHigh = document()
  tooHigh.holes.layers[1].toMm = 20
  assert.equal(validateDocument(tooHigh).ok, false)
  assert.ok(validateDocument(tooHigh).issues.some((issue) => issue.code === 'layer1.to'))
})

test('the layering law is fitted through the first and the last row', () => {
  const validation = validateDocument(document())
  const model = formulaModel(validation.bodies)
  assert.equal(model.rows.length, 6)
  assert.equal(model.rows[0].y, 0)
  assert.equal(model.rows[0].diameter, 1)
  assert.equal(model.rows.at(-1).y, 8.8)
  assert.equal(model.rows.at(-1).diameter, 1.6)
  const expectedSlope = (1.6 - 1) / 8.8
  assert.ok(Math.abs(model.slope - expectedSlope) < 1e-9, `slope ${model.slope}`)
  assert.ok(model.sigmaR > 0 && model.sigmaY > 0)
})

test('the side view draws one circle per body and a formula curve', () => {
  const validation = validateDocument(document())
  const svg = renderSideView(document(), validation.bodies)
  assert.equal((svg.match(/<circle /g) ?? []).length, validation.bodies.length)
  assert.ok(svg.includes('<polyline'), 'the fitted diameter line is drawn')
  assert.ok(svg.includes('<svg xmlns='), 'a standalone SVG')
})

test('the interview spec goes through normalizeSpec unchanged in meaning', () => {
  const spec = normalizeSpec(specFromInterview(document()))
  const bodies = deriveBodies(spec)
  assert.equal(bodies.length, 48)
  assert.equal(spec.holes.layout.layers[0].rows, 3)
  assert.equal(spec.holes.layout.layers[1].rows, 3)
  assert.equal(spec.holes.layout.layers[0].start, 2)
  assert.equal(spec.holes.layout.layers[1].end, 27)
  assert.equal(spec.holes.layout.minGap, 0.4)
})
