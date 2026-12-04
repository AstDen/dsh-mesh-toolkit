/**
 * mesh-build/lib/pseudo2d.js — pseudo-2D case dictionaries from one spec.
 *
 * A pseudo-2D case is a slab: a plate of thickness t with through holes whose centres sit on the
 * plate's side planes, so the solid stays connected to itself. The 3D route meshes the slab with
 * snappyHexMesh (castellated buffer layers, `_meshMotionSolver`, patchInfo per STL surface); the
 * 2D route extrudes one cell thick. Every absolute value written here goes through the case unit
 * system: a dictionary number has no units, so `minThickness`, `mergeTolerance` and `minVol` are
 * computed from the case units and the geometry, never copied from another case (plan G6, N2).
 *
 * Evidence: experiments/exp-029_pseudo2d-slab (case_mm_from_params), PLAN-pseudo2d-route §4.2, §7.
 * @module mesh-build/lib/pseudo2d
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Canonical spec version written by mesh_interview and read here. */
export const PSEUDO2D_SCHEMA = 'pseudo2d/1'

/** The ten STL of a pseudo-2D package: name → role and default patch type. */
export const PSEUDO2D_SURFACES = [
  { name: 'fluid_zone', role: 'region', patchType: null },
  { name: 'fluid_to_solid', role: 'wall', patchType: 'wall' },
  { name: 'back_side_fluid', role: 'plane', patchType: 'symmetry' },
  { name: 'front_side_fluid', role: 'plane', patchType: 'symmetry' },
  { name: 'back_side_solid', role: 'plane', patchType: 'symmetry' },
  { name: 'front_side_solid', role: 'plane', patchType: 'symmetry' },
  { name: 'inlet_fluid', role: 'plane', patchType: 'symmetry' },
  { name: 'outlet_fluid', role: 'plane', patchType: 'symmetry' },
  { name: 'symmetry_fluid', role: 'plane', patchType: 'symmetry' },
  { name: 'symmetry_solid', role: 'plane', patchType: 'symmetry' },
]

/** Unit systems a pseudo-2D case may be written in. The STL package is always millimetres. */
export const UNIT_SYSTEMS = {
  mm: { name: 'mm', length: 1, area: 1, volume: 1 },
  m: { name: 'm', length: 0.001, area: 1e-6, volume: 1e-9 },
}

const DEFAULTS = {
  units: 'mm',
  pad: null,              // domain padding on every side, case units; default: 0.0064 x plate thickness
  background: null,       // [nx, ny, nz]; default from the reference ratio (202 cells along z)
  levels: { planes: [2, 2], fluid_to_solid: [2, 3], fluid_zone_inside: [2, 2] },
  layers: { patch_regex: 'fluid_to_solid_particle.*', n_surface_layers: 3, expansion_ratio: 1.5, final_layer_thickness: 1, min_thickness: null },
  extrusion: {
    mode: 'two-stage-1cell', thickness: null, nLayers: 1, mergeFaces: false,
    // Both back-side patches are extruded together so fluid and solid stay separate after splitMeshRegions
    // (exp-029 run_step4_extrude_2d.sh).
    sourcePatches: ['back_side_fluid', 'back_side_solid'],
    exposedPatchName: 'front_side_fluid',
  },
  quality: { profile: 'project', snappy_min_vol: null, gate_min_vol: null, max_non_ortho: 60 },
  run: { foam: null, np: 1 },
}

/** `1e-07` stays `1e-07`; `0.5032` stays `0.5032` — a dictionary number, never locale-formatted. */
export function num(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`pseudo2d: ${value} is not a finite number`)
  if (value === 0) return '0'
  const abs = Math.abs(value)
  if (abs >= 1e-4 && abs < 1e7) {
    const text = String(Number(value.toPrecision(12)))
    return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  }
  return value.toExponential().replace(/e([+-])(\d)$/, 'e$10$2')
}

/** OpenFOAM keyword form of a JS boolean (plan G11: python `True` never reaches a dictionary). */
export function foamBool(value) {
  return value ? 'true' : 'false'
}

function foamHeader(object) {
  return `FoamFile
{
    version     2.0;
    format      ascii;
    class       dictionary;
    object      ${object};
}
`
}

function vec3([x, y, z]) {
  return `(${num(x)} ${num(y)} ${num(z)})`
}

function positive(value, name) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) throw new Error(`pseudo2d: ${name} must be a positive number, got ${value}`)
  return n
}

/**
 * Validate and complete a spec. Throws on a value the mesher cannot honour; collects what the user
 * should know as `warnings` (they are surfaced by the interview and by the plan output).
 */
