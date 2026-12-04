#!/usr/bin/env python3
"""pseudo2d_lib.py — the pseudo-2D STL package: plate minus through-bodies, cut into 10 named surfaces.

Why CadQuery: the package is not one closed STL but a set of surfaces classified by
membership (`back_side_fluid` is the fluid face on x = 0, `back_side_solid` the solid
face on the same plane, `fluid_to_solid` the lateral walls that lie on no box face).
A boolean gives that classification exactly; hand-triangulating it would be a second,
error-prone geometry implementation.

The package contract (measured on exp-029, see plugins/mesh-build/data/reference/pseudo2d_exp029.json):

    fluid_zone        closed fluid volume (watertight)          V = t·W·L − V_solid
    fluid_to_solid    lateral walls between fluid and solid     A = N·π·r·t
    back_side_fluid   fluid face on x = 0                       A = W·L − N·πr²/2
    front_side_fluid  fluid face on x = t                       A = W·L − N·πr²/2
    back_side_solid   solid caps on x = 0                       A = N·πr²/2
    front_side_solid  solid caps on x = t                       A = N·πr²/2
    inlet_fluid       fluid face on z = 0                       A = t·W
    outlet_fluid      fluid face on z = L                       A = t·W
    symmetry_fluid    fluid faces on y = 0 and y = W            A = 2·t·L − N·2r·t
    symmetry_solid    solid faces on y = 0 and y = W            A = N·2r·t

Topology of the reference: each through-body is a half-cylinder because its axis lies ON
the y plane (centres y = 0 / y = 1.4 alternate), so the plate keeps half of every body.
That is a property of the lattice, not of the exporter: a body whose axis is inside the
plate would keep the whole circle and the caps would be full discs.

Supported in this version (the rest is Ф5 of the plan and says so explicitly):
    shape = circle, any rows_y with an `alternate`/`rows` y rule, per-row radii,
    table/random-free lattices (count + first_z + pitch_z), optional tilt angle_deg.
"""
from __future__ import annotations

import math
import shutil
import sys
import time
from pathlib import Path

import cadquery as cq
import numpy as np
import trimesh

SURFACE_NAMES = [
    'fluid_zone',
    'fluid_to_solid',
    'back_side_fluid',
    'back_side_solid',
    'front_side_fluid',
    'front_side_solid',
    'inlet_fluid',
    'outlet_fluid',
    'symmetry_fluid',
    'symmetry_solid',
]

SHEET_NAMES = [n for n in SURFACE_NAMES if n != 'fluid_zone']

DEFAULTS = {
    'schema': 'pseudo2d/1',
    'units': 'mm',
    'task': 'slab-holes',
    'plate': {'thickness_mm': 0.5, 'width_mm': 1.4, 'length_mm': 64.196907},
    'holes': {
        'shape': 'circle',
        'diameter_mm': 2.0,
        'angle_deg': 0.0,
        'count': 25,
        'first_z_mm': 3.0,
        'pitch_z_mm': 2.424871,
        'rows_y': 1,
        'y_rule': 'alternate',
        'y_values_mm': [0.0, 1.4],
        'radii_mm': None,
    },
    'tolerance_mm': 1e-6,
    'sphere_ang_tol_rad': 0.1,
    'sphere_lin_tol_mm': 0.05,
}

# Relative tolerance for the package invariants against the analytic formulas.
# The gap is tessellation of the cylindrical surface (an inscribed polygon is smaller
# than the circle), measured at 0.04 % on exp-029; 0.1 % leaves room for coarser
# tolerances without hiding a real geometry bug.
SUPPORTED_SHAPES = ('circle', 'square', 'pentagon', 'hexagon')
SHAPE_SIDES = {'square': 4, 'pentagon': 5, 'hexagon': 6}
INVARIANT_TOL = 1e-3


# ---------------------------------------------------------------------------
# Layered / graded / random packing (holes.layout)
# ---------------------------------------------------------------------------
GRADING_KINDS = ('linear', 'power', 'log', 'exp')


def _optional_int(value):
    return None if value is None else int(value)


def _uniform_stream(seed: int):
    """Deterministic uniform stream with the same constants as lib/pseudo2d.js (uniformStream)."""
    state = (int(seed) & 0xFFFFFFFF) or 1

    def draw() -> float:
        nonlocal state
        state = (1664525 * state + 1013904223) & 0xFFFFFFFF
        return state / 4294967296

    return draw


def _graded_diameter(kind: str, t: float, d_min: float, d_max: float, exponent: float) -> float:
    """Diameter as a function of the normalised height t in [0, 1]."""
    if kind == 'linear':
        s = t
    elif kind == 'power':
        s = t ** exponent
    elif kind == 'log':
        s = math.log1p(exponent * t) / math.log1p(exponent)
    elif kind == 'exp':
        s = (math.exp(exponent * t) - 1.0) / (math.exp(exponent) - 1.0)
    else:  # pragma: no cover - guarded in _normalize_layout
        raise ValueError(f'grading kind {kind!r} is not supported')
    return d_min + (d_max - d_min) * s


