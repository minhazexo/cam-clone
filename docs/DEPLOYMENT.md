# Deployment

RScan uses the same Flask application factory for local development and Vercel.

## Local

```bash
python -m venv .venv
pip install -r requirements.txt
bun install
bun run build
python app.py
```

Local Flask serves the browser assets from `public/static/` at `/static/`.

## Vercel

Vercel's native Flask runtime detects the root-level `app.py` and its top-level
WSGI variable named `app`. There is no separate `api/index.py` entrypoint and
no catch-all rewrite. This avoids sending every asset request through the
Python function.

The deployment layout is intentional:

| Path | Purpose |
|---|---|
| `app.py` | Single Flask/Vercel entrypoint |
| `templates/**` | Jinja templates; explicitly included in the Python function |
| `public/static/**` | CDN-served CSS, ES modules, workers and vendor assets, exposed as `/static/**` |
| `rscan/**` | Imported Flask application and scanner packages |

`rscan/web/app_factory.py` disables Flask's static route when `VERCEL=1`.
Vercel serves `public/static/**` directly from its CDN; local Flask continues
to serve the same directory for development.

Vercel configuration in `vercel.json` sets `app.py` as the function to
configure, limits each request to 60 seconds, and explicitly includes
`templates/**` so Jinja pages are available at runtime.

### Dependency manifest

`requirements.txt` is the only Python dependency file. There is deliberately no
`pyproject.toml` in this repository.

Vercel's Python builder walks up from the entrypoint and uses the **first**
manifest it finds, and a `pyproject.toml` always wins over `requirements.txt`.
A `pyproject.toml` that only holds tool configuration is therefore read as "this
project declares no dependencies": nothing is installed and every Python route
fails at import (`FUNCTION_INVOCATION_FAILED`) while `/static/**` keeps working
from the CDN. Ruff's configuration lives in `ruff.toml` so that cannot happen.

If a Python tool ever needs `pyproject.toml`, give it a real `[project]` table
mirroring `requirements.txt` in the same change.

### Project settings

Import the repository root (`minhazexo/cam-clone`) as the project root. Leave
the build command and output directory empty; install Python dependencies
from `requirements.txt`. The committed browser vendor files mean no Bun build
is required during deployment.

### Verify after deployment

```bash
curl -fsS https://<project>.vercel.app/api/health
```

Expected response: `{"status":"ok","service":"rscan"}`.

Then verify `/`, `/scan-pdf`, `/static/css/style.css`,
`/static/vendor/runtime.js`, and `/static/js/workers/scan-worker-v2.js`.

### Platform constraints

| Concern | Vercel behaviour |
|---|---|
| Upload request body | Platform request-body limit is about 4.5 MB; use the on-device PDF page for larger files |
| Function duration | Configured to 60 seconds; long server-side PDF jobs may time out |
| Filesystem | Temporary and instance-local; scanned artifact downloads are best-effort |
| In-memory SSE jobs | May not survive requests routed to another function instance |

The `/scan-pdf` page processes PDFs in the browser and does not upload the
source document. It is the preferred path for large PDFs.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `5000` | Local development server port |
| `RSCAN_DEBUG` | `0` | Enables verbose logging and Flask debug mode locally |
| `RSCAN_UPLOAD_DIR` | System temporary directory | Artifact storage directory |
| `RSCAN_JOB_TTL` | `600` | In-memory job/artifact retention in seconds |

No API keys or external services are required.