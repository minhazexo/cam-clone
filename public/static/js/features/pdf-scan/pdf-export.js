/**
 * Scanned PDF assembly (pdf-lib) — the on-device counterpart of
 * `rscan/pdf/assembler.py`.
 *
 * Page modes, mirroring the server options:
 *
 *  - `a4`       : uniform A4 pages, orientation matched to the image, image
 *                 aspect-fit and centred (full-bleed, no white bands);
 *  - `a4-margin`: A4 with a blank margin — the content is aspect-fit inside
 *                 the margin and centred (Auto Crop page);
 *  - `source`   : legacy page-per-image at the PDF's own page size.
 */

import {
  A4_CONTENT_MARGIN_RATIO, A4_PAGE, PAGE_BORDER_STROKE_RATIO, THUMBNAIL_MAX_SIDE,
} from "../../core/constants.js";
import {
  getEmbeddedPageCellTransform,
  getImpositionCellRect,
} from "./booklet-layout.js";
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
 * Append one raster image page to the output document. Auto Crop always uses
 * lossless PNG for image inputs; PDF inputs use appendOriginalPdfPage instead.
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
  // `a4-margin` keeps a blank border around the content (the Auto Crop page);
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
 * Start one A4 imposition sheet using the original 9-up PDF placement.
 *
 * Every source page is embedded as its own lossless PNG XObject at its full
 * render resolution. The small composite canvas is ONLY a results preview;
 * it is never used as the PDF page image (which would downsample all cells).
 *
 * Pages can be added one at a time, so booklet processing keeps only one
 * full-size source canvas alive.
 *
 * @param {object} output destination pdf-lib document
 * @param {{previewWidth?:number,previewHeight?:number,previewJpegQuality?:number}} [options]
 * @returns {{addCell:(canvas:HTMLCanvasElement,index:number)=>Promise<void>,
 *            finish:()=>{dataUrl:string,width:number,height:number},dispose:()=>void}}
 */
/**
 * Start one portrait A4 9-up booklet sheet.
 *
 * The downloadable PDF embeds each original source PDF page as a Form XObject.
 * Text, vector paths and the source page's existing image XObjects stay in PDF
 * form; no rendered preview canvas is ever used as the PDF page artwork.
 *
 * @param {object} output destination pdf-lib document
 * @param {{previewWidth?:number,previewHeight?:number,previewJpegQuality?:number}} [options]
 */
export function beginImpositionSheet(output, options = {}) {
  const [pageWidth, pageHeight] = A4_PAGE.portrait;
  const pdfPage = output.addPage(A4_PAGE.portrait);
  const previewCanvas = document.createElement("canvas");
  previewCanvas.width = options.previewWidth ?? 1240;
  previewCanvas.height = options.previewHeight ?? 1754;

  const previewContext = previewCanvas.getContext("2d");
  if (!previewContext) {
    previewCanvas.width = 0;
    previewCanvas.height = 0;
    throw new Error("Could not create the booklet preview canvas.");
  }
  previewContext.fillStyle = "#ffffff";
  previewContext.fillRect(0, 0, previewCanvas.width, previewCanvas.height);

  let finished = false;
  let disposed = false;

  return {
    /**
     * Embed the original PDF page objects directly and draw a separate,
     * low-resolution render only into the browser's results preview.
     *
     * @param {object} sourcePage original pdf-lib PDFPage
     * @param {HTMLCanvasElement} previewPage pdf.js render for UI preview only
     * @param {number} cellIndex row-major cell 0..8
     */
    async addEmbeddedPage(sourcePage, previewPage, cellIndex, pageCrop = null) {
      if (finished || disposed) {
        throw new Error("Cannot add a page to a finished booklet sheet.");
      }
      if (!sourcePage || typeof sourcePage.getCropBox !== "function") {
        throw new TypeError("A source PDF page is required for lossless booklet embedding.");
      }
      if (!previewPage?.width || !previewPage?.height) {
        throw new Error("The page preview could not be rendered.");
      }

      const cropBox = sourcePage.getCropBox();
      const bounds = pageCrop?.pdfBounds || {
        left: cropBox.x,
        bottom: cropBox.y,
        right: cropBox.x + cropBox.width,
        top: cropBox.y + cropBox.height,
      };
      const sourceWidth = bounds.right - bounds.left;
      const sourceHeight = bounds.top - bounds.bottom;
      const rotation = sourcePage.getRotation?.().angle ?? 0;
      const transform = getEmbeddedPageCellTransform(
        sourceWidth,
        sourceHeight,
        cellIndex,
        rotation,
      );

      // pdf-lib copies the source page's content stream and resources into a
      // Form XObject. Embedded images are reused; vectors and text are not
      // flattened to a bitmap or re-encoded.
      const embedded = await output.embedPage(sourcePage, bounds);

      const drawOptions = {
        x: transform.x,
        y: transform.y,
        width: transform.width,
        height: transform.height,
      };
      if (transform.rotationAngle) {
        drawOptions.rotate = {
          type: "degrees",
          angle: transform.rotationAngle,
        };
      }
      pdfPage.drawPage(embedded, drawOptions);

      // The canvas is used only for the on-screen results thumbnail. It is
      // intentionally independent of the PDF artwork embedded above.
      const previewBounds = pageCrop?.previewBounds || {
        x: 0,
        y: 0,
        width: previewPage.width,
        height: previewPage.height,
      };
      const previewRect = getImpositionCellRect(
        previewBounds.width,
        previewBounds.height,
        cellIndex,
      );
      const scaleX = previewCanvas.width / pageWidth;
      const scaleY = previewCanvas.height / pageHeight;
      previewContext.drawImage(
        previewPage,
        previewBounds.x,
        previewBounds.y,
        previewBounds.width,
        previewBounds.height,
        previewRect.x * scaleX,
        previewCanvas.height - (previewRect.y + previewRect.height) * scaleY,
        previewRect.width * scaleX,
        previewRect.height * scaleY,
      );
    },

    finish() {
      if (finished || disposed) {
        throw new Error("Booklet sheet preview has already been finalised.");
      }
      finished = true;
      const thumb = canvasThumbnail(previewCanvas, THUMBNAIL_MAX_SIDE);
      const dataUrl = canvasToDataUrl(
        thumb,
        options.previewJpegQuality ?? 0.82,
      );
      thumb.width = 0;
      thumb.height = 0;

      return {
        dataUrl,
        width: previewCanvas.width,
        height: previewCanvas.height,
      };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      previewCanvas.width = 0;
      previewCanvas.height = 0;
    },
  };
}

