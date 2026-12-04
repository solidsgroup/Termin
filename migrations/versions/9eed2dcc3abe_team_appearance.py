"""Customize a team's color, icon and optional avatar."""
from alembic import op
import sqlalchemy as sa

revision = "9eed2dcc3abe"
down_revision = "fe318ed472ab"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("projects", sa.Column("team_color", sa.String(7)))
    op.add_column("projects", sa.Column("team_icon", sa.String(40)))
    op.add_column("projects", sa.Column("team_image_key", sa.String(64)))
    op.add_column("projects", sa.Column("team_image", sa.LargeBinary()))
    op.add_column("projects", sa.Column("team_use_image", sa.Boolean()))


def downgrade():
    for field in ("team_color", "team_icon", "team_image_key", "team_image", "team_use_image"):
        op.drop_column("projects", field)
