# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Improved Auto Crop

- Detect partially visible spiral bindings on either edge by their spacing
  and a gap before the writing. On bright scans with a raster scanner badge,
  exclude the detached badge and measure individual strokes to separate
  margin notes from scanner streaks and corner debris.

- Fit pages to ink on all four sides without adding padding. Follow thin
  strokes into neighboring cells and retain short lines on sparse pages.
- Detect connected spiral loops and printed notebook guides. Ignore an isolated
  CamScanner label only when a clear gap separates it from the scan.
- Measure paper brightness locally to retain faint writing under uneven light.
- Keep inset rows of print and diagrams that extend into the outer frame band.
- Copy retained RGBA rows directly when whitening is off, avoiding a full-page
  RGB conversion. PDF export continues to use the original page objects.

### Fixed — Booklet no longer changes page quality

- Booklet 9-up no longer crops or trims a page before placing it. Each page is
  embedded whole from its own CropBox, so the layout step only reorders pages
  into front/back sheets.
- The old margin trim zoomed the remaining content to fill the cell. A page
  with a 10% margin was enlarged about 11%, and every page got its own scale,
  so the same 200 DPI source image was drawn at a different resolution in each
  cell. Whole-page placement gives every cell one scale (600 DPI for a 200 DPI
  A4 page) and copies the source JPEG/DCT stream byte for byte.
- Removed `features/booklet/booklet-trim.js` (and its test): the detector is
  still used by Auto Crop, which owns cropping.

### Changed — Auto Crop pages are the crop, not an A4 sheet

- Each cropped page's PDF page box is now the detected content rectangle, so no
  A4 sheet and no blank margin are added after the crop. Printers and viewers
  no longer receive a page of white paper around every crop.
- PDF input pages are still embedded from their original page objects: the
  embedded page is drawn at 1:1 inside the crop box, so text, vectors and image
  streams keep their source detail.
- Image input pages use the `source` page mode, so the page equals the cropped
  image.
- Page labels, the download name (`*_cropped.pdf`) and the `/auto-crop` copy no
  longer claim A4 output.

### Fixed — Booklet 9-up result preview looked blurry

- Encode one preview per A4 sheet at its full 1240x1754 size. The shared
  960 px page-thumbnail bound left each of the 9 pages about 100 px wide, so a
  sheet read as a blur.
- Downscale each page into its 3x3 cell in halving steps with high smoothing.
  A single `drawImage()` from a 300 DPI render to a 413 px cell averaged thin
  pen strokes into the paper.
- Render the analysis/preview canvas at 150 DPI instead of 300. One 3x3 cell is
  413x585 px, so the preview lost nothing and each page took about a quarter of
  the time.
- Booklet result cards take the full row, so the 9 pages on a sheet stay
  readable on screen.

### Refactored — isolate the four scanner tools

- Scan Images now accepts image formats only; dropped PDFs are not routed into
  the PDF scan pipeline.
- Scan PDF no longer contains a Booklet 9-up toggle or imports the booklet
  implementation. Booklet now owns its route, entrypoint, layout, trim logic
  and exporter under `features/booklet/`.
- Move reusable browser PDF engine, renderer, worker client and generic PDF
  assembly helpers into `features/pdf-shared/`.
- Keep Auto Crop's source-PDF exporter with its feature, under
  `features/auto-crop/`, and keep booklet sheet export with Booklet.
- Add route-isolation and module-import regression checks.


### Fixed — improve 9-up readability without resampling source pages

- Detect blank page margins from a temporary pdf.js preview and clip only that
  empty area in PDF user-space coordinates before 3×3 placement.
- Keep the detector non-destructive, include separated page content, and add
  extra edge padding so handwriting and equations are protected.
- Continue embedding original source PDF page objects; source JPEG/DCT streams
  are not decoded, sharpened, resampled, or recompressed.
