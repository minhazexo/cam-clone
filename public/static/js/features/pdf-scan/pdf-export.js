/**
 * Scanned PDF assembly (pdf-lib) — the on-device counterpart of
 * `rscan/pdf/assembler.py`.
 *
 * Two page modes are supported, mirroring the server options:
 *
 *  - `a4`     : uniform A4 pages, orientation matched to the image, image
 *               aspect-fit and centred (full-bleed, no white bands);
 *  - `source` : legacy page-per-image at the PDF's own page size.
 */

import { A4_PAGE, PAGE_BORDER_STROKE_RATIO, THUMBNAIL_MAX_SIDE } from "../../core/constants.js";
import { ensurePdfEngine } from "./pdf-engine.js";
import { canvasThumbnail, canvasToDataUrl, canvasToJpegBytes, drawPageBorder } from "./pdf-renderer.js";

/**
 * Create an empty output document.
 *
 * @returns {Promise<object>} pdf-lib PDFDocument
 */
export async function createOutputDocument() {
  const { PDFLib } = await ensurePdfEngine();
  return PDFLib.PDFDocument.create();
}

/**
 * Append one scanned page to the output document.
 *
 * @param {object} output pdf-lib document
 * @param {HTMLCanvasElement} canvas scanned page (already enhanced)
 * @param {{pageMode: string, drawBorder: boolean, jpegQuality: number,
 *          sourcePageSize?: {width: number, height: number}}} options
 * @returns {Promise<{dataUrl: string, width: number, height: number}>}
 *          a downscaled results-grid thumbnail (`width`/`height` are the
 *          FULL page dimensions, not the thumbnail's)
 */
export async function appendPage(output, canvas, options) {
  if (options.drawBorder) drawPageBorder(canvas, PAGE_BORDER_STROKE_RATIO);

  const jpegBytes = await canvasToJpegBytes(canvas, options.jpegQuality);
  const embedded = await output.embedJpg(jpegBytes);

  let pageSize;
  if (options.pageMode === "a4") {
    const landscape = canvas.width >= canvas.height;
    pageSize = landscape ? A4_PAGE.landscape : A4_PAGE.portrait;
  } else {
    const size = options.sourcePageSize || { width: canvas.width, height: canvas.height };
    pageSize = [size.width, size.height];
  }

  const [pageWidth, pageHeight] = pageSize;
  const pdfPage = output.addPage(pageSize);
  const fit = Math.min(pageWidth / canvas.width, pageHeight / canvas.height);
  pdfPage.drawImage(embedded, {
    x: (pageWidth - canvas.width * fit) / 2,
    y: (pageHeight - canvas.height * fit) / 2,
    width: canvas.width * fit,
    height: canvas.height * fit,
  });

  // Every scanned page keeps a results-grid thumbnail, so it is downscaled
  // first: full-size data URLs for a 250-page document would hold hundreds
  // of MB. Encoded from a small canvas this is also cheaper than the embed
  // encode above.
  const thumb = canvasThumbnail(canvas, THUMBNAIL_MAX_SIDE);
  const dataUrl = canvasToDataUrl(thumb, options.jpegQuality);
  thumb.width = 0;
  thumb.height = 0;

  return {
    dataUrl,
    width: canvas.width,
    height: canvas.height,
  };
}

/**
 * Append one imposed A4 portrait sheet holding up to 9 enhanced pages in a
 * 3x3 grid (row-major cells 0..8).
 *
 * `canvases` is a row-major array of length 9; a `null`/missing entry leaves
 * that cell blank (used for the final partial group). The canvases are owned
 * by the caller and are NOT freed here.
 *
 * @param {object} output pdf-lib document
 * @param {Array<HTMLCanvasElement|null>} canvases 9 cells, row-major
 * @param {{drawBorder: boolean, jpegQuality: number}} options
 * @returns {Promise<void>}
 */
export async function appendImpositionSheet(output, canvases, options) {
  const pageSize = A4_PAGE.portrait;
  const [pageWidth, pageHeight] = pageSize;
  const cellW = pageWidth / 3;
  const cellH = pageHeight / 3;
  const pdfPage = output.addPage(pageSize);

  for (let i = 0; i < 9; i += 1) {
    const canvas = canvases[i];
    if (!canvas) continue;
    if (options.drawBorder) drawPageBorder(canvas, PAGE_BORDER_STROKE_RATIO);

    const jpegBytes = await canvasToJpegBytes(canvas, options.jpegQuality);
    const embedded = await output.embedJpg(jpegBytes);

    const row = Math.floor(i / 3);
    const col = i % 3;
    const fit = Math.min(cellW / canvas.width, cellH / canvas.height);
    const drawW = canvas.width * fit;
    const drawH = canvas.height * fit;
    // pdf-lib's origin is bottom-left, so row 0 is the top third.
    pdfPage.drawImage(embedded, {
      x: col * cellW + (cellW - drawW) / 2,
      y: pageHeight - (row + 1) * cellH + (cellH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
  }
}

/**
 * Serialise the output document.
 *
 * @param {object} output pdf-lib document
 * @returns {Promise<Uint8Array>}
 */
export function saveOutputDocument(output) {
  return output.save();
}
