"""Move saved secondary team palette slots to their primary equivalents."""
from alembic import op
import sqlalchemy as sa

revision = "b130ad2651fe"
down_revision = "031c59d70ead"
branch_labels = None
depends_on = None

PALETTE_CHANGE = {
    "#99c6c6": "#1f77b4", "#d4b1ce": "#ff7f0e", "#e5bc9c": "#2ca02c",
    "#a8bddf": "#d62728", "#b8c89c": "#9467bd", "#dea9af": "#8c564b",
    "#bcb2d9": "#e377c2", "#e1cb92": "#7f7f7f", "#94cbc0": "#bcbd22",
    "#aebbc7": "#17becf",
}


def upgrade():
    teams = sa.table("projects", sa.column("team_color"), sa.column("is_team"))
    color = teams.c.team_color
    op.execute(teams.update().where(teams.c.is_team.is_(True), color.in_(PALETTE_CHANGE))
               .values(team_color=sa.case(PALETTE_CHANGE, value=color, else_=color)))


def downgrade():
    # The prior editor supports all saved RGB values as custom colors.
    pass
