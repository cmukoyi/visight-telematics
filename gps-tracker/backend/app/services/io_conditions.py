"""Notification rule conditions on any IO element a device sends.

A rule of type "event" can watch, besides our event codes, conditions like
"IO 252 (Unplug) = 1", "IO 48 (Fuel level) < 15" or "IO 281 changes".
Values are compared in the units we show (signed and scaled, so 6 means 6 V
for external voltage). A condition alerts when it becomes true, not on every
record while it stays true; "event" alerts each time the device reports that
IO as its event, and "changed" each time the value differs from the last.
"""
from typing import Optional

from app.dataprofiler.dictionary import IO_ELEMENTS, io_name, io_number, io_value

OPS = {
    "event": "is reported as the event",
    "changed": "changes",
    "eq": "=", "ne": "≠", "gt": ">", "gte": "≥", "lt": "<", "lte": "≤",
}
COMPARE = {"eq", "ne", "gt", "gte", "lt", "lte"}
MAX_CONDITIONS = 10


def _value_text(io_id: int, value) -> str:
    labels = IO_ELEMENTS[io_id][4] if io_id in IO_ELEMENTS else None
    if labels and isinstance(value, (int, float)) and float(value).is_integer() and int(value) in labels:
        return f"{labels[int(value)]} ({int(value)})"
    unit = IO_ELEMENTS[io_id][2] if io_id in IO_ELEMENTS else None
    v = int(value) if isinstance(value, float) and value.is_integer() else value
    return f"{v} {unit}" if unit else str(v)


def describe(c: dict) -> str:
    """"Fuel level < 15 %", "Unplug = Unplugged (1)", "OBD fault codes changes"."""
    name, op = io_name(c["io"]), c["op"]
    if op in COMPARE:
        return f"{name} {OPS[op]} {_value_text(c['io'], c['value'])}"
    if op == "event" and c.get("value") is not None:
        return f"{name} reported as the event with {_value_text(c['io'], c['value'])}"
    return f"{name} {OPS[op]}"


def _holds(op: str, v: Optional[float], target) -> bool:
    if v is None or target is None:
        return False
    return {"eq": v == target, "ne": v != target, "gt": v > target, "gte": v >= target,
            "lt": v < target, "lte": v <= target}[op]


def _current(io: dict, io_id: int):
    raw = io_value(io, io_id)
    num = io_number(io_id, raw)
    return raw, num


def matches(c: dict, row: dict, previous) -> bool:
    """Does this record trigger the condition? previous: the vehicle's last value of the IO before it
    (raw), or None if unknown."""
    io_id, op, target = c["io"], c["op"], c.get("value")
    raw, num = _current(row.get("io") or {}, io_id)
    if op == "event":
        return row.get("event_io_id") == io_id and (target is None or num == target)
    if raw is None:
        return False
    if op == "changed":
        return previous is not None and raw != previous
    prev_num = io_number(io_id, previous) if previous is not None else None
    return _holds(op, num, target) and not _holds(op, prev_num, target)


def display(io_id: int, io: dict) -> Optional[str]:
    """The record's value of the IO as shown, e.g. "12 %", or None if it doesn't carry it."""
    from app.dataprofiler.dictionary import describe_io
    raw = io_value(io, io_id)
    if raw is None:
        return None
    return next((x["display"] for x in describe_io({str(io_id): raw})), str(raw))
