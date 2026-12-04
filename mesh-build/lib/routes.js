/**
 * mesh-build/lib/routes.js — data-driven mesh routes (data/engine.json).
 *
 * A route is an ordered list of shell steps with placeholders. Conditions are a
 * small closed vocabulary resolved at execution time, so most changes (new
 * command, new step, different order) never touch code.
 * @module mesh-build/lib/routes
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { displayPath, q, readJson, runBash, tail } from './common.js'
import { probeCaps } from './caps.js'

/** Load and validate the engine description. */
export function loadEngine(dataDir) {
  const file = join(dataDir, 'engine.json')
  const raw = readJson(file, 'engine.json')
  const routes = Array.isArray(raw.routes) ? raw.routes : []
  if (routes.length === 0) throw new Error('engine.json: routes[] is empty')
  for (const route of routes) {
    if (!route.id || !Array.isArray(route.steps)) throw new Error(`engine.json: route ${route.id ?? '<no id>'} needs id and steps[]`)
  }
  return { ...raw, routes, file }
}

/** Compact catalog for the no-route call. */
export function catalogRoutes(engine) {
  return engine.routes.map((route) => ({
    id: route.id,
    title: route.title,
    when: route.when,
    software: route.software,
    evidence: route.evidence ?? [],
    requires: route.requires ?? [],
    steps: route.steps.map((step) => step.name),
    failures: route.failures ?? [],
  }))
}

// Which executables/flags this installation actually has. Delegated to lib/caps.js, which reads both the
// executables and the annotated dictionaries of the installed build (the only honest oracle: cfMesh is
// OpenCFD-only, `surfaceFeatures` is Foundation-only, and the layer key differs between builds).
const PROBE_CACHE = new Map()

/** Probe one installation: executables, dictionary keys and distribution-specific features. */
export function probeInstallation(config) {
  const key = config.openfoamBashrc || '(none)'
  if (PROBE_CACHE.has(key)) return PROBE_CACHE.get(key)
  const caps = probeCaps(config)
  const probe = {
    tools: caps.commands ?? {},
    mergeTol: caps.features?.mergeTol === true,
    surfaceFeatures: caps.features?.featuresNew === true,
    ok: caps.ok,
    error: caps.error,
    caps,
  }
  PROBE_CACHE.set(key, probe)
  return probe
}

/** Placeholder context plus runtime flags. */
export function makeContext(config, args, caseDir) {
  const features = probeInstallation(config)
  // Absolute: every step runs with cwd = caseDir and also passes `-case {caseDir}`, so a relative path
  // would be resolved twice (`<case>/<case>`, seen with topoSet: "cannot open root directory").
  return {
    caseDir: resolve(caseDir),
    config,
    args,
    np: Math.max(1, Math.floor(Number(args.np) || config.np || 1)),
    msh: args.msh ? String(args.msh) : '',
    gmshScript: args.gmshScript ? String(args.gmshScript) : '',
    gmshArgs: Array.isArray(args.gmshArgs) ? args.gmshArgs.map(String) : [],
    // The extrude step runs with cwd = the 3D case and writes into {caseDir}; `sourceCase "."` in
    // extrudeMeshDict is resolved against that cwd (plan N4), never against the target.
    sourceCase: args.sourceCase ? resolve(String(args.sourceCase)) : '',
    features,
    mergeTol: features.mergeTol === true,
  }
}

