"""Store compact figures with their discussion comments."""
import sqlalchemy as sa
from alembic import op

revision = "71cbb91cd8e4"
down_revision = "b2c3d4e5f6a7"
branch_labels = None
depends_on = None


def upgrade():
    for table in ("task_comments", "project_comments", "group_comments"):
        op.add_column(table, sa.Column("figure", sa.LargeBinary(), nullable=True))


def downgrade():
    for table in ("task_comments", "project_comments", "group_comments"):
        with op.batch_alter_table(table) as batch:
            batch.drop_column("figure")
