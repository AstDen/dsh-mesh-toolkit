/**
 * The pseudo-2D interview: turn a human description of a plate packing into a spec, a side view
 * and a list of refusals. Everything here is in millimetres; the spec handed to the route goes
 * through `normalizeSpec`, which applies the case units.
 *
 * A "layer" is a band of the plate height. The user states the band (fromMm/toMm), the pitch in z
 * and the z window (startMm/endMm are body CENTRES); the layer thickness that matters is the one
 * the bodies produce — first centre minus radius .. last centre plus radius — and the gap to the
 * next layer is its own number. Bodies in pseudo-2D never touch: every pair is checked.
 */
import { PSEUDO2D_SURFACES, deriveBodies, normalizeSpec } from './pseudo2d.js'

export const INTERVIEW_SCHEMA = 'pseudo2d-interview/1'

export const TASKS = [
  { id: 'slab-holes', title: 'пластина с отверстиями', note: 'ряд одинаковых цилиндров поперёк канала' },
  { id: 'layered-packing', title: 'слоистая засыпка', note: 'две-три полосы с разными диаметрами' },
  { id: 'ordered-lattice', title: 'упорядоченная решётка', note: 'ряды со своим шагом, «кирпич»' },
]

export const SHAPES = ['circle', 'square', 'pentagon', 'hexagon']

const num = (value, digits = 6) => {
  const v = Number(value)
  if (!Number.isFinite(v)) return String(value)
  return String(Number(v.toFixed(digits)))
}

export function blankDocument() {
  return {
    schema: INTERVIEW_SCHEMA,
    task: null,
    plate: { thicknessMm: null, lengthMm: null, widthMm: null },
    holes: { shape: 'circle', angleDeg: 0, minGapMm: 0.4, marginZmm: 1.5, layers: [] },
    mesh: { background: null, levels: { planes: [2, 2], fluid_to_solid: [2, 3], fluid_zone_inside: [2, 2] } },
    quality: { profile: 'project', snappyMinVolMm3: null, gateMinVolMm3: null },
    extrusion: { thicknessMm: null, nLayers: 1, mergeFaces: false },
    answered: [],
  }
}

/** The document with the plate defaults filled in — a convenient starting point for a caller. */
export function emptyDocument() {
  return {
    schema: INTERVIEW_SCHEMA,
    task: 'layered-packing',
    plate: { thicknessMm: 0.5, lengthMm: 30, widthMm: 12 },
    holes: { shape: 'circle', angleDeg: 0, minGapMm: 0.4, marginZmm: 1.5, layers: [] },
    mesh: { background: [2, 6, 40], levels: { planes: [2, 2], fluid_to_solid: [2, 3], fluid_zone_inside: [2, 2] } },
    quality: { profile: 'project', snappyMinVolMm3: 1e-7, gateMinVolMm3: null },
    extrusion: { thicknessMm: 0.1, nLayers: 1, mergeFaces: false },
  }
}

