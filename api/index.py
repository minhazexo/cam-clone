"""Vercel serverless entrypoint (@vercel/python).

TEMPORARY DIAGNOSTIC (remove once fixed): create_app() runs inside a helper so
the ``app`` symbol stays a TOP-LEVEL assignment (the Python builder requires
that). Any init OR request error is returned as a 200 page body containing the
real Python traceback, so the failure is visible without log access.
"""

import os
import sys
import traceback

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)


def _make_app():
    try:
        from rscan.web import create_app

        real = create_app()

        @real.errorhandler(Exception)
        def _req_diag(exc):  # noqa: ANN001
            return "REQUEST ERROR\n\n" + traceback.format_exc(), 200

        return real
    except Exception:  # noqa: BLE001
        tb = traceback.format_exc()
        from flask import Flask

        dbg = Flask(__name__)

        @dbg.route("/", defaults={"p": ""})
        @dbg.route("/<path:p>")
        def _init_diag(p):  # noqa: ANN001
            return "INIT ERROR\n\n" + tb, 200

        return dbg


app = _make_app()

__all__ = ["app"]