function enabled(when, ctx) {
  const { args, np } = ctx
  // A step may require several conditions: ["serial", "mesh"] = serial AND a 3D run.
  if (Array.isArray(when)) return when.every((condition) => enabled(condition, ctx))
  switch (when ?? 'always') {
    case 'always': return true
    case 'blockMesh': return args.skipBlockMesh !== true
    case 'features':
      // A dry run previews the scaffold in a temp dir, so the dictionary is not on disk yet —
      // scaffold promises one, therefore the step will exist at run time.
      return args.features !== false
        && (args.scaffold === true || existsSync(join(ctx.caseDir, 'system', 'surfaceFeatureExtractDict')))
    case 'featuresLegacy': {
      // OpenFOAM.com: surfaceFeatureExtract. OpenFOAM.org 14 has only a deprecation stub.
      const wanted = args.features !== false
        && (args.scaffold === true || existsSync(join(ctx.caseDir, 'system', 'surfaceFeatureExtractDict')))
      return wanted && ctx.features?.surfaceFeatures !== true
    }
    case 'featuresNew': {
      // OpenFOAM.org 14: surfaceFeatures + surfaceFeaturesDict (surfaceFeatureExtract is a stub).
      const wanted = args.features !== false
        && (args.scaffold === true || existsSync(join(ctx.caseDir, 'system', 'surfaceFeaturesDict')))
      return wanted && ctx.features?.surfaceFeatures === true
    }
    // `mesh` = the 3D meshing half of the route; an extrude-only call (extrude:true) supplies the
    // source case and runs only the extrusion steps.
    case 'mesh': return args.extrude !== true
    case 'extrude': return args.extrude === true
    case 'parallel': return np > 1
    case 'parallelMergeTol': return np > 1 && ctx.mergeTol === true
    case 'parallelNoMergeTol': return np > 1 && ctx.mergeTol === false
    case 'serial': return np <= 1
    case 'splitRegions': return args.splitRegions === true
    default:
      // `dict:<case-relative path>`: the step runs only when its own dictionary exists. This is how the
      // mesh-surgery whitelist (TW-07) stays honest: a missing dictionary means "not requested", and the
      // preflight still refuses a route whose utilities are absent from the build.
      if (typeof when === 'string' && when.startsWith('dict:')) {
        return existsSync(join(ctx.caseDir, when.slice(5)))
      }
      if (typeof when === 'string' && when.startsWith('args:')) {
        const value = args[when.slice(5)]
        return value !== undefined && value !== null && value !== '' && value !== false
      }
      throw new Error(`engine.json: unknown step condition "${when}"`)
  }
}

/** Substitute placeholders in a command template. */
export function renderCommand(template, ctx) {
  return String(template).replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) => {
    switch (key) {
      case 'caseDir': return q(ctx.caseDir)
      case 'sourceCase': return ctx.sourceCase ? q(ctx.sourceCase) : ''
      case 'np': return String(ctx.np)
      case 'msh': return ctx.msh ? q(ctx.msh) : ''
      case 'python': return q(ctx.config.python)
      case 'gmshScript': return ctx.gmshScript ? q(ctx.gmshScript) : ''
      case 'gmshArgs': return ctx.gmshArgs.map((a) => q(a)).join(' ')
      case 'mergeTol': return ctx.mergeTol ? '-mergeTol 1e-6' : ''
      default: throw new Error(`unknown route placeholder {${key}}`)
    }
  })
}

/** A step's working directory: raw path, never quoted (it goes to spawn's cwd). */
function renderCwd(template, ctx) {
  return String(template).replace(/\{(caseDir|sourceCase)\}/g, (m, key) => (key === 'caseDir' ? ctx.caseDir : ctx.sourceCase))
}

/** Steps that will run for this context (planning only, no execution). */
export function planRoute(route, ctx) {
  return route.steps
    .map((step, index) => ({ ...step, index: index + 1 }))
    .filter((step) => enabled(step.when, ctx))
}

