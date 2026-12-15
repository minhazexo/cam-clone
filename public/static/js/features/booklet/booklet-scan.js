/**
 * Front-9 / back-9 booklet builder (`/booklet`).
 *
 * The downloadable PDF is built from the original PDF page objects. Each
 * source page is embedded as a Form XObject and placed in its A4 cell. Text,
 * vector paths and existing image XObjects are not rasterized or recompressed.
 *
 * pdf.js renders a separate preview canvas for the results grid only. That
 * preview is never used as the downloaded PDF artwork.
 *
 * One source page is embedded at a time, keeping rendering memory bounded.
 */

import { LIMITS, PDF_PROFILES } from "../../core/constants.js";
import { LocalPdfLimitError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { ensurePdfEngine, openPdfDocument } from "../pdf-shared/pdf-engine.js";
import { createOutputDocument, saveOutputDocument } from "../pdf-shared/pdf-export.js";
import { renderPageToCanvasWithViewport } from "../pdf-shared/pdf-renderer.js";
import { beginImpositionSheet } from "./booklet-export.js";
import { buildBookletPlan } from "./booklet-layout.js";

/**
 * The render is used only to draw the small results preview and to measure
 * blank margins. Actual PDF cells are embedded from the original PDF objects
 * at their native vector/image resolution, so this render DPI cannot reduce
 * downloadable detail.
 *
 * 150 DPI gives a 1240x1754 canvas: one 3x3 cell is 413x585 px, which is the
 * sheet preview size, so a page is drawn almost one to one. 300 DPI took four
 * times longer per page and looked the same in the grid.
 */
const BOOKLET_PREVIEW_PROFILE = {
  ...PDF_PROFILES.full,
  name: "bookletPreview",
  renderDpi: 150,
  maxPagePixels: 12000000,
  useEngineLoader: false,
  drawBorder: false,
};

/**
 * @typedef {import('./on-device-pdf-scan.js').ScanPanel} ScanPanel
 */

/**
 * Build a two-sided 9-up A4 PDF without flattening/recompressing source pages.
 *
 * @param {File} file
 * @param {ScanPanel} panel
 * @param {number|null} [pageLimit=null] optional page count selected in /scan-pdf
 * @returns {Promise<{bytes: Uint8Array, pageImages: Array<{dataUrl: string, width: number, height: number}>}>}
 */
export async function runBookletImpose(file, panel, pageLimit = null) {
  if (file.size > LIMITS.maxLocalPdfBytes) {
    throw new LocalPdfLimitError(
      `This PDF is larger than the ${Math.round(LIMITS.maxLocalPdfBytes / (1024 * 1024))} MB local-processing limit.`,
    );
  }

  panel.title("Building booklet…");
  panel.beginStep("Loading original PDF…");

  const source = await openPdfDocument(file);
  try {
    panel.finishStep(`Found ${source.numPages} page(s)`);

    if (source.numPages > LIMITS.maxLocalPdfPages) {
      throw new LocalPdfLimitError(
        `This PDF has ${source.numPages} pages. Local processing supports up to ${LIMITS.maxLocalPdfPages} pages.`,
      );
    }
    if (source.numPages < 1) {
      throw new LocalPdfLimitError("The selected PDF does not contain any pages.");
    }

    // Load the original source with pdf-lib. The page objects/resources are
    // embedded in the output; pdf.js canvases below are previews only.
    const { PDFLib } = await ensurePdfEngine();
    const sourceBytes = new Uint8Array(await file.arrayBuffer());
    const sourcePdf = await PDFLib.PDFDocument.load(sourceBytes, {
      updateMetadata: false,
    });
    if (sourcePdf.getPageCount() !== source.numPages) {
      throw new Error(
        "The PDF page parsers disagree about the page count. Booklet export stopped to avoid a partial or altered-quality file.",
      );
    }
    const sourcePages = sourcePdf.getPages();

    if (pageLimit !== null && (!Number.isInteger(pageLimit) || pageLimit < 1)) {
      throw new LocalPdfLimitError("The booklet page limit must be a positive whole number.");
    }

    // Keep the existing /scan-pdf page-limit picker contract. A selected
    // subset is imposed by its own 18-page groups; null means all source pages.
    const total = pageLimit === null
      ? source.numPages
      : Math.min(source.numPages, pageLimit);
    const groups = buildBookletPlan(total);
    panel.showTotal(total);
    panel.title(`Placing ${total} original PDF pages on 9-up A4 sheets…`);

    const output = await createOutputDocument();
    const pageImages = [];
    let placed = 0;

    for (const group of groups) {
      const sides = [
        { name: "front", pages: group.front },
        { name: "back", pages: group.back },
      ];

      for (const side of sides) {
        panel.beginStep(
          `Sheet ${side.name} for pages ${group.start}–${group.end} of ${total}…`,
        );

        const sheet = beginImpositionSheet(output);
        try {
          for (let cell = 0; cell < side.pages.length; cell += 1) {
            const pageNumber = side.pages[cell];
            if (pageNumber === null) continue;

            const pdfJsPage = await source.getPage(pageNumber);
            let previewCanvas = null;
            try {
              const rendered = await renderPageToCanvasWithViewport(
                pdfJsPage,
                BOOKLET_PREVIEW_PROFILE,
              );
              previewCanvas = rendered.canvas;

              // The whole source page is embedded, unchanged. The booklet only
              // puts it in its 3x3 cell: no crop, no margin trim and no second
              // resample, so the page keeps the quality of the dropped PDF.
              const sourcePage = sourcePages[pageNumber - 1];
              await sheet.addEmbeddedPage(sourcePage, previewCanvas, cell);
            } finally {
              if (previewCanvas) {
                previewCanvas.width = 0;
                previewCanvas.height = 0;
              }
              try {
                pdfJsPage.cleanup?.();
              } catch (error) {
                logger.debug("booklet PDF.js page cleanup failed", error);
              }
            }

            placed += 1;
            panel.page(pageNumber);
            panel.progress(placed, total);
            panel.done(`Original page ${pageNumber} placed unchanged`);
          }

          pageImages.push(sheet.finish());
        } finally {
          // Preview canvas only; the PDF contains independently embedded
          // source-page Form XObjects and does not depend on this bitmap.
          sheet.dispose();
        }
      }
    }

    panel.beginStep("Saving source-quality PDF…");
    panel.title("Assembling booklet…");
    const bytes = await saveOutputDocument(output);
    panel.finishStep("Done! Original PDF pages placed unchanged");
    panel.title("Booklet complete");

    logger.info("booklet finished", {
      pages: total,
      sheets: pageImages.length,
      output: "whole original PDF pages embedded in order; no crop, no recompression",
      rasterFallback: false,
    });
    return { bytes, pageImages };
  } finally {
    try {
      if (typeof source.destroy === "function") await source.destroy();
    } catch (error) {
      logger.debug("booklet PDF.js document cleanup failed", error);
    }
  }
}
