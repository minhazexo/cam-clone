/**
 * Front-9 / back-9 booklet builder (`/booklet`).
 *
 * One idea: a PDF goes in, A4 portrait sheets come out, each sheet holding 9
 * pages in a 3x3 grid. Each group of 18 pages becomes a FRONT sheet and a BACK
 * sheet, paired so that flipping the sheet horizontally puts an odd page and
 * its next even page on the two sides.
 *
 * This flow only *lays pages out*. It never runs the scan worker, so the
 * pages keep their own ink, contrast and colour — nothing is darkened or
 * "inked up". Enhancement stays on `/scan-pdf`, where it belongs.
 *
 *   pdf.js render (one page at a time, ~150 DPI)
 *     -> drawn into a third of the A4 sheet canvas
 *     -> one JPEG per sheet, appended with pdf-lib
 *
 * Nothing is uploaded, so only the local caps (250 MB / 250 pages) apply.
 */

import {
  IMPOSITION_BACK, IMPOSITION_FRONT, IMPOSITION_GROUP, LIMITS, PDF_PROFILES,
} from "../../core/constants.js";
import { LocalPdfLimitError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { openPdfDocument } from "./pdf-engine.js";
import { appendPage, createOutputDocument, saveOutputDocument } from "./pdf-export.js";
import { renderPageToCanvas } from "./pdf-renderer.js";

/**
 * @typedef {import('./on-device-pdf-scan.js').ScanPanel} ScanPanel
 */

/**
 * Booklet pages are one third of an A4 sheet wide, so 150 DPI keeps the small
 * text readable while staying far below the scan profile's memory budget.
 * `useEngineLoader` stays false: this flow has no worker and no engine.
 */
const BOOKLET_PROFILE = {
  ...PDF_PROFILES.full,
  name: "booklet",
  renderDpi: 150,
  capWidthLarge: 1600,
  capWidthSmall: 1000,
  maxPagePixels: 4000000,
  useEngineLoader: false,
  jpegQuality: 0.85,
  pageMode: "a4",
  drawBorder: false,
};

/** A4 portrait sheet at 150 DPI; the grid is 3x3 cells. */
const SHEET_WIDTH = 1240;
const SHEET_HEIGHT = 1754;

/** A blank white A4 sheet canvas. */
function createSheetCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = SHEET_WIDTH;
  canvas.height = SHEET_HEIGHT;
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, SHEET_WIDTH, SHEET_HEIGHT);
  return canvas;
}

/**
 * Draw one page into cell `index` (0..8, row-major), aspect-fit and centred.
 *
 * @param {HTMLCanvasElement} sheet
 * @param {HTMLCanvasElement} canvas rendered page
 * @param {number} index cell in 0..8
 */
function drawCell(sheet, canvas, index) {
  const cellW = SHEET_WIDTH / 3;
  const cellH = SHEET_HEIGHT / 3;
  const col = index % 3;
  const row = Math.floor(index / 3);
  const fit = Math.min(cellW / canvas.width, cellH / canvas.height);
  const width = canvas.width * fit;
  const height = canvas.height * fit;
  sheet.getContext("2d").drawImage(
    canvas,
    col * cellW + (cellW - width) / 2,
    row * cellH + (cellH - height) / 2,
    width,
    height,
  );
}

/**
 * Build the booklet PDF.
 *
 * Pages are rendered one at a time and drawn straight into the sheet canvas,
 * so only one rendered page is ever alive — 18 pages of full-resolution
 * canvases would be the biggest memory peak in the app.
 *
 * @param {File} file
 * @param {ScanPanel} panel
 * @returns {Promise<{bytes: Uint8Array, pageImages: Array<{dataUrl: string, width: number, height: number}>}>}
 */
export async function runBookletImpose(file, panel) {
  if (file.size > LIMITS.maxLocalPdfBytes) {
    throw new LocalPdfLimitError(
      `This PDF is larger than the ${Math.round(LIMITS.maxLocalPdfBytes / (1024 * 1024))} MB local-processing limit.`);
  }

  panel.title("Building booklet\u2026");
  panel.beginStep("Loading PDF in browser\u2026");
  const source = await openPdfDocument(file);
  panel.finishStep(`Found ${source.numPages} page(s)`);

  if (source.numPages > LIMITS.maxLocalPdfPages) {
    throw new LocalPdfLimitError(
      `This PDF has ${source.numPages} pages. Local processing supports up to ${LIMITS.maxLocalPdfPages} pages.`);
  }

  const total = source.numPages;
  panel.showTotal(total);
  panel.title(`Laying out ${total} page(s) on 9-up sheets\u2026`);

  const output = await createOutputDocument();
  const pageImages = [];
  let rendered = 0;

  for (let start = 1; start <= total; start += IMPOSITION_GROUP) {
    const groupLabel = Math.min(start + IMPOSITION_GROUP - 1, total);
    const sides = [["front", IMPOSITION_FRONT], ["back", IMPOSITION_BACK]];

    for (const [side, cells] of sides) {
      panel.beginStep(
        `Sheet ${side} for pages ${start}\u2013${groupLabel} of ${total}\u2026`);

      const sheet = createSheetCanvas();
      for (let cell = 0; cell < cells.length; cell += 1) {
        const pageNumber = start + cells[cell] - 1;
        if (pageNumber > total) continue;
        const pdfPage = await source.getPage(pageNumber);
        const canvas = await renderPageToCanvas(pdfPage, BOOKLET_PROFILE);
        drawCell(sheet, canvas, cell);
        canvas.width = 0;
        canvas.height = 0;
        rendered += 1;
        panel.page(pageNumber);
        panel.progress(rendered, total);
        panel.done(`Page ${pageNumber} of ${total} placed`);
      }

      const preview = await appendPage(output, sheet, {
        pageMode: "a4",
        drawBorder: false,
        jpegQuality: BOOKLET_PROFILE.jpegQuality,
      });
      pageImages.push(preview);
      sheet.width = 0;
      sheet.height = 0;
    }
  }

  panel.beginStep("Building PDF\u2026");
  panel.title("Assembling PDF\u2026");
  const bytes = await saveOutputDocument(output);
  panel.finishStep("Done! 9-up booklet ready");
  panel.title("Booklet complete");
  logger.info("booklet finished", { pages: total, sheets: pageImages.length });
  return { bytes, pageImages };
}
