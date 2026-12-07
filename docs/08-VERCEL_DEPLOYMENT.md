# Vercel Deployment Guide

## Deployment model

RScan is a Flask application. Vercel's native Python runtime detects the
root `app.py` file and exports its top-level WSGI `app`. The project no longer
uses an `api/index.py` shim or a catch-all rewrite.

Static files are stored in `public/static/` and delivered by Vercel's CDN at
the existing `/static/...` URLs. The Flask static route is disabled in the
Vercel environment, but remains enabled for local Flask development.

## Required repository layout

```text
app.py
vercel.json
requirements.txt
templates/
rscan/
public/static/
  css/style.css
  js/
  vendor/
```

`vercel.json` configures the root `app.py` function, includes `templates/**`
for Jinja rendering, and sets a 60-second function duration.

## Vercel project settings

- Repository: `minhazexo/cam-clone`
- Root directory: repository root
- Framework preset: Other (or the detected Flask/Python preset)
- Build command: leave empty
- Output directory: leave empty
- Dependencies: install from `requirements.txt`

The committed files under `public/static/vendor/` are already built. A Bun
build is not required on Vercel.

## Post-deployment checks

1. `/api/health` returns `{"status":"ok","service":"rscan"}`.
2. `/` renders the image-scanning page with CSS and JavaScript loaded.
3. `/scan-pdf` renders the on-device PDF page.
4. `/static/css/style.css`, `/static/vendor/runtime.js`, and
   `/static/js/workers/scan-worker-v2.js` return JavaScript/CSS assets, not
   Flask HTML or a 404 response.
5. On `/scan-pdf`, the status changes from engine loading to engine ready.

## Runtime constraints

- Vercel's request-body limit is approximately 4.5 MB. Use on-device scanning
  for large PDFs; the PDF itself never leaves the browser.
- The function is configured for 60 seconds. Large server-side PDF jobs may
  exceed this limit.
- Serverless disk and in-memory job state are temporary and instance-local.
  Treat result downloads and multi-request SSE progress as best-effort.

## Local verification

```bash
pip install -r requirements.txt
bun install
bun run build
bun run check
bun run test:js
python -m unittest discover -s tests -t . -p "test_*.py"
python app.py
```

Then open `http://localhost:5000/` and `http://localhost:5000/scan-pdf`.