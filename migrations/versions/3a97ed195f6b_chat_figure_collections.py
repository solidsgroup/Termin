"""Store each attached figure separately, in upload order."""
from alembic import op
import sqlalchemy as sa

revision = "3a97ed195f6b"
down_revision = "71cbb91cd8e4"
branch_labels = None
depends_on = None

KINDS = ("task", "project", "group")


def upgrade():
    for kind in KINDS:
        comments = f"{kind}_comments"
        figures = f"{kind}_comment_figures"
        op.create_table(figures,
                        sa.Column("id", sa.Integer(), primary_key=True),
                        sa.Column("comment_id", sa.Integer(), sa.ForeignKey(f"{comments}.id", ondelete="CASCADE"), nullable=False),
                        sa.Column("data", sa.LargeBinary(), nullable=False))
        op.create_index(f"ix_{figures}_comment_id", figures, ["comment_id"])
        op.execute(f"INSERT INTO {figures} (comment_id, data) SELECT id, figure FROM {comments} WHERE figure IS NOT NULL")
        op.drop_column(comments, "figure")


def downgrade():
    for kind in KINDS:
        comments = f"{kind}_comments"
        figures = f"{kind}_comment_figures"
        op.add_column(comments, sa.Column("figure", sa.LargeBinary()))
        op.execute(f"UPDATE {comments} SET figure = (SELECT data FROM {figures} WHERE comment_id = {comments}.id ORDER BY id LIMIT 1)")
        op.drop_table(figures)
