"""Add access tokens and OAuth codes for the MCP server."""
from alembic import op
import sqlalchemy as sa

revision = "c7e1a94d20b6"
down_revision = "dfc907b8239a"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "mcp_tokens",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("can_write", sa.Boolean(), nullable=False),
        sa.Column("last_used_at", sa.DateTime()),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("client_id", sa.String(500)),
        sa.Column("expires_at", sa.DateTime()),
        sa.Column("refresh_hash", sa.String(64)),
    )
    op.create_index("ix_mcp_tokens_user_id", "mcp_tokens", ["user_id"])
    op.create_index("ix_mcp_tokens_token_hash", "mcp_tokens", ["token_hash"], unique=True)
    op.create_index("ix_mcp_tokens_refresh_hash", "mcp_tokens", ["refresh_hash"], unique=True)
    op.create_table(
        "mcp_auth_codes",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("code_hash", sa.String(64), nullable=False),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("client_id", sa.String(500), nullable=False),
        sa.Column("client_name", sa.String(100), nullable=False),
        sa.Column("redirect_uri", sa.Text(), nullable=False),
        sa.Column("code_challenge", sa.String(43), nullable=False),
        sa.Column("can_write", sa.Boolean(), nullable=False),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_mcp_auth_codes_code_hash", "mcp_auth_codes", ["code_hash"], unique=True)
    op.create_index("ix_mcp_auth_codes_user_id", "mcp_auth_codes", ["user_id"])


def downgrade():
    op.drop_table("mcp_auth_codes")
    op.drop_table("mcp_tokens")
