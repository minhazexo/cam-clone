# Frontend architecture

RScan uses native browser ES modules. Each public tool has its own route,
entrypoint and feature pipeline. Shared UI and low-level PDF infrastructure
are reused, but one tool never dispatches work into another tool's workflow.

## Tool boundaries

| Route | Tool | Entrypoint | Feature ownership |
|---|---|---|---|
| `/` | Scan Images | `public/static/js/app.js` | `features/image-scan/` |
| `/scan-pdf` | Scan PDF | `public/static/js/scanpdf.js` | `features/pdf-scan/` |
| `/auto-crop` | Auto Crop | `public/static/js/autocrop.js` | `features/auto-crop/` |
| `/booklet` | Booklet 9-up | `public/static/js/booklet.js` | `features/booklet/` |

- **Scan Images** accepts JPG, JPEG, PNG, BMP, TIFF and WebP only. It calls
  `POST /api/scan`. PDFs dropped on this page are rejected, never forwarded
  to the PDF scan route.
- **Scan PDF** accepts one PDF and runs the complete PDF scan locally through
  pdf.js, the OpenCV worker and pdf-lib. The source file is not uploaded.
- **Auto Crop** accepts one PDF or a batch of images. It detects the content
  bounds and creates A4 output; PDF source objects are preserved and images
  are embedded as lossless PNG.
- **Booklet 9-up** accepts one PDF and creates duplex front/back A4 sheets.
  It embeds original PDF page objects without rescanning, sharpening or
  rasterising the pages.

The Scan PDF page has no Booklet toggle. Booklet is an independent tool with
its own page, entrypoint, layout, trim logic and exporter.

## Module layout

```
public/static/js/
  app.js                       Scan Images composition root
  scanpdf.js                   Scan PDF composition root
  autocrop.js                  Auto Crop composition root
  booklet.js                   Booklet composition root
  core/                        shared constants, DOM, errors, session state
  api/                          image-scan HTTP client
  ui/                           shared upload, progress, results and modal UI
  features/
    image-scan/                 image upload + server scan flow
    pdf-scan/                   Scan PDF orchestration
    auto-crop/                  Auto Crop pipeline + source-PDF exporter
    booklet/                    Booklet order, trim and booklet exporter
    pdf-shared/                 generic PDF engine, renderer, worker client,
                                and generic PDF assembly helpers
  workers/                      OpenCV.js workers and geometry/detection code
```

`features/pdf-shared/` is infrastructure only. It does not know about a
particular tool's page, layout or crop policy. Booklet-specific ordering and
imposition are kept in `features/booklet/`; Auto Crop's source-page crop
export is kept in `features/auto-crop/`.

## Browser lifecycle

1. Jinja renders the common shell and the controls for the current route.
2. `runtime.js` exposes pdf.js and pdf-lib before the route entrypoint runs.
3. The route entrypoint binds only that tool's controls and warms only the
   engine it needs.
4. The selected files are validated by that tool; extension detection never
   forwards files to a different route's pipeline.
5. Shared UI components render results. PDF tools own their PDF download
   handler and revoke object URLs when the user starts over.

## Dependency rules

```
page entrypoint
  ├── core / ui
  └── exactly one tool feature
        ├── api (Scan Images only)
        ├── pdf-shared (local PDF tools only)
        └── workers (through pdf-shared processing client)
```

- `core/` and `api/` never import `ui/` or `features/`.
- `ui/` never imports a tool feature.
- Each entrypoint imports only the feature for that route.
- Tool features may import `pdf-shared/`, but must not import another tool's
  feature directory.
- `pdf-shared/` stays generic; it must not import Booklet or Auto Crop modules.
- Scanner-worker math and Python/JavaScript parity requirements are unchanged.
  See `SCAN_PIPELINE.md` and `AGENTS.md`.

## DOM contract

Common shell ids are defined in `templates/partials/` and
`templates/layouts/base.html`. Each page owns its own controls:

| Tool | Page-specific ids |
|---|---|
| Scan Images | `btnImages` |
| Scan PDF | `engineStatus`, `btnPdf` |
| Auto Crop | `engineStatus`, `btnAutoCrop`, `cleanBackgroundToggle` |
| Booklet 9-up | `btnBooklet` |

Common ids such as `uploadZone`, `fileInput`, `processingSection`,
`resultsSection`, `resultsGrid` and the progress-panel ids remain contracts
with the shared UI modules.

## Verification

Run before committing:

```bash
bun run check
bun run test:js
bun run test:python
bun run parity
```

The frontend asset test walks ES-module imports and verifies that every
relative import resolves. The parity suite is required when scanner or worker
math changes; this separation refactor does not change that math.
