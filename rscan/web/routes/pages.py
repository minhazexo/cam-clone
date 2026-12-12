"""HTML page routes.

    GET /           main product page: images + server PDF scan
    GET /scan-pdf   on-device PDF scan page (WASM engine, nothing uploaded)
    GET /auto-crop  on-device auto-crop page: content crop -> A4
    GET /booklet    9-up booklet layout page: front 9 / back 9 per A4 sheet

``active_page`` drives the header nav highlight in
``templates/layouts/base.html``.
"""

from __future__ import annotations

from flask import Blueprint, render_template

blueprint = Blueprint("pages", __name__)


@blueprint.get("/")
def index():
    """Render the main scanner page."""
    return render_template(
        "index.html",
        active_page="images",
        tagline="Smart Document Scanner \u2014 Like CamScanner",
    )


@blueprint.get("/scan-pdf")
def scan_pdf_page():
    """Render the on-device full-quality PDF scan page."""
    return render_template(
        "scan_pdf.html",
        active_page="pdf",
        tagline="On-device full-quality scan \u2014 engine loads once, then unlimited pages, no upload",
    )


@blueprint.get("/auto-crop")
def auto_crop_page():
    """Render the on-device auto-crop page (content crop -> A4)."""
    return render_template(
        "auto_crop.html",
        active_page="auto-crop",
        tagline="Auto crop \u2014 cut the blank paper around content and place it on A4, on your device",
    )


@blueprint.get("/booklet")
def booklet_page():
    """Render the 9-up booklet layout page (front 9 / back 9, no re-scan)."""
    return render_template(
        "booklet.html",
        active_page="booklet",
        tagline="9-up booklet \u2014 front 9 / back 9 per A4 sheet, layout only, ink unchanged",
    )


__all__ = ["blueprint"]
