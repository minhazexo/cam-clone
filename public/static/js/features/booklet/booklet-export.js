/**
 * Booklet-specific 9-up sheet exporter.
 * Keeps source PDF page objects in the output; preview canvas is UI-only.
 */
import { A4_PAGE, THUMBNAIL_MAX_SIDE } from "../../core/constants.js";
import { canvasThumbnail, canvasToDataUrl } from "../pdf-shared/pdf-renderer.js";
import {
  getEmbeddedPageCellTransform,
  getImpositionCellRect,
} from "./booklet-layout.js";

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
