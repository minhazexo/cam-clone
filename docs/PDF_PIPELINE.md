# PDF pipelines

There are three PDF-related flows. They share one idea — *render pages, scan
each page, assemble uniform pages* — implemented twice (Python and browser)
with matching defaults.

| Flow | Entry point | Where it runs | Progress |
|---|---|---|---|
| Server scan (sync) | `POST /api/scan-pdf` | server | none (single response) |
| Server scan (job) | `POST /api/scan-pdf-start` + SSE | server | per page over SSE |
| On-device scan | `/scan-pdf` page | browser | per page in the panel |
| On-device auto-crop | `/auto-crop` page | browser | per page in the panel |
| On-device booklet | `/booklet` page | browser | per page in the panel |

Both server flows call the same code
(`rscan/services/pdf_scan_service.py`), so behaviour cannot drift between them.

## Server pipeline

```
PDF bytes (upload)
  → storage.save("in_<hex8>.pdf")
  → rscan.pdf.renderer.iter_pdf_pages_as_bgr(dpi=200)      PyMuPDF get_pixmap
       · CMYK → RGB (255 − v), grayscale → BGR
  → rscan.scanner.pipeline.scan_flat_page(page)
       · photometry + unsharp only; the render is already rectified
       · parallel across CPU cores, bounded by settings.pdf_max_workers (≤ 8)
  → rscan.pdf.assembler.save_bgr_pages_as_pdf(...)
       · per page: optional black frame → JPEG q78 → embed
       · page size A4, orientation matched to the image, margin 0 (full-bleed)
       · PyMuPDF save(garbage=4, deflate=True)
  → storage.write_path("scanned_<hex8>.pdf")
  → client downloads via GET /api/pdf/<name>
```

Why these defaults:

* **200 DPI** keeps note-page text crisp while staying far below 300 DPI in
  pixels and bytes per page.
* **The flat path (`scan_flat_page`), not the photo pipeline.** A rendered PDF
  page is already rectified and complete, so every geometry stage is wrong on
  it: `find_document_contour` warps to whatever near-page quad the page
  contains (a table border, a pasted photo, the frame of a page that was
  itself scanned) and `reframe_like_reference` rescales each page to its own
  ink box. The result was visible text shift inside a page and a different
  scale/offset per page. The flat path keeps the quality gain (high-pass
  flatten, white/black point, chroma, scale-1.0 unsharp) and returns the
  canvas at the render's own dimensions — no `output_scale`, no reframe, one
  geometry for the whole document.
* **A4 + margin 0 + orientation match** gives uniform pages with no white
  bands on two sides. Reference outputs keep a thin black frame
  (`draw_page_border`, ~0.3 % of the short side).
* **Parallel page scanning** is safe because `scan_flat_page` is pure: no
  shared state, no globals beyond the read-only reference cache.

Job-specific behaviour (`rscan/jobs/job_worker.py`):

```
push loading → render all pages → push detected(total)
             → parallel scan, push scanning/page_done (monotonic counter)
             → push assembling → write PDF
             → push done(pdf, elapsed)
finally: delete input, push _eof
```

Failures push `error(message)` and still push `_eof`, so the SSE stream always
closes. Every log line in the worker carries the `job_id`.

## On-device pipeline

```
File (PDF)
  → pdf-engine.js      wait for window.pdfjsLib / window.PDFLib (runtime.js)
  → pdf-renderer.js    page.getViewport({scale}) → canvas   (whole chunk, concurrent)
         scale = min(200/72, capWidth/pageWidth, sqrt(maxPagePixels/(w·h)))
                                 caps: 2500 px wide (desktop) / 1800 (phone),
                                 12 MP total — a long receipt/plot must not
                                 render more pixels than the WASM heap holds
  → pdf-processing.js  canvas → worker protocol (mode "flat") → enhanced canvas
                       (one worker/page, photometry only: no geometry)
  → pdf-export.js      optional frame → JPEG → pdf-lib embedJpg      (document order)
         pageMode "a4"     → uniform A4 page, aspect-fit, centred
         pageMode "source" → the PDF's own page size (legacy fallback profile)
  → pdf-lib save()     → Blob → object URL (state.js owns revocation)
```

