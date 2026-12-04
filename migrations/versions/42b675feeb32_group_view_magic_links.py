"""Give each published group view its own revocable magic link."""
import secrets

from alembic import op
import sqlalchemy as sa

revision = "42b675feeb32"
down_revision = "638e3dc42baf"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("groups", sa.Column("public_view_token", sa.String(43)))
    op.create_index("ix_groups_public_view_token", "groups", ["public_view_token"], unique=True)
    groups = sa.table("groups", sa.column("id"), sa.column("view_access"), sa.column("public_view_token"))
    connection = op.get_bind()
    for group_id in connection.execute(sa.select(groups.c.id).where(groups.c.view_access == "public")).scalars().all():
        connection.execute(groups.update().where(groups.c.id == group_id).values(public_view_token=secrets.token_urlsafe(32)))


def downgrade():
    op.drop_index("ix_groups_public_view_token", table_name="groups")
    op.drop_column("groups", "public_view_token")
