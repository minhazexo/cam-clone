/**
 * Frontend asset gate (`bun run check`).
 *
 * The pages load vendored libraries and worker scripts by absolute path
 * (`public/static/vendor/...`, `public/static/js/workers/...`). Those paths are part of the
 * runtime contract: this script fails fast (before the parity suite, before a
 * deploy) when a required artifact is missing.
 *
 * `tests/js/assets.test.js` additionally cross-checks that every path the
 * frontend code mentions resolves to a file.
 */

const required = [
  // Vendored libraries (see scripts/build.ts and docs/FRONTEND_ARCHITECTURE.md)
  "public/static/vendor/runtime.js",
  "public/static/vendor/pdf.worker.js",
  "public/static/vendor/opencv.js",
  // Worker layer: the OpenCV.js pipeline and the Node parity harness entry
  "public/static/js/workers/scan-worker.js",
  "public/static/js/workers/scan-worker-v2.js",
  "public/static/js/workers/scan-geometry.js",
  "public/static/js/workers/crop-detect.js",
  // Page entrypoints (ES modules imported by the templates)
  "public/static/js/app.js",
  "public/static/js/scanpdf.js",
  "public/static/js/autocrop.js",
  "public/static/js/booklet.js",
  // Neutral PDF infrastructure shared by the local PDF tools
  "public/static/js/features/pdf-shared/pdf-engine.js",
  "public/static/js/features/pdf-shared/pdf-renderer.js",
  "public/static/js/features/pdf-shared/pdf-processing.js",
  "public/static/js/features/pdf-shared/pdf-export.js",
  // Tool-owned feature pipelines and their specialised exporters
  "public/static/js/features/auto-crop/auto-crop-scan.js",
  "public/static/js/features/auto-crop/auto-crop-export.js",
  "public/static/js/features/booklet/booklet-scan.js",
  "public/static/js/features/booklet/booklet-layout.js",
  "public/static/js/features/booklet/booklet-trim.js",
  "public/static/js/features/booklet/booklet-export.js",
];

let missing = 0;
for (const path of required) {
  if (!(await Bun.file(path).exists())) {
    console.error(`Missing frontend artifact: ${path}`);
    missing += 1;
  }
}

if (missing > 0) {
  console.error(
    `\n${missing} required asset(s) missing. ` +
      "Run `bun run build` to rebuild vendor artifacts, " +
      "and check that worker files were not moved (see AGENTS.md -> invariants).",
  );
  process.exit(1);
}

console.log(`Frontend artifacts present (${required.length} checked).`);
