"""Enable read-only group views on request."""
from alembic import op
import sqlalchemy as sa

revision = "638e3dc42baf"
down_revision = "9eed2dcc3abe"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("groups", sa.Column("view_access", sa.String(8), nullable=False, server_default="off"))


def downgrade():
    op.drop_column("groups", "view_access")
