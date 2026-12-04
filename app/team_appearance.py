"""Team identity colors and icons used by the assignment and project views."""

import re
from pathlib import Path
from app.themes import DEFAULT_THEME_NAME, theme_palette


TEAM_COLORS = theme_palette(DEFAULT_THEME_NAME)
TEAM_COLOR_NAMES = ("Blue", "Orange", "Green", "Red", "Purple", "Brown", "Pink", "Gray", "Olive", "Cyan")
TEAM_ICONS = ("users", "graduation-cap", "flask", "book-open", "atom", "seedling",
              "compass", "mountain", "rocket", "gears", "microscope", "palette",
              "laptop-code", "pencil", "globe", "lightbulb", "star", "music",
              "leaf", "camera", "cubes", "heart", "bolt", "satellite")


def _solid_icon_catalog():
    # The bundled stylesheet lists each glyph followed by its alternate names.
    stylesheet = Path(__file__).parent / "static/vendor/fontawesome/css/fontawesome.css"
    glyphs = {}
    for name, glyph in re.findall(r'\.fa-([a-z0-9-]+)\s*\{\s*--fa: "([^"]+)"', stylesheet.read_text()):
        glyphs.setdefault(glyph, []).append(name)
    # Stored icon identifiers fit the existing 40-character column.
    return {next(name for name in names if len(name) <= 40): names for names in glyphs.values()}


TEAM_ICON_CATALOG = _solid_icon_catalog()


def valid_team_icon(value):
    if value in TEAM_ICON_CATALOG or value in TEAM_ICONS:
        return True
    if not value or len(value) > 40 or not re.fullmatch(r"emoji-[0-9a-f]{1,6}(?:-[0-9a-f]{1,6})*", value):
        return False
    return all(int(code, 16) <= 0x10ffff and not 0xd800 <= int(code, 16) <= 0xdfff
               for code in value[6:].split("-"))


def team_appearance(team):
    index = team.id - 1
    image = f"/api/teams/{team.id}/avatar/{team.team_image_key}" if team.team_image_key else None
    return {
        "id": team.id,
        "color": team.team_color or TEAM_COLORS[index % len(TEAM_COLORS)],
        "icon": team.team_icon or TEAM_ICONS[index % len(TEAM_ICONS)],
        "image": image,
        "use_image": bool(image and team.team_use_image),
        "image_outline": team.team_image_outline is not False,
    }