export function normalizeSpec(raw = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('pseudo2d: spec must be an object')
  const warnings = []
  const units = String(raw.units ?? DEFAULTS.units)
  const factor = UNIT_SYSTEMS[units]
  if (!factor) throw new Error(`pseudo2d: units must be mm or m, got "${units}"`)
  // The spec is written in millimetres by the STL side; convert to case units on the way in.
  const c = factor.length // mm → case length
  const plateRaw = raw.plate ?? {}
  const plate = {
    thickness: positive(plateRaw.thickness_mm ?? plateRaw.thickness, 'plate.thickness_mm') * c,
    width: positive(plateRaw.width_mm ?? plateRaw.width, 'plate.width_mm') * c,
    length: positive(plateRaw.length_mm ?? plateRaw.length, 'plate.length_mm') * c,
  }
  const holesRaw = raw.holes ?? {}
  const layout = holesRaw.layout ? normalizeLayout(holesRaw.layout, c) : null
  const shape = String(holesRaw.shape ?? 'circle')
  if (!['circle', 'square', 'hexagon'].includes(shape)) {
    throw new Error(`pseudo2d: holes.shape "${shape}" is not implemented (circle, square, hexagon)`)
  }
  const holes = {
    shape,
    // `radius_mm` is what the STL generator speaks; the spec keeps the diameter.
    diameter: positive(
      holesRaw.diameter_mm ?? holesRaw.diameter
      ?? (holesRaw.radius_mm !== undefined || holesRaw.radius !== undefined
        ? 2 * Number(holesRaw.radius_mm ?? holesRaw.radius)
        : (layout ? 1 : undefined)),
      'holes.diameter_mm',
    ) * c,
    angle: Number(holesRaw.angle_deg ?? holesRaw.angle ?? 0),
    count: Math.max(1, Math.floor(Number(holesRaw.count ?? 1))),
    firstZ: Number(holesRaw.first_z_mm ?? holesRaw.first_z ?? 0) * c,
    pitchZ: Number(holesRaw.pitch_z_mm ?? holesRaw.pitch_z ?? 0) * c,
    yRule: String(holesRaw.y_rule ?? 'alternate'),
    yValues: (holesRaw.y_values_mm ?? holesRaw.y_values ?? [0, plateRaw.width_mm ?? plateRaw.width]).map((v) => Number(v) * c),
    rowsY: Array.isArray(holesRaw.rows_y) ? holesRaw.rows_y.map((v) => Number(v) * c) : null,
    radii: Array.isArray(holesRaw.radii_mm) ? holesRaw.radii_mm.map((v) => Number(v) * c / 2) : null,
  }
  if (holes.count > 1 && !(holes.pitchZ > 0)) throw new Error('pseudo2d: holes.count > 1 needs holes.pitch_z_mm')
  if (holes.yRule === 'rows' && !(holes.rowsY?.length)) throw new Error('pseudo2d: y_rule "rows" needs holes.rows_y_mm')
  if (holes.yRule !== 'alternate' && holes.yRule !== 'rows' && holes.yRule !== 'fixed') {
    throw new Error(`pseudo2d: holes.y_rule "${holes.yRule}" must be alternate, rows or fixed`)
  }
  if (layout) {
    // The layout owns the body positions: the legacy count/first_z/pitch_z fields are unused.
    holes.layout = layout
    holes.count = 0
    holes.firstZ = 0
    holes.pitchZ = 0
    holes.yRule = 'layout'
  }
  const pad = raw.pad === null || raw.pad === undefined
    ? 0.0064 * (plateRaw.thickness_mm ?? plateRaw.thickness) * c
    : Number(raw.pad) * c
  const meshRaw = raw.mesh ?? {}
  const levels = {
    planes: Array.isArray(meshRaw.levels?.planes) ? meshRaw.levels.planes.map(Number) : DEFAULTS.levels.planes,
    fluid_to_solid: Array.isArray(meshRaw.levels?.fluid_to_solid) ? meshRaw.levels.fluid_to_solid.map(Number) : DEFAULTS.levels.fluid_to_solid,
    fluid_zone_inside: Array.isArray(meshRaw.levels?.fluid_zone_inside) ? meshRaw.levels.fluid_zone_inside.map(Number) : DEFAULTS.levels.fluid_zone_inside,
    // Per-surface override; without it the reference split (fluid planes 2 2, solid caps 0 0) is default.
    surfaces: meshRaw.levels?.surfaces && typeof meshRaw.levels.surfaces === 'object'
      ? Object.fromEntries(Object.entries(meshRaw.levels.surfaces).map(([k, v]) => [k, v.map(Number)]))
      : {},
  }
  const cells = Array.isArray(meshRaw.background) ? meshRaw.background.map((v) => Math.max(1, Math.floor(Number(v)))) : null
  const layersRaw = meshRaw.layers ?? {}
  const layers = {
    patch_regex: String(layersRaw.patch_regex ?? DEFAULTS.layers.patch_regex),
    n_surface_layers: Math.max(0, Math.floor(Number(layersRaw.n_surface_layers ?? DEFAULTS.layers.n_surface_layers))),
    expansion_ratio: Number(layersRaw.expansion_ratio ?? DEFAULTS.layers.expansion_ratio),
    final_layer_thickness: Number(layersRaw.final_layer_thickness ?? DEFAULTS.layers.final_layer_thickness),
    // Absolute: h_min³/6 scaled to the case units. A copied value silently blocks layer extrusion (exp-005).
    min_thickness: layersRaw.min_thickness_mm === undefined && layersRaw.min_thickness === undefined
      ? 1e-4 * c
      : Number(layersRaw.min_thickness_mm ?? layersRaw.min_thickness) * c,
  }
  const extrusionRaw = meshRaw.extrusion ?? {}
  const extrusion = {
    mode: String(extrusionRaw.mode ?? DEFAULTS.extrusion.mode),
    thickness: extrusionRaw.thickness_mm === undefined && extrusionRaw.thickness === undefined
      ? 0.1 * c
      : Number(extrusionRaw.thickness_mm ?? extrusionRaw.thickness) * c,
    nLayers: Math.max(1, Math.floor(Number(extrusionRaw.nLayers ?? DEFAULTS.extrusion.nLayers))),
    mergeFaces: extrusionRaw.mergeFaces === true,
    sourcePatches: Array.isArray(extrusionRaw.sourcePatches) && extrusionRaw.sourcePatches.length
      ? extrusionRaw.sourcePatches.map(String)
      : DEFAULTS.extrusion.sourcePatches,
    exposedPatchName: String(extrusionRaw.exposedPatchName ?? DEFAULTS.extrusion.exposedPatchName),
  }
  if (extrusion.mergeFaces) {
    warnings.push('extrusion.mergeFaces:true makes extrudeMesh merge the front/back faces into a point, face and cell zone that already exists (plan N1) — set false')
  }
  const quality = {
    profile: String(raw.quality?.profile ?? DEFAULTS.quality.profile),
    snappy_min_vol: raw.quality?.snappy_min_vol_mm3 ?? raw.quality?.snappy_min_vol ?? null,
    gate_min_vol: raw.quality?.gate_min_vol_mm3 ?? raw.quality?.gate_min_vol ?? null,
    max_non_ortho: Number(raw.quality?.max_non_ortho ?? DEFAULTS.quality.max_non_ortho),
  }
  const spec = {
    schema: PSEUDO2D_SCHEMA,
    units,
    factor,
    plate,
    pad,
    holes,
    // Everything below is derived; the mesher never re-derives body positions from the STL.
    cells,
    levels,
    layers,
    extrusion,
    quality: {
      ...quality,
      snappy_min_vol: quality.snappy_min_vol === null ? null : Number(quality.snappy_min_vol) * factor.volume,
      gate_min_vol: quality.gate_min_vol === null ? null : Number(quality.gate_min_vol) * factor.volume,
    },
    run: { foam: raw.run?.foam ? String(raw.run.foam) : null, np: Math.max(1, Math.floor(Number(raw.run?.np ?? DEFAULTS.run.np))) },
    patchTypes: raw.patchTypes && typeof raw.patchTypes === 'object' ? { ...raw.patchTypes } : {},
    names: { solidPrefix: String(raw.names?.solidPrefix ?? 'solid_particle'), fluid: String(raw.names?.fluid ?? 'fluid') },
    warnings,
  }
  spec.bodies = deriveBodies(spec)
  spec.domain = deriveDomain(spec)
  if (!spec.cells) spec.cells = defaultBackground(spec)
  // A 2D case is one cell thick: any background the user gave across x is overridden.
  if (spec.extrusion.mode === 'empty') spec.cells[0] = 1
  spec.expected = estimatePseudo2d(spec)
  return spec
}