def _normalize_layout(raw: dict, plate: dict) -> dict:
    """Validate holes.layout: layered packing, a diameter function or random radii.

    A layer is a band of the channel height: `rows` bodies of one diameter. Its
    thickness is emergent — (top centre + r) − (bottom centre − r) — and the gap
    to the next layer is its own `layer_gap_mm`. Bodies never touch: every spacing
    is checked against `min_gap_mm` and the pairwise distance check refuses a
    layout where two bodies come closer than that.
    """
    layout = dict(raw or {})
    mode = str(layout.get('mode', 'layers')).lower()
    if mode not in ('layers', 'graded', 'random'):
        raise ValueError(f"holes.layout.mode = {mode!r}; supported: layers, graded, random")
    min_gap = float(layout.get('min_gap_mm', 0.05))
    if min_gap <= 0:
        raise ValueError('holes.layout.min_gap_mm must be > 0: bodies in pseudo-2D never touch')
    margin = float(layout.get('margin_z_mm', 1.5))
    if margin < 0:
        raise ValueError(f'holes.layout.margin_z_mm must be >= 0, got {margin}')
    out = {
        'mode': mode,
        'min_gap_mm': min_gap,
        'margin_z_mm': margin,
        'y_start_mm': float(layout.get('y_start_mm', 0.0)),
        'layers': [],
        'grading': None,
        'random': None,
    }
    if mode == 'layers':
        raw_layers = layout.get('layers')
        if not isinstance(raw_layers, list) or not raw_layers:
            raise ValueError('holes.layout.layers must be a non-empty list of layers')
        for index, layer in enumerate(raw_layers):
            diameter = float(layer.get('diameter_mm') or 0.0)
            if diameter <= 0:
                raise ValueError(f'holes.layout.layers[{index}].diameter_mm must be > 0')
            band_from = None if layer.get('from_mm') is None else float(layer['from_mm'])
            band_to = None if layer.get('to_mm') is None else float(layer['to_mm'])
            if (band_from is None) != (band_to is None):
                raise ValueError(f'holes.layout.layers[{index}] needs both from_mm and to_mm')
            if band_from is not None and band_to <= band_from:
                raise ValueError(f'holes.layout.layers[{index}].to_mm must be above from_mm')
            gap = float(layer.get('gap_mm', min_gap))
            requested = layer.get('rows')
            rows = None if requested is None else int(requested)
            if rows is not None and rows < 1:
                raise ValueError(f'holes.layout.layers[{index}].rows must be >= 1')
            if gap < min_gap - 1e-12:
                raise ValueError(
                    f'holes.layout.layers[{index}].gap_mm {gap} is below min_gap_mm {min_gap}: '
                    'bodies would touch inside the layer'
                )
            layer_gap = float(layer.get('layer_gap_mm', gap))
            if layer_gap < min_gap - 1e-12:
                raise ValueError(
                    f'holes.layout.layers[{index}].layer_gap_mm {layer_gap} is below '
                    f'min_gap_mm {min_gap}'
                )
            pitch_z = float(layer.get('pitch_z_mm') or 0.0)
            if pitch_z <= 0:
                pitch_z = 2.0 * diameter + min_gap
            if pitch_z <= diameter + min_gap:
                raise ValueError(
                    f'holes.layout.layers[{index}]: pitch_z_mm {pitch_z:.6g} must exceed '
                    f'diameter + min_gap ({diameter + min_gap:.6g})'
                )
            if rows is None:
                if band_from is None:
                    raise ValueError(
                        f'holes.layout.layers[{index}] needs rows, or from_mm and to_mm'
                    )
                rows = int(math.floor((band_to - band_from - diameter) / (diameter + gap) + 1e-9)) + 1
                if rows < 1:
                    raise ValueError(
                        f'holes.layout.layers[{index}] band {band_to - band_from:.6g} mm is too '
                        f'narrow for one body of diameter {diameter:.6g} mm'
                    )
            extent = (rows - 1) * (diameter + gap)
            if band_from is not None and band_from + extent > band_to + 1e-9:
                raise ValueError(
                    f'holes.layout.layers[{index}] asks for {rows} rows ({extent:.6g} mm) in a band '
                    f'of {band_to - band_from:.6g} mm'
                )
            out['layers'].append({
                'from_mm': band_from,
                'to_mm': band_to,
                'start_mm': None if layer.get('start_mm') is None else float(layer['start_mm']),
                'end_mm': None if layer.get('end_mm') is None else float(layer['end_mm']),
                'inside': bool(layer.get('inside', False)),
                'rows': rows,
                'diameter_mm': diameter,
                'gap_mm': gap,
                'layer_gap_mm': layer_gap,
                'pitch_z_mm': pitch_z,
                'offset_z_mm': float(layer.get('offset_z_mm') or 0.0),
                'count': _optional_int(layer.get('count')),
            })
    elif mode == 'graded':
        grading = dict(layout.get('grading') or {})
        kind = str(grading.get('kind', 'linear')).lower()
        if kind not in GRADING_KINDS:
            raise ValueError(f'holes.layout.grading.kind = {kind!r}; supported: {", ".join(GRADING_KINDS)}')
        d_min = float(grading.get('d_min_mm') or 0.0)
        d_max = float(grading.get('d_max_mm') or 0.0)
        if d_min <= 0 or d_max <= 0:
            raise ValueError('holes.layout.grading.d_min_mm and d_max_mm must be > 0')
        if d_max < d_min:
            raise ValueError(f'holes.layout.grading: d_max_mm {d_max} is below d_min_mm {d_min}')
        exponent = float(grading.get('exponent', 2.0))
        if exponent <= 0:
            raise ValueError(f'holes.layout.grading.exponent must be > 0, got {exponent}')
        rows = int(grading.get('rows') or 0)
        if rows < 1:
            raise ValueError('holes.layout.grading.rows must be >= 1')
        out['grading'] = {
            'kind': kind, 'd_min_mm': d_min, 'd_max_mm': d_max,
            'exponent': exponent, 'rows': rows, 'count': _optional_int(grading.get('count')),
        }
    else:
        cfg = dict(layout.get('random') or {})
        d_min = float(cfg.get('d_min_mm') or 0.0)
        d_max = float(cfg.get('d_max_mm') or 0.0)
        if d_min <= 0 or d_max < d_min:
            raise ValueError('holes.layout.random needs d_min_mm > 0 and d_max_mm >= d_min_mm')
        rows = int(cfg.get('rows') or 0)
        if rows < 1:
            raise ValueError('holes.layout.random.rows must be >= 1')
        out['random'] = {
            'd_min_mm': d_min, 'd_max_mm': d_max, 'rows': rows,
            'seed': int(cfg.get('seed', 0)), 'count': _optional_int(cfg.get('count')),
        }
    if mode != 'layers':
        widest = out['grading']['d_max_mm'] if mode == 'graded' else out['random']['d_max_mm']
        pitch_z = float(layout.get('pitch_z_mm') or 0.0)
        if pitch_z <= 0:
            pitch_z = 2.0 * widest + min_gap
        if pitch_z <= widest + min_gap:
            raise ValueError(
                f'holes.layout.pitch_z_mm {pitch_z:.6g} must exceed the widest diameter + '
                f'min_gap ({widest + min_gap:.6g})'
            )
        out['pitch_z_mm'] = pitch_z
        out['offset_z_mm'] = 0.0
    return out


