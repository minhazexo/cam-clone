/**
 * Booklet-specific 9-up sheet exporter.
 * Keeps source PDF page objects in the output; preview canvas is UI-only.
 */
import { A4_PAGE } from "../../core/constants.js";
import { canvasToDataUrl } from "../pdf-shared/pdf-renderer.js";
import {
  getEmbeddedPageCellTransform,
  getImpositionCellRect,
} from "./booklet-layout.js";

/**
 * Draw one region of a page render into a small canvas by halving it first.
 *
 * A page render is several times wider than one 3x3 cell. Handing that to a
 * single `drawImage()` makes the browser sample too few pixels: thin pen
 * strokes average into the white paper and the page looks washed out and
 * blurry. Halving keeps the strokes; the last step fits the cell exactly.
 *
 * @param {HTMLCanvasElement} source page render (or any canvas)
 * @param {{x:number,y:number,width:number,height:number}} region source pixels
 * @param {number} targetWidth cell width in sheet pixels
 * @param {number} targetHeight cell height in sheet pixels
 * @returns {HTMLCanvasElement} a new canvas (caller disposes it)
 */
function downscaleRegion(source, region, targetWidth, targetHeight) {
  let current = document.createElement("canvas");
  current.width = Math.max(1, Math.round(region.width));
  current.height = Math.max(1, Math.round(region.height));
  const first = current.getContext("2d");
  first.imageSmoothingEnabled = true;
  first.imageSmoothingQuality = "high";
  first.drawImage(
    source,
    region.x,
    region.y,
    region.width,
    region.height,
    0,
    0,
    current.width,
    current.height,
  );

  while (current.width > targetWidth * 2 && current.height > targetHeight * 2) {
    const next = document.createElement("canvas");
    next.width = Math.max(1, Math.round(current.width / 2));
    next.height = Math.max(1, Math.round(current.height / 2));
    const context = next.getContext("2d");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(current, 0, 0, next.width, next.height);
    current.width = 0;
    current.height = 0;
    current = next;
  }
  return current;
}

/**
 * Start one portrait A4 9-up booklet sheet.
 *
 * The downloadable PDF embeds each original source PDF page as a Form XObject.
 * Text, vector paths and the source page's existing image XObjects stay in PDF
 * form; no rendered preview canvas is ever used as the PDF page artwork.
 *
 * The browser preview canvas is 1240x1754, so one 3x3 cell is 413x585 px and
 * a page render at 150 DPI fits it almost one to one.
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
    async addEmbeddedPage(sourcePage, previewPage, cellIndex) {
      if (finished || disposed) {
        throw new Error("Cannot add a page to a finished booklet sheet.");
      }
      if (!sourcePage || typeof sourcePage.getCropBox !== "function") {
        throw new TypeError("A source PDF page is required for lossless booklet embedding.");
      }
      if (!previewPage?.width || !previewPage?.height) {
        throw new Error("The page preview could not be rendered.");
      }

      // The whole page, exactly as it is in the source file. The booklet only
      // places pages; it never clips, crops or rescales the source content
      // beyond the single cell fit, so page detail stays unchanged.
      const cropBox = sourcePage.getCropBox();
      const bounds = {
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
      const previewBounds = {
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
      const cellWidth = Math.max(1, Math.round(previewRect.width * scaleX));
      const cellHeight = Math.max(1, Math.round(previewRect.height * scaleY));
      const cellImage = downscaleRegion(
        previewPage,
        previewBounds,
        cellWidth,
        cellHeight,
      );
      previewContext.drawImage(
        cellImage,
        Math.round(previewRect.x * scaleX),
        Math.round(
          previewCanvas.height - (previewRect.y + previewRect.height) * scaleY,
        ),
        cellWidth,
        cellHeight,
      );
      cellImage.width = 0;
      cellImage.height = 0;
    },

    finish() {
      if (finished || disposed) {
        throw new Error("Booklet sheet preview has already been finalised.");
      }
      finished = true;
      // One preview per A4 sheet, not per page: 9 pages share this image, so
      // it is encoded at the sheet's full size (1240x1754). Downscaling it to
      // the shared page-thumbnail bound would leave each page ~100 px wide on
      // screen, which reads as a blurry sheet.
      const dataUrl = canvasToDataUrl(
        previewCanvas,
        options.previewJpegQuality ?? 0.85,
      );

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