/**
 * Body layout. A body is the solid of one hole: a cylinder of radius r whose axis runs through the
 * plate thickness (x). `y_rule: alternate` alternates between the two side planes, so the solid
 * touches each plane in turn and never disconnects; `rows` distributes rows along y.
 */
// ---------------------------------------------------------------------------
// Layered / graded / random packing (holes.layout)
// ---------------------------------------------------------------------------
export const GRADING_KINDS = ['linear', 'power', 'log', 'exp']

function optionalInt(value) {
  return value === null || value === undefined ? null : Math.floor(Number(value))
}

/** Diameter as a function of the normalised height t in [0, 1]. */
export function gradedDiameter(kind, t, dMin, dMax, exponent) {
  let s
  if (kind === 'linear') s = t
  else if (kind === 'power') s = t ** exponent
  else if (kind === 'log') s = Math.log1p(exponent * t) / Math.log1p(exponent)
  else if (kind === 'exp') s = (Math.exp(exponent * t) - 1) / (Math.exp(exponent) - 1)
  else throw new Error(`pseudo2d: grading kind "${kind}" is not supported`)
  return dMin + (dMax - dMin) * s
}

/** Deterministic uniform stream, the same constants as pseudo2d_lib.py, so both sides pack identically. */
export function uniformStream(seed) {
  let state = (Number(seed) >>> 0) || 1
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 4294967296
  }
}

/**
 * Validate holes.layout. A layer is a band of the channel height with `rows` bodies of one
 * diameter; its thickness is emergent and the gap to the next layer is its own. Bodies never
 * touch: every spacing is checked against min_gap and a pairwise distance check refuses the rest.
 */
export function normalizeLayout(raw, c) {
  const layout = raw ?? {}
  const mode = String(layout.mode ?? 'layers').toLowerCase()
  if (!['layers', 'graded', 'random'].includes(mode)) {
    throw new Error(`pseudo2d: holes.layout.mode "${mode}" must be layers, graded or random`)
  }
  const minGap = Number(layout.min_gap_mm ?? 0.05) * c
  if (!(minGap > 0)) throw new Error('pseudo2d: holes.layout.min_gap_mm must be > 0: bodies in pseudo-2D never touch')
  const margin = Number(layout.margin_z_mm ?? 1.5) * c
  if (!(margin >= 0)) throw new Error('pseudo2d: holes.layout.margin_z_mm must be >= 0')
  const out = {
    mode,
    minGap,
    margin,
    yStart: Number(layout.y_start_mm ?? 0) * c,
    layers: [],
    grading: null,
    random: null,
  }
  if (mode === 'layers') {
    const rawLayers = layout.layers
    if (!Array.isArray(rawLayers) || rawLayers.length === 0) {
      throw new Error('pseudo2d: holes.layout.layers must be a non-empty list of layers')
    }
    rawLayers.forEach((layer, index) => {
      const diameter = Number(layer.diameter_mm ?? 0) * c
      if (!(diameter > 0)) throw new Error(`pseudo2d: holes.layout.layers[${index}].diameter_mm must be > 0`)
      const bandFrom = layer.from_mm === undefined ? null : Number(layer.from_mm) * c
      const bandTo = layer.to_mm === undefined ? null : Number(layer.to_mm) * c
      if ((bandFrom === null) !== (bandTo === null)) {
        throw new Error(`pseudo2d: holes.layout.layers[${index}] needs both from_mm and to_mm`)
      }
      if (bandFrom !== null && !(bandTo > bandFrom)) {
        throw new Error(`pseudo2d: holes.layout.layers[${index}].to_mm must be above from_mm`)
      }
      const requestedRows = layer.rows === undefined ? null : Math.floor(Number(layer.rows))
      if (requestedRows !== null && requestedRows < 1) {
        throw new Error(`pseudo2d: holes.layout.layers[${index}].rows must be >= 1`)
      }
      let rows = requestedRows
      if (rows === null) {
        if (bandFrom === null) throw new Error(`pseudo2d: holes.layout.layers[${index}] needs rows, or from_mm and to_mm`)
        rows = Math.floor((bandTo - bandFrom - diameter) / (diameter + (layer.gap_mm === undefined ? minGap : Number(layer.gap_mm) * c)) + 1e-9) + 1
        if (rows < 1) {
          throw new Error(
            `pseudo2d: holes.layout.layers[${index}] band ${num(bandTo - bandFrom)} is too narrow for one body of diameter ${num(diameter)}`,
          )
        }
      }
      const gap = layer.gap_mm === undefined ? minGap : Number(layer.gap_mm) * c
      if (gap < minGap - 1e-12) {
        throw new Error(`pseudo2d: holes.layout.layers[${index}].gap_mm is below min_gap_mm: bodies would touch`)
      }
      const layerGap = layer.layer_gap_mm === undefined ? gap : Number(layer.layer_gap_mm) * c
      if (layerGap < minGap - 1e-12) {
        throw new Error(`pseudo2d: holes.layout.layers[${index}].layer_gap_mm is below min_gap_mm`)
      }
      let pitchZ = Number(layer.pitch_z_mm ?? 0) * c
      if (!(pitchZ > 0)) pitchZ = 2 * diameter + minGap
      if (!(pitchZ > diameter + minGap)) {
        throw new Error(`pseudo2d: holes.layout.layers[${index}].pitch_z_mm must exceed diameter + min_gap`)
      }
      const extent = (rows - 1) * (diameter + gap)
      if (bandFrom !== null && bandFrom + extent > bandTo + 1e-9) {
        throw new Error(
          `pseudo2d: holes.layout.layers[${index}] asks for ${rows} rows (${num(extent)}) in a band of ${num(bandTo - bandFrom)}`,
        )
      }
      out.layers.push({
        from: bandFrom,
        to: bandTo,
        start: layer.start_mm === undefined ? null : Number(layer.start_mm) * c,
        end: layer.end_mm === undefined ? null : Number(layer.end_mm) * c,
        inside: Boolean(layer.inside),
        rows,
        diameter,
        gap,
        layerGap,
        pitchZ,
        offsetZ: Number(layer.offset_z_mm ?? 0) * c,
        count: optionalInt(layer.count),
      })
    })
    return out
  }
  if (mode === 'graded') {
    const grading = layout.grading ?? {}
    const kind = String(grading.kind ?? 'linear').toLowerCase()
    if (!GRADING_KINDS.includes(kind)) {
      throw new Error(`pseudo2d: holes.layout.grading.kind "${kind}" must be ${GRADING_KINDS.join(', ')}`)
    }
    const dMin = Number(grading.d_min_mm ?? 0) * c
    const dMax = Number(grading.d_max_mm ?? 0) * c
    if (!(dMin > 0) || !(dMax > 0)) throw new Error('pseudo2d: holes.layout.grading.d_min_mm and d_max_mm must be > 0')
    if (dMax < dMin) throw new Error('pseudo2d: holes.layout.grading.d_max_mm is below d_min_mm')
    const exponent = Number(grading.exponent ?? 2)
    if (!(exponent > 0)) throw new Error('pseudo2d: holes.layout.grading.exponent must be > 0')
    const rows = Math.floor(Number(grading.rows ?? 0))
    if (rows < 1) throw new Error('pseudo2d: holes.layout.grading.rows must be >= 1')
    out.grading = { kind, dMin, dMax, exponent, rows, count: optionalInt(grading.count) }
  } else {
    const cfg = layout.random ?? {}
    const dMin = Number(cfg.d_min_mm ?? 0) * c
    const dMax = Number(cfg.d_max_mm ?? 0) * c
    if (!(dMin > 0) || dMax < dMin) {
      throw new Error('pseudo2d: holes.layout.random needs d_min_mm > 0 and d_max_mm >= d_min_mm')
    }
    const rows = Math.floor(Number(cfg.rows ?? 0))
    if (rows < 1) throw new Error('pseudo2d: holes.layout.random.rows must be >= 1')
    out.random = { dMin, dMax, rows, seed: Math.floor(Number(cfg.seed ?? 0)), count: optionalInt(cfg.count) }
  }
  const widest = mode === 'graded' ? out.grading.dMax : out.random.dMax
  let pitchZ = Number(layout.pitch_z_mm ?? 0) * c
  if (!(pitchZ > 0)) pitchZ = 2 * widest + minGap
  if (!(pitchZ > widest + minGap)) {
    throw new Error('pseudo2d: holes.layout.pitch_z_mm must exceed the widest diameter + min_gap')
  }
  out.pitchZ = pitchZ
  out.offsetZ = 0
  return out
}