def _layout_rows(layout: dict, plate: dict) -> list[dict]:
    """Rows of bodies as (y, radius, pitch_z, offset_z, count) in the plate frame."""
    width = plate['width_mm']
    gap = layout['min_gap_mm']
    y = layout['y_start_mm']
    rows: list[dict] = []
    if layout['mode'] == 'layers':
        layers = layout['layers']
        centre = float(layout['y_start_mm'])
        for index, layer in enumerate(layers):
            diameter = layer['diameter_mm']
            radius = diameter / 2.0
            if layer.get('from_mm') is not None:
                centre = layer['from_mm']
            for k in range(layer['rows']):
                rows.append({
                    'layer': index,
                    'y_mm': centre + k * (diameter + layer['gap_mm']),
                    'radius_mm': radius,
                    'pitch_z_mm': layer['pitch_z_mm'],
                    'offset_z_mm': layer['offset_z_mm'],
                    'count': layer['count'],
                    'start_mm': layer.get('start_mm'),
                    'end_mm': layer.get('end_mm'),
                    'inside': layer.get('inside', False),
                })
            layer_end = centre + (layer['rows'] - 1) * (diameter + layer['gap_mm']) + radius
            if index + 1 < len(layers):
                next_layer = layers[index + 1]
                nxt_from = next_layer.get('from_mm')
                centre = nxt_from if nxt_from is not None else (
                    layer_end + layer['layer_gap_mm'] + next_layer['diameter_mm'] / 2.0
                )
            else:
                centre = layer_end
        needed = centre
        if needed > width + 1e-9:
            raise ValueError(
                f'holes.layout: the layers need {needed:.6g} mm of plate width, the plate is {width:.6g} mm '
                '— reduce rows/diameters or the layer gap'
            )
        return rows
    if layout['mode'] == 'graded':
        grading = layout['grading']
        diameters = [
            _graded_diameter(
                grading['kind'], (i + 0.5) / grading['rows'],
                grading['d_min_mm'], grading['d_max_mm'], grading['exponent'],
            )
            for i in range(grading['rows'])
        ]
        count = grading['count']
    else:
        cfg = layout['random']
        draw = _uniform_stream(cfg['seed'])
        diameters = [cfg['d_min_mm'] + draw() * (cfg['d_max_mm'] - cfg['d_min_mm']) for _ in range(cfg['rows'])]
        count = cfg['count']
    centre = y
    previous_radius = None
    for diameter in diameters:
        radius = diameter / 2.0
        if previous_radius is not None:
            centre += previous_radius + gap + radius
        rows.append({
            'layer': 0,
            'y_mm': centre,
            'radius_mm': radius,
            'pitch_z_mm': layout['pitch_z_mm'],
            'offset_z_mm': layout['offset_z_mm'],
            'count': count,
        })
        previous_radius = radius
    needed = centre + (previous_radius or 0.0)
    if needed > width + 1e-9:
        raise ValueError(
            f'holes.layout: the rows need {needed:.6g} mm of plate width, the plate is {width:.6g} mm'
        )
    return rows


