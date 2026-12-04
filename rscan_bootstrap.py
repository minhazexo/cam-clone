"""Make the on-disk ``RScan/`` directory importable as ``rscan``.

The repository tracks two case-colliding package directories:

* ``rscan/``  -- the application package (config, scanner, jobs, ...).
* ``RScan/``  -- legacy compatibility shims (``RScan/Python/scan/*``).

On a case-sensitive filesystem (Linux, Vercel) these are two distinct
directories and ``import rscan`` resolves normally. On a case-insensitive
filesystem (a local Windows checkout) they collapse into ONE directory, so
``import rscan`` fails even though every file is present on disk.

This module aliases the on-disk directory as ``rscan`` in ``sys.modules`` so
that ``rscan.*`` imports resolve. It is a no-op on case-sensitive systems and
is safe to call more than once (see ``ensure_rscan_importable``).

Both entrypoints that need it -- ``app.py`` (local server) and
``tests/__init__.py`` (test discovery, which never imports ``app.py``) -- call
the same helper so the workaround is not duplicated. ``api/index.py`` (Vercel)
is intentionally left untouched: it always runs on a case-sensitive filesystem.
"""

from __future__ import annotations

import importlib.util
import os
import sys

__all__ = ["ensure_rscan_importable"]


def ensure_rscan_importable(root: str | None = None) -> None:
    """Alias the on-disk package directory as ``rscan`` if necessary.

    Args:
        root: Repository root that holds the package directory. Defaults to the
            directory containing this file (the repository root).
    """
    if "rscan" in sys.modules:
        # Already imported (or bootstrapped by another entrypoint).
        return

    if root is None:
        root = os.path.dirname(os.path.abspath(__file__))

    if "rscan" in os.listdir(root):
        # Case-sensitive filesystem: the real lowercase package exists, so a
        # plain ``import rscan`` will work. Nothing to do.
        return

    for entry in os.listdir(root):
        if entry.lower() != "rscan":
            continue
        pkg_dir = os.path.join(root, entry)
        spec = importlib.util.spec_from_file_location(
            "rscan",
            os.path.join(pkg_dir, "__init__.py"),
            submodule_search_locations=[pkg_dir],
        )
        if spec is None or spec.loader is None:
            raise ImportError(
                "Cannot bootstrap the rscan package on this checkout."
            )
        module = importlib.util.module_from_spec(spec)
        sys.modules["rscan"] = module
        spec.loader.exec_module(module)
        return