/** Rows of bodies as (y, radius, pitchZ, offsetZ, count), in case units. */
export function layoutRows(layout, plate) {
  const width = plate.width
  const gap = layout.minGap
  let y = layout.yStart
  const rows = []
  if (layout.mode === 'layers') {
    const layers = layout.layers
    let centre = layout.yStart
    layers.forEach((layer, index) => {
      const radius = layer.diameter / 2
      if (layer.from !== null && layer.from !== undefined) centre = layer.from
      for (let k = 0; k < layer.rows; k += 1) {
        rows.push({
          layer: index,
          y: centre + k * (layer.diameter + layer.gap),
          radius,
          pitchZ: layer.pitchZ,
          offsetZ: layer.offsetZ,
          count: layer.count,
          start: layer.start ?? null,
          end: layer.end ?? null,
          inside: layer.inside === true,
        })
      }
      const layerEnd = centre + (layer.rows - 1) * (layer.diameter + layer.gap) + radius
      if (index + 1 < layers.length) {
        const next = layers[index + 1]
        centre = next.from !== null && next.from !== undefined
          ? next.from
          : layerEnd + layer.layerGap + next.diameter / 2
      } else {
        centre = layerEnd
      }
    })
    if (centre > width + 1e-9) {
      throw new Error(`pseudo2d: the layers need ${num(centre)} of plate width, the plate is ${num(width)}`)
    }
    return rows
  }
  let diameters = []
  let count
  if (layout.mode === 'graded') {
    const grading = layout.grading
    for (let i = 0; i < grading.rows; i += 1) {
      diameters.push(gradedDiameter(grading.kind, (i + 0.5) / grading.rows, grading.dMin, grading.dMax, grading.exponent))
    }
    count = grading.count
  } else {
    const cfg = layout.random
    const uniform = uniformStream(cfg.seed)
    for (let i = 0; i < cfg.rows; i += 1) diameters.push(cfg.dMin + uniform() * (cfg.dMax - cfg.dMin))
    count = cfg.count
  }
  let centre = y
  let previousRadius = null
  for (const diameter of diameters) {
    const radius = diameter / 2
    if (previousRadius !== null) centre += previousRadius + gap + radius
    rows.push({ layer: 0, y: centre, radius, pitchZ: layout.pitchZ, offsetZ: layout.offsetZ, count })
    previousRadius = radius
  }
  const needed = centre + (previousRadius ?? 0)
  if (needed > width + 1e-9) {
    throw new Error(`pseudo2d: the rows need ${num(needed)} of plate width, the plate is ${num(width)}`)
  }
  return rows
}

