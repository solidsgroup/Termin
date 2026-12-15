"""Retain consumed OAuth refresh tokens for replay detection."""
from alembic import op
import sqlalchemy as sa

revision = "f3a8d62c901b"
down_revision = "c7e1a94d20b6"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("mcp_tokens") as batch:
        batch.add_column(sa.Column("family_id", sa.String(64)))
        batch.create_unique_constraint("uq_mcp_tokens_family_id", ["family_id"])
    # Existing access-token hashes are already random, unique, and private.
    op.execute("UPDATE mcp_tokens SET family_id = token_hash")
    op.create_table(
        "mcp_refresh_history",
        sa.Column("refresh_hash", sa.String(64), primary_key=True),
        sa.Column("family_id", sa.String(64), sa.ForeignKey("mcp_tokens.family_id", ondelete="CASCADE"), nullable=False),
        sa.Column("client_id", sa.String(500), nullable=False),
    )
    op.create_index("ix_mcp_refresh_history_family_id", "mcp_refresh_history", ["family_id"])


def downgrade():
    op.drop_table("mcp_refresh_history")
    with op.batch_alter_table("mcp_tokens") as batch:
        batch.drop_constraint("uq_mcp_tokens_family_id", type_="unique")
        batch.drop_column("family_id")
