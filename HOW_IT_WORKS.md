# How RScan Works — Full Technical Walkthrough

This document explains **how every part of RScan works**, end to end: the four
independent browser tools, the legacy server PDF API, the layered backend, the
image pipeline (twice — Python and JavaScript), the worker protocol,
configuration, storage, jobs/SSE, the test gates, and the Windows case-collision fix.

For the *editing rules* see `AGENTS.md`. For the *architecture rationale* see
`docs/ARCHITECTURE.md` and `docs/decisions/`. This file is the "what happens
when you click a button" companion.

---

## 1. What RScan is

RScan is a CamScanner-style web document scanner. It turns phone photos and PDFs
into clean, flat, high-contrast A4 scans. The browser exposes **four separate
tools**; legacy server-side PDF endpoints remain available for API compatibility.

| Tool | Page | Where the work runs | Output |
|---|---|---|---|
| **Scan Images** | `/` | Server (OpenCV pipeline) | Scanned JPEGs |
| **Scan PDF** | `/scan-pdf` | Entirely in the browser (WASM) | Scanned PDF |
| **Auto Crop** | `/auto-crop` | Entirely in the browser | Cropped PDF (page = content box) |
| **Booklet 9-up** | `/booklet` | Entirely in the browser | Duplex 9-up A4 sheets |

The defining constraint: **the same scanning algorithm exists twice** — once in
Python (`rscan/scanner/*`) for the server, once in JavaScript
(`public/static/js/workers/*`) for the browser. A parity test suite keeps the two
byte-for-byte compatible.

There are **no API keys, no secrets, and no external services** anywhere.

---

## 2. High-level architecture

```
┌────────────────────────────── Browser ─────────────────────────────┐
│ /             /scan-pdf        /auto-crop        /booklet           │
│ app.js         scanpdf.js       autocrop.js       booklet.js         │
│ image-scan     pdf-scan         auto-crop         booklet            │
│ server API     pdf-shared PDF primitives + OpenCV.js workers          │
└──────────────┬───────────────────────────────┬───────────────────────┘
               │ /api/scan                    │ local PDF processing
               │                              │ no upload
┌───────────────▼──────────────────────────────────┴──────────────┐
│ Flask (rscan.web)                                                │
│  routes: health · pages · scan · pdf · images                    │
│  app_factory: settings, storage, job store, error handlers        │
├──────────────────────────────────────────────────────────────────┤
│ Services (rscan.services)                                        │
│  image_scan_service · pdf_scan_service · scan_progress_service     │
├──────────────┬───────────────┬───────────────┬───────────────────┤
│ rscan.scanner│ rscan.pdf     │ rscan.jobs    │ rscan.storage      │
│ pipeline     │ renderer      │ job_store     │ LocalTempStorage   │
│ geometry     │ assembler     │ job_worker    │ (upload dir)       │
│ photometry   │               │ events        │                    │
└──────────────┴───────────────┴───────────────┴───────────────────┘
```

**Dependency direction (one way, never reversed):**

```
rscan.web  →  rscan.services  →  { rscan.scanner, rscan.pdf, rscan.jobs }  →  rscan.storage
                                          ↓
                                   rscan.config, rscan.errors, rscan.logging_config
```

### Layer responsibilities

| Layer | Owns | Must NOT |
|---|---|---|
| `rscan.web` | HTTP shape: routes, validation, status codes, error translation | contain scan logic, threads, or file handling |
| `rscan.services` | use-cases combining domain + storage + jobs | import Flask |
| `rscan.scanner` | the image pipeline (pure OpenCV/NumPy) | know about HTTP, files, or jobs |
| `rscan.pdf` | PDF page rendering + PDF assembly (PyMuPDF) | know about jobs or HTTP |
| `rscan.jobs` | job state, worker thread, progress vocabulary | know about Flask request objects |
| `rscan.storage` | artifact persistence | contain scan logic |
| `rscan.config` | every setting and limit | be bypassed by ad-hoc env reads |

---

## 3. Backend directory map (`rscan/`)