- Fall back to the full original page whenever crop detection is uncertain or
  the page is rotated, preventing risky automatic content removal.
- Add geometry tests and a regression test that verifies the original JPEG
  byte stream survives 9-up placement even when the visible page bounds trim.

### Fixed — source-preserving 9-up mode on `/scan-pdf`

- Restore the 9-up booklet selector on `/scan-pdf` and route it to the same
  original-PDF embedding pipeline used by `/booklet`.
- Booklet mode bypasses the 200-DPI OpenCV/JPEG scan path and embeds source
  PDF page objects directly into A4 front/back sheets.
- Respect the `/scan-pdf` page-limit picker; a partial final group leaves
  unused cells blank.
- Allow booklet mode to run without waiting for the OpenCV worker, and keep
  the normal scan path unchanged when the booklet selector is off.
- Stop selector clicks from opening the upload picker.

### Fixed — preserve original PDF detail in 9-up booklet

- Replace per-page 200-DPI PNG rasterization with direct pdf-lib `embedPage()`
  and `drawPage()` placement of the original source PDF page objects.
- Preserve source content streams, fonts, vector paths and existing embedded
  image XObjects without JPEG recompression or a flattened A4-sheet bitmap.
- Respect each source page CropBox and PDF /Rotate values (0/90/180/270).
- Keep pdf.js rendering strictly for the results preview; the preview canvas
  is never used as downloadable PDF artwork.
- Add regression coverage for vector/image resource preservation and rotation.

### Fixed — 9-up booklet duplex layout and output quality

- Restore the original `/scan-pdf` front/back cell coordinates and exact page
  order on the dedicated `/booklet` page.
- Render booklet pages with the 200-DPI full PDF profile instead of 150 DPI.
- Embed each source page separately as a lossless PNG in its A4 cell. The
  composite A4 canvas is now preview-only, so it cannot downsample the PDF.
- Keep one full-size source canvas alive at a time and release each after
  embedding to avoid the previous 18-page buffer memory peak.
- Document the required long-edge duplex print setting and test partial groups.

### Fixed — Auto Crop first-page clipping and source-quality preservation

- For PDF pages, retain meaningful disconnected content across the entire
  page, including sparse first-page headings, far-side columns, diagrams and footers.
  Camera-image mode keeps the neighbouring-sheet guard.
- Detect repeated notebook ruling only for crop geometry. Source pixels are
  read-only; isolated graph axes and overlapping table grids are protected.
- PDF input is cropped by embedding the original page objects as vector/Form
  XObjects. Embedded images, text and vector content are not JPEG-recompressed.
- Image input exports PNG at native dimensions; images above the 12 MP working
  limit are rejected instead of being silently downscaled.
- Paper whitening is opt-in for image inputs and disabled for PDF sources.
- If a source PDF page cannot be exported without rasterization, Auto Crop
  stops rather than silently generating a lower-quality replacement.

### Fixed — Auto Crop content detection and browser resource handling

- The crop detector now keeps meaningful disconnected regions as well as the
  dominant content block, preventing headings, diagrams, equations, columns
  and footers from being clipped by a largest-component-only bounding box.
  Tiny isolated specks, distant neighbouring-page content and repeated notebook
  spiral rings remain filtered as scan artifacts. The crop boundary is also
  clamped inside a detected binding run, including connected edge-shadow areas.
- Repeated notebook rules are detected from row coverage and regular spacing,
  then ignored only while measuring crop bounds. Single graph axes remain, and
  overlapping vertical separators protect table grids. The source pixels are
  never painted over, so handwriting and diagrams are not damaged by line removal.
- Input and cropped canvases are released across success and failure paths.
  PDF page/document handles and decoded ImageBitmap memory are cleaned up,
  and oversized multi-image batches are rejected before scanning.
- The Auto Crop file picker resets after each selection, so the same file can
  be selected again after cancellation or an error.
