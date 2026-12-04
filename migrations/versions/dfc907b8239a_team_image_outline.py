"""Allow teams to hide their custom image outline."""
from alembic import op
import sqlalchemy as sa

revision = "dfc907b8239a"
down_revision = "b130ad2651fe"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("projects", sa.Column("team_image_outline", sa.Boolean(), nullable=False, server_default=sa.true()))


def downgrade():
    op.drop_column("projects", "team_image_outline")