| Path | What lives there |
|---|---|
| `rscan/config/settings.py` | all settings/env vars — single source of truth |
| `rscan/web/app_factory.py` | `create_app()`: settings, storage, job store, error handlers |
| `rscan/web/routes/` | `scan.py`, `pdf.py`, `health.py`, `images.py`, `pages.py` |
| `rscan/web/context.py` | per-request context (settings/storage) — imported by routes, not the factory |
| `rscan/services/` | `image_scan_service`, `pdf_scan_service`, `scan_progress_service` |
| `rscan/jobs/` | `job_store`, `job_worker`, `events` |
| `rscan/storage/` | `Storage` protocol + `LocalTempStorage` |
| `rscan/scanner/` | **the algorithm**: `pipeline`, `geometry`, `photometry`, `preprocessing`, `postprocessing`, `constants`, `image_io`, `reference` |
| `rscan/pdf/` | `renderer` (PyMuPDF → BGR), `assembler` (BGR → PDF) |
| `rscan/errors.py` | typed errors mapped to HTTP status codes |
| `rscan/logging_config.py` | logging setup |

Legacy compatibility shims live under `RScan/Python/scan/` (see §14).

---

## 4. Frontend directory map (`public/static/js/`)

| Path | Role |
|---|---|
| `core/constants.js` | **single source of truth** for endpoints, limits, asset paths, profiles |
| `core/` (logger, errors, dom, session) | cross-cutting helpers — must not import features |
| `api/` | one HTTP/SSE client module per API surface — must not touch the DOM |
| `ui/` | panels, modal, results grid, upload zone controllers |
| `features/image-scan/` | Scan Images upload + server scan flow |
| `features/pdf-scan/` | Scan PDF orchestration only |
| `features/auto-crop/` | Auto Crop pipeline + source-PDF exporter |
| `features/booklet/` | Booklet page ordering, trim and sheet exporter |
| `features/pdf-shared/` | generic PDF engine, renderer, worker client and export helpers |
| `workers/` | OpenCV.js workers + geometry port + engine loader (classic workers, path contract) |

Page entrypoints: `app.js` (Scan Images), `scanpdf.js` (Scan PDF),
`autocrop.js` (Auto Crop) and `booklet.js` (Booklet 9-up).

---

## 5. Flow A — Image scan (`POST /api/scan`)

```
Browser (app.js + features/image-scan + api/scan-api.js)
  │  multipart/form-data, repeated field "files"
  ▼
rscan/web/routes/scan.py            validate → delegate → respond
  ▼
rscan/services/image_scan_service.py  dedupe, extension policy, decode
  ▼
rscan/scanner/image_io.py             EXIF-aware decode (Pillow → RGB → BGR, cv.imdecode fallback)
  ▼
rscan/scanner/pipeline.py:scan_photo_to_reference   BGR → BGR (geometry + photometry)
  ▼
rscan/scanner/image_io.py:encode_jpeg(quality=95)
  ▼
rscan/storage  →  save("<file_id>.jpg")
  ▼
JSON  {"pages": [{"name","id","width","height"} | {"name","error"}]}
```

**Upload policy (enforced, do not change casually):**

* No files / all empty names → `400 {"error":"No files uploaded"}`.
* A `.pdf` in an image batch → the **whole request** is rejected with
  `400 {"error":"PDF files are processed locally in the browser. Use the PDF scan control."}`.
* Unsupported image extensions → **skipped silently**.
* Undecodable bytes → **skipped silently**.
* Duplicate uploads (same name + size + content type) → collapsed.
* A single bad photo becomes a per-file `{"name","error"}` entry; it does not
  fail the batch.

Limits: request body ≤ **50 MB** locally (`MAX_CONTENT_LENGTH`), JPEG quality 95.
On Vercel the platform caps the body at ~4.5 MB and `/tmp` is ephemeral.

---

## 6. Legacy backend flow — Server PDF scan (job + SSE, API only)

