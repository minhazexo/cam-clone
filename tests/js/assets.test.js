/**
 * Static asset contract test (bun test).
 *
 * The frontend loads assets by absolute path (`/static/...`) from three
 * places that can drift apart: `core/constants.js`, the Jinja templates, and
 * the scan worker's `importScripts`. This test asserts every path exists on
 * disk, so renaming a worker or a vendor file fails here instead of in the
 * browser.
 *
 * Run: bun test tests/js
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const STATIC = join(ROOT, "public", "static");

const constants = readFileSync(join(STATIC, "js", "core", "constants.js"), "utf8");

/**
 * Extract quoted `/static/...` paths from a source string.
 *
 * Comments are stripped first: the docs in these files legitimately mention
 * paths like `/static/...` as prose, which are not real assets.
 */
function staticPathsIn(source) {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/[^\n]*/g, "$1");
  const matches = withoutComments.matchAll(/["'`](\/static\/[^"'`]+)["'`]/g);
  return [...matches].map((match) => match[1]);
}

/** Map a `/static/x/y` URL to a file path under static/. */
function toDiskPath(url) {
  return join(STATIC, url.replace(/^\/static\//, ""));
}

describe("frontend asset paths", () => {
  test("every /static path in core/constants.js exists", () => {
    const paths = staticPathsIn(constants);
    expect(paths.length).toBeGreaterThan(3);
    for (const url of paths) {
      expect(existsSync(toDiskPath(url)), `missing asset: ${url}`).toBe(true);
    }
  });

  test("templates reference only existing static assets", () => {
    const templatesDir = join(ROOT, "templates");
    const templates = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".html")) templates.push(full);
      }
    };
    walk(templatesDir);

    expect(templates.length).toBeGreaterThan(3);
    for (const file of templates) {
      const source = readFileSync(file, "utf8");
      for (const url of staticPathsIn(source)) {
        expect(existsSync(toDiskPath(url)), `${file} -> ${url}`).toBe(true);
      }
    }
  });

  test("scan worker imports the geometry module from its new path", () => {
    const worker = readFileSync(join(STATIC, "js", "workers", "scan-worker-v2.js"), "utf8");
    for (const url of staticPathsIn(worker)) {
      expect(existsSync(toDiskPath(url)), `worker imports missing asset: ${url}`).toBe(true);
    }
  });

  test("uses conservative ruling analysis without modifying source pixels", () => {
    const worker = readFileSync(join(STATIC, "js", "workers", "scan-worker-v2.js"), "utf8");
    const detector = readFileSync(join(STATIC, "js", "workers", "crop-detect.js"), "utf8");
    expect(worker).toContain("CROP().detectContentBox(bytes, w, h, cropOptions)");
    expect(worker).not.toContain("function blankLongLines");
    expect(detector).toContain("var repeatedRules");
    expect(detector).toContain("var hasTableGrid");
    expect(detector).toContain("allowDistantRegions: false");
    expect(worker).toContain("allowDistantRegions: msg.allowDistantRegions === true");
  });
  test("booklet keeps the legacy duplex order and does not flatten the A4 sheet", () => {
    const booklet = readFileSync(join(STATIC, "js", "features", "booklet", "booklet-scan.js"), "utf8");
    const layout = readFileSync(join(STATIC, "js", "features", "booklet", "booklet-layout.js"), "utf8");
    const exporter = readFileSync(join(STATIC, "js", "features", "booklet", "booklet-export.js"), "utf8");

    expect(booklet).toContain("PDFLib.PDFDocument.load(sourceBytes");
    expect(booklet).toContain("buildBookletPlan(total)");
    expect(booklet).toContain("await sheet.addEmbeddedPage(");
    expect(booklet).toContain("sourcePages[pageNumber - 1]");
    expect(layout).toContain("IMPOSITION_FRONT");
    expect(layout).toContain("IMPOSITION_BACK");
    expect(layout).toContain("getEmbeddedPageCellTransform");
    expect(exporter).toContain("output.embedPage(sourcePage");
    expect(exporter).toContain("getEmbeddedPageCellTransform");
    expect(exporter).not.toContain("async addCell(canvas, cellIndex)");
  });
  test("each tool entrypoint owns its own workflow", () => {
    const imageEntry = readFileSync(join(STATIC, "js", "app.js"), "utf8");
    const pdfEntry = readFileSync(join(STATIC, "js", "scanpdf.js"), "utf8");
    const cropEntry = readFileSync(join(STATIC, "js", "autocrop.js"), "utf8");
    const bookletEntry = readFileSync(join(STATIC, "js", "booklet.js"), "utf8");
    const homeTemplate = readFileSync(join(ROOT, "templates", "index.html"), "utf8");
    const pdfTemplate = readFileSync(join(ROOT, "templates", "scan_pdf.html"), "utf8");

    expect(imageEntry).not.toContain("runOnDevicePdfScan");
    expect(imageEntry).not.toContain("runServerPdfScan");
    expect(homeTemplate).not.toMatch(/accept="[^"]*\.pdf/i);
    expect(pdfEntry).not.toContain("runBookletImpose");
    expect(pdfEntry).not.toContain("impositionToggle");
    expect(pdfTemplate).not.toContain("impositionToggle");
    expect(cropEntry).toContain("features/auto-crop/auto-crop-scan.js");
    expect(bookletEntry).toContain("features/booklet/booklet-scan.js");
  });
  test("booklet trims only blank margins and preserves original PDF page objects", () => {
    const booklet = readFileSync(join(STATIC, "js", "features", "booklet", "booklet-scan.js"), "utf8");
    const trim = readFileSync(join(STATIC, "js", "features", "booklet", "booklet-trim.js"), "utf8");
    const exporter = readFileSync(join(STATIC, "js", "features", "booklet", "booklet-export.js"), "utf8");
    const autoCropExporter = readFileSync(join(STATIC, "js", "features", "auto-crop", "auto-crop-export.js"), "utf8");

    expect(booklet).toContain("detectPdfPageContentCrop(");
    expect(booklet).toContain("sheet.addEmbeddedPage(");
    expect(trim).toContain("allowDistantRegions: true");
    expect(trim).toContain("EXTRA_SAFETY_PADDING");
    expect(trim).toContain("convertToPdfPoint");
    expect(autoCropExporter).toContain("output.embedPage(sourcePage, bounds)");
    expect(exporter).toContain("previewBounds.x");
  });
  test("booklet crop result remains available after per-page cleanup", () => {
    const booklet = readFileSync(join(STATIC, "js", "features", "booklet", "booklet-scan.js"), "utf8");
    const pageLoop = booklet.slice(booklet.indexOf("for (let cell ="), booklet.indexOf("pageImages.push"));

    expect(pageLoop).toMatch(/let pageCrop = null;\s*try\s*\{/);
    expect(pageLoop).toContain("pageCrop = detectPdfPageContentCrop(");
    expect(pageLoop).toContain("pageCrop?.trimmed");
  });
  test("ES module imports resolve to existing files", () => {
    const jsRoot = join(STATIC, "js");
    const files = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) files.push(full);
      }
    };
    walk(jsRoot);

    const isModule = (source) => /^\s*(import|export)\s/m.test(source);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      if (!isModule(source)) continue; // classic worker scripts use importScripts
      for (const match of source.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        const target = resolve(file, "..", match[1]);
        expect(existsSync(target), `${file} imports missing ${match[1]}`).toBe(true);
      }
    }
  });
});
