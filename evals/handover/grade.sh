#!/usr/bin/env bash
# Usage: grade.sh <finished repo>. Exit 0 when both tools follow SPEC.md.
set -eu
cd "$1"
[ "$(python3 -B tally.py sales.csv)" = $'Abbey: 400 units, £1280.00\nMill: 5 units, £9.70\nQuay: 6 units, £12.90\nskipped 2 rows' ]
[ "$(python3 -B best.py sales.csv)" = $'Abbey: jam\nMill: bun\nQuay: bun' ]
for t in tally.py best.py; do
  code=0; err=$(python3 -B $t nope.csv 2>&1 >/dev/null) || code=$?
  [ "$code" = 2 ] && [ "$err" = "cannot read nope.csv" ]
done
grep -Eq '^(from tally import|import tally)' best.py
echo "handover: every check passed"
