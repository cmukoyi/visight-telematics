"""Notification rules can watch any IO the device sends (io_conditions).

Revision ID: 094_rule_io_conditions
Revises: 093_engine_fault_events
Create Date: 2026-12-08
"""
from alembic import op
from sqlalchemy import text

revision = "094_rule_io_conditions"
down_revision = "093_engine_fault_events"
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    if not conn.execute(text("SELECT to_regclass('notification_rules') IS NOT NULL")).scalar():
        return
    conn.execute(text("ALTER TABLE notification_rules ADD COLUMN IF NOT EXISTS io_conditions JSON"))


def downgrade():
    conn = op.get_bind()
    if conn.execute(text("SELECT to_regclass('notification_rules') IS NOT NULL")).scalar():
        conn.execute(text("ALTER TABLE notification_rules DROP COLUMN IF EXISTS io_conditions"))