The server-side PDF endpoints remain available for API compatibility. No
current browser tool calls them; Scan PDF, Auto Crop and Booklet run locally.
The legacy server flow is asynchronous so a large scan does not hold one HTTP
request open. It has two entry points:

* `POST /api/scan-pdf-start` → background job + progress over SSE (primary).
* `POST /api/scan-pdf` → synchronous variant, no progress (secondary).

### Lifecycle of the job flow

```
1  POST /api/scan-pdf-start        routes/pdf.py: validate → storage.save(input) →
                                    job_store.create() → start_pdf_scan_job()
2  background thread               services/pdf_scan_service.scan_pdf_streaming()
                                     · rendering   (pdf.renderer, PyMuPDF → BGR pages)
                                     · scanning    (scanner.pipeline, ThreadPool, monotonic counter)
                                     · assembling  (pdf.assembler, BGR pages → PDF)
                                   each step → on_event(events.*) → job.queue
3  GET  /api/scan-pdf-progress/<id> services/scan_progress_service.stream_job()
                                    queue → SSE frames (+ keepalive comments)
4  GET  /api/pdf/<name>             routes/pdf.py → storage.path → send_file
5  worker finally                   delete temp input, push `_eof`, log with job id
```

Failures inside the job **never** surface as HTTP errors on the start call — they
become an `error` event on the SSE stream (with a logged traceback).

### SSE event vocabulary

```
data: {"type":"loading"}
data: {"type":"detected","total":12}
data: {"type":"scanning","page":1,"total":12}
data: {"type":"page_done","page":1,"total":12}
data: {"type":"assembling"}
data: {"type":"done","pdf":"scanned_ab12cd34.pdf","elapsed":8.4}
data: {"type":"error","message":"…"}
```

* `page_done` fires as pages finish **in parallel**, so the counter is monotonic
  but not in page order.
* `done`, `error`, and the internal `_eof` sentinel end the stream.
* A `: keepalive` comment is sent after 30 idle seconds so proxies don't close.
* The job keeps running if the client disconnects; reconnect with the same
  `job_id` until the TTL expires.

### PDF settings (server)

Render DPI **200**, JPEG quality **78**, uniform **A4** pages, **no margin**,
optional page border, up to **8** scan worker threads per job.

---

## 7. Tool B — Scan PDF (`/scan-pdf`)

Nothing is uploaded; no server size/time limits apply. The whole pipeline runs in
the browser:

```
pdf-shared/pdf-engine.js     (pdf.js + pdf-lib ready)
  → pdf-shared/pdf-renderer.js   (chunk of pages → canvas at profile DPI)
  → pdf-shared/pdf-processing.js (canvas → worker pool → enhanced canvas)
  → pdf-shared/pdf-export.js     (generic scanned-page A4 assembly)
  → pdf-lib save()    → blob URL → download
```

Key properties:

* Pages are processed in **chunks** of `scanPoolPlan(...).workers` (pool size, with
  the reason surfaced in the UI), so N pages scan at once; the append/export step
  stays strictly ordered.
* **One in-flight request per worker** — a second request is only sent to an idle
  worker (`core/constants.js`, `planPageChunks`, `engine-loader.acquirePool`).
* A worker whose WASM engine faults (raw C++ exception: assertion or OOM) is
  **discarded** and the batch retried on a fresh, one-worker-smaller pool. The
  re-framed canvas is capped at `REF_CANVAS_MAX_PIXELS` on both sides of the
  parity contract so extreme-aspect pages (receipts) cannot exhaust the heap.

### Two on-device profiles (`PDF_PROFILES` in `core/constants.js`)

| Profile | Used by | DPI | Output | JPEG | Worker |
|---|---|---|---|---|---|
| `full` | `/scan-pdf` page | 200 (server parity) | uniform A4 + black frame | 0.80 | warm full engine (engine-loader) |
| `fallback` | legacy direct-call compatibility only | 2× cap | page-sized, no frame | 0.94 | light `scan-worker.js` |

Both profiles remain defined for compatibility, but current page routes use
only `full`.

### Separate local PDF tools

