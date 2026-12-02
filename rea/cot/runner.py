"""REA reference runner: drives UNMODIFIED pytak (Apache-2.0, pinned in requirements.txt) at the
cot_event + serialize_cot seam. Parity protocol: one JSON fixture on stdin -> {"out": ...} on stdout.

The only thing replaced is the wall clock underneath pytak.functions.cot_time (so time/start/stale are
reproducible); cot_time's own formatting and stale arithmetic still run. JSON numbers are passed as Python
floats (JSON can't tell 5 from 5.0); strings pass through untouched. An exception raised by upstream is
upstream behaviour, so it is reported as a value: {"error": "<ExceptionName>"}.
"""
import datetime as real_datetime
import json
import sys
import types

import pytak
import pytak.functions as functions


def main() -> None:
    fx = json.load(sys.stdin)
    now = real_datetime.datetime.strptime(fx["now"], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=real_datetime.timezone.utc)

    class FrozenDateTime(real_datetime.datetime):
        @classmethod
        def now(cls, tz=None):  # noqa: D401 - same signature as datetime.now
            return now

    functions.datetime = types.SimpleNamespace(
        datetime=FrozenDateTime, timezone=real_datetime.timezone, timedelta=real_datetime.timedelta
    )

    def num(value):
        return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else value

    args = {k: num(fx.get(k)) for k in ("lat", "lon", "ce", "hae", "le", "stale")}
    try:
        event = pytak.cot_event(
            uid=fx["uid"], cot_type=fx.get("cot_type"), how=fx.get("how", "m-g"),
            callsign=fx.get("callsign"), flow_tag=False, **args,
        )
        out = pytak.serialize_cot(event).decode("ascii")
    except Exception as error:  # upstream raising IS the behaviour being recorded
        out = {"error": type(error).__name__}
    json.dump({"out": out}, sys.stdout)


main()