/** The interview document as a pseudo-2D spec document (the shape `mesh_build.spec` accepts). */
export function specFromInterview(doc) {
  const plate = doc.plate ?? {}
  const holes = doc.holes ?? {}
  const pick = (value) => (value === null || value === undefined || value === '' ? undefined : value)
  const layers = (holes.layers ?? []).map((layer) => ({
    from_mm: pick(layer.fromMm),
    to_mm: pick(layer.toMm),
    start_mm: pick(layer.startMm),
    end_mm: pick(layer.endMm),
    inside: layer.inside === true,
    rows: pick(layer.rows),
    diameter_mm: pick(layer.diameterMm),
    gap_mm: pick(layer.gapMm),
    layer_gap_mm: pick(layer.layerGapMm),
    pitch_z_mm: pick(layer.pitchZm),
  }))
  return {
    schema: 'pseudo2d/1',
    units: 'mm',
    task: doc.task === 'slab-holes' ? 'slab-holes' : 'slab-holes-layers',
    plate: { thickness_mm: plate.thicknessMm, width_mm: plate.widthMm, length_mm: plate.lengthMm },
    holes: {
      shape: holes.shape ?? 'circle',
      angle_deg: holes.angleDeg ?? 0,
      layout: {
        mode: doc.task === 'slab-holes' ? 'layers' : 'layers',
        min_gap_mm: holes.minGapMm ?? 0.4,
        margin_z_mm: holes.marginZmm ?? 1.5,
        layers,
      },
    },
    mesh: {
      background: doc.mesh?.background ?? [2, 6, 40],
      levels: doc.mesh?.levels ?? { planes: [2, 2], fluid_to_solid: [2, 3], fluid_zone_inside: [2, 2] },
    },
    quality: {
      profile: doc.quality?.profile ?? 'project',
      snappy_min_vol_mm3: doc.quality?.snappyMinVolMm3 ?? 1e-7,
      gate_min_vol_mm3: doc.quality?.gateMinVolMm3 ?? undefined,
    },
    extrusion: {
      thickness_mm: doc.extrusion?.thicknessMm ?? 0.1,
      nLayers: doc.extrusion?.nLayers ?? 1,
      mergeFaces: doc.extrusion?.mergeFaces ?? false,
    },
  }
}

export function bodiesOf(doc) {
  const spec = normalizeSpec(specFromInterview(doc))
  return { spec, bodies: deriveBodies(spec) }
}

/**
 * The layering law d(y) = c0 + c1·y fitted through the first and the last row (PLAN §7.2).
 * sigmaR is the scatter of the radii about that line; sigmaY the height scatter it implies.
 * With one row (or one diameter) the law is flat and sigma is zero.
 */
export function formulaModel(bodies) {
  const rows = []
  const seen = new Set()
  for (const body of bodies) {
    const key = body.y.toFixed(9)
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({ y: body.y, diameter: 2 * body.radius })
  }
  rows.sort((a, b) => a.y - b.y)
  if (rows.length === 0) return { slope: 0, intercept: 0, sigmaR: 0, sigmaY: 0, rows: [] }
  const first = rows[0]
  const last = rows[rows.length - 1]
  const slope = rows.length > 1 && last.y !== first.y ? (last.diameter - first.diameter) / (last.y - first.y) : 0
  const intercept = first.diameter - slope * first.y
  const predicted = rows.map((row) => ({ ...row, predicted: intercept + slope * row.y, dev: row.diameter - (intercept + slope * row.y) }))
  const sigmaR = Math.sqrt(predicted.reduce((sum, row) => sum + row.dev ** 2, 0) / predicted.length)
  const sigmaY = Math.abs(slope) > 1e-12 ? sigmaR / Math.abs(slope) : 0
  return { slope, intercept, sigmaR, sigmaY, rows: predicted }
}

function pairGap(bodies) {
  let worst = null
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      const a = bodies[i]
      const b = bodies[j]
      const gap = Math.hypot(a.y - b.y, a.z - b.z) - a.radius - b.radius
      if (!worst || gap < worst.gap) worst = { gap, a, b }
    }
  }
  return worst
}

/**
 * Refuse or warn about a document. Errors mean the geometry is impossible or touches; warnings mean
 * it can be meshed but something is worth a second look.
 */