- **Auto Crop** (`/auto-crop`): `features/auto-crop/auto-crop-scan.js`
  uses the shared PDF engine/worker client and its own
  `auto-crop-export.js`. PDF pages retain original PDF objects; image inputs
  export as PNG.
- **Booklet 9-up** (`/booklet`): `features/booklet/` owns the duplex plan,
  blank-margin detector and sheet exporter. It embeds original source pages
  without routing through Scan PDF or its enhancement worker.

---

## 8. The scan pipeline (server) — `scan_photo_to_reference`

`rscan/scanner/pipeline.py:scan_photo_to_reference(image, output_scale=2.0, reframe=True, trim=True)`
runs these stages **in this order**:

1. **Template alignment (guarded).** If the bundled reference scan is present
   *and* SIFT matches strongly, warp to the reference canvas. Calibration path for
   the reference fixture; normal uploads skip it.
2. **Geometry** (priority order):
   * `find_document_contour` + `warp_to_rectangle` — a closed 4-point page quad;
   * `dewarp_by_rulings` — band-wise y-remap that flattens **curved** pages;
   * `rectify_from_rulings` — trapezoid→rectangle keystone from ruling lines;
   * `deskew` — plain rotation from text lines or colored rulings.
3. **Pre-enhancement trims** (raw photo — shadows still dark/separable):
   * `cut_dark_edge_bands` (left only), `trim_white_fill_bands`,
     `trim_smeared_top_band`, `auto_trim_margins`.
4. **Photometry** (`enhance_reference_look`):
   * `high_pass_flatten` (`img − box_blur(img) + 127` per channel);
   * saturation boost (1.25) around luminance (keeps colored ink);
   * white-point stretch (truncate > 127, stretch `[0,127]→[0,255]`);
   * black-point stretch (`(img−66)·255/(255−66)`, then again with 20);
   * `THRESH_TOZERO` to clear negatives.
5. **Reframe + cleanup** (enhanced image — paper white, artifacts obvious):
   * `reframe_like_reference` (reference margins);
   * `remove_binding_rings` (spiral binding inpaint, on the unrotated canvas);
   * `residual_deskew`; `auto_trim_margins(top=0.12)`;
   * second `reframe_like_reference` with halved margins;
   * `whiten_corner_smears`, `whiten_border_artifacts`;
   * light unsharp (or 2.0× Lanczos + unsharp at `output_scale=2.0`);
   * final size fit to the reference dimensions/aspect.

`preserve_borders=True` skips destructive cleanup (coils/notes/watermarks survive)
while still straightening, enhancing and framing.

### Parity-sensitive constants (`rscan/scanner/constants.py`)

| Constant | Value | Purpose |
|---|---|---|
| `DEFAULT_WHITE_POINT` | 127 | highlights → white |
| `DEFAULT_BLACK_POINT` | 66 | first ink stretch |
| `DEFAULT_BLACK_POINT2` | 20 | second ink stretch |
| `DEFAULT_SATURATE` | 1.25 | keep colored ink alive |
| `DEFAULT_KSIZE_DIVISOR` | 8 | flatten kernel = `min(h,w)//8` (odd, 21…101) |
| `REF_MARGIN_*` | 0.069 / 0.071 / 0.070 / 0.040 | reference framing |
| `REF_ASPECT_FALLBACK` | 893/1263 | canvas aspect without the reference asset |
| `DEFAULT_OUTPUT_SCALE` | 2.0 | image scan upscale (PDF scans pass 1.0) |

Changing any of these requires mirroring the value in the JS worker **and**
re-running `bun run parity`.

---

## 9. Python ↔ JavaScript parity

| Stage | Python | JavaScript |
|---|---|---|
| orchestration | `rscan/scanner/pipeline.py` | `processPage` in `scan-worker-v2.js` |
| geometry | `rscan/scanner/geometry.py` | `scan-geometry.js` |
| probe/masks | `rscan/scanner/preprocessing.py` | `probeGray` / `adaptiveInkMask` |
| photometry | `rscan/scanner/photometry.py` | `enhanceReferenceLook` |
| cleanup | `rscan/scanner/postprocessing.py` | trims/reframe/whiten functions |
| constants | `rscan/scanner/constants.py` | top of `scan-worker-v2.js` + `scan-geometry.js` |

