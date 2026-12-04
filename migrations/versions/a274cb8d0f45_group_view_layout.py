"""Remember the selected read-only group view layout."""
from alembic import op
import sqlalchemy as sa

revision = "a274cb8d0f45"
down_revision = "42b675feeb32"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("groups", sa.Column("view_layout", sa.String(24), nullable=False, server_default="default"))


def downgrade():
    op.drop_column("groups", "view_layout")