export function validateDocument(doc) {
  const issues = []
  const add = (severity, code, message, fix) => issues.push({ severity, code, message, fix })
  const plate = doc.plate ?? {}
  const layers = doc.holes?.layers ?? []
  for (const key of ['thicknessMm', 'lengthMm', 'widthMm']) {
    if (!(Number(plate[key]) > 0)) add('error', `plate.${key}`, `plate.${key} must be > 0`, 'задайте размер плиты в мм')
  }
  if (layers.length === 0) {
    add('error', 'layers.empty', 'no layer is described yet', 'добавьте хотя бы одну полосу')
  }
  const bands = layers.map((layer, index) => ({
    index,
    from: Number(layer.fromMm),
    to: Number(layer.toMm),
    diameter: Number(layer.diameterMm),
    gap: layer.gapMm === undefined ? doc.holes?.minGapMm : Number(layer.gapMm),
    rows: layer.rows === undefined ? null : Math.floor(Number(layer.rows)),
    inside: layer.inside === true,
  }))
  bands.forEach((band) => {
    if (!(band.diameter > 0)) add('error', `layer${band.index}.diameter`, `layer ${band.index + 1}: diameter must be > 0`, 'диаметр в мм')
    if (!(band.to > band.from)) add('error', `layer${band.index}.band`, `layer ${band.index + 1}: toMm must be above fromMm`, 'границы полосы снизу вверх')
    if (band.from < -1e-9) add('error', `layer${band.index}.from`, `layer ${band.index + 1}: fromMm must be >= 0`, 'низ плиты — y = 0')
    if (band.to > Number(plate.widthMm) + 1e-9) {
      add('error', `layer${band.index}.to`, `layer ${band.index + 1}: toMm is above the plate height ${plate.widthMm}`, 'уменьшите границу')
    }
    if (band.inside) {
      if (band.from < band.diameter / 2 - 1e-9 || band.to > Number(plate.widthMm) - band.diameter / 2 + 1e-9) {
        add(
          'error',
          `layer${band.index}.inside`,
          `layer ${band.index + 1}: inside:true but the band touches a wall — the bodies would be cut by it`,
          'отодвиньте полосу от стенок минимум на радиус',
        )
      }
    }
  })
  for (let i = 1; i < bands.length; i += 1) {
    if (bands[i].from < bands[i - 1].to - 1e-9) {
      add(
        'error',
        `layer${i}.overlap`,
        `layers ${i} and ${i + 1} overlap: ${num(bands[i].from)} < ${num(bands[i - 1].to)}`,
        'границы полос не должны пересекаться',
      )
    }
  }
  if (Number(doc.holes?.minGapMm) <= 0) add('error', 'minGap', 'minGapMm must be > 0: pseudo-2D bodies never touch', 'зазор в мм')

  let bodies = []
  let spec = null
  try {
    const derived = bodiesOf(doc)
    spec = derived.spec
    bodies = derived.bodies
  } catch (error) {
    add('error', 'geometry', String(error.message ?? error), 'поправьте полосы')
    return { ok: false, issues, bodies, formula: formulaModel(bodies), spec }
  }
  const width = Number(plate.widthMm)
  const length = Number(plate.lengthMm)
  for (const body of bodies) {
    const onWall = Math.abs(body.y) < 1e-9 || Math.abs(body.y - width) < 1e-9
    if (!onWall) {
      if (body.y - body.radius < -1e-9) add('error', `body${body.index}`, `body ${body.index}: reaches below the plate`, 'сдвиньте ряд вверх')
      if (body.y + body.radius > width + 1e-9) add('error', `body${body.index}`, `body ${body.index}: reaches above the plate`, 'сдвиньте ряд вниз')
    } else if (body.y - body.radius < -width - 1e-9) {
      add('error', `body${body.index}`, `body ${body.index}: leaves the plate`, 'поправьте ряд')
    }
    if (body.z - body.radius < -1e-9 || body.z + body.radius > length + 1e-9) {
      add('error', `body${body.index}.z`, `body ${body.index}: leaves the channel along z`, 'сдвиньте startMm/endMm')
    }
  }
  const worst = pairGap(bodies)
  if (worst && worst.gap < -1e-9) {
    add(
      'error',
      'touch',
      `bodies ${worst.a.index} and ${worst.b.index} overlap by ${num(-worst.gap)} mm`,
      'увеличьте gapMm или шаг по z',
    )
  } else if (worst && worst.gap < Number(doc.holes?.minGapMm ?? 0) - 1e-9) {
    add(
      'error',
      'mingap',
      `bodies ${worst.a.index} and ${worst.b.index} are ${num(worst.gap)} mm apart, minGapMm is ${doc.holes?.minGapMm}`,
      'увеличьте gapMm',
    )
  }
  const mesh = doc.mesh ?? {}
  const background = mesh.background ?? []
  if (background.length !== 3 || background.some((n) => !(Number(n) >= 2))) {
    add('warning', 'mesh.background', 'component mesh needs three integers >= 2', 'рекомендую [2, 6, 40] для этой плиты')
  }
  if (!(Number(doc.quality?.snappyMinVolMm3) > 0)) {
    add('warning', 'quality.snappyMinVol', 'snappy_min_vol_mm3 must be > 0', 'возьмите h_min³/6')
  }
  if (!(Number(doc.extrusion?.thicknessMm) > 0)) {
    add('warning', 'extrusion.thickness', 'extrusion.thicknessMm must be > 0', 'обычно 0.1 мм')
  }
  const formula = formulaModel(bodies)
  if (bodies.length > 0) {
    const distinct = new Set(bodies.map((b) => b.radius.toFixed(9)))
    if (distinct.size > 2 && formula.sigmaY > 0) {
      const bandiness = Math.abs(formula.slope) > 1e-12 ? Math.abs((formula.rows.at(-1).y - formula.rows[0].y)) : 0
      if (bandiness > 0 && formula.sigmaY > 0.25 * bandiness) {
        add(
          'warning',
          'formula.scatter',
          `the diameters scatter about the fitted line by ±${num(formula.sigmaR)} mm (±${num(formula.sigmaY)} mm in height)`,
          'для двух-трёх полос задайте их явно; одна функция выгодна только для плавного градиента',
        )
      }
    }
  }
  const ok = !issues.some((issue) => issue.severity === 'error')
  return { ok, issues, bodies, formula, spec }
}

