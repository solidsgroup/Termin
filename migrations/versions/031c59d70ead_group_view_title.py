"""Allow a group view to hide its heading."""
from alembic import op
import sqlalchemy as sa

revision = "031c59d70ead"
down_revision = "a274cb8d0f45"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("groups", sa.Column("view_show_title", sa.Boolean(), nullable=False, server_default=sa.true()))


def downgrade():
    op.drop_column("groups", "view_show_title")
