"""Vercel serverless entrypoint (@vercel/python).

TEMPORARY DIAGNOSTIC: if create_app() fails at cold start, the real Python
traceback is returned as the page body (HTTP 200 so it is readable) instead of
an opaque 500. REMOVE this try/except once the root cause is fixed.
"""

import os
import sys
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

try:
    from rscan.web import create_app  # noqa: E402

    app = create_app()
except Exception:  # TEMPORARY: surface the real cold-start error
    _tb = traceback.format_exc()

    from flask import Flask

    app = Flask(__name__)

    @app.route("/", defaults={"p": ""})
    @app.route("/<path:p>")
    def _diagnostic(p):  # noqa: ANN001
        return "FUNCTION INIT FAILED\n\n" + _tb

__all__ = ["app"]