const escape = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** A side view of the plate in the plane of the bodies (z horizontal, y vertical), as SVG. */
export function renderSideView(doc, bodies) {
  const plate = doc.plate ?? {}
  const width = Number(plate.widthMm) || 1
  const length = Number(plate.lengthMm) || 1
  const scale = Math.min(860 / length, 420 / width)
  const pad = 46
  const ox = pad
  const oy = pad
  const w = length * scale
  const h = width * scale
  const colour = ['#2f6f9f', '#c2703a', '#4c8b5b', '#8a5a9e', '#a8a23a']
  const circles = bodies
    .map((body) => {
      const cx = ox + body.z * scale
      const cy = oy + (width - body.y) * scale
      const r = body.radius * scale
      return `<circle cx="${num(cx, 2)}" cy="${num(cy, 2)}" r="${num(r, 2)}" fill="${colour[body.layer % colour.length]}" fill-opacity="0.55" stroke="${colour[body.layer % colour.length]}" stroke-width="1.1"/>`
    })
    .join('')
  const formula = formulaModel(bodies)
  let curve = ''
  if (Math.abs(formula.slope) > 1e-12) {
    const points = []
    for (let i = 0; i <= 20; i += 1) {
      const y = (width * i) / 20
      const d = formula.intercept + formula.slope * y
      if (d <= 0) continue
      points.push(`${num(ox + (length / 2) * scale, 2)},${num(oy + (width - y) * scale, 2)}`)
    }
    if (points.length > 1) curve = `<polyline points="${points.join(' ')}" fill="none" stroke="#b03030" stroke-width="1.4" stroke-dasharray="6 4"/>`
  }
  const ticksY = Array.from({ length: 5 }, (_, i) => {
    const y = (width * i) / 4
    const py = oy + (width - y) * scale
    return `<line x1="${ox - 4}" y1="${num(py, 2)}" x2="${num(ox + w, 2)}" y2="${num(py, 2)}" stroke="#d8d8d8" stroke-width="0.6"/>`
    + `<text x="${ox - 6}" y="${num(py + 3, 2)}" text-anchor="end" font-size="10" fill="#555">${num(y, 2)}</text>`
  }).join('')
  const ticksZ = Array.from({ length: 5 }, (_, i) => {
    const z = (length * i) / 4
    const px = ox + z * scale
    return `<line x1="${num(px, 2)}" y1="${oy - 4}" x2="${num(px, 2)}" y2="${num(oy + h, 2)}" stroke="#d8d8d8" stroke-width="0.6"/>`
    + `<text x="${num(px, 2)}" y="${num(oy + h + 14, 2)}" text-anchor="middle" font-size="10" fill="#555">${num(z, 2)}</text>`
  }).join('')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${num(w + 2 * pad, 0)}" height="${num(h + 2 * pad, 0)}" viewBox="0 0 ${num(w + 2 * pad, 0)} ${num(h + 2 * pad, 0)}">`
    + `<rect width="100%" height="100%" fill="#fbfbf7"/>`
    + `<defs><clipPath id="plate"><rect x="${ox}" y="${oy}" width="${num(w, 2)}" height="${num(h, 2)}"/></clipPath></defs>`
    + ticksZ + ticksY
    + `<rect x="${ox}" y="${oy}" width="${num(w, 2)}" height="${num(h, 2)}" fill="#ffffff" stroke="none"/>`
    + `<g clip-path="url(#plate)">${circles}${curve}</g>`
    + `<rect x="${ox}" y="${oy}" width="${num(w, 2)}" height="${num(h, 2)}" fill="none" stroke="#333" stroke-width="1.2" rx="2"/>`
    + `<text x="${num(ox + w / 2, 2)}" y="${num(oy + h + 32, 2)}" text-anchor="middle" font-size="11" fill="#333">z, мм</text>`
    + `<text transform="translate(14 ${num(oy + h / 2, 2)}) rotate(-90)" text-anchor="middle" font-size="11" fill="#333">y, мм</text>`
    + `<text x="${ox + 4}" y="${oy + 13}" font-size="10" fill="#666">${escape(`${bodies.length} bodies, plate ${num(width)} x ${num(length)} mm`)}</text>`
    + '</svg>'
  return svg
}

