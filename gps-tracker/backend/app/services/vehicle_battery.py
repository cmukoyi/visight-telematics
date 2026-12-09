"""Low vehicle battery — worked out from the external voltage (IO 66) the device reports.

Teltonika devices don't send a "battery low" event of their own: they send the
battery's voltage with each record. Each vehicle type can set a low battery
voltage (MaintenanceLookup.low_battery_v, e.g. 11.8 V for cars, 23.6 V for 24 V
trucks). When a parked vehicle's reading (ignition off) falls below it, the
record raises the "vehicle_battery_low" event, which notification rules watch
like any other event.

It fires once per drop: after it fires, it fires again only when the battery has
recovered (the engine ran, or a parked reading of the threshold + REARM_V or more).
Readings under MIN_MV are not battery readings (the device is unplugged or
just starting up) and are ignored.
"""
from datetime import timedelta
from typing import Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.dataprofiler.dictionary import IO_EXTERNAL_VOLTAGE, IO_IGNITION, io_value
from app.models import BLETag
from app.models_maintenance import MaintenanceLookup
from app.services.maintenance_service import vehicle_type_id

CODE = "vehicle_battery_low"
MIN_MV = 3000
REARM_V = 0.3
# How far back the "already reported this drop" check looks. A vehicle that stays
# flat for longer is reported again, once.
LOOKBACK = timedelta(days=7)


def threshold(db: Session, tag: Optional[BLETag]) -> Optional[float]:
    """The low battery voltage set on the vehicle's type, or None."""
    type_id = vehicle_type_id(tag.attributes if tag else None)
    if not type_id:
        return None
    try:
        row = db.get(MaintenanceLookup, type_id)
    except Exception:   # not a UUID
        return None
    return row.low_battery_v if row is not None and row.kind == "vehicle_type" else None


def _reading(row: dict) -> Optional[tuple[float, bool]]:
    """(volts, ignition on) of a record, or None if it carries no battery reading."""
    io = row.get("io") or {}
    mv = io_value(io, IO_EXTERNAL_VOLTAGE)
    if isinstance(mv, bool) or not isinstance(mv, (int, float)) or mv < MIN_MV:
        return None
    return mv / 1000, io_value(io, IO_IGNITION) == 1


def _armed(db: Session, imei: str, before, limit_v: float) -> bool:
    """False if a parked reading below limit_v came after the battery last recovered."""
    q = text(f"""
        WITH r AS (
            SELECT recorded_at, (io->>'{IO_EXTERNAL_VOLTAGE}')::numeric / 1000 AS v,
                   COALESCE(io->>'{IO_IGNITION}', '') = '1' AS ign
            FROM device_events
            WHERE imei = :imei AND recorded_at < :before AND recorded_at >= :since
              AND io->>'{IO_EXTERNAL_VOLTAGE}' ~ '^[0-9]+$'
              AND (io->>'{IO_EXTERNAL_VOLTAGE}')::numeric >= {MIN_MV}
        )
        SELECT EXISTS (
            SELECT 1 FROM r WHERE NOT ign AND v < :limit
              AND recorded_at > COALESCE((SELECT max(recorded_at) FROM r WHERE ign OR v >= :rearm), '-infinity')
        )""")
    low = db.execute(q, {"imei": imei, "before": before, "since": before - LOOKBACK,
                         "limit": limit_v, "rearm": limit_v + REARM_V}).scalar()
    return not low


def low_battery_rows(db: Session, imei: str, rows: list, tag: Optional[BLETag] = None) -> list:
    """For new records (oldest first or not), a copy of each that crosses below the vehicle
    type's low battery voltage, as a "vehicle_battery_low" event (not stored)."""
    if not rows:
        return []
    tag = tag or db.query(BLETag).filter(BLETag.imei == imei).first()
    limit_v = threshold(db, tag)
    if not limit_v:
        return []
    ordered = sorted(rows, key=lambda r: r["recorded_at"])
    if not any((x := _reading(r)) and not x[1] and x[0] < limit_v for r in ordered):
        return []
    armed = _armed(db, imei, ordered[0]["recorded_at"], limit_v)
    out = []
    for r in ordered:
        reading = _reading(r)
        if reading is None:
            continue
        volts, ignition = reading
        if ignition or volts >= limit_v + REARM_V:
            armed = True
        elif volts < limit_v and armed:
            armed = False
            out.append({**r, "event_type": CODE, "derived": True,
                        "battery_v": round(volts, 2), "battery_limit_v": limit_v})
    return out