/** Refuse a packing in which two bodies come closer than min_gap (pseudo-2D never touches). */
export function checkBodyGaps(bodies, minGap) {
  let worst = null
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      const a = bodies[i]
      const b = bodies[j]
      const gap = Math.hypot(a.y - b.y, a.z - b.z) - a.radius - b.radius
      if (!worst || gap < worst.gap) worst = { gap, a, b }
    }
  }
  if (worst && worst.gap < minGap - 1e-9) {
    throw new Error(
      `pseudo2d: bodies ${worst.a.index} and ${worst.b.index} are ${num(worst.gap)} apart, min_gap is ${num(minGap)}: `
      + 'bodies in pseudo-2D never touch',
    )
  }
}

export function bodiesFromLayout(spec) {
  const { holes, plate, names } = spec
  const layout = holes.layout
  const bodies = []
  for (const row of layoutRows(layout, plate)) {
    const radius = row.radius
    const pitch = row.pitchZ
    const first = row.start !== null && row.start !== undefined
      ? row.start
      : Math.max(layout.margin + row.offsetZ, radius)
    if (first - radius < -1e-9) {
      throw new Error(`pseudo2d: a body at z=${num(first)} starts before the plate inlet (radius ${num(radius)})`)
    }
    let count = row.count
    if (count === null) {
      count = row.end !== null && row.end !== undefined
        ? Math.floor((row.end - first) / pitch + 1e-9) + 1
        : Math.floor((plate.length - first - radius) / pitch + 1e-9) + 1
    }
    if (count < 1) throw new Error(`pseudo2d: no room for a body along z (radius ${num(radius)})`)
    for (let i = 0; i < count; i += 1) {
      const z = first + i * pitch
      if (z + radius > plate.length + 1e-9) {
        throw new Error(`pseudo2d: a body at z=${num(z)} leaves the plate — reduce count or pitch`)
      }
      bodies.push({
        index: bodies.length,
        layer: row.layer,
        y: row.y,
        z,
        radius,
        name: `${names.solidPrefix}_${bodies.length}_0`,
      })
    }
  }
  checkBodyGaps(bodies, layout.minGap)
  return bodies
}

export function deriveBodies(spec) {
  const { holes, plate, names } = spec
  if (holes.layout) return bodiesFromLayout(spec)
  const bodies = []
  const r0 = holes.diameter / 2
  for (let i = 0; i < holes.count; i += 1) {
    const z = holes.firstZ + i * holes.pitchZ
    if (z - r0 < -spec.pad - 1e-9 || z + r0 > plate.length + spec.pad + 1e-9) {
      throw new Error(`pseudo2d: hole ${i} at z=${num(z)} leaves the plate [0, ${num(plate.length)}] — fix count/pitch/first_z`)
    }
    let y
    let radius = holes.radii ? holes.radii[i % holes.radii.length] : r0
    if (holes.yRule === 'alternate') {
      y = holes.yValues[i % holes.yValues.length]
    } else if (holes.yRule === 'rows') {
      const rows = holes.rowsY
      y = rows[i % rows.length]
    } else {
      y = holes.yValues[0]
    }
    if (y < -1e-9 || y > plate.width + 1e-9) {
      throw new Error(`pseudo2d: hole ${i} has y=${num(y)} outside the plate width [0, ${num(plate.width)}]`)
    }
    bodies.push({ index: i, y, z, radius, name: `${names.solidPrefix}_${i}_0` })
  }
  return bodies
}

/** The blockMesh domain: the STL package bbox padded by `pad` on every side.
 *  An `empty` extraction keeps no padding across the thickness: the two side planes are the
 *  blockMesh faces themselves and become `empty` patches, so the mesh is one cell thick. */
export function deriveDomain(spec) {
  const { plate, pad } = spec
  const padX = spec.extrusion.mode === 'empty' ? 0 : pad
  // `-padX || 0` keeps a zero pad zero instead of -0 in the dictionary
  return { min: [-padX || 0, -pad, -pad], max: [plate.thickness + padX, plate.width + pad, plate.length + pad] }
}

/** Background cells from the reference ratio: the smallest in-plane cell is kept square-ish. */
export function defaultBackground(spec) {
  const { domain, plate } = spec
  const dy = 0.234375 // mm, exp-029: width 1.4064 / 6
  const dz = (domain.max[2] - domain.min[2]) / 202
  const empty = spec.extrusion.mode === 'empty'
  const dx = empty ? 1 : Math.max(1, Math.round((domain.max[0] - domain.min[0]) / (0.0625 * plate.width / 1.4)))
  const ny = Math.max(1, Math.round((domain.max[1] - domain.min[1]) / dy))
  const nz = Math.max(1, Math.round((domain.max[2] - domain.min[2]) / dz))
  return [dx, ny, nz]
}

/** Smallest cell in the refined mesh and the absolute thresholds derived from it (plan G6). */
export function estimatePseudo2d(spec) {
  const { domain, cells, levels } = spec
  const size = [0, 1, 2].map((axis) => (domain.max[axis] - domain.min[axis]) / cells[axis])
  const maxLevel = Math.max(...levels.planes, ...levels.fluid_to_solid, ...levels.fluid_zone_inside)
  const hMin = Math.min(...size) / 2 ** maxLevel
  const minVol = (hMin ** 3) / 6
  return {
    backgroundCells: cells[0] * cells[1] * cells[2],
    maxLevel,
    hMin,
    minVol,
    snappyMinVol: spec.quality.snappy_min_vol ?? minVol,
    gateMinVol: spec.quality.gate_min_vol ?? minVol / 12,
    zones: 1 + spec.bodies.length,
  }
}

/** patchInfo type per surface: spec override wins over the contract default. */
export function patchTypeOf(spec, surface) {
  return spec.patchTypes[surface.name] ?? surface.patchType
}

/** Surfaces the reference keeps at level 0: the solid caps and the solid's z-plane. */
const UNREFINED_PLANES = new Set(['back_side_solid', 'front_side_solid', 'symmetry_solid', 'symmetry_fluid'])

function planeLevels(spec, surface) {
  // exp-029 refines the fluid planes (2 2) and leaves the solid caps at (0 0); the reference
  // dictionary is the contract, so a per-surface override wins, then this default.
  const override = spec.levels.surfaces?.[surface.name]
  if (Array.isArray(override)) return override
  return UNREFINED_PLANES.has(surface.name) ? [0, 0] : spec.levels.planes
}