### Parallel scanning (worker pool)

Pages are processed in **chunks of N**, where N is the worker-pool size
(`core/constants.js: scanPoolPlan`, chunks built by
`pdf-processing.js: planPageChunks`):

1. render every page of the chunk concurrently (pdf.js rasterises off the
   main thread);
2. scan the chunk with **one OpenCV.js worker per page** — this is the
   expensive stage, ~90 % of the per-page cost, so N workers means N pages
   advancing at a time;
3. encode and append those pages strictly in document order, releasing each
   canvas as soon as it is embedded (so only one chunk of full-size canvases
   is ever alive) — and while that append runs, the *next* chunk is already
   rendering and scanning on the pool (the previous chunk's scan has fully
   resolved before the next one is sent, so one in-flight message per worker
   still holds).

`N = min(pages, cap, usableCores(hardwareConcurrency))`, where `cap` is 6 on
desktop and 3 on small screens, and `usableCores` keeps one core back for
rendering/encode/UI only at ≥ 8 cores (a 4-core phone scans on all 4). N is
always 1 for a single page (reason `only one page`), a single CPU core
(reason `single CPU core`) and the `fallback` profile. The chosen N and the
reason that bounded it are shown in the scan panel (e.g. `6 pages at once
(memory cap)`), so "why only N pages at once" is answered on screen. Extra
workers are warmed lazily (`engine-loader.js: acquirePool`) and kept alive for
the next scan, so the ~10 MB WASM compile is paid once per worker per page
load. If a spare worker cannot warm up, the scan simply runs with a smaller
pool.

**Canvas pixel budget.** Re-framing widens content whose aspect ratio differs
far from the reference (a 400×8000 receipt becomes a 54 MP white canvas at
native content resolution). Above `REF_CANVAS_MAX_PIXELS` (16 MP,
`rscan/scanner/constants.py` mirrored in `scan-geometry.js`) the canvas *and*
its pasted content scale down uniformly — margins, aspect and the final
A4-embedded output are unchanged, only redundant white pixels are dropped —
so the worker's 1 GB WASM heap always fits. Without the budget this input
raised a `bad_alloc` that surfaced as `Scan worker failed: <raw pointer>`.

**Engine-fault recovery.** If a worker still replies with an engine fault
(a raw C++ exception pointer: OpenCV assertion or out-of-memory), its WASM
module is poisoned; the scan discards the whole pool, warms a fresh pool one
worker smaller and re-runs that batch, degrading down to a single worker
before failing with an actionable message (`on-device-pdf-scan.js`).

Profiles (`public/static/js/core/constants.js: PDF_PROFILES`) keep the two local paths
honest:

| | `full` (`/scan-pdf`) | `fallback` (home page last resort) |
|---|---|---|
| Render | 200 DPI, width-capped | 2× capped at 1500 px wide |
| Worker | warm engine **pool** (v2, else v1) | v1 light worker (single) |
| Output pages | uniform A4 + frame | the PDF's own page size |
| JPEG quality | 0.80 | 0.94 |

Nothing is uploaded in either case; the only limits are the local caps
(250 MB / 250 pages).

## Assembly parity with the server

The browser writes PDFs with pdf-lib, the server with PyMuPDF, so the *bytes*
differ, but the *layout* matches:

* same page size (A4 portrait/landscape by image orientation),
* same aspect-fit and centring maths,
* same frame ratio (0.3 % of the short side, inset one stroke),
* same JPEG quality default on the `/scan-pdf` path.

If you change one side, change the other and re-check a rendered page.

## Auto-crop to A4 (`/auto-crop`)

A different job from scanning: the input is already legible (a PDF or an
image), but each page carries blank paper around its real content. The page
cuts that paper and re-lays the content on A4.

```
PDF / image
  → pdf.js render (AUTO_CROP.profile: 200 DPI + the full profile's caps)
     or image decode into the same pixel budget
  → scan worker `mode: "crop"`
       · crop-detect.js estimates repeated notebook rules from dense row
         coverage and regular spacing; a lone graph axis is retained
       · overlapping vertical separators protect table grids from line masking
       · the detector ignores confirmed rule rows only in its geometry pass;
         it never edits the original pixels or erases handwritten strokes
       · optional flattenPaper (`clean: true`) runs on the cropped source pixels:
         divide by a large-window blur to whiten paper and fade bright paper
         to neutral without boosting camera noise
  → pdf-export.js `pageMode: "a4-margin"`: A4, aspect-fit inside a 5% margin,
     centred, no frame
```

