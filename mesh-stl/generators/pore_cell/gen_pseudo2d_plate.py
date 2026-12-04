#!/usr/bin/env python3
"""gen_pseudo2d_plate.py — pseudo-2D slab package: 10 named STL surfaces from one spec.

Thin wrapper around pseudo2d_lib (the geometry and the contract live there, once).
One row of circular through-bodies is the exp-029 reference case; rows_y > 1 and
per-row radii are already accepted by the library (plan phase Ф5 extends the shapes).

CLI:
    python gen_pseudo2d_plate.py --params-file <preset.json> --out-dir <dir/stl> \
        --json <dir/pseudo2d.generator.json> [--check]

Exit code with --check is 0 only when every invariant of the package holds
(areas/volumes against the analytic formulas, fluid_zone watertight, 10 files).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pseudo2d_lib import generate  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='pseudo-2D slab STL package (10 named surfaces)')
    ap.add_argument('--params-file', default=None, help='spec/preset JSON')
    ap.add_argument('--out-dir', required=True, help='directory for the 10 STL')
    ap.add_argument('--json', default=None, help='write the package report here')
    ap.add_argument('--check', action='store_true', help='exit 1 when an invariant fails')
    args = ap.parse_args(argv)

    spec = None
    if args.params_file:
        spec = json.loads(Path(args.params_file).read_text(encoding='utf-8'))

    report = generate(spec, Path(args.out_dir))
    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.json:
        Path(args.json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json).write_text(f'{text}\n', encoding='utf-8')

    # the CLI prints the report too: the step log in stl_generate keeps it as evidence
    print(text)
    if args.check and not report['ok']:
        for failure in report['failures']:
            check = next(c for c in report['invariants'] if c['id'] == failure)
            print(f"FAIL {failure}: {check['detail']}", file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