- CI smoke coverage now includes `/auto-crop` and `/booklet`. Dependabot is
  configured for Bun so it can update the repository's actual `bun.lock`.

### Added — 9-up booklet page (`/booklet`)

The front-9 / back-9 layout used to be a checkbox on `/scan-pdf`, so getting
the layout also re-scanned every page and darkened its ink. It is now its own
page and a pure layout step.

- **Layout only.** `features/pdf-scan/booklet-scan.js` renders each page with
  pdf.js and draws it straight into one cell of a white A4 sheet; no scan
  worker runs, so ink, contrast and colour stay as they are in the file.
- **Front/back pairing unchanged** (`IMPOSITION_FRONT` / `IMPOSITION_BACK` /
  `impositionBackIndex`), one sheet per 9 pages, blank cells for a partial
  last group.
- **Removed from `/scan-pdf`:** the `impositionToggle` checkbox and the
  imposition branch in `on-device-pdf-scan.js` / `appendImpositionSheet`.
- **Page**: `templates/booklet.html`, `public/static/js/booklet.js`,
  `GET /booklet`, nav/footer links, `bun run check` entry and page-shell tests.

### Fixed — Auto Crop on photographed pages

- **Frame detection no longer needs the border at pixel 0.** A PDF page image
  often keeps a few blank pixels outside its dark border. The old skip only
  looked at index 0, so it found no frame and every page kept its full frame
  and its dark margin — the crop did nothing. The skip now searches the whole
  outer band.
- **Cleaning no longer amplifies camera noise.** The crop path used the scan
  photometry (chroma boost + black-point stretch), which turned phone-camera
  noise into coloured speckles. It now whitens the paper with a large-window
  division flatten and fades bright paper to neutral, keeping ink colour.

### Added — Auto Crop to A4 page (`/auto-crop`)

A new on-device page that removes the blank paper around the content of a PDF
page (or an image) and places the content neatly on a uniform A4 sheet.

- **Content box detection** (`public/static/js/workers/crop-detect.js`, pure JS
  so it is unit-tested under bun): paper colour from the outer ring, content =
  darker than the paper or saturated colour, thin full-span frames skipped
  (also when the frame sits inside a blank margin), 0.5% padding, noise guard
  below 1% page area.
- **Worker crop mode** (`mode: "crop"` in `scan-worker-v2.js`): crops to the
  detected box and optionally whitens the paper with a division flatten
  (`flattenPaper`), which keeps ink colour and does not amplify noise. The
  photo and PDF-scan modes are untouched.
- **A4 with a margin** (`pageMode: "a4-margin"` in `pdf-export.js`): content
  aspect-fit inside a 5% margin and centred; `a4` output is unchanged.
- **Page + pipeline**: `templates/auto_crop.html`,
  `public/static/js/autocrop.js`, `features/auto-crop/auto-crop-scan.js`,
  `GET /auto-crop`, nav/footer links, and a page-shell integration test.

### Fixed — PDF scans moved the text around

Scanning a PDF produced good contrast but the text looked displaced: lines sat
at slightly different places inside a page, and the same document came out at a
different scale/offset from page to page. The cause was the phone-photo
geometry running on pages that are already flat:

* `find_document_contour` + `warp_to_rectangle` treated any near-page-sized
  quad *inside* the page (a table border, a pasted photo, a frame drawn by an
  earlier scan) as the page outline and perspective-warped the content to it —
  on 200-DPI renders of the test document this fired on whole pages and
  cropped/stretched them;
* the ink reframe (`reframe_like_reference`) then rescaled every page to its
  own content box, so five consecutive pages of one document came out
  2149–2318 px tall and each was embedded into A4 at a different scale.

- **New flat path for PDF pages (both sides of the pipeline).**
  `rscan/scanner/pipeline.py: scan_flat_page` and the worker's existing
  `processImage` run the photometry (high-pass flatten, white/black point,
  chroma) plus the scale-1.0 light unsharp and **keep the render's canvas
  pixel for pixel** — no corner detection, no dewarp, no deskew, no reframe.
  The quality gain is unchanged; the geometry is now identical on every page.