/**
 * The next questions for the interview, with defaults derived from what is already answered.
 * `answers` is merged into `document` before asking, so the caller can send a partial answer set.
 */
export function interview(document = {}, options = {}) {
  const doc = mergeDocument(document, options.answers ?? {})
  const stage = stageOf(doc)
  const asked = doc.answered ?? []
  const questions = stage === 'review' ? [] : questionsFor(doc, stage, asked)
  const limited = Number.isFinite(options.maxSteps) ? questions.slice(0, Math.max(1, options.maxSteps)) : questions
  const validation = validateDocument(doc)
  const ready = validation.ok && stage === 'review'
  let drawing = null
  if (validation.bodies.length > 0) drawing = { svg: renderSideView(doc, validation.bodies), bodies: validation.bodies.length }
  const spec = validation.ok ? specFromInterview(doc) : null
  return {
    ok: true,
    schema: INTERVIEW_SCHEMA,
    ready,
    stage,
    answered: asked,
    questions: limited,
    defaults: defaultAnswers(doc),
    spec,
    drawing,
    issues: validation.issues,
    formula: validation.formula,
    missing: validation.issues.filter((issue) => issue.severity === 'error').map((issue) => issue.code),
    next: ready
      ? ['mesh_build({ route: "pseudo2d", spec, stl, caseDir })', 'для профиля 2D: extrude:true после 3D-этапа']
      : ['ответьте на вопросы (answers) и вызовите mesh_interview снова'],
  }
}