function borderBlock(spec, surface) {
  const type = patchTypeOf(spec, surface)
  const lines = []
  if (surface.role === 'wall') {
    lines.push(`        level (${spec.levels.fluid_to_solid[0]} ${spec.levels.fluid_to_solid[1]});`)
    lines.push('        patchInfo')
    lines.push('        {')
    lines.push(`            type ${type};`)
    lines.push('        }')
    lines.push('        addBufferLayers true;')
  } else {
    const level = planeLevels(spec, surface)
    lines.push(`        level (${level[0]} ${level[1]});`)
    if (type) {
      lines.push('        patchInfo')
      lines.push('        {')
      lines.push(`            type ${type};`)
      lines.push('        }')
    }
    lines.push('        addBufferLayers false;')
  }
  return lines.join('\n')
}

/** blockMeshDict of the padded slab. `scale` stays out: one unit system per case. */
export function blockMeshDict(spec) {
  const { domain, cells } = spec
  const empty = spec.extrusion.mode === 'empty'
  const [x0, y0, z0] = domain.min
  const [x1, y1, z1] = domain.max
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ]
  return `${foamHeader('blockMeshDict')}
scale 1;

vertices
(
${v.map((p) => `    ${vec3(p)}`).join('\n')}
);

blocks
(
    hex (0 1 2 3 4 5 6 7) (${cells[0]} ${cells[1]} ${cells[2]}) simpleGrading (1 1 1)
);

edges
(
);

boundary
(
${empty ? `    back_side_fluid
    {
        type empty;
        faces ((0 4 7 3));
    }

    front_side_fluid
    {
        type empty;
        faces ((1 5 4 0));
    }

    symmetry_fluid
    {
        type symmetry;
        faces
        (
            (3 7 6 2)
            (2 6 5 1)
        );
    }

    inlet_fluid
    {
        type patch;
        faces ((0 3 2 1));
    }

    outlet_fluid
    {
        type patch;
        faces ((4 5 6 7));
    }` : `    world
    {
        type patch;
        faces
        (
            (3 7 6 2)
            (0 4 7 3)
            (2 6 5 1)
            (1 5 4 0)
            (0 3 2 1)
            (4 5 6 7)
        );
    }`}
);
`
}

/** snappyHexMeshDict: castellated buffer layers, per-surface patchInfo, layers by faceZone regex. */
/**
 * A point guaranteed to sit in the fluid: the reference's `(0.25 1 1)` sits in a gap, and a
 * mid-plate guess lands inside a half-cylinder (r=1 with plate width 1.4) — the zone flood
 * then swallows the whole mesh and snappy reports overlapping cellZones. Scan the plate for a
 * point clear of every body.
 */
export function fluidSeedPoint(spec) {
  const { plate, bodies } = spec
  const x = plate.thickness / 2
  const clearance = (y, z) => Math.min(...bodies.map((b) => Math.hypot(y - b.y, z - b.z) - b.radius))
  let best = null
  const zSpan = Math.max(plate.length - 0.002, 0.001)
  const ySpan = Math.max(plate.width - 0.002, 0.001)
  for (let iz = 0; iz <= 60; iz += 1) {
    const z = 0.001 + (iz / 60) * zSpan
    for (let iy = 0; iy <= 20; iy += 1) {
      const y = 0.001 + (iy / 20) * ySpan
      const c = clearance(y, z)
      if (!best || c > best.c) best = { point: [x, y, z], c }
    }
  }
  if (!best || best.c <= 0) throw new Error('pseudo2d: no fluid point clear of the bodies — the bodies fill the plate')
  return best.point
}

export function snappyHexMeshDict(spec) {
  // An `empty` extraction carries no solid region: the mesh is one cell thick, the side planes are
  // blockMesh `empty` patches, and the holes are walls. So only the fluid-to-solid surface is
  // snapped, there are no cellZones and no buffer layers.
  const empty = spec.extrusion.mode === 'empty'
  const surfaces = PSEUDO2D_SURFACES
    .filter((s) => !empty || s.name === 'fluid_to_solid')
    .sort((a, b) => a.name.localeCompare(b.name))
  const features = surfaces.filter((s) => s.name !== 'fluid_zone')
  const borders = surfaces.filter((s) => s.role !== 'region')
  const scaleLine = spec.units === 'mm' ? '' : '        scale 0.001;\n'
  const seed = fluidSeedPoint(spec)
  const locations = empty
    ? [`        (${vec3(seed)} ${spec.names.fluid})`]
    : [
      `        (${vec3(seed)} ${spec.names.fluid})`,
      ...spec.bodies
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((b) => `        (${vec3([spec.plate.thickness / 2, b.y, b.z])} ${b.name})`),
    ]
  const refinementRegions = empty ? `
    refinementRegions
    {
    }
` : `
    refinementRegions
    {
        fluid_zone
        {
            mode inside;
            levels ((${spec.levels.fluid_zone_inside[0]} ${spec.levels.fluid_zone_inside[1]}));
        }
    }
`
  return `${foamHeader('snappyHexMeshDict')}
type castellatedBufferLayer;
castellatedMesh true;
snap true;
addLayers ${empty ? 'false' : 'true'};

geometry
{
${surfaces.map((s) => `    ${s.name}
    {
        type triSurfaceMesh;
        file "${s.name}.stl";
        name ${s.name};
${scaleLine}    }`).join('\n')}
}

castellatedMeshControls
{
    maxLocalCells 100000;
    maxGlobalCells 2000000;
    minRefinementCells 0;
    nCellsBetweenLevels 1;

    features
    (
${features.map((s) => `        { file "${s.name}.eMesh"; level 0; }`).join('\n')}
    );

    refinementSurfaces
    {
${borders.map((s) => `        ${s.name}
        {
${borderBlock(spec, s)}
        }`).join('\n')}
    }

    resolveFeatureAngle 180;
${refinementRegions}
    locationsInMesh
    (
${locations.join('\n')}
    );
    allowFreeStandingZoneFaces false;
}

_meshMotionSolver
{
    solver displacementPointSmoothing;
    displacementPointSmoothingCoeffs
    {
        pointSmoother laplacian;
        nPointSmootherIter 10;
    }
}

snapControls
{
    nSmoothPatch 3;
    tolerance 1.0;
    concaveAngle 180;
    minAreaRatio -1;
    nSolveIter 10;
    nRelaxIter 5;
    nFeatureSnapIter 10;
    implicitFeatureSnap true;
    explicitFeatureSnap true;
    multiRegionFeatureSnap true;
    \${_meshMotionSolver}
}

addLayersControls
{
    relativeSizes true;

    layers
    {
        "${spec.layers.patch_regex}"
        {
            nSurfaceLayers ${spec.layers.n_surface_layers};
        }
    }

    expansionRatio ${num(spec.layers.expansion_ratio)};
    finalLayerThickness ${num(spec.layers.final_layer_thickness)};
    minThickness ${num(spec.layers.min_thickness)};
    nGrow 0;
    featureAngle 30;
    nRelaxIter 5;
    nSmoothSurfaceNormals 1;
    nSmoothNormals 3;
    nSmoothThickness 10;
    maxFaceThicknessRatio 0.5;
    maxThicknessToMedialRatio 0.3;
    minMedialAxisAngle 90;
    nBufferCellsNoExtrude 0;
    meshShrinker displacementMotionSolver;
    \${_meshMotionSolver}
    displacementPointSmoothingCoeffs { nPointSmootherIter 100; };
    nLayerIter 50;
    nRelaxedIter 20;
}

meshQualityControls
{
    #include "meshQualityDict"
    relaxed
    {
        maxNonOrtho 75;
    }
    nSmoothScale 4;
    errorReduction 0.75;
}

writeFlags
(
    scalarLevels
    layerSets
    layerFields
);

debugFlags ();

mergeTolerance ${num(1e-6 * spec.factor.length)};
`
}