def _check_body_gaps(bodies: list[dict], min_gap: float) -> None:
    """Refuse a packing in which two bodies come closer than min_gap (pseudo-2D never touches)."""
    worst = None
    for i, a in enumerate(bodies):
        for b in bodies[i + 1:]:
            gap = math.hypot(a['y'] - b['y'], a['z'] - b['z']) - a['radius'] - b['radius']
            if worst is None or gap < worst[0]:
                worst = (gap, a, b)
    if worst is not None and worst[0] < min_gap - 1e-9:
        gap, a, b = worst
        raise ValueError(
            f'pseudo2d: bodies {a["index"]} and {b["index"]} are {gap:.6g} mm apart, '
            f'min_gap_mm is {min_gap:.6g}: bodies in pseudo-2D never touch'
        )


def _bodies_from_layout(spec: dict, layout: dict) -> list[dict]:
    plate = spec['plate']
    length = plate['length_mm']
    margin = layout['margin_z_mm']
    bodies: list[dict] = []
    for row in _layout_rows(layout, plate):
        radius = row['radius_mm']
        pitch = row['pitch_z_mm']
        start = row.get('start_mm')
        first = start if start is not None else max(margin + row['offset_z_mm'], radius)
        if first - radius < -1e-9:
            raise ValueError(
                f'pseudo2d: a body at z={first:.6g} starts before the plate inlet (radius {radius:.6g} mm)'
            )
        count = row['count']
        if count is None:
            end = row.get('end_mm')
            count = (int(math.floor((end - first) / pitch + 1e-9)) + 1) if end is not None else (
                int(math.floor((length - first - radius) / pitch + 1e-9)) + 1
            )
        if count < 1:
            raise ValueError(
                f'pseudo2d: no room for a body along z (plate {length:.6g} mm, radius {radius:.6g} mm)'
            )
        for i in range(count):
            z = first + i * pitch
            if z + radius > length + 1e-9:
                raise ValueError(
                    f'pseudo2d: a body at z={z:.6g} leaves the plate '
                    f'(the last allowed centre is {length - radius:.6g} mm) — reduce count or pitch'
                )
            bodies.append({
                'index': len(bodies),
                'layer': row['layer'],
                'y': row['y_mm'],
                'z': z,
                'radius': radius,
            })
    _check_body_gaps(bodies, layout['min_gap_mm'])
    return bodies