function stageOf(doc) {
  if (!doc.task) return 'task'
  const plate = doc.plate ?? {}
  if (!(Number(plate.thicknessMm) > 0) || !(Number(plate.lengthMm) > 0) || !(Number(plate.widthMm) > 0)) return 'plate'
  if (!doc.holes?.shape) return 'shape'
  const layers = doc.holes?.layers ?? []
  if (layers.length === 0) return 'layers'
  const complete = layers.every((layer) => (
    Number(layer.fromMm) >= 0
    && Number(layer.toMm) > Number(layer.fromMm)
    && Number(layer.diameterMm) > 0
    && Number(layer.startMm) > 0
    && Number(layer.endMm) > Number(layer.startMm)
  ))
  if (!complete) return 'layers'
  if (!Array.isArray(doc.mesh?.background) || doc.mesh.background.length !== 3) return 'mesh'
  if (!(Number(doc.quality?.snappyMinVolMm3) > 0)) return 'quality'
  if (!(Number(doc.extrusion?.thicknessMm) > 0)) return 'extrusion'
  return 'review'
}

function questionsFor(doc, stage, asked) {
  const has = (id) => asked.includes(id)
  const push = (list, question) => {
    if (!has(question.id)) list.push(question)
  }
  const out = []
  const plate = doc.plate ?? {}
  if (stage === 'task') {
    push(out, {
      id: 'task',
      header: 'задача',
      question: 'Что строится: пластина с отверстиями, слоистая засыпка или упорядоченная решётка?',
      type: 'string',
      options: TASKS.map((task) => task.title),
      default: 'слоистая засыпка',
    })
  }
  if (stage === 'task' || stage === 'plate') {
    for (const [id, label, unit] of [
      ['plate.thicknessMm', 'толщина плиты (вдоль оси цилиндров)', 'мм'],
      ['plate.lengthMm', 'длина по потоку z', 'мм'],
      ['plate.widthMm', 'высота канала y', 'мм'],
    ]) {
      push(out, { id, header: 'плита', question: `${label}, ${unit}`, type: 'number', default: plate[id.split('.')[1]] ?? null, unit })
    }
  }
  if (stage === 'task' || stage === 'layers' || stage === 'plate') {
    push(out, {
      id: 'mode',
      header: 'модель засыпки',
      question: 'Как задаётся засыпка: полосами (слоями), функцией диаметра или случайными радиусами?',
      type: 'string',
      options: ['полосы', 'функция', 'случайные'],
      default: 'полосы',
    })
  }
  if (stage === 'shape') {
    push(out, {
      id: 'holes.shape',
      header: 'фигура',
      question: 'Форма тел в плоскости: круг, квадрат или шестиугольник?',
      type: 'string',
      options: SHAPES,
      default: 'circle',
    })
  }
  const layers = doc.holes?.layers ?? []
  if (stage === 'layers') {
    layers.forEach((layer, index) => {
      const prefix = `layer.${index}`
      for (const [key, label, unit] of [
        ['fromMm', 'нижняя граница полосы y', 'мм'],
        ['toMm', 'верхняя граница полосы y', 'мм'],
        ['startMm', 'центр первого тела по z', 'мм'],
        ['endMm', 'центр последнего тела по z', 'мм'],
        ['diameterMm', 'диаметр', 'мм'],
        ['gapMm', 'зазор между телами', 'мм'],
        ['pitchZm', 'шаг между телами по z', 'мм'],
      ]) {
        push(out, {
          id: `${prefix}.${key}`,
          header: `слой ${index + 1}`,
          question: `${label}, ${unit}`,
          type: 'number',
          default: layer[key] ?? null,
          unit,
        })
      }
      push(out, {
        id: `${prefix}.inside`,
        header: `слой ${index + 1}`,
        question: 'Тела этой полосы целиком внутри жидкости (не касаются стенок)?',
        type: 'string',
        options: ['нет', 'да'],
        default: layer.inside ? 'да' : 'нет',
      })
    })
    if (!has('addLayer') && layers.length > 0) {
      push(out, {
        id: 'addLayer',
        header: 'ещё слой',
        question: 'Добавить ещё одну полосу?',
        type: 'string',
        options: ['нет', 'да'],
        default: 'нет',
      })
    }
  }
  if (stage === 'mesh') {
    push(out, {
      id: 'mesh.background',
      header: 'фон',
      question: 'Сколько ячеек фона по [x, y, z]?',
      type: 'string',
      default: (doc.mesh?.background ?? [2, 6, 40]).join(' '),
      unit: 'шт',
    })
  }
  if (stage === 'quality') {
    push(out, {
      id: 'quality.snappyMinVolMm3',
      header: 'minVol',
      question: 'Порог minVol для snappy (абсолютный объём, мм³; обычно h_min³/6)?',
      type: 'number',
      default: doc.quality?.snappyMinVolMm3 ?? 1e-7,
      unit: 'мм³',
    })
  }
  if (stage === 'extrusion') {
    push(out, {
      id: 'extrusion.thicknessMm',
      header: 'толщина 2D-слоя',
      question: 'Толщина 2D-слоя для extrudeMesh, мм?',
      type: 'number',
      default: doc.extrusion?.thicknessMm ?? 0.1,
      unit: 'мм',
    })
  }
  return out
}