/** meshQualityDict: the absolute minVol from the refined cell size, not a copied template value. */
export function meshQualityDict(spec) {
  const minVol = spec.expected.snappyMinVol
  // The annotated template carries the build's own defaults; only the absolute minVol and the two
  // skewness checks are overridden. Writing a shorter hand-made dictionary would silently drop the
  // keys this build checks (see AGENTS.md §6: minVol is absolute, h_min^3/6).
  return `${foamHeader('meshQualityDict')}
#includeEtc "caseDicts/meshQualityDict"
maxBoundarySkewness -1;
maxInternalSkewness -1;
minVol ${num(minVol)};
`
}

/** surfaceFeatureExtractDict (OpenFOAM.com) or surfaceFeaturesDict (OpenFOAM.org 14). */
export function surfaceFeaturesDict(spec, modern = false) {
  const empty = spec.extrusion.mode === 'empty'
  const names = PSEUDO2D_SURFACES.filter((s) => s.name !== 'fluid_zone' && (!empty || s.name === 'fluid_to_solid'))
  if (modern) {
    const lines = names.map((s) => `    "${s.name}.stl" { surface "${s.name}"; includedAngle 150; }`)
    return `${foamHeader('surfaceFeaturesDict')}
surfaces
(
${lines.join('\n')}
);
`
  }
  return `${foamHeader('surfaceFeatureExtractDict')}
${names.map((s) => `${s.name}.stl
{
    extractionMethod extractFromSurface;
    extractFromSurfaceCoeffs { includedAngle 150; }
    writeObj yes;
}`).join('\n\n')}
`
}

export function fvSchemesDict() {
  return `${foamHeader('fvSchemes')}
ddtSchemes
{
    default         none;
}

gradSchemes
{
    default         Gauss linear;
}

divSchemes
{
    default         none;
}

laplacianSchemes
{
    default         Gauss linear limited corrected 0.33;
    laplacian(diffusivity,cellDisplacement) Gauss linear corrected;
}

interpolationSchemes
{
    default    linear;
}

snGradSchemes
{
    default         limited corrected 0.33;
}
`
}

export function fvSolutionDict(spec) {
  // The absolute tolerance must follow the units: a metre-case needs 1e-11 where the millimetre
  // reference used 1e-8 (plan N2).
  const tol = spec.units === 'm' ? 1e-11 : 1e-8
  return `${foamHeader('fvSolution')}
solvers
{
    cellDisplacement
    {
        solver          PCG;
        preconditioner  DIC;
        tolerance       ${num(tol)};
        relTol          0;
    }
}
`
}

/** scotch takes no `coeffs` — a coeffs block next to it is a fatal error (plan G12). */
export function decomposeParDict(spec) {
  return `${foamHeader('decomposeParDict')}
numberOfSubdomains ${Math.max(1, Math.floor(spec.run.np))};

method scotch;
`
}

export function controlDict(spec) {
  return `${foamHeader('controlDict')}
application     snappyHexMesh;
startFrom       startTime;
startTime       0;
stopAt          endTime;
endTime         1;
deltaT          1;
writeControl    timeStep;
writeInterval   1;
purgeWrite      0;
writeFormat     ascii;
writePrecision  10;
writeCompression off;
timeFormat      general;
timePrecision   6;
runTimeModifiable true;
`
}

/**
 * extrudeMeshDict for the 2D stage: one layer along x, placed a thickness away from the slab. The
 * source is the 3D case; the target is a new directory that must carry its own system/ (plan N3).
 */
export function extrudeMeshDict(spec, { sourceCase = '.', thickness = null } = {}) {
  return `${foamHeader('extrudeMeshDict')}
constructFrom patch;
sourceCase "${sourceCase}";
sourcePatches (${spec.extrusion.sourcePatches.join(' ')});

exposedPatchName ${spec.extrusion.exposedPatchName};

flipNormals false;

extrudeModel        linearNormal;

nLayers ${Math.max(1, Math.floor(spec.extrusion.nLayers))};

expansionRatio 1;

linearNormalCoeffs
{
    thickness ${num(thickness ?? spec.extrusion.thickness)};
}

mergeFaces ${foamBool(spec.extrusion.mergeFaces)};
`
}

/**
 * Write the case dictionaries. STL are copied from `stlDir` (mm package) into constant/triSurface;
 * with units "m" the geometry block carries `scale 0.001`, so nothing is rescaled on disk.
 */
