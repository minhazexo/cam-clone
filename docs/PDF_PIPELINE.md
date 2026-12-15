# PDF pipelines

The browser UI exposes three separate PDF tools. Legacy server PDF endpoints
remain available for API compatibility, but no current browser page calls them.

| Tool / API | Entry point | Where it runs | Progress |
|---|---|---|---|
| Scan PDF | `/scan-pdf` | browser | per page in the panel |
| Auto Crop | `/auto-crop` | browser | per page in the panel |
| Booklet 9-up | `/booklet` | browser | per page in the panel |
| Legacy synchronous scan | `POST /api/scan-pdf` | server | none (single response) |
| Legacy server scan job | `POST /api/scan-pdf-start` + SSE | server | per page over SSE |

Both legacy server endpoints call the same code
(`rscan/services/pdf_scan_service.py`), so their backend behaviour cannot drift.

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

## Auto-crop (`/auto-crop`)

Auto Crop separates measurement from export so the detected content can be
written without re-encoding an input PDF. The output page is the crop itself:
its page box equals the detected content rectangle, so no A4 sheet and no blank
margin are added after the crop.

```
PDF input
  → pdf.js renders at 300 DPI (12 MP working cap) for crop measurement only
  → pure-JS crop detector finds the content rectangle and returns cropBox
  → PDF mode retains credible disconnected regions across the whole page so
    sparse headings, far-side columns and footers are not clipped
  → pdf.js viewport converts the rectangle back to PDF user-space coordinates
  → pdf-lib embeds the original source page as a Form XObject, clipped to that box
  → page box = the crop box, content drawn 1:1; original text, vector paths and
    image XObjects stay intact

Image input
  → decode at native pixel dimensions (reject >12 MP instead of silently downscaling)
  → worker detects crop; optional paper whitening is off by default
  → lossless PNG in a page the size of the cropped image (no JPEG re-compression)
```

PDF export is deliberately fail-safe: if a source page cannot be embedded
without rasterizing it (for example, unsupported rotation or malformed source
PDF), Auto Crop stops with a page-specific error. It does not silently create a
lower-quality raster replacement. The preview thumbnail is JPEG-compressed
for the UI only; this does not affect the downloadable PDF.

`crop-detect.js` measures, but never edits, the input pixel buffer:

* paper tone is estimated from page-wide 75th-percentile luminance;
* content includes dark ink and saturated colour, preserving coloured stamps;
* repeated near-full-width rows count as notebook ruling only when at least
  six rows span 25% of the page and their gaps fit a repeated-spacing model;
* a lone graph axis is retained; overlapping vertical separators protect
  table grids from ruling suppression;
* PDF pages retain credible disconnected regions anywhere on that page, which
  avoids clipping sparse headings, far-side columns, diagrams and footers;
* camera-image mode keeps a horizontal proximity guard so an open-book photo
  does not merge a neighbouring sheet into the current page;
* repeated edge-aligned components can be classified as spiral binding;
* the final crop is refined to pixel edges and padded slightly to protect
  glyphs and equation strokes.

Raster detection resolution affects only the crop rectangle and UI preview.
For PDF input, the final page is embedded from the original PDF objects rather
than rebuilt from the rendered canvas. For image input, PNG output is lossless
relative to the decoded source pixels.
## 9-up booklet (`/booklet`)

Booklet 9-up is an independent tool with its own page entrypoint
(`public/static/js/booklet.js`) and feature modules under
`public/static/js/features/booklet/`. It is not a mode or branch inside
`/scan-pdf`. The Booklet entrypoint calls `runBookletImpose()` directly and
does not start the Scan PDF enhancement worker.

Each group of 18 source pages produces two portrait A4 sheets. The front order
is `1,3,5 / 7,9,11 / 13,15,17`; the reverse is
`6,4,2 / 12,10,8 / 18,16,14`. Partial final groups keep missing cells blank.

```
Original PDF loaded by pdf-lib
  → read each source page's CropBox and /Rotate value
  → embedPage() copies the original page content stream and resources
  → drawPage() applies the 3×3 cell placement transform
  → a separate pdf.js canvas is rendered for the UI preview only
```

### Source-detail preservation

The downloadable PDF does **not** use the preview canvas. Each source page is
embedded as a PDF Form XObject using pdf-lib `PDFDocument.embedPage()` and
placed with `PDFPage.drawPage()`. Existing embedded image streams are reused;
they are not rendered again, JPEG-recompressed, or replaced with a 200-DPI
snapshot. Text, fonts and vector paths remain PDF content when the source PDF
contains them. PDF /Rotate values 0/90/180/270 are applied as vector transforms.

Some PDFs are scans rather than vector documents. In those files, each page is
already a JPEG/other bitmap inside the source PDF. Booklet mode preserves that
original image object and its pixels; it cannot recreate detail that the scan
never captured. Nine pages on one A4 side also makes every page physically
one-third size in both directions. At a given viewer zoom, each mini-page
therefore appears one-third as large as a full A4 page; compare at roughly
three times the zoom to view it at the same physical size.

The composite A4 canvas is preview-only and released after each sheet. The
downloaded PDF contains original page Form XObjects, not the preview bitmap.
It is 1240×1754 (150 DPI per page), so one 3×3 cell is 413×585 px — the size the
results grid shows — and each page is scaled into its cell in halving steps.
One preview is encoded per sheet at that size, and each sheet card takes the
full row: nine pages share one card, so a page-thumbnail bound would make every
page about 100 px wide and the sheet would read as a blur.

### Pages are placed whole

The booklet is a layout tool: it only moves pages into the front/back order and
into their 3×3 cells. Each source page is embedded from its own CropBox, with
no crop, no blank-margin trim and no second resample.

Clipping a page would also zoom its remaining content to fill the cell. A page
whose content covered 90% of the sheet would then be enlarged about 11%, and
each page would land at a different scale. Placing the whole page gives one
scale for every cell: with a 200 DPI A4 source image (1653 px over 8.27 in) the
cell is 2.75 in, so the page lands at 600 DPI, and the source JPEG/DCT stream is
copied byte for byte.


## Failure modes

| Symptom | Cause | Handling |
|---|---|---|
| `500 {"error": …}` on `/api/scan-pdf` | not a real PDF, corrupt page | sanitised processor message; traceback logged |
| `error` event mid-stream | one page failed to scan | job stops, temp input removed, stream closes |
| `403`-style body caps | Vercel ~4.5 MB limit | use the on-device path |
| `Job not found` | TTL expiry or another instance | re-start the job |
| `PDF load timed out after 60s` | pdf.js worker blocked | check `/static/vendor/pdf.worker.js` |
| `Scan engine is still warming up` | OpenCV.js still parsing | wait for the status line to say "ready" |
