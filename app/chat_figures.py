from io import BytesIO

from flask import Response, abort, request
from PIL import Image, ImageOps, UnidentifiedImageError

MAX_UPLOAD = 5 * 1024 * 1024


def read_comment(figure_model):
    """Read a text comment or a multipart comment with compact raster figures."""
    if request.mimetype != "multipart/form-data":
        body = ((request.get_json(silent=True) or {}).get("body") or "").strip()
        if not body:
            raise ValueError("Write a comment or attach a figure.")
        return body, []
    if request.content_length is None or request.content_length > 4 * MAX_UPLOAD + 65536:
        raise ValueError("Attach up to 20 MB of images per comment.")
    files = request.files.getlist("figure")
    if not files:
        raise ValueError("Choose a figure to attach.")
    figures = [figure_model(data=encode_figure(file)) for file in files]
    return request.form.get("body", "").strip() or ("Figure" if len(files) == 1 else "Figures"), figures


def encode_figure(file, *, max_side=1600):
    data = file.read(MAX_UPLOAD + 1)
    if len(data) > MAX_UPLOAD:
        raise ValueError("Choose an image under 5 MB.")
    try:
        with Image.open(BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as image:
            if image.width * image.height > 16_000_000:
                raise ValueError("Choose an image under 16 megapixels.")
            image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
            image = ImageOps.exif_transpose(image).convert("RGBA")
            image.info.clear()
            result = BytesIO()
            image.save(result, format="WEBP", quality=88)
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError, SyntaxError):
        raise ValueError("Choose a valid PNG, JPEG, or WebP image.") from None
    return result.getvalue()


def figure_response(comment, index):
    if comment is None or not 0 <= index < len(comment.figures):
        abort(404)
    return Response(comment.figures[index].data, mimetype="image/webp", headers={
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    })
