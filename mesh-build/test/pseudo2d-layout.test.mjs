import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeSpec, normalizeLayout, layoutRows, gradedDiameter, uniformStream, bodiesFromLayout,
} from '../lib/pseudo2d.js'

const layered = () => ({
  units: 'mm',
  plate: { thickness_mm: 0.5, width_mm: 21, length_mm: 40 },
  holes: {
    shape: 'circle',
    layout: {
      mode: 'layers',
      min_gap_mm: 0.05,
      margin_z_mm: 2,
      layers: [
        { rows: 10, diameter_mm: 1, pitch_z_mm: 3, offset_z_mm: 0 },
        { rows: 5, diameter_mm: 2, pitch_z_mm: 6, offset_z_mm: 1.5, layer_gap_mm: 0.05 },
      ],
    },
  },
})

test('layers: two bands, emergent thickness and the layer gap', () => {
  const spec = normalizeSpec(layered())
  const ys = [...new Set(spec.bodies.map((b) => b.y.toFixed(6)))].map(Number)
  assert.equal(ys.length, 15)
  // first band: 10 rows of d=1 with 0.05 gap
  assert.equal(ys[0], 0)
  assert.ok(Math.abs(ys[9] - 9 * 1.05) < 1e-9, `last small row at ${ys[9]}`)
  // second band starts r=1 + 0.05 above the surface of the last small row
  assert.equal(Number(ys[10].toFixed(6)), Number((9.45 + 0.5 + 0.05 + 1).toFixed(6)))
  assert.equal(spec.bodies.length, 160)
})

test('layers: bodies never touch and every body is inside the plate', () => {
  const spec = normalizeSpec(layered())
  for (const a of spec.bodies) {
    for (const b of spec.bodies) {
      if (a === b) continue
      const gap = Math.hypot(a.y - b.y, a.z - b.z) - a.radius - b.radius
      assert.ok(gap >= 0.05 - 1e-9, `bodies ${a.index}/${b.index} gap ${gap}`)
    }
    assert.ok(a.z - a.radius >= 0 && a.z + a.radius <= spec.plate.length + 1e-9)
    // A body centred on a wall is a half cylinder: it legitimately reaches one
    // radius past the plane, exactly like the reference plate's half holes.
    const onWall = Math.abs(a.y) < 1e-9 || Math.abs(a.y - spec.plate.width) < 1e-9
    if (onWall) {
      assert.ok(a.y >= -1e-9 && a.y <= spec.plate.width + 1e-9)
    } else {
      assert.ok(a.y - a.radius >= -1e-9 && a.y + a.radius <= spec.plate.width + 1e-9)
    }
  }
})

test('layers: a gap below min_gap is refused', () => {
  const doc = layered()
  doc.holes.layout.min_gap_mm = 0.05
  doc.holes.layout.layers[1].layer_gap_mm = 0.01
  assert.throws(() => normalizeSpec(doc), /below min_gap_mm/)
})

test('layers: a stack wider than the plate is refused with the numbers', () => {
  const doc = layered()
  doc.plate.width_mm = 10
  assert.throws(() => normalizeSpec(doc), /the layers need .* of plate width/)
})

test('graded: the four kinds are monotone and endpoints match', () => {
  for (const kind of ['linear', 'power', 'log', 'exp']) {
    assert.ok(Math.abs(gradedDiameter(kind, 0, 1, 2, 2) - 1) < 1e-12, `${kind} at t=0`)
    assert.ok(Math.abs(gradedDiameter(kind, 1, 1, 2, 2) - 2) < 1e-12, `${kind} at t=1`)
    let previous = -1
    for (let i = 0; i < 10; i += 1) {
      const d = gradedDiameter(kind, (i + 0.5) / 10, 1, 2, 2)
      assert.ok(d >= previous, `${kind} is not monotone at i=${i}`)
      previous = d
    }
  }
})

test('graded and random: rows fill the plate, first row sits on the wall', () => {
  const base = {
    units: 'mm',
    plate: { thickness_mm: 0.5, width_mm: 12, length_mm: 30 },
  }
  const graded = normalizeSpec({
    ...base,
    holes: { shape: 'circle', layout: { mode: 'graded', margin_z_mm: 2, pitch_z_mm: 3, grading: { kind: 'exp', d_min_mm: 0.5, d_max_mm: 2, rows: 8 } } },
  })
  assert.equal(graded.bodies.length, 80)
  assert.equal(graded.bodies[0].y, 0)
  const random = normalizeSpec({
    ...base,
    holes: { shape: 'circle', layout: { mode: 'random', margin_z_mm: 2, pitch_z_mm: 3, random: { d_min_mm: 0.6, d_max_mm: 1.8, rows: 8, seed: 7 } } },
  })
  assert.equal(random.bodies.length, 80)
  const again = normalizeSpec({
    ...base,
    holes: { shape: 'circle', layout: { mode: 'random', margin_z_mm: 2, pitch_z_mm: 3, random: { d_min_mm: 0.6, d_max_mm: 1.8, rows: 8, seed: 7 } } },
  })
  assert.deepEqual(random.bodies.map((b) => b.radius), again.bodies.map((b) => b.radius))
})

test('uniform stream is the documented LCG', () => {
  const draw = uniformStream(7)
  const first = 7
  const state = (Math.imul(1664525, first) + 1013904223) >>> 0
  assert.equal(draw(), state / 4294967296)
})

test('layoutRows and bodiesFromLayout agree with the spec rows', () => {
  const spec = normalizeSpec(layered())
  const rows = layoutRows(spec.holes.layout, spec.plate)
  assert.equal(rows.length, 15)
  assert.equal(new Set(rows.map((r) => r.pitchZ)).size, 2)
  assert.equal(bodiesFromLayout(spec).length, spec.bodies.length)
})
