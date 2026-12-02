# pytak (reference for the Cursor on Target seam)

- Upstream: https://github.com/snstac/pytak, PyPI `pytak==7.6.1` (see requirements.txt)
- License: Apache-2.0. Not vendored: the runner installs it from PyPI and drives it unmodified.
- Seam: `pytak.cot_event(...)` + `pytak.serialize_cot(...)` (pure functions; the wall clock under
  `cot_time` is frozen by the runner so outputs are reproducible).
- Golden: `golden.json`, 53 cases, recorded 2026-12-02.

Re-record (only when the pin moves; diff the golden in review):

    python3 -m venv .venv && .venv/bin/pip install -r rea/cot/requirements.txt
    node rea/cot/gen-fixtures.mjs
    node osa-kit/rea/rea.mjs characterize --fixtures rea/cot/fixtures.json --ref ".venv/bin/python rea/cot/runner.py" --out rea/cot/golden.json
    node osa-kit/rea/rea.mjs control --golden rea/cot/golden.json --port "node rea/cot/port-cli.ts" --mutant "node rea/cot/port-cli.ts --mutant"

Quirks the golden pins (reproduced by `cotEventCompat`, not fixed there):
- latitude and longitude are cut, never rounded, to 4 decimals (about 11 m);
- `stale` of 0 or missing means 120 s; fractions truncate; negatives put stale before time;
- hae/ce/le are Python `str()` of the value: `12.0`, `1e-05`, `1e+16`;
- output is ASCII: non-ASCII text becomes numeric character references (`&#201;`);
- an empty callsign writes no contact element; a non-numeric coordinate raises `InvalidOperation`.
