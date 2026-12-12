/**
 * Non-destructive content-margin detection for 9-up PDF imposition.
 *
 * The original PDF page is never rasterized for the downloadable PDF. This
 * helper analyses a separate pdf.js canvas to find blank margins, maps that
 * rectangle back into source PDF coordinates, and passes it to embedPage().
 * The source image/vector streams remain unchanged; only empty paper is
 * clipped so the handwriting occupies more of each small 3x3 cell.
 */

import "../../workers/crop-detect.js";

const EXTRA_SAFETY_PADDING = 0.01;

/**
 * Detect and trim only blank outer margins from a rendered PDF page.
 *
 * @param {HTMLCanvasElement} canvas temporary pdf.js render used for analysis
 * @param {object} viewport pdf.js PageViewport for that render
 * @param {object} sourcePage original pdf-lib PDFPage
 * @param {object} [options]
 * @param {object} [options.detector] injectable detector for unit tests
 * @returns {{
 *   pdfBounds:{left:number,bottom:number,right:number,top:number},
 *   previewBounds:{x:number,y:number,width:number,height:number},
 *   trimmed:boolean
 * }}
 */
export function detectPdfPageContentCrop(canvas, viewport, sourcePage, options = {}) {
  const cropBox = sourcePage.getCropBox();
  const fullPdfBounds = {
    left: cropBox.x,
    bottom: cropBox.y,
    right: cropBox.x + cropBox.width,
    top: cropBox.y + cropBox.height,
  };
  const fullPreviewBounds = {
    x: 0,
    y: 0,
    width: canvas.width,
    height: canvas.height,
  };

  // Retain the original full page for rotated PDFs until their crop transform
  // has been verified with the corresponding PDF viewer rotation semantics.
  if ((sourcePage.getRotation?.().angle ?? 0) !== 0) {
    return {
      pdfBounds: fullPdfBounds,
      previewBounds: fullPreviewBounds,
      trimmed: false,
    };
  }

  const detector = options.detector
    || globalThis.RScanCropDetect
    || (typeof self !== "undefined" ? self.RScanCropDetect : null);
  if (!detector?.detectContentBox || !viewport?.convertToPdfPoint) {
    return {
      pdfBounds: fullPdfBounds,
      previewBounds: fullPreviewBounds,
      trimmed: false,
    };
  }

  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    return {
      pdfBounds: fullPdfBounds,
      previewBounds: fullPreviewBounds,
      trimmed: false,
    };
  }

  let detected;
  try {
    const rgba = context.getImageData(0, 0, canvas.width, canvas.height);
    detected = detector.detectContentBox(
      rgba.data,
      canvas.width,
      canvas.height,
      // PDF pages are already isolated; disconnected headings, diagrams,
      // columns and footers must all remain inside the crop.
      { allowDistantRegions: true },
    );
  } catch (_error) {
    // Detection is an optional layout refinement. Never block a lossless
    // booklet export because a browser cannot provide canvas pixel access.
    return {
      pdfBounds: fullPdfBounds,
      previewBounds: fullPreviewBounds,
      trimmed: false,
    };
  }

  if (!detected?.cropped || !detected.width || !detected.height) {
    return {
      pdfBounds: fullPdfBounds,
      previewBounds: fullPreviewBounds,
      trimmed: false,
    };
  }

  // The detector itself adds a small glyph-safety pad. Add another 1% around
  // it so punctuation, equation superscripts and low-contrast pencil marks
  // close to the detected edge are not clipped.
  const padX = canvas.width * EXTRA_SAFETY_PADDING;
  const padY = canvas.height * EXTRA_SAFETY_PADDING;
  const x0 = Math.max(0, detected.x - padX);
  const y0 = Math.max(0, detected.y - padY);
  const x1 = Math.min(canvas.width, detected.x + detected.width + padX);
  const y1 = Math.min(canvas.height, detected.y + detected.height + padY);

  const pdfCorners = [
    viewport.convertToPdfPoint(x0, y0),
    viewport.convertToPdfPoint(x1, y0),
    viewport.convertToPdfPoint(x0, y1),
    viewport.convertToPdfPoint(x1, y1),
  ];
  const xs = pdfCorners.map(([x]) => x);
  const ys = pdfCorners.map(([, y]) => y);

  const left = Math.max(fullPdfBounds.left, Math.min(...xs));
  const right = Math.min(fullPdfBounds.right, Math.max(...xs));
  const bottom = Math.max(fullPdfBounds.bottom, Math.min(...ys));
  const top = Math.min(fullPdfBounds.top, Math.max(...ys));

  const width = right - left;
  const height = top - bottom;
  if (width <= 0 || height <= 0) {
    return {
      pdfBounds: fullPdfBounds,
      previewBounds: fullPreviewBounds,
      trimmed: false,
    };
  }

  // Ignore implausibly tight boxes. A conservative full-page placement is
  // preferable to clipping an unusual handwritten page or a large diagram.
  if (width < cropBox.width * 0.2 || height < cropBox.height * 0.2) {
    return {
      pdfBounds: fullPdfBounds,
      previewBounds: fullPreviewBounds,
      trimmed: false,
    };
  }

  return {
    pdfBounds: { left, bottom, right, top },
    previewBounds: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
    trimmed: true,
  };
}
