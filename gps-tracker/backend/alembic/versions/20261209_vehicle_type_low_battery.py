"""Vehicle types can set a low battery voltage (maintenance_lookups.low_battery_v).

Revision ID: 095_vehicle_type_low_battery
Revises: 094_rule_io_conditions
Create Date: 2026-12-09
"""
from alembic import op
from sqlalchemy import text

revision = "095_vehicle_type_low_battery"
down_revision = "094_rule_io_conditions"
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    if not conn.execute(text("SELECT to_regclass('maintenance_lookups') IS NOT NULL")).scalar():
        return
    conn.execute(text("ALTER TABLE maintenance_lookups ADD COLUMN IF NOT EXISTS low_battery_v DOUBLE PRECISION"))


def downgrade():
    conn = op.get_bind()
    if conn.execute(text("SELECT to_regclass('maintenance_lookups') IS NOT NULL")).scalar():
        conn.execute(text("ALTER TABLE maintenance_lookups DROP COLUMN IF EXISTS low_battery_v"))