/** Preflight: required dictionaries and files must exist before running. */
export function preflight(config, route, args, caseDir) {
  const problems = []
  if (route.id === 'check') {
    if (!existsSync(join(caseDir, 'constant'))) problems.push(`no constant/ in ${displayPath(config, caseDir)}`)
    return problems
  }
  if (args.extrude === true) {
    // Two-stage run: the 3D case supplies the mesh, the target only needs the extrusion dictionaries.
    if (!args.sourceCase) problems.push('extrude:true needs sourceCase (the meshed 3D case)')
    for (const dict of ['extrudeMeshDict', 'fvSchemes', 'fvSolution', 'controlDict']) {
      if (!existsSync(join(caseDir, 'system', dict))) problems.push(`extrude:true needs system/${dict} in the target case`)
    }
    if (args.sourceCase && !existsSync(join(args.sourceCase, 'constant', 'polyMesh'))) {
      problems.push(`sourceCase has no constant/polyMesh: ${displayPath(config, args.sourceCase)}`)
    }
    return problems
  }
  const snappyLike = route.id === 'snappy' || route.id === 'pseudo2d'
  if (args.skipBlockMesh !== true && snappyLike && !existsSync(join(caseDir, 'system', 'blockMeshDict'))) {
    problems.push('missing system/blockMeshDict (needed unless skipBlockMesh:true)')
  }
  if (snappyLike && !existsSync(join(caseDir, 'system', 'snappyHexMeshDict'))) {
    problems.push('missing system/snappyHexMeshDict')
  }
  if (route.id === 'cfmesh' && !existsSync(join(caseDir, 'system', 'meshDict'))) {
    problems.push('missing system/meshDict (cfMesh dictionary)')
  }
  if (route.id === 'gmsh') {
    if (!ctxGmsh(args)) problems.push('route gmsh needs gmshScript and msh')
  }
  // Distribution check: cfMesh ships only with OpenFOAM.com. Report it as a missing
  // executable with a hint, not as a cryptic "command not found" in step 3 of the log.
  const requires = Array.isArray(route.requires) ? route.requires : []
  if (requires.length) {
    const probe = probeInstallation(config)
    if (probe.ok) {
      for (const tool of requires) {
        if (!probe.tools[tool]) {
          problems.push(`route ${route.id} needs "${tool}", which is not in this OpenFOAM installation `
            + `(${displayPath(config, config.openfoamBashrc) || 'no bashrc'}); `
            + 'cfMesh tools exist only in OpenFOAM.com builds — pass openfoam:"com2606" or use route snappy/gmsh')
        }
      }
    }
  }
  return problems
}

function ctxGmsh(args) {
  return Boolean(args.gmshScript && args.msh)
}

/** Execute a route; returns step results and the failing step (if any). */
export function runRoute(config, route, args, caseDir) {
  const ctx = makeContext(config, args, caseDir)
  const logDir = join(caseDir, 'logs')
  mkdirSync(logDir, { recursive: true })
  const executed = []
  for (const step of planRoute(route, ctx)) {
    const command = renderCommand(step.run, ctx)
    const cwd = step.cwd ? renderCwd(step.cwd, ctx) : caseDir
    if (step.cwd && !cwd) throw new Error(`engine.json: step ${step.name} has cwd "${step.cwd}" but no sourceCase was given`)
    const result = runBash(command, {
      cwd,
      timeoutMs: Math.max(1000, Number(step.timeoutMs) || config.timeoutMs),
      openfoamBashrc: config.openfoamBashrc,
    })
    const logFile = join(logDir, `plugin-${route.id}-${String(step.index).padStart(2, '0')}-${step.name}.log`)
    writeFileSync(logFile, `$ ${command}\n\nexit code: ${result.code}\n\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`, 'utf8')
    const record = {
      name: step.name,
      command,
      code: result.code,
      durationMs: result.durationMs,
      log: displayPath(config, logFile),
      stdoutTail: tail(result.stdout, 1500),
      stderrTail: tail(result.stderr, 2500),
    }
    executed.push(record)
    if (result.code !== 0) {
      return { ok: false, failedStep: record, steps: executed, context: describeContext(ctx) }
    }
  }
  return { ok: true, steps: executed, context: describeContext(ctx) }
}

function describeContext(ctx) {
  return { np: ctx.np, msh: ctx.msh || null, gmshScript: ctx.gmshScript || null }
}
