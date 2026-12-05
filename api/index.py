"""Vercel serverless entrypoint (@vercel/python).

TEMPORARY DIAGNOSTIC (remove once fixed): a WSGI middleware wraps the app so
ANY error (init, request, or WSGI-level) is returned as a 200 text body with the
real Python traceback. ``app`` stays a TOP-LEVEL assignment (builder requires).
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

        return create_app()
    except Exception:  # noqa: BLE001
        tb = traceback.format_exc()
        from flask import Flask

        dbg = Flask(__name__)

        @dbg.route("/", defaults={"p": ""})
        @dbg.route("/<path:p>")
        def _init_diag(p):  # noqa: ANN001
            return "INIT ERROR\n\n" + tb, 200

        return dbg


def _wrap(wsgi_app):
    def middleware(environ, start_response):
        try:
            return wsgi_app(environ, start_response)
        except Exception:  # noqa: BLE001
            body = ("REQUEST/WSGI ERROR\n\n" + traceback.format_exc()).encode("utf-8", "replace")
            start_response("200 OK", [("Content-Type", "text/plain; charset=utf-8"),
                                      ("Content-Length", str(len(body)))])
            return [body]

    return middleware


app = _wrap(_make_app())

__all__ = ["app"]