"""Event notification rules — alerts when a vehicle reports one of the chosen events.

Called by the dashboard ingest with each batch of newly stored events. A rule
of type "event" covers a vehicle group (or all vehicles) and watches event
types picked directly (e.g. speeding, harsh braking) and/or an event type
group; every matching event raises an inbox alert (event_<code>) and, when the
rule has email enabled, emails its recipients with its custom message.
"""
import logging
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from sqlalchemy.orm import Session

from app.dataprofiler.dictionary import EVENTS, IO_FAULT_CODES, io_name, io_value
from app.models import BLETag, EventTypeGroup, EventTypeSetting, NotificationRule, UserGroup
from app.services import geofence_engine, io_conditions
from app.services import portal_alert_service as alerts

logger = logging.getLogger(__name__)


def _utc(dt: datetime) -> datetime:
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def process(db: Session, imei: str, usergroup_id, rows: list) -> int:
    """rows: new events ({event_type, event_io_id, io, recorded_at, latitude, longitude, speed}).
    Returns alerts raised. Does not commit."""
    if not rows or not usergroup_id:
        return 0
    codes = {r.get("event_type") for r in rows if r.get("event_type")}
    rules = db.query(NotificationRule).filter(NotificationRule.usergroup_id == usergroup_id,
                                              NotificationRule.is_active == True,  # noqa: E712
                                              NotificationRule.rule_type == "event").all()
    if not rules:
        return 0
    group_codes = {g.id: set(g.codes or []) for g in db.query(EventTypeGroup).filter(
        EventTypeGroup.id.in_([r.event_group_id for r in rules if r.event_group_id]))}
    watched = {r.id: set(r.event_codes or []) | group_codes.get(r.event_group_id, set()) for r in rules}
    rules = [r for r in rules if watched[r.id] & codes or r.io_conditions]
    if not rules:
        return 0
    tag = db.query(BLETag).filter(BLETag.imei == imei).first()
    if tag is None:
        return 0
    category = (((tag.attributes or {}).get("category") or {}).get("value") or "").lower()
    rules = [r for r in rules if not r.category or r.category.lower() == category]
    if not rules:
        return 0
    labels = {s.code: s.label for s in db.query(EventTypeSetting).filter(
        EventTypeSetting.usergroup_id == usergroup_id, EventTypeSetting.label.isnot(None))}
    group = db.get(UserGroup, usergroup_id)
    try:
        tz = ZoneInfo((group.timezone if group else None) or "Africa/Johannesburg")
    except Exception:
        tz = timezone.utc

    vehicle = tag.description or tag.device_name or tag.imei
    ordered = sorted(rows, key=lambda r: r["recorded_at"])
    previous = _previous_values(db, imei, ordered[0]["recorded_at"],
                                {c["io"] for r in rules for c in (r.io_conditions or []) if c["op"] != "event"})
    raised = 0

    def alert(row, matching, alert_type, label, summary, extra_meta):
        when = _utc(row["recorded_at"]).astimezone(tz)
        values = {"vehicle": vehicle, "imei": imei, "place": "", "event": label,
                  "time": when.strftime("%d %b %Y %H:%M"), "speed": row.get("speed") or 0,
                  **{k: geofence_engine.vehicle_detail(tag, k) or "—" for k in ("registration", "make", "model", "year", "driver")}}
        title = f"{vehicle}: {label}"
        message = f"{vehicle} {summary} at {values['time']} ({values['speed']} km/h)."
        meta = {"imei": imei, **extra_meta, "latitude": row.get("latitude"), "longitude": row.get("longitude"),
                "speed": row.get("speed"), "recorded_at": _utc(row["recorded_at"]).isoformat(),
                "rules": [r.name for r in matching], "registration": values["registration"]}
        try:
            with db.begin_nested():
                alerts.create_alert(db, str(usergroup_id), str(tag.id), alert_type=alert_type,
                                    title=title, message=message, meta_data=meta)
                db.flush()
        except Exception:
            logger.exception("Event alert for %s (%s) failed", imei, alert_type)
            return 0
        for rule in matching:
            if rule.email_enabled and rule.email_recipients:
                text_ = geofence_engine.render(rule.email_message or "{vehicle} ({registration}): {event} at {time}.", values)
                for to in rule.email_recipients:
                    try:
                        alerts._email_svc.send_portal_alert_email(to, alert_type, f"{rule.name}: {title}", text_, meta)
                    except Exception:
                        logger.exception("Rule %s email to %s failed", rule.id, to)
        return 1

    for row in ordered:
        # Our event codes
        code = row.get("event_type")
        matching = [r for r in rules if code and code in watched[r.id]]
        if matching:
            label = labels.get(code) or (EVENTS[code][0] if code in EVENTS else code)
            faults = ""
            if code == "vehicle_battery_low" and row.get("battery_v") is not None:
                label = f"{label}: {row['battery_v']:.2f} V (below {row['battery_limit_v']:g} V)"
            if code == "engine_fault":
                from app.services.maintenance_service import describe_faults
                faults = describe_faults(io_value(row.get("io") or {}, IO_FAULT_CODES))
                if faults:
                    label = f"{label}: {faults}"
            raised += alert(row, matching, f"event_{code}", label, f"reported {label}",
                            {"event_code": code, "event_label": label, **({"fault_codes": faults} if faults else {}),
                             **({"battery_v": row["battery_v"]} if row.get("battery_v") is not None else {})})
        if row.get("derived"):
            continue   # a copy of a record already in this batch: its IO was checked there
        # Conditions on any IO: one alert per rule and record, naming the conditions that fired
        io = row.get("io") or {}
        for rule in rules:
            fired = [c for c in rule.io_conditions or [] if io_conditions.matches(c, row, previous.get(c["io"]))]
            if not fired:
                continue
            text_ = "; ".join(io_conditions.describe(c) for c in fired)
            now = "; ".join(f"{io_name(c['io'])} {io_conditions.display(c['io'], io) or '—'}" for c in fired)
            raised += alert(row, [rule], "io_rule", f"{rule.name} ({text_})", f"matched {text_} (now {now})",
                            {"event_label": rule.name, "conditions": text_, "values": now,
                             "event_io_id": row.get("event_io_id")})
        for k, v in io.items():   # later records in this batch compare with this one
            if v is not None:
                previous[int(k)] = v
    return raised


def _previous_values(db: Session, imei: str, before: datetime, io_ids: set) -> dict:
    """The vehicle's last value of each IO before `before` (raw), for conditions that alert on a change."""
    from sqlalchemy import text
    out = {}
    for io_id in io_ids:
        row = db.execute(text(
            "SELECT io->>:k AS v, io->:k AS j FROM device_events WHERE imei = :imei AND recorded_at < :t "
            "AND io->>:k IS NOT NULL ORDER BY recorded_at DESC, id DESC LIMIT 1"),
            {"k": str(io_id), "imei": imei, "t": before}).mappings().first()
        if row is not None:
            out[io_id] = _json_scalar(row["j"], row["v"])
    return out


def _json_scalar(j, text_value):
    """io->k comes back parsed (int/float/str) from json; fall back to the text value."""
    if isinstance(j, (int, float, str)) and not isinstance(j, bool):
        return j
    try:
        return int(text_value)
    except (TypeError, ValueError):
        try:
            return float(text_value)
        except (TypeError, ValueError):
            return text_value
