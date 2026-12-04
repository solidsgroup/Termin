"""Keep team and individual sources of a task assignment."""
from alembic import op
import sqlalchemy as sa

revision = "fe318ed472ab"
down_revision = "3a97ed195f6b"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("assignments", sa.Column("is_direct", sa.Boolean(), nullable=False, server_default=sa.true()))
    op.execute("UPDATE assignments SET is_direct = false WHERE user_id IS NOT NULL AND task_id IN "
               "(SELECT id FROM tasks WHERE assign_group_members)")
    op.create_table("task_assigned_teams",
                    sa.Column("task_id", sa.Integer(), sa.ForeignKey("tasks.id", ondelete="CASCADE"), primary_key=True),
                    sa.Column("team_id", sa.Integer(), sa.ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True))
    op.create_index("ix_task_assigned_teams_team_id", "task_assigned_teams", ["team_id"])


def downgrade():
    op.drop_table("task_assigned_teams")
    op.drop_column("assignments", "is_direct")