export function buildPseudo2dCase(specRaw, caseDir, { stlDir = null, modernFeatures = null } = {}) {
  const spec = specRaw?.schema === PSEUDO2D_SCHEMA && specRaw.bodies ? specRaw : normalizeSpec(specRaw)
  const target = resolve(caseDir)
  const systemDir = join(target, 'system')
  const triDir = join(target, 'constant', 'triSurface')
  mkdirSync(systemDir, { recursive: true })
  mkdirSync(triDir, { recursive: true })
  const files = {
    'system/blockMeshDict': blockMeshDict(spec),
    'system/snappyHexMeshDict': snappyHexMeshDict(spec),
    'system/meshQualityDict': meshQualityDict(spec),
    'system/fvSchemes': fvSchemesDict(),
    'system/fvSolution': fvSolutionDict(spec),
    'system/decomposeParDict': decomposeParDict(spec),
    'system/controlDict': controlDict(spec),
    ...(spec.extrusion.mode === 'empty' ? {} : { 'system/extrudeMeshDict': extrudeMeshDict(spec) }),
  }
  const modern = modernFeatures === true
  if (modern) files['system/surfaceFeaturesDict'] = surfaceFeaturesDict(spec, true)
  else files['system/surfaceFeatureExtractDict'] = surfaceFeaturesDict(spec, false)
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(target, rel), content, 'utf8')
  const stl = []
  if (stlDir) {
    for (const surface of PSEUDO2D_SURFACES) {
      const src = join(resolve(stlDir), `${surface.name}.stl`)
      if (!existsSync(src)) throw new Error(`pseudo2d: the package is missing ${surface.name}.stl in ${stlDir}`)
      const dst = join(triDir, `${surface.name}.stl`)
      copyFileSync(src, dst)
      stl.push(`constant/triSurface/${surface.name}.stl`)
    }
  }
  return { spec, caseDir: target, files: [...Object.keys(files), ...stl], expected: spec.expected }
}

/** Read a spec from a generator report or a preset (both are millimetre documents). */
export function specFromDocument(document = {}) {
  const preset = document.preset ?? document.spec ?? document
  const report = document.report ?? null
  const merged = {
    units: document.units ?? preset.mesh?.units ?? preset.units ?? 'mm',
    plate: preset.plate ?? {},
    holes: preset.holes ?? {},
    pad: preset.pad ?? null,
    mesh: {
      ...(preset.mesh ?? {}),
      extrusion: { ...(preset.mesh?.extrusion ?? {}), ...(document.extrusion ?? {}) },
    },
    quality: preset.quality ?? {},
    run: { ...(preset.run ?? {}), np: document.np ?? preset.run?.np ?? 1 },
  }
  return normalizeSpec(merged)
}

/** One-line human summary of a normalised spec (used by plan/preview output). */
export function describeSpec(spec) {
  const mode = spec.extrusion.mode === 'empty' ? 'empty (one cell thick)' : 'two-stage extrusion'
  return `${spec.bodies.length} bodies, ${mode}, plate ${num(spec.plate.thickness)} x ${num(spec.plate.width)} x ${num(spec.plate.length)} ${spec.units}, `
    + `background ${spec.cells.join('x')}, h_min ${num(spec.expected.hMin)} ${spec.units}, minVol ${num(spec.expected.snappyMinVol)}`
}

/** Read a reference JSON (used by tests and by the plan output to compare with exp-029). */
export function readReference(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

/**
 * The `empty` variant of a pseudo-2D case: after the one-cell extrusion, keep only the fluid
 * region and turn the two plate faces into `empty` patches, so checkMesh sees a genuine 2D mesh.
 * Interfaces that were mappedWall pairs (fluid ↔ solid) become plain walls; the solid regions
 * are removed, because in the empty variant there is no solid mesh to couple with.
 */
export function stripToFluidRegion(caseDir, { fluidName = 'fluid' } = {}) {
  const constantDir = join(caseDir, 'constant')
  if (!existsSync(constantDir)) throw new Error(`stripToFluidRegion: ${caseDir} has no constant/`)
  const fluidDir = join(constantDir, fluidName)
  if (!existsSync(fluidDir)) throw new Error(`stripToFluidRegion: no region ${fluidName} in ${constantDir}`)
  const removedRegions = []
  for (const entry of readdirSync(constantDir)) {
    if (entry === fluidName || !existsSync(join(constantDir, entry, 'polyMesh'))) continue
    rmSync(join(constantDir, entry), { recursive: true, force: true })
    removedRegions.push(entry)
  }
  const zeroDir = join(caseDir, '0')
  if (existsSync(zeroDir)) {
    for (const entry of readdirSync(zeroDir)) {
      if (entry === fluidName) continue
      const dir = join(zeroDir, entry)
      if (statSync(dir).isDirectory()) rmSync(dir, { recursive: true, force: true })
    }
  }
  const boundaryFile = join(fluidDir, 'polyMesh', 'boundary')
  const text = readFileSync(boundaryFile, 'utf8')
  const retyped = []
  const out = text.replace(/\n    (\w+)\n    \{\n([\s\S]*?)\n    \}/g, (whole, name, body) => {
    const typeMatch = /type\s+(\w+)\s*;/.exec(body)
    const faces = /nFaces\s+(\d+)\s*;/.exec(body)
    const start = /startFace\s+(\d+)\s*;/.exec(body)
    if (!typeMatch || !faces || !start) return whole
    const from = typeMatch[1]
    let to = from
    if (name === 'back_side_fluid' || name === 'front_side_fluid') to = 'empty'
    else if (name.startsWith('fluid_to_solid')) to = 'wall'
    if (to !== from) retyped.push({ patch: name, from, to })
    return `\n    ${name}\n    {\n        type            ${to};\n        nFaces          ${faces[1]};\n        startFace       ${start[1]};\n    }`
  })
  const backup = `${boundaryFile}.bak`
  if (!existsSync(backup)) copyFileSync(boundaryFile, backup)
  writeFileSync(boundaryFile, out)
  return { caseDir, fluidName, removedRegions, retyped }
}
