"""Engine fault code events from stored OBD fault code records.

OBD devices send a record with event IO 281 (fault codes, ASCII as hex) when
the car's fault codes change. These were stored unclassified; they are now
engine_fault (codes present) or engine_fault_cleared (none). No alerts are
raised for these past records.

Revision ID: 093_engine_fault_events
Revises: 092_crash_trace_not_crashes
Create Date: 2026-12-08
"""
from alembic import op
from sqlalchemy import text

revision = "093_engine_fault_events"
down_revision = "092_crash_trace_not_crashes"
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    if not conn.execute(text("SELECT to_regclass('device_events') IS NOT NULL")).scalar():
        return
    conn.execute(text("""
        UPDATE device_events
        SET event_type = CASE WHEN coalesce(io->>'281', '') <> '' THEN 'engine_fault' ELSE 'engine_fault_cleared' END
        WHERE event_type IS NULL AND event_io_id = 281
    """))
    conn.execute(text("""
        UPDATE device_events SET event_type = 'engine_fault_cleared'
        WHERE event_type IS NULL AND event_io_id = 30 AND io->>'30' = '0'
    """))


def downgrade():
    pass
