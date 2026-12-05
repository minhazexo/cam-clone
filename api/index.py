"""Vercel serverless entrypoint (@vercel/python).

TEMPORARY DIAGNOSTIC: if create_app() fails at cold start, the real Python
traceback is returned as text so the deploy error is visible without log
access. REMOVE this try/except once the root cause is fixed.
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
        return "FUNCTION INIT FAILED\n\n" + _tb, 500

__all__ = ["app"]