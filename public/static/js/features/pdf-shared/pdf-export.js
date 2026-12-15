/**
 * Scanned PDF assembly (pdf-lib) — the on-device counterpart of
 * `rscan/pdf/assembler.py`.
 *
 * Page modes, mirroring the server options:
 *
 *  - `a4`       : uniform A4 pages, orientation matched to the image, image
 *                 aspect-fit and centred (full-bleed, no white bands);
 *  - `a4-margin`: A4 with a blank margin — the content is aspect-fit inside
 *                 the margin and centred;
 *  - `source`   : one page per image at the image's own pixel size (Auto
 *                 Crop's cropped pages use this: no sheet, no margin).
 */

import {
  A4_CONTENT_MARGIN_RATIO, A4_PAGE, PAGE_BORDER_STROKE_RATIO, THUMBNAIL_MAX_SIDE,
} from "../../core/constants.js";
import { ensurePdfEngine } from "./pdf-engine.js";
import { canvasThumbnail, canvasToDataUrl, canvasToJpegBytes, canvasToPngBytes, drawPageBorder } from "./pdf-renderer.js";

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
 * Append one raster image page to the output document. The caller selects
 * PNG or JPEG encoding and the desired page mode; source-PDF exporters live
 * inside the feature that owns their crop/layout policy.
 *
 * @param {object} output pdf-lib document
 * @param {HTMLCanvasElement} canvas scanned page (already enhanced)
 * @param {{pageMode: string, drawBorder: boolean, jpegQuality: number,
 *          imageFormat?: "png"|"jpeg", marginRatio?: number,
 *          sourcePageSize?: {width: number, height: number}}} options
 * @returns {Promise<{dataUrl: string, width: number, height: number}>}
 *          a downscaled results-grid thumbnail (`width`/`height` are the
 *          FULL page dimensions, not the thumbnail's)
 */
export async function appendPage(output, canvas, options) {
  if (options.drawBorder) drawPageBorder(canvas, PAGE_BORDER_STROKE_RATIO);

  const embedded = options.imageFormat === "png"
    ? await output.embedPng(await canvasToPngBytes(canvas))
    : await output.embedJpg(await canvasToJpegBytes(canvas, options.jpegQuality));

  let pageSize;
  if (options.pageMode === "a4" || options.pageMode === "a4-margin") {
    const landscape = canvas.width >= canvas.height;
    pageSize = landscape ? A4_PAGE.landscape : A4_PAGE.portrait;
  } else {
    const size = options.sourcePageSize || { width: canvas.width, height: canvas.height };
    pageSize = [size.width, size.height];
  }

  const [pageWidth, pageHeight] = pageSize;
  const pdfPage = output.addPage(pageSize);
  // `a4-margin` keeps a blank border around the content;
  // `a4` stays full-bleed, so its math is unchanged (margin 0).
  const margin = options.pageMode === "a4-margin"
    ? Math.min(pageWidth, pageHeight)
      * (options.marginRatio ?? A4_CONTENT_MARGIN_RATIO)
    : 0;
  const availWidth = Math.max(1, pageWidth - margin * 2);
  const availHeight = Math.max(1, pageHeight - margin * 2);
  const fit = Math.min(availWidth / canvas.width, availHeight / canvas.height);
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
 * Serialise the output document.
 *
 * @param {object} output pdf-lib document
 * @returns {Promise<Uint8Array>}
 */
export function saveOutputDocument(output) {
  return output.save();
}
