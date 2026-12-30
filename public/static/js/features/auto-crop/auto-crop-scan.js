/**
 * Auto-crop scan pipeline (`/auto-crop`).
 *
 * One idea: find the real content of every page and cut the blank paper around
 * it. The output page is the crop itself — no A4 sheet and no blank margin.
 *
 *   PDF   -> pdf.js renders each page at the `AUTO_CROP.profile` DPI
 *   image -> decoded into a canvas at the same pixel budget
 *     -> scan worker `mode: "crop"` (crop-detect.js + optional photometry)
 *     -> pdf-lib appends a page the size of the detected content box
 *
 * Pages are processed in chunks of N (the worker pool size), one worker per
 * page, and appended strictly in document order — same scheduling model as
 * `pdf-scan/on-device-pdf-scan.js`. Nothing is uploaded.
 */

import { AUTO_CROP, LIMITS, scanPoolPlan } from "../../core/constants.js";
import { EngineUnavailableError, LocalPdfLimitError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { ensurePdfEngine, openPdfDocument } from "../pdf-shared/pdf-engine.js";
import { appendPage, createOutputDocument, saveOutputDocument } from "../pdf-shared/pdf-export.js";
import { acquireWorkers, cropCanvas, releaseWorkers } from "../pdf-shared/pdf-processing.js";
import { isSmallScreen, renderPageToCanvasWithViewport } from "../pdf-shared/pdf-renderer.js";
import { appendOriginalPdfPage } from "./auto-crop-export.js";

/**
 * @typedef {import('../pdf-scan/on-device-pdf-scan.js').ScanPanel} ScanPanel
 */

/** Rasterise one image file into a canvas, within the profile pixel budget. */
async function loadImageCanvas(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (_error) {
    bitmap = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Could not read image: ${file.name}`));
      };
      image.src = url;
    });
  }

  try {
    const width = bitmap.width || bitmap.naturalWidth;
    const height = bitmap.height || bitmap.naturalHeight;
    if (!width || !height) throw new Error(`Could not read image: ${file.name} (empty)`);

    const cap = AUTO_CROP.profile.maxPagePixels;
    const pixels = width * height;
    if (cap && pixels > cap) {
      throw new LocalPdfLimitError(
        `${file.name} is ${(pixels / 1_000_000).toFixed(1)} MP. The lossless on-device image limit is ${(cap / 1_000_000).toFixed(0)} MP; the image was not downscaled.`,
      );
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not create a canvas for the selected image.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    // ImageBitmap owns decoded pixel memory; release it even when drawing fails.
    if (typeof bitmap.close === "function") bitmap.close();
  }
}
// Scanner apps sometimes append a separate logo and text below the scan.
// Only ignore a recognized label in the lower right with a blank separator
// and no other marks to its left. Keep ordinary page numbers and footnotes.
export async function excludeScannerFooter(page, canvas, viewport) {
  const { width, height } = canvas;
  const { items } = await page.getTextContent();
  const label = items.find((item) => /^(scanned (with|by) )?camscanner$/i.test(item.str?.trim()));
  if (!label) return;
  const [x, y] = viewport.convertToViewportPoint(label.transform[4], label.transform[5]);
  if (x < width * 0.72 || y < height * 0.96 || y > height) return;

  const top = Math.floor(y - height * 0.033);
  const left = Math.floor(x - width * 0.055);
  const context = canvas.getContext("2d");
  const { data } = context.getImageData(0, top, width, height - top);
  for (let row = 0; row < height - top; row++) {
    const stop = row < height * 0.005 ? width : left;
    for (let col = 0; col < stop; col++) {
      const i = (row * width + col) * 4;
      if (Math.min(data[i], data[i + 1], data[i + 2]) < 240) return;
    }
  }
  // Only the measurement canvas changes. Export embeds the source PDF.
  context.fillStyle = "#fff";
  context.fillRect(left, top, width - left, height - top);
}

/** Convert a cropped pdf.js viewport rectangle back to source PDF coordinates. */
export function viewportCropToPdfBounds(viewport, cropBox, sourcePage) {
  const corners = [
    viewport.convertToPdfPoint(cropBox.x, cropBox.y),
    viewport.convertToPdfPoint(cropBox.x + cropBox.width, cropBox.y),
    viewport.convertToPdfPoint(cropBox.x, cropBox.y + cropBox.height),
    viewport.convertToPdfPoint(cropBox.x + cropBox.width, cropBox.y + cropBox.height),
  ];
  const pageBox = sourcePage.getCropBox();
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const left = Math.max(pageBox.x, Math.min(...xs));
  const right = Math.min(pageBox.x + pageBox.width, Math.max(...xs));
  const bottom = Math.max(pageBox.y, Math.min(...ys));
  const top = Math.min(pageBox.y + pageBox.height, Math.max(...ys));
  if (!(right > left && top > bottom)) {
    throw new Error("Detected crop rectangle falls outside the source PDF page.");
  }
  return { left, bottom, right, top };
}
/**
 * Crop + assemble every page.
 *
 * @param {object} options
 * @param {number} options.total pages to process
 * @param {(pageNumber: number) => Promise<HTMLCanvasElement>} options.renderAt
 * @param {ScanPanel} options.panel
 * @param {boolean} options.clean apply the white-paper photometry after cropping
 * @param {string} options.label what is being cropped (for the step log)
 * @returns {Promise<{bytes: Uint8Array, pageImages: Array<{dataUrl: string, width: number, height: number}>}>}
 */
async function assembleAutoCrop({ total, renderAt, panel, clean, label, preserveOriginalPdf = false, allowDistantRegions = false }) {
  const profile = AUTO_CROP.profile;
  const plan = scanPoolPlan({
    pageCount: total,
    hardwareConcurrency: navigator.hardwareConcurrency,
    smallScreen: isSmallScreen(),
    profile,
  });
  let workers = (await acquireWorkers(profile, plan.workers)).workers;
  if (!workers.length) {
    throw new EngineUnavailableError("Scan engine failed to start. Try again.");
  }

  panel.done(workers.length > 1
    ? `${workers.length} pages at once (${plan.reason})`
    : `1 page at a time (${plan.reason})`);
  logger.debug("auto-crop pool plan", {
    workers: workers.length, reason: plan.reason, pages: total,
  });

  /** Render + crop one page and always release its input canvas. */
  async function cropRenderedPage(pageNumber, worker) {
    const rendered = await renderAt(pageNumber);
    const canvas = rendered?.canvas || rendered;
    try {
      const cropped = await cropCanvas(canvas, worker, { clean, allowDistantRegions });
      return {
        canvas: cropped.canvas,
        cropBox: cropped.cropBox,
        viewport: rendered?.viewport || null,
        sourcePage: rendered?.sourcePage || null,
      };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  /** Wait for every page in a batch before recovering or discarding workers. */
  async function scanBatch(batch) {
    const results = await Promise.allSettled(
      batch.map((pageNumber, index) => cropRenderedPage(pageNumber, workers[index])),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return results.map((result) => result.value);
  }

  const pageImages = [];
  let index = 0;

  try {
    const output = await createOutputDocument();
    while (index < total) {
      const size = Math.max(1, workers.length);
      const batch = [];
      for (let at = 0; at < size && index + at < total; at += 1) batch.push(index + at + 1);

      panel.beginStep(batch.length > 1
        ? `Cropping pages ${batch[0]}\u2013${batch[batch.length - 1]} of ${total}\u2026`
        : `Cropping page ${batch[0]} of ${total}\u2026`);

      let scanned;
      try {
        scanned = await scanBatch(batch);
      } catch (error) {
        if (!error?.engineFault) throw error;
        // A worker's WASM module faulted (OpenCV assertion / out of memory).
        // Drop the pool, warm a single fresh worker and redo this batch with
        // it: a smaller pool is always a valid outcome.
        logger.warn("auto-crop pool faulted; retrying on one fresh worker", {
          message: error.message,
        });
        releaseWorkers(workers, { discard: true });
        workers = (await acquireWorkers(profile, 1)).workers;
        if (!workers.length) {
          throw new EngineUnavailableError(
            `${error.message}. The local scan could not recover \u2014 try again.`);
        }
        panel.done("Cropping engine faulted \u2014 restarting with 1 worker\u2026");
        scanned = [];
        for (const pageNumber of batch) {
          scanned.push(await cropRenderedPage(pageNumber, workers[0]));
        }
      }

      for (let at = 0; at < scanned.length; at += 1) {
        const result = scanned[at];
        const canvas = result.canvas;
        try {
          let preview;
          if (result.sourcePage && result.viewport && result.cropBox) {
            const bounds = viewportCropToPdfBounds(result.viewport, result.cropBox, result.sourcePage);
            try {
              preview = await appendOriginalPdfPage(
                output, result.sourcePage, bounds, canvas, {
                  jpegQuality: profile.jpegQuality,
                },
              );
            } catch (error) {
              throw new Error(
                `Page ${batch[at]} could not be exported without changing its original PDF quality: ${error?.message || String(error)}. No lower-quality raster export was generated.`,
                { cause: error },
              );
            }
          } else {
            if (preserveOriginalPdf) {
              throw new Error(
                `Page ${batch[at]} has no valid source-PDF crop metadata. Refusing to rasterize it because that could reduce original quality.`,
              );
            }
            // Image inputs are embedded as PNG, never JPEG-recompressed.
            // `source`: the page is the cropped image, not an A4 sheet.
            preview = await appendPage(output, canvas, {
              pageMode: profile.pageMode,
              drawBorder: false,
              imageFormat: "png",
              jpegQuality: profile.jpegQuality,
            });
          }
          pageImages.push(preview);
          panel.page(batch[at]);
          panel.progress(batch[at], total);
          panel.done(`Page ${batch[at]} cropped${preview.qualityPreserved ? " (original PDF content preserved)" : " (lossless PNG)"}`);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
      index += batch.length;
    }

    panel.beginStep("Building cropped PDF\u2026");
    panel.title("Assembling PDF\u2026");
    const bytes = await saveOutputDocument(output);
    panel.finishStep("Done! Cropped PDF ready");
    panel.title("Auto crop complete");
    logger.info("auto-crop scan finished", { pages: total, clean, source: label });
    return { bytes, pageImages };
  } finally {
    releaseWorkers(workers, { keepAlive: profile.useEngineLoader });
  }
}

/**
 * Auto-crop a PDF into a PDF whose pages are the cropped content.
 *
 * @param {File} file
 * @param {number|null} pageLimit null means "all pages"
 * @param {ScanPanel} panel
 */
export async function runAutoCropPdf(file, pageLimit, panel) {
  if (file.size > LIMITS.maxLocalPdfBytes) {
    throw new LocalPdfLimitError(
      `This PDF is larger than the ${Math.round(LIMITS.maxLocalPdfBytes / (1024 * 1024))} MB local-processing limit.`);
  }
  // PDF input is exported from its original page objects. The canvas is only
  // used to detect crop bounds and create the UI preview; no enhancement or
  // raster JPEG re-encoding is applied to the downloadable PDF.
  const clean = false;

  panel.title("Opening PDF\u2026");
  panel.beginStep("Loading PDF in browser\u2026");
  const source = await openPdfDocument(file);
  let originalPdf = null;
  try {
    try {
      const { PDFLib } = await ensurePdfEngine();
      const sourceBytes = new Uint8Array(await file.arrayBuffer());
      originalPdf = await PDFLib.PDFDocument.load(sourceBytes, { updateMetadata: false });
      if (originalPdf.getPageCount() !== source.numPages) {
        logger.warn("PDF page count differs between pdf.js and pdf-lib; refusing raster fallback to protect source quality");
        originalPdf = null;
      }
    } catch (error) {
      throw new Error(
        `This PDF could not be opened for source-quality-preserving export. No rasterized replacement was generated: ${error?.message || String(error)}`,
        { cause: error },
      );
    }
    if (!originalPdf) {
      throw new Error("This PDF could not be prepared for lossless source-page embedding. No lower-quality export was generated.");
    }
    panel.finishStep(`Found ${source.numPages} page(s)`);

    if (source.numPages > LIMITS.maxLocalPdfPages) {
      throw new LocalPdfLimitError(
        `This PDF has ${source.numPages} pages. Local processing supports up to ${LIMITS.maxLocalPdfPages} pages.`);
    }

    const total = pageLimit != null ? Math.min(source.numPages, pageLimit) : source.numPages;
    panel.showTotal(total);
    panel.title(`Auto-cropping ${total} page(s)…`);

    return await assembleAutoCrop({
      total,
      panel,
      clean,
      label: file.name,
      preserveOriginalPdf: true,
      allowDistantRegions: true,
      renderAt: async (pageNumber) => {
        const page = await source.getPage(pageNumber);
        try {
          const rendered = await renderPageToCanvasWithViewport(page, AUTO_CROP.profile);
          try {
            await excludeScannerFooter(page, rendered.canvas, rendered.viewport);
          } catch (error) {
            logger.debug("Keeping page footer because text inspection failed", error);
          }
          return {
            ...rendered,
            sourcePage: originalPdf?.getPage(pageNumber - 1) || null,
          };
        } finally {
          try {
            page.cleanup?.();
          } catch (error) {
            logger.debug("PDF page cleanup failed", error);
          }
        }
      },
    });
  } finally {
    try {
      if (typeof source.destroy === "function") await source.destroy();
    } catch (error) {
      logger.debug("PDF document cleanup failed", error);
    }
  }
}
/**
 * Auto-crop image files into one PDF (one page per cropped image).
 *
 * @param {File[]} files images, in page order
 * @param {ScanPanel} panel
 * @param {{clean?: boolean}} [options]
 */
export async function runAutoCropImages(files, panel, options = {}) {
  const clean = options.clean === true;
  if (!files.length) throw new LocalPdfLimitError("Select at least one image.");
  if (files.length > LIMITS.maxLocalPdfPages) {
    throw new LocalPdfLimitError(
      `Local processing supports up to ${LIMITS.maxLocalPdfPages} pages.`);
  }

  const totalBytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
  if (totalBytes > LIMITS.maxLocalPdfBytes) {
    const limitMb = Math.round(LIMITS.maxLocalPdfBytes / (1024 * 1024));
    throw new LocalPdfLimitError(
      `Selected images exceed the ${limitMb} MB local-processing limit. Select fewer or smaller images.`);
  }
  panel.title(`Auto-cropping ${files.length} image(s)\u2026`);
  panel.showTotal(files.length);

  return assembleAutoCrop({
    total: files.length,
    panel,
    clean,
    label: `${files.length} image(s)`,
    renderAt: (pageNumber) => loadImageCanvas(files[pageNumber - 1]),
  });
}