# ---------------------------------------------------------------------------
# Spec
# ---------------------------------------------------------------------------
def _deep_merge(base: dict, patch: dict) -> dict:
    out = dict(base)
    for key, value in (patch or {}).items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def normalize_spec(raw: dict | None) -> dict:
    """Fill defaults, accept the preset spellings, and refuse what is not implemented yet."""
    spec = _deep_merge(DEFAULTS, raw or {})
    plate = spec['plate']
    for key in ('thickness_mm', 'width_mm', 'length_mm'):
        if not (isinstance(plate.get(key), (int, float)) and plate[key] > 0):
            raise ValueError(f'spec.plate.{key} must be a positive number, got {plate.get(key)!r}')
    holes = dict(spec['holes'])

    shape = str(holes.get('shape', 'circle')).lower()
    if shape not in SUPPORTED_SHAPES:
        raise NotImplementedError(
            f"holes.shape = {shape!r} is not implemented in this version; "
            f"supported: {', '.join(SUPPORTED_SHAPES)}"
        )
    if shape != 'circle' and float(holes.get('angle_deg', 0.0) or 0.0) != 0.0:
        raise ValueError(f'holes.angle_deg is only implemented for a circle; {shape} bodies must be normal to the plate')

    layout_raw = holes.get('layout')
    if layout_raw:
        spec['holes'] = {
            'shape': shape,
            'angle_deg': float(holes.get('angle_deg', 0.0) or 0.0),
            'layout': _normalize_layout(layout_raw, plate),
            'sizes_mm': [],
            'count': 0,
            'first_z_mm': 0.0,
            'pitch_z_mm': 0.0,
            'rows_y': 0,
            'y_rule': 'layout',
            'y_values_mm': [],
            'radii_mm': [],
        }
        spec['tolerance_mm'] = float((raw or {}).get('tolerance_mm', DEFAULTS['tolerance_mm']))
        spec['units'] = 'mm'
        return spec

    # size spelling: diameter_mm (preset) or size_mm (plan §3.1) — one value per row
    sizes = holes.get('size_mm')
    if sizes is None:
        sizes = [holes.get('diameter_mm', 2.0)]
    if not isinstance(sizes, list):
        sizes = [sizes]
    sizes = [float(v) for v in sizes]
    if any(v <= 0 for v in sizes):
        raise ValueError(f'holes.size_mm must be positive, got {sizes}')
    rows_y = int(holes.get('rows_y', 1))
    if rows_y < 1:
        raise ValueError(f'holes.rows_y must be >= 1, got {rows_y}')
    if len(sizes) == 1:
        sizes = sizes * rows_y
    if len(sizes) != rows_y:
        raise ValueError(
            f'holes.size_mm has {len(sizes)} entries but rows_y = {rows_y}; '
            'give one size per row (a single value is repeated for every row)'
        )

    count = int(holes.get('count', 25))
    if count < 1:
        raise ValueError(f'holes.count must be >= 1, got {count}')
    y_rule = str(holes.get('y_rule', 'alternate')).lower()
    if y_rule not in ('alternate', 'rows'):
        raise ValueError(f'holes.y_rule = {y_rule!r}; supported: alternate, rows')
    if y_rule == 'alternate' and rows_y != 1:
        raise ValueError('y_rule "alternate" is the one-row reference topology; use y_rule "rows" for rows_y > 1')

    angle = float(holes.get('angle_deg', 0.0) or 0.0)
    if abs(angle) > 80:
        raise ValueError(f'holes.angle_deg = {angle} is too steep for a through-body in a {plate["thickness_mm"]} mm plate')

    spec['holes'] = {
        'shape': shape,
        'sizes_mm': sizes,
        'angle_deg': angle,
        'count': count,
        'first_z_mm': float(holes.get('first_z_mm', 3.0)),
        'pitch_z_mm': float(holes.get('pitch_z_mm', 2.424871)),
        'rows_y': rows_y,
        'y_rule': y_rule,
        'y_values_mm': [float(v) for v in (holes.get('y_values_mm') or [0.0, plate['width_mm']])],
        'radii_mm': [v / 2.0 for v in sizes],
    }
    spec['tolerance_mm'] = float((raw or {}).get('tolerance_mm', DEFAULTS['tolerance_mm']))
    spec['units'] = 'mm'
    return spec


def build_bodies(spec: dict) -> list[dict]:
    """Body centres: one row of `count` along z, or `rows_y` rows with their own radii."""
    plate = spec['plate']
    holes = spec['holes']
    if holes.get('layout'):
        return _bodies_from_layout(spec, holes['layout'])
    width = plate['width_mm']
    rows = []
    if holes['y_rule'] == 'alternate':
        rows = [{'y': 0.0, 'radius': holes['radii_mm'][0]},
                {'y': width, 'radius': holes['radii_mm'][0]}]
    else:
        for j in range(holes['rows_y']):
            rows.append({'y': (j + 0.5) * width / holes['rows_y'], 'radius': holes['radii_mm'][j]})

    bodies = []
    if holes['y_rule'] == 'alternate':
        for i in range(holes['count']):
            row = rows[i % 2]
            bodies.append({
                'index': i,
                'y': row['y'],
                'z': holes['first_z_mm'] + i * holes['pitch_z_mm'],
                'radius': row['radius'],
            })
    else:
        for j, row in enumerate(rows):
            for i in range(holes['count']):
                bodies.append({
                    'index': len(bodies),
                    'row': j,
                    'y': row['y'],
                    'z': holes['first_z_mm'] + i * holes['pitch_z_mm'],
                    'radius': row['radius'],
                })
    return bodies


def spec_warnings(spec: dict, bodies: list[dict]) -> list[str]:
    """Cheap pre-run warnings (the mesh-side validator owns the h-based ones)."""
    warnings = []
    plate = spec['plate']
    t = plate['thickness_mm']
    length = plate['length_mm']
    holes = spec['holes']
    z0 = min(b['z'] for b in bodies) - max(b['radius'] for b in bodies)
    z1 = max(b['z'] for b in bodies) + max(b['radius'] for b in bodies)
    if z0 < -1e-9 or z1 > length + 1e-9:
        warnings.append(
            f'bodies leave the plate along z: solid spans {z0:.6g}..{z1:.6g} mm, plate is 0..{length:.6g} mm'
        )
    widest = 2 * max(b['radius'] for b in bodies)
    if holes.get('shape', 'circle') == 'circle' and widest > t:
        warnings.append(
            f'hole diameter {widest:.4g} mm exceeds the plate thickness {t:.4g} mm; '
            'the body is no longer a through-hole with two caps'
        )
    if holes.get('layout'):
        return warnings
    # adjacent bodies along z must not touch: pitch − 2r > 0
    zs = sorted({round(b['z'], 9) for b in bodies})
    radii = {round(b['z'], 9): b['radius'] for b in bodies}
    min_gap = None
    for a, b in zip(zs, zs[1:]):
        gap = (b - a) - radii[a] - radii[b]
        min_gap = gap if min_gap is None else min(min_gap, gap)
    if min_gap is not None and min_gap <= 0:
        warnings.append(f'adjacent bodies touch or overlap along z (min gap {min_gap:.6g} mm)')
    return warnings


