/**
 * Auto Crop-specific source PDF exporter.
 * Crops original source page objects without rasterising or recompressing them.
 *
 * The output page IS the detected content rectangle: its page box equals the
 * crop size, and the original page is drawn there at 1:1. No A4 sheet and no
 * blank margin are added, so a cropped page prints or reads at its own size.
 */
import { THUMBNAIL_MAX_SIDE } from "../../core/constants.js";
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
 * @param {{jpegQuality?:number}} [options]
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

  // pdf-lib copies the source page content stream and resources into a Form
  // XObject. Embedded images are reused; vectors and text are not flattened.
  const embedded = await output.embedPage(sourcePage, bounds);
  const page = output.addPage([width, height]);
  page.drawPage(embedded, {
    x: 0,
    y: 0,
    width: embedded.width,
    height: embedded.height,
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