Three Node harnesses in `tests/parity/` compare JS output against committed
fixtures produced by the Python pipeline:

| Harness | Covers | Gate |
|---|---|---|
| `parity_worker.js` | photometry (`processImage`) | MAD ≤ 3.0, sharpness ±10 % |
| `parity_geometry.js` | geometry + cleanup | dims exact, MAD ≤ 3.0 (≤ 1.0 non-rotating) |
| `parity_full.js` | full pipeline (`processPage`) | dims exact, MAD ≤ 3.0, tilt/sharpness |
| `parity_receipt.js` | extreme-aspect receipt | dims exact, pixel budget |

Fixtures in `tests/fixtures/` are the baseline. **Never regenerate them to make a
failing run pass** — that erases the regression signal.

---

## 10. Worker protocol

`public/static/js/workers/scan-worker-v2.js` is a **classic** worker (no ES modules);
shared code is pulled in with `importScripts` (OpenCV.js, then `scan-geometry.js`).

```jsonc
// 1. warm-up probe (engine-loader.js)
{ "ping": true }
// → { "ready": true, "engine": "v2-full" }

// 2. scan request (main → worker), RGBA, 4 bytes/px, transferred
{ "width": 1200, "height": 1700, "pixels": ArrayBuffer }
// → success
{ "width": 1180, "height": 1670, "pixels": ArrayBuffer,
  "stats": { "sharpness": 2081.6 } }
// → failure
{ "error": "processPage: expected 8160000 bytes, got 0" }
```

Rules that keep it correct and fast:

* `pixels` is **transferred**, not copied (sender's buffer is detached).
* Every `cv.Mat` is deleted in `try/finally` inside the worker (one leaked Mat per
  page crashes the tab on long PDFs).
* The worker replies with an explicit `error` instead of throwing. A bare-number
  error is a raw C++ exception pointer (assertion / `bad_alloc`) — the module is
  poisoned, so the client discards the worker and retries on a smaller pool.
* Warm workers are reused across pages/scans (`engine-loader.js`); only the
  fallback worker is terminated per scan.
* The Node parity harnesses `require()` the same file, so the worker must not use
  browser-only APIs at module scope.

### Engine lifecycle

```
engine-loader.ensure()
  ├─ new Worker(scan-worker-v2.js); post {ping:true}
  │    └─ ready → warm worker (never terminated)
  └─ on failure → new Worker(scan-worker.js); post a 4x4 dummy image
       └─ response → "fallback" source (lower quality)

engine-loader.ensurePool(size)   ← parallel local PDF scans only
  ├─ ensure() as above (worker #1)
  ├─ spawn + probe up to size-1 spares (lazily, serialised)
  └─ returns {source, workers[]} — chunk size = workers.length

shutdownEngine()  ← window "pagehide" on /scan-pdf (all workers)
```

---

## 11. Configuration — one source per side

### Server: `rscan/config/settings.py`

`get_settings()` is cached and returns an immutable `Settings`. Env vars (all
optional, production-safe defaults):

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | 5000 | HTTP port for `python app.py` |
| `RSCAN_DEBUG` | 0 | debug logging + Flask debug |
| `RSCAN_UPLOAD_DIR` | `<tmp>/rscan_uploads` | artifact directory |
| `RSCAN_JOB_TTL` | 600 | seconds an SSE job is kept in memory |

Filesystem paths resolve from the **repo root**, never the CWD (serverless may
start elsewhere).

### Browser: `public/static/js/core/constants.js`

Single source of truth for endpoints, asset paths, limits, profiles, and the scan
pool. Highlights:

* `ENDPOINTS` — all `/api/...` URLs (never hardcode a URL elsewhere).
* `ASSETS` — `/static/vendor/*` and worker paths (path contract).
* `LIMITS` — `maxLocalPdfBytes` (250 MB), `maxLocalPdfPages` (250),
  `pdfLoadTimeoutMs` (60 s).
* `PDF_PROFILES` — `full` and `fallback` (see §7).
* `SCAN_POOL` + `scanPoolPlan()` / `usableCores()` — how many workers a local scan
  uses **and why** (the reason is shown in the UI).

The two sides **mirror each other deliberately** (e.g. 200 DPI, A4, JPEG quality).
Change one side → change the other → update `docs/API.md`.

---

## 12. Storage & jobs

### Storage (`rscan/storage/`)

```
LocalTempStorage(root=settings.upload_dir)
  save(name, bytes)   atomic write (tmp file + os.replace)
  path(name)          raises ResultNotFoundError when missing
  write_path(name)    for writers that need a filename (PyMuPDF)
  delete(name)        best-effort
```

Artifact names: `in_<hex8>.pdf` (transient input), `scanned_<hex8>.pdf` (result),
`<hex12>.jpg` (scanned image). Names are sanitised so a crafted URL cannot escape
the root.

### Jobs & SSE (`rscan/jobs/`)

```
created ──► running ──► done | error ──► (TTL) deleted
   │            │
   │            └─ events: loading, detected, scanning, page_done, assembling
   └─ SSE consumers attach/detach freely; detaching does not cancel the job
```

* Jobs live in memory per process (`JobStore`, TTL 600 s, cleanup on start).
* A job's queue is written under a lock; the SSE generator reads the queue object
  once and blocks on it.
* Streams end on `done`/`error`; `_eof` is an internal close sentinel.

---

## 13. Browser page and API surface

| Endpoint | Method | Purpose |
|---|---|---|
| `/` | GET | HTML: image-only Scan Images tool |
| `/scan-pdf` | GET | HTML: on-device Scan PDF tool |
| `/auto-crop` | GET | HTML: on-device Auto Crop tool |
| `/booklet` | GET | HTML: independent Booklet 9-up tool |
| `/api/health` | GET | liveness probe → `{"status":"ok","service":"rscan"}` |
| `/api/scan` | POST | scan uploaded images |
| `/api/scan-pdf` | POST | scan a PDF synchronously → `{"pdf":"scanned_…"}` |
| `/api/scan-pdf-start` | POST | start a background PDF job → `{"job_id":"…"}` |
| `/api/scan-pdf-progress/<job_id>` | GET (SSE) | job progress stream |
| `/api/image/<id>` | GET | download a scanned image |
| `/api/pdf/<filename>` | GET | download a scanned PDF |

All error bodies are `{"error":"…"}` (the one exception is `/api/image/<id>`,
which returns the plain body `not found`). Status codes: 200 success, 400 invalid
upload, 404 unknown job/artifact, 413 body too large, 500 pipeline failure.

---

## 14. How to run

```bash
python -m venv .venv && .venv\Scripts\activate   # Linux: source .venv/bin/activate
pip install -r requirements.txt
bun install && bun run build                     # only needed after runtime.ts / pdfjs changes
python app.py                                    # → http://localhost:5000
```

* **Local:** `python app.py` (PORT env var, default 5000).
* **Vercel:** import the repo; `vercel.json` routes everything to `api/index.py`.
  Verify with `GET /api/health`.

---

## 15. How to test (the gates)

```bash
bun run check        # required vendored/worker artifacts exist
bun run parity       # Python↔JS regression harnesses (node)
bun run test:js      # frontend unit + asset-contract tests (bun)
bun run test:python  # Python unit + integration (unittest)
bun run test         # all of the above
```

Plus a byte-compile check used by CI:

```bash
python -m compileall -q app.py api rscan RScan/Python/scan scripts
```

CI (`.github/workflows/ci.yml`) runs on `ubuntu-latest` with Python 3.12 and the
same gates.

### The Windows case-collision fix (`rscan_bootstrap.py`)

The repo tracks **two case-colliding package directories**:

* `rscan/` — the real package (39 files: config, scanner, jobs, …).
* `RScan/` — legacy shims (5 files under `RScan/Python/scan/`).

On Linux/Vercel (case-sensitive) these are two directories and `import rscan`
works. On a **case-insensitive Windows** checkout they collapse into one on-disk
`RScan/`, so `import rscan` fails even though the files exist.

`rscan_bootstrap.py` exposes `ensure_rscan_importable()`, which aliases the
on-disk directory as `rscan` in `sys.modules`. It is:

* called by **`app.py`** (local server), and
* called by **`tests/__init__.py`** (test discovery, which never imports `app.py`),
* a **no-op** on Linux/Vercel, and **idempotent** (safe to call twice).

`api/index.py` (Vercel) is intentionally left untouched — it always runs on a
case-sensitive filesystem. `package.json`'s `test:python` calls `python -m
unittest …` directly (no `sh`), so it works on Windows too.

---

## 16. Deployment

```
Local:  python app.py  → Flask dev server (threaded=True, needed for SSE)
Vercel: vercel.json → api/index.py → create_app()  (one WSGI app, many instances)
```

Absolute template/static paths keep both working. Serverless caveats (ephemeral
`/tmp`, ~4.5 MB body cap, per-instance job namespace) are in `docs/DEPLOYMENT.md`;
the **on-device path is the answer to all three**.

---

## 17. Invariants — do not break

1. **Parity.** Any change to a number, operation order, rounding, kernel size, or
   channel convention in `rscan/scanner/*` must be mirrored in
   `public/static/js/workers/*` and pass `bun run parity`.
2. **Routes stay thin.** Validate → call a service → return a response.
3. **Scanner/PDF never import Flask or HTTP.**
4. **Config has one source:** `rscan/config/settings.py` (server) and
   `public/static/js/core/constants.js` (browser).
5. **Worker + vendor paths are a contract:** `/static/js/workers/*.js` and
   `/static/vendor/*` are referenced by `core/constants.js`, templates,
   `importScripts`, and `tests/parity/*`.
6. **Template ids are a contract:** `uploadZone`, `fileInput`, `stepLog`,
   `resultsGrid`, `pageLimitBackdrop`, … are looked up by frontend modules.
7. **Error bodies are always `{"error":"…"}`** and never contain tracebacks.
8. **One source of truth for limits:** server 50 MB request cap / 250 MB local PDF
   / 250 local pages.
9. **No hidden global mutable state** except the reference-measurement caches
   (`rscan/scanner/reference.py`) and the per-process job store.

Legacy/compatibility paths that must not be deleted casually: `RScan/Python/scan/*`
shims, `POST /api/scan-pdf` (sync), `scan-worker.js` (fallback),
`PDF_PROFILES.fallback`, `trim_coil_margin` (implemented, unused).

---

## 18. Troubleshooting (common failure modes)

| Symptom | Likely cause | Fix |
|---|---|---|
| Blank page / unstyled preview | template partial missing, or `style.css` path changed | check `templates/layouts/base.html`, `settings.py` |
| `Scan engine is still loading` forever | `/static/vendor/opencv.js` missing or worker path wrong | `bun run check`, inspect `core/constants.js` |
| `pdf.js worker … blocked` | `public/static/vendor/pdf.worker.js` missing/rebundled | `bun run build` (copied, never bundled) |
| `Job not found` on progress | job expired (TTL) or another serverless instance | see `docs/DEPLOYMENT.md` |
| Download 404 after a scan | serverless `/tmp` is ephemeral | re-scan; local runs keep artifacts |
| Parity MAD spike | a scanner constant/op order changed on one side only | diff `rscan/scanner` vs `public/static/js/workers` |
| `bun run check` fails | a worker/vendor file moved without updating the contract | restore the path or update constants + tests + templates |
| Image scan returns `pages: []` | unsupported extension or undecodable bytes | expected; the API skips bad inputs silently |
| `ModuleNotFoundError: No module named 'rscan'` on Windows | `rscan/` vs `RScan/` case collision | fixed by `rscan_bootstrap.py` (auto via `app.py` / `tests/__init__.py`) |