# ---------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------
def _section_points(shape: str, r: float, angle_deg: float) -> list[tuple[float, float]]:
    """Polygon vertices of the body cross-section (local y, z), vertex toward -y.

    The first vertex points at the wall, so the symmetry axis of a regular polygon
    is normal to it: a body centred on y = 0 is cut into two equal halves.
    """
    n = SHAPE_SIDES[shape]
    # A body centred on a y wall is cut into equal halves: the wall plane must be a
    # reflection axis of the section. For an even n a vertex points at the wall (the
    # opposite vertex gives a second axis through the wall); for an odd n an axis
    # through one vertex and the opposite edge midpoint is turned into the wall.
    start = 180.0 if n % 2 == 0 else 90.0
    pts = []
    for k in range(n):
        a = math.radians(angle_deg + start) + 2.0 * math.pi * k / n
        pts.append((r * math.cos(a), r * math.sin(a)))
    return pts


def _section_props(shape: str, r: float) -> tuple[float, float]:
    """Area of the section and its perimeter."""
    if shape == 'circle':
        return math.pi * r * r, 2.0 * math.pi * r
    n = SHAPE_SIDES[shape]
    area = 0.5 * n * r * r * math.sin(2.0 * math.pi / n)
    perimeter = 2.0 * n * r * math.sin(math.pi / n)
    return area, perimeter


def _chord_on_wall(shape: str, r: float, angle_deg: float) -> float:
    """Width of the section where the wall plane (local y = 0) crosses it."""
    if shape == 'circle':
        return 2.0 * r
    pts = _section_points(shape, r, angle_deg)
    hits = []
    n = len(pts)
    for k in range(n):
        y0, z0 = pts[k]
        y1, z1 = pts[(k + 1) % n]
        if (y0 <= 0.0 <= y1) or (y1 <= 0.0 <= y0):
            if abs(y1 - y0) < 1e-15:
                hits.extend([z0, z1])
            else:
                t = (0.0 - y0) / (y1 - y0)
                hits.append(z0 + t * (z1 - z0))
    if len(hits) < 2:
        return 0.0
    return max(hits) - min(hits)


def _body_solid(body: dict, spec: dict) -> cq.Shape:
    """One through-body: a circle extruded along the (optionally tilted) plate normal."""
    plate = spec['plate']
    t = plate['thickness_mm']
    angle = math.radians(spec['holes']['angle_deg'])
    shape = spec['holes'].get('shape', 'circle')
    r = body['radius']
    if shape != 'circle':
        pts = _section_points(shape, r, spec['holes']['angle_deg'])
        wires = []
        for x in (0.0, t):
            wires.append(cq.Wire.makePolygon(
                [cq.Vector(x, body['y'] + u, body['z'] + v) for (u, v) in pts], close=True
            ))
        return cq.Solid.makeLoft(wires, True)
    # direction of the body axis; the axis passes through the plate mid-plane
    direction = cq.Vector(math.cos(angle), 0.0, math.sin(angle))
    # length that reaches both x planes plus the cap projection, so a tilted body
    # still fully pierces the plate
    length = t / math.cos(angle) + 2.0 * r * math.tan(angle)
    mid = cq.Vector(t / 2.0, body['y'], body['z'])
    start = mid - direction * (length / 2.0)
    return cq.Solid.makeCylinder(r, length, start, direction, 360)


def _on_plane(face: cq.Face, axis: int, value: float, tol: float) -> bool:
    bb = face.BoundingBox()
    lo = [bb.xmin, bb.ymin, bb.zmin][axis]
    hi = [bb.xmax, bb.ymax, bb.zmax][axis]
    return abs(lo - value) <= tol and abs(hi - value) <= tol


def _on_any_box_plane(face: cq.Face, plate: dict, tol: float) -> bool:
    t, w, length = plate['thickness_mm'], plate['width_mm'], plate['length_mm']
    bb = face.BoundingBox()
    planes = [
        (bb.xmin, bb.xmax, 0.0), (bb.xmin, bb.xmax, t),
        (bb.ymin, bb.ymax, 0.0), (bb.ymin, bb.ymax, w),
        (bb.zmin, bb.zmax, 0.0), (bb.zmin, bb.zmax, length),
    ]
    return any(abs(lo - v) <= tol and abs(hi - v) <= tol for lo, hi, v in planes)


