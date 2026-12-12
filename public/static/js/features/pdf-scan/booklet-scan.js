/**
 * Front-9 / back-9 booklet builder (`/booklet`).
 *
 * Each 18-page group becomes two portrait A4 PDF pages. The cell order and
 * PDF coordinates intentionally match the original /scan-pdf imposition
 * implementation: pages are embedded separately into a 3x3 grid, not
 * flattened into one low-resolution sheet bitmap.
 *
 * This remains a layout-only flow: no scan worker or image enhancement runs.
 * Source pages are rendered at the same 200 DPI profile as /scan-pdf, then
 * embedded as individual lossless PNGs. Only the UI preview is composited.
 *
 * One rendered source canvas is alive at a time, keeping memory bounded.
 */

import { LIMITS, PDF_PROFILES } from "../../core/constants.js";
import { LocalPdfLimitError } from "../../core/errors.js";
import { logger } from "../../core/logger.js";
import { buildBookletPlan } from "./booklet-layout.js";
import { openPdfDocument } from "./pdf-engine.js";
import {
  beginImpositionSheet,
  createOutputDocument,
  saveOutputDocument,
} from "./pdf-export.js";
import { renderPageToCanvas } from "./pdf-renderer.js";

/**
 * The former /scan-pdf imposition branch rendered with PDF_PROFILES.full.
 * Keep its 200-DPI render scale and memory caps, but do not run the scan
 * worker: booklet output is layout-only and should not darken original ink.
 */
const BOOKLET_PROFILE = {
  ...PDF_PROFILES.full,
  name: "booklet",
  useEngineLoader: false,
  drawBorder: false,
};

/**
 * @typedef {import('./on-device-pdf-scan.js').ScanPanel} ScanPanel
 */

/**
 * Build a two-sided 9-up A4 PDF.
 *
 * @param {File} file
 * @param {ScanPanel} panel
 * @returns {Promise<{bytes: Uint8Array, pageImages: Array<{dataUrl: string, width: number, height: number}>}>}
 */
export async function runBookletImpose(file, panel) {
  if (file.size > LIMITS.maxLocalPdfBytes) {
    throw new LocalPdfLimitError(
      `This PDF is larger than the ${Math.round(LIMITS.maxLocalPdfBytes / (1024 * 1024))} MB local-processing limit.`,
    );
  }

  panel.title("Building booklet…");
  panel.beginStep("Loading PDF in browser…");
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

    const total = source.numPages;
    const groups = buildBookletPlan(total);
    panel.showTotal(total);
    panel.title(`Laying out ${total} page(s) on 9-up A4 sheets…`);

    const output = await createOutputDocument();
    const pageImages = [];
    let rendered = 0;

    for (const group of groups) {
      const sides = [
        { name: "front", pages: group.front },
        { name: "back", pages: group.back },
      ];

      for (const side of sides) {
        panel.beginStep(
          `Sheet ${side.name} for pages ${group.start}–${group.end} of ${total}…`,
        );

        // This creates the A4 PDF page first. Each source page is embedded
        // directly in its own cell at render resolution before its canvas is
        // released; no full-sheet raster is ever used for the PDF output.
        const sheet = beginImpositionSheet(output);
        try {
          for (let cell = 0; cell < side.pages.length; cell += 1) {
            const pageNumber = side.pages[cell];
            if (pageNumber === null) continue;

            const pdfPage = await source.getPage(pageNumber);
            let canvas = null;
            try {
              canvas = await renderPageToCanvas(pdfPage, BOOKLET_PROFILE);
              await sheet.addCell(canvas, cell);
            } finally {
              if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
              }
              try {
                pdfPage.cleanup?.();
              } catch (error) {
                logger.debug("booklet PDF page cleanup failed", error);
              }
            }

            rendered += 1;
            panel.page(pageNumber);
            panel.progress(rendered, total);
            panel.done(`Page ${pageNumber} placed on ${side.name} sheet`);
          }

          pageImages.push(sheet.finish());
        } finally {
          // The composite canvas exists only to make a small result preview.
          sheet.dispose();
        }
      }
    }

    panel.beginStep("Building PDF…");
    panel.title("Assembling PDF…");
    const bytes = await saveOutputDocument(output);
    panel.finishStep("Done! 9-up booklet ready");
    panel.title("Booklet complete");
    logger.info("booklet finished", {
      pages: total,
      sheets: pageImages.length,
      sourceDpi: BOOKLET_PROFILE.renderDpi,
      outputImages: "individual lossless PNGs",
    });
    return { bytes, pageImages };
  } finally {
    try {
      if (typeof source.destroy === "function") await source.destroy();
    } catch (error) {
      logger.debug("booklet PDF document cleanup failed", error);
    }
  }
}
