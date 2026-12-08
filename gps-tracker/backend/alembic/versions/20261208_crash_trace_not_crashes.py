"""Crash trace records are not crashes.

With crash trace on, a Teltonika device sends the crash record (event IO 247
= 1, or 6 when not calibrated) plus a burst of trace records (247 = 2–5) with
accelerometer samples, all numbered by IO 317. Every one of them was stored as
a "crash" event, so one crash showed as ~15. Trace records are now left
unclassified, like other records that aren't events of ours.

Revision ID: 092_crash_trace_not_crashes
Revises: 091_device_commands
Create Date: 2026-12-08
"""
from alembic import op
from sqlalchemy import text

revision = "092_crash_trace_not_crashes"
down_revision = "091_device_commands"
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    if not conn.execute(text("SELECT to_regclass('device_events') IS NOT NULL")).scalar():
        return
    conn.execute(text("""
        UPDATE device_events SET event_type = NULL
        WHERE event_type = 'crash' AND event_io_id = 247 AND coalesce(io->>'247', '') NOT IN ('1', '6')
    """))


def downgrade():
    pass
