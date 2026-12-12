/**
 * Auto Crop-specific source PDF exporter.
 * Crops original source page objects without rasterising or recompressing them.
 */
import {
  A4_CONTENT_MARGIN_RATIO,
  A4_PAGE,
  THUMBNAIL_MAX_SIDE,
} from "../../core/constants.js";
import { canvasThumbnail, canvasToDataUrl } from "../pdf-shared/pdf-renderer.js";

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
