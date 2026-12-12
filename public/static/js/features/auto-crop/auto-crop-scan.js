/**
 * Auto-crop scan pipeline (`/auto-crop`).
 *
 * One idea: find the real content of every page, cut the blank paper around
 * it, then place the content on a uniform A4 sheet with a small margin.
 *
 *   PDF   -> pdf.js renders each page at the `AUTO_CROP.profile` DPI
 *   image -> decoded into a canvas at the same pixel budget
 *     -> scan worker `mode: "crop"` (crop-detect.js + optional photometry)
 *     -> pdf-lib appends an A4 page, aspect-fit inside the margin
 *
 * Pages are processed in chunks of N (the worker pool size), one worker per
 * page, and appended strictly in document order — same scheduling model as
 * `pdf-scan/on-device-pdf-scan.js`. Nothing is uploaded.
 */

import { AUTO_CROP, LIMITS, scanPoolPlan } from "../../core/constants.js";
import { EngineUnavailableError, LocalPdfLimitError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { openPdfDocument } from "../pdf-scan/pdf-engine.js";
import { appendPage, createOutputDocument, saveOutputDocument } from "../pdf-scan/pdf-export.js";
import { acquireWorkers, cropCanvas, releaseWorkers } from "../pdf-scan/pdf-processing.js";
import { isSmallScreen, renderPageToCanvas } from "../pdf-scan/pdf-renderer.js";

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
    const scale = cap ? Math.min(1, Math.sqrt(cap / (width * height))) : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not create a canvas for the selected image.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    // ImageBitmap owns decoded pixel memory; release it even when drawing fails.
    if (typeof bitmap.close === "function") bitmap.close();
  }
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
async function assembleAutoCrop({ total, renderAt, panel, clean, label }) {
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
    const canvas = await renderAt(pageNumber);
    try {
      return await cropCanvas(canvas, worker, { clean });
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
        const canvas = scanned[at];
        try {
          const preview = await appendPage(output, canvas, {
            pageMode: profile.pageMode,
            drawBorder: profile.drawBorder,
            jpegQuality: profile.jpegQuality,
            marginRatio: AUTO_CROP.marginRatio,
          });
          pageImages.push(preview);
          panel.page(batch[at]);
          panel.progress(batch[at], total);
          panel.done(`Page ${batch[at]} of ${total} cropped`);
        } finally {
          // Release each cropped canvas even if encoding or PDF embedding fails.
          canvas.width = 0;
          canvas.height = 0;
        }
      }
      index += batch.length;
    }

    panel.beginStep("Building A4 PDF\u2026");
    panel.title("Assembling PDF\u2026");
    const bytes = await saveOutputDocument(output);
    panel.finishStep("Done! A4 PDF ready");
    panel.title("Auto crop complete");
    logger.info("auto-crop scan finished", { pages: total, clean, source: label });
    return { bytes, pageImages };
  } finally {
    releaseWorkers(workers, { keepAlive: profile.useEngineLoader });
  }
}

/**
 * Auto-crop a PDF into an A4 PDF.
 *
 * @param {File} file
 * @param {number|null} pageLimit null means "all pages"
 * @param {ScanPanel} panel
 * @param {{clean?: boolean}} [options]
 */
export async function runAutoCropPdf(file, pageLimit, panel, options = {}) {
  if (file.size > LIMITS.maxLocalPdfBytes) {
    throw new LocalPdfLimitError(
      `This PDF is larger than the ${Math.round(LIMITS.maxLocalPdfBytes / (1024 * 1024))} MB local-processing limit.`);
  }
  const clean = options.clean !== false;

  panel.title("Opening PDF\u2026");
  panel.beginStep("Loading PDF in browser\u2026");
  const source = await openPdfDocument(file);
  try {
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
      renderAt: async (pageNumber) => {
        const page = await source.getPage(pageNumber);
        try {
          return await renderPageToCanvas(page, AUTO_CROP.profile);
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
 * Auto-crop image files into one A4 PDF (one page per image).
 *
 * @param {File[]} files images, in page order
 * @param {ScanPanel} panel
 * @param {{clean?: boolean}} [options]
 */
export async function runAutoCropImages(files, panel, options = {}) {
  const clean = options.clean !== false;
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