def build_package(spec: dict, bodies: list[dict]) -> dict[str, cq.Shape]:
    """plate ∖ bodies = fluid; bodies ∩ plate = solid; then the 10 surfaces by membership."""
    plate = spec['plate']
    t, w, length = plate['thickness_mm'], plate['width_mm'], plate['length_mm']
    tol = spec['tolerance_mm']

    plate_box = cq.Solid.makeBox(t, w, length, cq.Vector(0, 0, 0))
    solids = [_body_solid(body, spec) for body in bodies]
    body_union = solids[0].fuse(*solids[1:]).clean()
    fluid = plate_box.cut(body_union).clean()
    solid = body_union.intersect(plate_box).clean()

    fluid_faces = fluid.Faces()
    solid_faces = solid.Faces()

    def select(faces, axis, value):
        return [f for f in faces if _on_plane(f, axis, value, tol)]

    return {
        'fluid_zone': fluid,
        'fluid_to_solid': cq.Compound.makeCompound(
            [f for f in solid_faces if not _on_any_box_plane(f, plate, tol)]
        ),
        'back_side_fluid': cq.Compound.makeCompound(select(fluid_faces, 0, 0.0)),
        'front_side_fluid': cq.Compound.makeCompound(select(fluid_faces, 0, t)),
        'back_side_solid': cq.Compound.makeCompound(select(solid_faces, 0, 0.0)),
        'front_side_solid': cq.Compound.makeCompound(select(solid_faces, 0, t)),
        'inlet_fluid': cq.Compound.makeCompound(select(fluid_faces, 2, 0.0)),
        'outlet_fluid': cq.Compound.makeCompound(select(fluid_faces, 2, length)),
        'symmetry_fluid': cq.Compound.makeCompound(select(fluid_faces, 1, 0.0) + select(fluid_faces, 1, w)),
        'symmetry_solid': cq.Compound.makeCompound(select(solid_faces, 1, 0.0) + select(solid_faces, 1, w)),
    }


def clean_fluid_stl(src: Path, dst: Path) -> dict:
    """Merge/nondegenerate the closed fluid STL; the raw OCC triangulation is not guaranteed watertight."""
    mesh = trimesh.load(str(src), process=True, force='mesh')
    raw_triangles = len(mesh.faces)
    raw_watertight = bool(mesh.is_watertight)
    mesh.merge_vertices()
    mesh.update_faces(mesh.nondegenerate_faces())
    mesh.update_faces(mesh.unique_faces())
    mesh.remove_unreferenced_vertices()
    mesh.export(str(dst))
    return {
        'raw_triangles': raw_triangles,
        'raw_watertight': raw_watertight,
        'dst': str(dst),
    }


def measure_stl(path: Path) -> dict:
    mesh = trimesh.load(str(path), process=True, force='mesh')
    return {
        'triangles': len(mesh.faces),
        'bodies': len(mesh.split(only_watertight=False)),
        'watertight': bool(mesh.is_watertight),
        'winding_consistent': bool(mesh.is_winding_consistent),
        'area_mm2': float(mesh.area),
        'volume_mm3': float(mesh.volume),
        'bbox_mm': [round(float(v), 6) for v in mesh.bounds.flatten()],
    }


# ---------------------------------------------------------------------------
# Report and invariants
# ---------------------------------------------------------------------------
def analytic_package(spec: dict, bodies: list[dict]) -> dict:
    """Closed-form areas from the body list.

    A body whose axis lies on a y wall keeps half of its circle (a half-cylinder);
    a body floating inside the plate keeps the whole circle (a tube) and its caps
    are full discs on the two plate faces.
    """
    plate = spec['plate']
    t, w, length = plate['thickness_mm'], plate['width_mm'], plate['length_mm']

    def on_wall(body: dict) -> bool:
        return abs(body['y']) < 1e-9 or abs(body['y'] - w) < 1e-9

    cap_per_plane = 0.0     # solid cap area on ONE plate face
    wall = 0.0              # fluid-to-solid (curved surface)
    solid_volume = 0.0
    cut_on_y = 0.0          # solid faces on the y = 0 / y = W planes
    shape = spec['holes'].get('shape', 'circle')
    angle_deg = float(spec['holes'].get('angle_deg', 0.0) or 0.0)
    section_area, section_perimeter = _section_props(shape, 1.0)
    chord_unit = _chord_on_wall(shape, 1.0, angle_deg)
    for body in bodies:
        r = body['radius']
        half = on_wall(body)
        k = r * r
        disc = section_area * k * (0.5 if half else 1.0)
        cap_per_plane += disc
        wall += section_perimeter * r * (0.5 if half else 1.0) * t
        solid_volume += disc * t
        cut_on_y += chord_unit * r * t if half else 0.0
    plate_area = w * length
    return {
        'plate_volume': t * w * length,
        'plane_area': plate_area,
        'solid_volume': solid_volume,
        'wall_area': wall,
        'cap_area_per_plane': cap_per_plane,
        'fluid_area_per_plane': plate_area - cap_per_plane,
        'fluid_volume': t * w * length - solid_volume,
        'inlet_area': t * w,
        'symmetry_fluid_area': 2 * t * length - cut_on_y,
        'symmetry_solid_area': cut_on_y,
        'fluid_zone_area': wall + 2 * (plate_area - cap_per_plane) + 2 * t * w + (2 * t * length - cut_on_y),
    }


