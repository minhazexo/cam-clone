"""RScan local entrypoint.

Everything the app does lives in the ``rscan`` package; this file only wires
the process up and runs the development server.

    pip install -r requirements.txt
    python app.py            # -> http://localhost:5000

Environment: PORT (default 5000), RSCAN_DEBUG=1 for verbose logs.
The same WSGI ``app`` is used by Vercel; see ``docs/DEPLOYMENT.md`` and
``AGENTS.md`` for deployment and architecture details.
"""

from __future__ import annotations

import os
import sys

_ROOT = os.path.dirname(os.path.abspath(__file__))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

# The repo holds both `rscan/` (this app) and `RScan/` (legacy shims), which
# collapse into ONE directory on a case-insensitive filesystem (local Windows),
# so `import rscan` fails even though the files are on disk. The shared helper
# aliases the on-disk directory as `rscan`; on Linux/Vercel, the lower-case
# package already exists, so no compatibility alias is needed.
from rscan_bootstrap import ensure_rscan_importable  # noqa: E402

ensure_rscan_importable(_ROOT)

from rscan.config import get_settings  # noqa: E402
from rscan.web import create_app  # noqa: E402

#: WSGI callable used by ``flask run``, gunicorn and the test suite.
app = create_app()


if __name__ == "__main__":
    settings = get_settings()
    app.run(
        debug=settings.debug,
        host="0.0.0.0",
        port=settings.port,
        threaded=True,  # required for SSE streaming + background PDF jobs
    )
