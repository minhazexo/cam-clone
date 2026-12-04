"""RScan test suite.

    tests/unit/          fast, isolated tests (no Flask app, no fixtures)
    tests/integration/   Flask test-client flows against real services
    tests/parity/        Python <-> JavaScript/WASM parity harnesses (Node)
    tests/js/            frontend unit + asset-contract tests (bun test)
    tests/fixtures/      committed parity fixtures (do not edit by hand)

Run everything: ``bun test`` (see docs/TESTING.md).
"""

import os
import sys

# Test discovery imports this package before any ``tests.*`` module, so it is
# the one place that can make ``import rscan`` work on a case-insensitive
# checkout (local Windows) without going through ``app.py``. On Linux/Vercel
# the helper is a no-op. See ``rscan_bootstrap.py`` for the full explanation.
_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from rscan_bootstrap import ensure_rscan_importable  # noqa: E402

ensure_rscan_importable(_ROOT)