/**
 * Append a clipped source PDF page without rasterising or re-encoding its
 * original images, vectors or text. The cropped canvas is used only for the
 * small UI thumbnail; the downloadable PDF embeds the original page stream.
 *
 * @param {object} output destination pdf-lib document
 * @param {object} sourcePage page from the original PDFDocument
 * @param {{left:number,bottom:number,right:number,top:number}} bounds source PDF coordinates
 * @param {HTMLCanvasElement} previewCanvas cropped low-memory preview
 * @param {{marginRatio?:number,jpegQuality?:number}} options
 */
export async function appendOriginalPdfPage(output, sourcePage, bounds, previewCanvas, options = {}) {
  if (sourcePage.getRotation?.().angle !== 0) {
    throw new Error("Lossless page embedding currently requires an unrotated PDF page.");
  }
  const width = bounds.right - bounds.left;
  const height = bounds.top - bounds.bottom;
  if (![bounds.left, bounds.bottom, bounds.right, bounds.top, width, height].every(Number.isFinite) ||
      width <= 0 || height <= 0) {
    throw new Error("Detected PDF crop bounds are invalid.");
  }

  const embedded = await output.embedPage(sourcePage, bounds);
  const landscape = embedded.width >= embedded.height;
  const pageSize = landscape ? A4_PAGE.landscape : A4_PAGE.portrait;
  const [pageWidth, pageHeight] = pageSize;
  const page = output.addPage(pageSize);
  const margin = Math.min(pageWidth, pageHeight)
    * (options.marginRatio ?? A4_CONTENT_MARGIN_RATIO);
  const availWidth = Math.max(1, pageWidth - margin * 2);
  const availHeight = Math.max(1, pageHeight - margin * 2);
  const fit = Math.min(availWidth / embedded.width, availHeight / embedded.height);
  const drawWidth = embedded.width * fit;
  const drawHeight = embedded.height * fit;
  page.drawPage(embedded, {
    x: (pageWidth - drawWidth) / 2,
    y: (pageHeight - drawHeight) / 2,
    width: drawWidth,
    height: drawHeight,
  });

  const thumb = canvasThumbnail(previewCanvas, THUMBNAIL_MAX_SIDE);
  const dataUrl = canvasToDataUrl(thumb, options.jpegQuality ?? 0.82);
  thumb.width = 0;
  thumb.height = 0;

  return {
    dataUrl,
    width: previewCanvas.width,
    height: previewCanvas.height,
    qualityPreserved: true,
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