- **Wired everywhere a PDF is scanned.** Server sync + job
  (`pdf_scan_service._scan_pdf_page`), the CLI/`pdf_service` facade, and the
  on-device flow (`pdf-processing.enhanceCanvas(..., "flat")`) all take the
  flat path. The worker protocol gained an optional `mode: "flat"` field, so
  the photo pipeline (`processPage`) is untouched and `bun run parity` is
  unaffected.
- **Regression coverage.** `FlatPageTest` (dims preserved, a printed box is
  not treated as a page outline, ink does not move, paper still whitens) and
  the PDF-service units now assert the canvas is preserved instead of the old
  reframe-to-reference-aspect behaviour.

### Fixed — results grid showed only 12 pages after a PDF scan

On-device PDF scans previewed every page in the results grid only up to
`LIMITS.maxThumbnails` (12): a 40-page document rendered exactly 12 page
cards (the downloadable PDF always contained every page — only the previews
were capped, which made it look like pages were missing).

- **All pages are shown.** The count cap (`canKeepThumbnail` / `maxThumbnails`)
  is removed; `pageImages` now holds one entry per scanned page and
  `renderLocalPageGrid` renders them all (the home page's "N page(s) scanned
  locally" caption now reports the true count too).
- **Previews are downscaled instead of count-limited.** Each thumbnail is
  encoded from a canvas capped at `THUMBNAIL_MAX_SIDE` (960 px long side) at
  the profile's JPEG quality — a few tens of KB per page, so a 250-page
  document holds a few MB rather than the hundreds of MB that full-size data
  URLs would have needed (the reason the cap existed). Card metadata still
  reports the full page dimensions, and the encode is cheaper than before.
- The download is unchanged: the on-device PDF bytes always included every
  scanned page; the Download button on `/scan-pdf` and the home page's
  Download All hand over the complete new PDF.

### Fixed — on-device scan crash on extreme-aspect pages

Scanning a long, narrow PDF page (a 400×8000 receipt or plot) on `/scan-pdf`
failed with `Error: Scan worker failed: 372817952` — a raw C++ exception
pointer leaking out of OpenCV.js. Re-framing widens such content to the
reference aspect, turning 3.2 MP into a **54 MP canvas** whose downstream
stages exceeded the worker's 1 GB WASM heap (`bad_alloc`); Python survived
only because numpy uses system RAM.

- **Canvas pixel budget (both sides of the parity contract).**
  `REF_CANVAS_MAX_PIXELS` (16 MP) in `rscan/scanner/constants.py` mirrored by
  `scan-geometry.js`: over the budget the canvas *and* its pasted content are
  scaled down uniformly, so margins, aspect and the final A4-embedded output
  are unchanged — only redundant white pixels go away. The receipt now
  produces a 15,997,791 px canvas and identical dims on both sides
  (reframe 3363×4757, full 3128×4424).
- **Render pixel budget (frontend).** `PDF_PROFILES.full.maxPagePixels`
  (12 MP) joins the existing width caps, so a page that is tall in absolute
  pixels can no longer render past what the worker's heap can hold.
- **Engine-fault recovery.** An `error` that is a bare number is an uncaught
  C++ exception that leaves the worker's WASM module poisoned; the scan now
  tags it (`engineFault`), discards the pool, re-warms one worker smaller and
  re-runs the batch — degrading to a single worker before failing with an
  actionable message instead of a cryptic pointer.
- **Regression coverage.** New `tests/parity/parity_receipt.js` (dims anchor
  `tests/fixtures/receipt_dims.json`, generator
  `scripts/gen_receipt_fixture.py`, input mirrored from
  `tests/unit/test_scanner.py:make_receipt`) plus `ReframeBudgetTest` in the
  Python units — the previously crashing input is exercised on both sides
  without committing multi-MB pixel dumps.

### Changed — parallel PDF page scanning

Selecting a PDF no longer scans strictly one page at a time:

- **Worker pool (on-device).** `/scan-pdf` scans
  `min(pages, cap, usableCores(hardwareConcurrency))` pages concurrently —
  `cap` 6 on desktop and 3 on small screens; below 8 cores every core scans
  (`usableCores` reserves one core only when there is a spare to give) — using
  lazily-warmed spare OpenCV.js workers (`engine-loader.acquirePool`). A
  single-page PDF, a single CPU core and the home page's `fallback` profile
  keep the previous single-worker behaviour, and a spare worker that fails to
  warm up simply shrinks the pool.
- **The pool reason is shown in the UI.** `scanPoolPlan` returns the chosen
  size *and* the constraint that bounded it (`only N pages`, `N cores`,
  `memory cap`, `small screen`, `single CPU core`, …); the scan panel logs
  e.g. `Engine worker ready (v2-full) — 6 pages at once (memory cap)` and
  `Page N of X scanned` per page, so a smaller-than-expected pool is never a
  mystery.
- **Chunked pipeline with overlap.** Each chunk is rendered together (pdf.js
  works off the main thread), scanned with one worker per page, then appended
  strictly in document order with each canvas released as soon as it is
  embedded — while the *next* chunk's render+scan already runs on the pool
  (the previous chunk's scan completes before the next is sent, so one
  in-flight message per worker still holds). The PDF's page order and layout
  are unchanged, and memory stays bounded to two chunks of canvases.
- **Non-blocking JPEG encode.** `canvas.toBlob` + `arrayBuffer()` replaces the
  synchronous `toDataURL` + base64-decode loop (same encoder, same quality),
  and the results-grid thumbnail is encoded from a downscaled canvas (see
  *Fixed — results grid showed only 12 pages* in this release).
- **Server sync endpoint parallelised.** `POST /api/scan-pdf` now shares
  `scan_pages_parallel` with the background job. The worker bound is
  affinity-aware (`sched_getaffinity`, falling back to `os.cpu_count()`), so a
  container restricted to fewer CPUs no longer builds a pool it cannot run.

Per-page work is untouched: no scanner constant, operation order or worker
message changed, and `bun run parity` passes at the original gates.

### Changed — architecture refactor (behaviour-preserving)

The product behaves the same; the code is organised into layers with explicit
boundaries. Scan output was verified byte-identical to the previous pipeline on
the committed parity fixtures.

- **Python package structure.** Server code now lives in the `rscan` package:
  `config/`, `web/` (factory, context, routes), `services/`, `jobs/`,
  `storage/`, `scanner/`, `pdf/`. `app.py` is a thin local entrypoint and
  `api/index.py` a thin Vercel entrypoint.
- **`sys.path` hacks removed** from application code. `api/index.py` keeps a
  single documented bootstrap for Vercel; the legacy modules under
  `RScan/Python/scan/` keep a compat helper so old commands still run.
- **Scanner split by responsibility**: `constants.py`, `preprocessing.py`,
  `geometry.py`, `photometry.py`, `postprocessing.py`, `reference.py`,
  `image_io.py`, and an orchestration-only `pipeline.py` (previously one
  1314-line `auto_scan.py`).
- **PDF layer extracted**: `rscan/pdf/{renderer,assembler,pdf_service}.py` and
  `rscan/services/pdf_scan_service.py` (sync + streaming) instead of one
  `scan_pdf.py`.
- **Jobs and SSE extracted**: `rscan/jobs/{job_store,job_worker,events}.py` plus
  `rscan/services/scan_progress_service.py`; the SSE route now only translates
  job events into frames.
- **Storage abstraction**: `rscan/storage/` (`Storage` protocol +
  `LocalTempStorage`) with artifact-name sanitisation.
- **Configuration centralised** in `rscan/config/settings.py` (limits, DPI,
  JPEG quality, page size, job TTL, keepalive, allowed extensions).
- **Typed error hierarchy** (`rscan/errors.py`) with HTTP status mapping; API
  errors are always `{"error": "…"}` and never leak tracebacks.
- **Frontend modularised** without a framework: `static/js/{core,api,ui,features}`
  with one constants module (limits, endpoints, asset paths, PDF profiles).
  `app.js` and `scanpdf.js` are now composition-root entrypoints; the duplicated
  UI/progress/modal/results code they shared is consolidated in `ui/`.
- **Worker layer consolidated** under `static/js/workers/`
  (`scan-worker.js`, `scan-worker-v2.js`, `scan-geometry.js`, new
  `engine-loader.js` replacing `opencv-loader.js`).
- **Templates** now use a layout (`templates/layouts/base.html`) plus shared
  partials (processing panel, results panel, page-limit modal, footer) instead
  of three copies of the same markup.
- **Tests reorganised**: `tests/unit/` (settings, storage, jobs, scanner, PDF),
  `tests/integration/` (every API flow through the Flask test client),
  `tests/js/` (helpers + asset/import contracts), `tests/parity/` (unchanged
  harnesses, new paths).
- **Docs added**: `AGENTS.md` (AI-facing map + CHANGE MAP), `docs/ARCHITECTURE.md`,
  `docs/API.md`, `docs/SCAN_PIPELINE.md`, `docs/PDF_PIPELINE.md`,
  `docs/FRONTEND_ARCHITECTURE.md`, `docs/TESTING.md`, `docs/DEPLOYMENT.md`,
  `docs/AI_CONTEXT.md`, and three ADRs in `docs/decisions/`.
- **Tooling**: `bun run test` runs the whole suite; `scripts/check.ts` asserts
  the new asset contract; CI now has separate frontend, parity and backend jobs;
  `.github/CODEOWNERS` marks the parity-sensitive paths.

### Fixed

- `docs/` is committed again (it was previously git-ignored, which hid project
  documentation from the repository).
- `.gitignore` no longer hides real files: the scratch-file patterns are now
  anchored to the repository root, so `scripts/quality_gate.py` and
  `RScan/Python/scan/scan.py` are tracked.
- Artifact serving goes through the storage layer, so crafted names cannot
  escape the storage root.

### Notes

- No API shape, status code, limit, or scan-output change is intended. See
  `docs/API.md` for the documented contract (including the behaviour that a
  `.pdf`-named file which is not a real PDF returns a 500 processing error).

## [0.2.0] — 2026-09-23

### Added

- On-device full-quality scan page `/scan-pdf` (pdf.js → OpenCV.js worker → pdf-lib) with server-parity output (MAD ≤ 0.05).
- Page-limit picker (10–50 / All) on both scan pages; local caps 250 MB / 250 pages.
- `/api/health` liveness probe; one-click Vercel deploy (`vercel.json`).
- `bun run parity` harness (worker, geometry, full) and `bun run check` vendor gate.

### Changed

- Uniform A4 output pages with thin black frame; smaller PDFs via quality/scale defaults.
- README rewrite; upstream `pdf.worker.js` (never rebundled).
- `vercel.json`: dropped `functions` block (conflicts with `builds`); Hobby defaults apply.

### Fixed

- EXIF orientation on phone photos (`Pillow` `exif_transpose` with `imdecode` fallback).
- `vercel.json` build/route conflict.

## [0.1.0] — 2026-09-14

### Added

- Initial web product: Flask routes, image scan API, server PDF scan with SSE progress, web UI.
- Tier-1 scan pipeline integration (`auto_scan.py`) and reference-quality gate.

[Unreleased]: https://github.com/minhazexo/cam-clone/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/minhazexo/cam-clone/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/minhazexo/cam-clone/releases/tag/v0.1.0