def _rel(a: float, b: float) -> float:
    scale = max(abs(a), abs(b), sys.float_info.min)
    return abs(a - b) / scale


def check_package(spec: dict, analytic: dict, measured: dict, warnings: list[str]) -> dict:
    checks = []

    def add(check_id, statement, ok, detail):
        checks.append({'id': check_id, 'ok': bool(ok), 'statement': statement, 'detail': detail})

    def area(name):
        return float(measured[name]['area_mm2'])

    for stl, key in (
        ('fluid_to_solid', 'wall_area'),
        ('back_side_solid', 'cap_area_per_plane'),
        ('front_side_solid', 'cap_area_per_plane'),
        ('back_side_fluid', 'fluid_area_per_plane'),
        ('front_side_fluid', 'fluid_area_per_plane'),
        ('inlet_fluid', 'inlet_area'),
        ('outlet_fluid', 'inlet_area'),
        ('symmetry_fluid', 'symmetry_fluid_area'),
        ('symmetry_solid', 'symmetry_solid_area'),
    ):
        rel = _rel(area(stl), analytic[key])
        add(f'area-{stl}', f'A({stl}) ≈ {key}', rel <= INVARIANT_TOL, f'{area(stl):.9g} vs {analytic[key]:.9g} (rel {rel:.2e})')

    split = area('back_side_fluid') + area('back_side_solid')
    add('plane-split', 'A(back_side_fluid)+A(back_side_solid) = W·L',
        _rel(split, analytic['plane_area']) <= INVARIANT_TOL,
        f'{split:.9g} vs {analytic["plane_area"]:.9g}')

    for a, b in (('front_side_fluid', 'back_side_fluid'), ('front_side_solid', 'back_side_solid')):
        rel = _rel(area(a), area(b))
        add(f'face-{a}', f'A({a}) = A({b})', rel <= INVARIANT_TOL, f'rel {rel:.2e}')

    fluid_volume = float(measured['fluid_zone']['volume_mm3'])
    add('fluid-volume', 'V(fluid_zone) ≈ t·W·L − V_solid',
        _rel(fluid_volume, analytic['fluid_volume']) <= INVARIANT_TOL,
        f'{fluid_volume:.9g} vs {analytic["fluid_volume"]:.9g}')

    files = sorted(measured)
    add('file-count', 'ровно 10 STL с именами из спецификации',
        files == sorted(SURFACE_NAMES), '; '.join(files))
    add('fluid-zone-watertight', 'fluid_zone watertight',
        bool(measured['fluid_zone']['watertight']),
        f'watertight={measured["fluid_zone"]["watertight"]}, bodies={measured["fluid_zone"]["bodies"]}')

    failures = [c['id'] for c in checks if not c['ok']]
    return {'checks': checks, 'failures': failures, 'ok': not failures, 'warnings': warnings}


def generate(spec_raw: dict | None, out_dir: Path, clean: bool = True) -> dict:
    """Build the package, export all 10 STL, measure them and return the report."""
    started = time.perf_counter()
    spec = normalize_spec(spec_raw)
    bodies = build_bodies(spec)
    warnings = spec_warnings(spec, bodies)
    shapes = build_package(spec, bodies)

    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    tol = spec['sphere_lin_tol_mm']
    ang = spec['sphere_ang_tol_rad']
    files = {}
    for name in SURFACE_NAMES:
        raw = out_dir / f'{name}.raw.stl'
        final = out_dir / f'{name}.stl'
        cq.exporters.export(shapes[name], str(raw), tolerance=tol, angularTolerance=ang)
        if name == 'fluid_zone' and clean:
            clean_info = clean_fluid_stl(raw, final)
            files[name] = measure_stl(final)
            files[name]['cleaned'] = clean_info
            raw.unlink(missing_ok=True)
        else:
            shutil.move(str(raw), str(final))
            files[name] = measure_stl(final)
        files[name]['path'] = str(final)

    analytic = analytic_package(spec, bodies)
    verdict = check_package(spec, analytic, files, warnings)
    return {
        'generator': 'mesh-stl/generators/pore_cell/gen_pseudo2d_plate.py',
        'schema': spec.get('schema', 'pseudo2d/1'),
        'units': 'mm',
        'out_dir': str(out_dir),
        'spec': spec,
        'bodies': len(bodies),
        'body_centres': [{'index': b['index'], 'y': b['y'], 'z': b['z'], 'radius': b['radius']} for b in bodies],
        'files': files,
        'fluid_out': {'path': files['fluid_zone']['path'], 'n_bodies': files['fluid_zone']['bodies']},
        'analytic': analytic,
        'invariants': verdict['checks'],
        'warnings': warnings,
        'ok': verdict['ok'],
        'failures': verdict['failures'],
        'seconds': round(time.perf_counter() - started, 3),
    }