`crop-detect.js` (`public/static/js/workers/`) is the whole geometry of this
flow:

* the paper tone is estimated from the page-wide 75th-percentile luminance,
  so ordinary grey scans are not assumed to be pure white;
* content is anything clearly darker than that estimate **or** visibly
  saturated in colour (photos and coloured stamps survive);
* pixels inside the outer 1.2% edge band are excluded from the content mass,
  preventing a thin frame at the page boundary from dominating the crop;
* repeated near-full-width rows are considered notebook rules only when at least
  six rows span 25% of the page and their gaps fit a regular base-spacing model;
  missing rows are allowed as integer multiples of that spacing;
* two long vertical separators whose strokes overlap protect a table grid, and
  a single graph axis is never enough to suppress the horizontal rows;
* the detector anchors on the largest connected ink component, then includes
  disconnected components whose ink mass is at least 0.5% of the dominant
  component. This preserves separate headings, diagrams, columns and footers
  while ignoring tiny isolated dust/compression specks and distant side-by-side pages;
* repeated small components aligned down either outside edge are classified as
  spiral binding; their inner edge clamps the crop so rings and connected edge
  shadows do not survive as page content;
  secondary regions must overlap or sit within 8% of the page width from the
  dominant region's horizontal bounds;
* the dominant component is percentile-trimmed to reject small outliers,
  secondary components retain their full bounds, and the combined rectangle
  is padded by 0.5%. Cropping is abandoned when the detected box is under 1%
  or over 97% of the page area.

`a4-margin` is `a4` plus a margin: the same orientation match and centring,
but the fit is computed against the page minus `A4_CONTENT_MARGIN_RATIO`
(5% of the short side). `a4` keeps margin 0, so existing output is unchanged.

Both the PDF and the image-batch entry points share one pipeline
(`features/auto-crop/auto-crop-scan.js`), including the pool scheduling and
the engine-fault retry used by the on-device scan. The page requires the full
(v2) worker: the light fallback worker has no crop mode.

## 9-up booklet (`/booklet`)

A layout-only tool, deliberately separate from the scan flow: it places pages
9 per A4 side (front and back) and never runs the scan worker, so the pages
keep their own ink, contrast and colour. Re-scanning to get the layout was the
old behaviour, and it darkened every page as a side effect.

```
pdf.js render (one page at a time, ~150 DPI)
  → drawn into cell 0..8 of a white A4 sheet canvas (aspect-fit, centred)
  → FRONT sheet = IMPOSITION_FRONT cells, BACK sheet = IMPOSITION_BACK cells
  → one JPEG per sheet → pdf-lib A4 portrait page, no frame
```

A group is 18 source pages (`IMPOSITION_GROUP`). FRONT holds the odd pages
1, 3, 5 … and BACK holds 6, 4, 2, … so that flipping the sheet horizontally
puts an odd page and its next even page on the two sides
(`impositionBackIndex`, tested in `tests/js/imposition.test.js`). A partial
last group leaves the missing cells blank.

Only one rendered page is alive at a time: each page is drawn into the sheet
and freed before the next render, so memory stays flat for long documents.
The page needs no WASM engine, so it opens and runs immediately.

## Failure modes

| Symptom | Cause | Handling |
|---|---|---|
| `500 {"error": …}` on `/api/scan-pdf` | not a real PDF, corrupt page | sanitised processor message; traceback logged |
| `error` event mid-stream | one page failed to scan | job stops, temp input removed, stream closes |
| `403`-style body caps | Vercel ~4.5 MB limit | use the on-device path |
| `Job not found` | TTL expiry or another instance | re-start the job |
| `PDF load timed out after 60s` | pdf.js worker blocked | check `/static/vendor/pdf.worker.js` |
| `Scan engine is still warming up` | OpenCV.js still parsing | wait for the status line to say "ready" |
