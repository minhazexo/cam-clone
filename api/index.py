"""Vercel serverless entrypoint (@vercel/python).

TEMPORARY DIAGNOSTIC (remove once fixed): any init OR request error is returned
as a 200 page body containing the real Python traceback, so the deploy failure
is visible without log access.
"""

import os
import sys
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

_init_tb = None
try:
    from rscan.web import create_app  # noqa: E402

    app = create_app()
except Exception:  # noqa: BLE001
    _init_tb = traceback.format_exc()
    from flask import Flask

    app = Flask(__name__)


@app.errorhandler(Exception)
def _diagnostic(exc):  # noqa: ANN001
    body = "INIT ERROR:\n" + (_init_tb or "none") + "\n\nREQUEST ERROR:\n" + traceback.format_exc()
    return body, 200


__all__ = ["app"]