function defaultAnswers(doc) {
  const plate = doc.plate ?? {}
  return {
    'plate.thicknessMm': plate.thicknessMm,
    'plate.lengthMm': plate.lengthMm,
    'plate.widthMm': plate.widthMm,
    'holes.shape': doc.holes?.shape ?? 'circle',
    'mesh.background': (doc.mesh?.background ?? []).join(' '),
    'quality.snappyMinVolMm3': doc.quality?.snappyMinVolMm3,
    'extrusion.thicknessMm': doc.extrusion?.thicknessMm,
  }
}

/** Merge flat answers ("layer.0.diameterMm", "plate.widthMm", "addLayer") into the document. */
export function mergeDocument(document = {}, answers = {}) {
  const doc = JSON.parse(JSON.stringify({ ...blankDocument(), ...document }))
  doc.answered = Array.from(new Set([...(document.answered ?? []), ...Object.keys(answers)]))
  const plateKeys = { 'plate.thicknessMm': 'thicknessMm', 'plate.lengthMm': 'lengthMm', 'plate.widthMm': 'widthMm' }
  for (const [key, value] of Object.entries(answers)) {
    if (value === undefined || value === null || value === '') continue
    if (plateKeys[key]) {
      doc.plate[plateKeys[key]] = Number(value)
      continue
    }
    if (key === 'task') {
      doc.task = String(value).includes('засыпка') ? 'layered-packing' : String(value)
      continue
    }
    if (key === 'mode') {
      doc.task = String(value).includes('функц') ? 'graded-packing' : String(value).includes('случайн') ? 'random-packing' : 'layered-packing'
      continue
    }
    if (key === 'holes.shape') {
      doc.holes.shape = String(value)
      continue
    }
    if (key === 'mesh.background') {
      doc.mesh.background = String(value).split(/[\s,;x×]+/).filter(Boolean).map(Number)
      continue
    }
    if (key.startsWith('quality.')) {
      doc.quality[key.slice('quality.'.length)] = Number(value)
      continue
    }
    if (key.startsWith('extrusion.')) {
      doc.extrusion[key.slice('extrusion.'.length)] = typeof value === 'boolean' ? value : Number(value)
      continue
    }
    if (key === 'addLayer') {
      if (String(value) === 'да') doc.pendingLayer = true
      continue
    }
    const match = /^layer\.(\d+)\.(.+)$/.exec(key)
    if (match) {
      const index = Number(match[1])
      while (doc.holes.layers.length <= index) doc.holes.layers.push({ fromMm: null, toMm: null, diameterMm: null })
      const layer = doc.holes.layers[index]
      if (match[2] === 'inside') layer.inside = String(value) === 'да'
      else layer[match[2]] = Number(value)
    }
  }
  if (doc.pendingLayer) {
    doc.holes.layers.push({ fromMm: null, toMm: null, diameterMm: null })
    doc.pendingLayer = false
  }
  return doc
}

export { PSEUDO2D_SURFACES }
