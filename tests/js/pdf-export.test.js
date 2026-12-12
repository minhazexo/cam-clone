/**
 * Regression tests for quality-preserving Auto Crop PDF export.
 *
 * PDF inputs must remain vector/source-page embedded: the detector's canvas
 * is only used to measure bounds and display previews.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { appendPage } from "../../public/static/js/features/pdf-shared/pdf-export.js";
import { appendOriginalPdfPage } from "../../public/static/js/features/auto-crop/auto-crop-export.js";
import { beginImpositionSheet } from "../../public/static/js/features/booklet/booklet-export.js";

const originalDocument = globalThis.document;

afterEach(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
});

function installPreviewCanvas() {
  globalThis.document = {
    createElement(name) {
      expect(name).toBe("canvas");
      return {
        width: 1,
        height: 1,
        getContext() {
          return { drawImage() {}, fillRect() {} };
        },
        toDataURL() {
          return "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAAB//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EAH/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EAH/2Q==";
        },
      };
    },
  };
}

describe("source-quality 9-up booklet export", () => {
  test("embeds original PDF page vectors and image XObjects instead of a sheet bitmap", async () => {
    installPreviewCanvas();

    const input = await PDFDocument.create();
    const sourcePage = input.addPage([200, 300]);
    const font = await input.embedFont(StandardFonts.Helvetica);
    sourcePage.drawText("DETAILS_MUST_REMAIN_VECTOR", { x: 18, y: 270, size: 11, font });
    const fixturePath = resolve(import.meta.dir, "..", "fixtures", "in_tilt_plain.png");
    const sourceImage = await input.embedPng(readFileSync(fixturePath));
    sourcePage.drawImage(sourceImage, { x: 20, y: 70, width: 160, height: 180 });

    const output = await PDFDocument.create();
    const sheet = beginImpositionSheet(output);
    try {
      await sheet.addEmbeddedPage(sourcePage, { width: 800, height: 1200 }, 0);
      sheet.finish();
    } finally {
      sheet.dispose();
    }

    const bytes = await output.save();
    const pdfText = Buffer.from(bytes).toString("latin1");

    // The page remains a Form XObject with its source image resource. A
    // flattened 1240x1754 sheet image would instead be one full-sheet image.
    expect(pdfText).toContain("/Subtype /Form");
    expect(pdfText).toMatch(/Image-[A-Za-z0-9]+/);
    // The Form retains a named reference to the original embedded image resource.
    expect(pdfText).not.toContain("/Width 1240");
    expect(pdfText).not.toContain("/Height 1754");

    const reopened = await PDFDocument.load(bytes);
    expect(reopened.getPageCount()).toBe(1);
    const size = reopened.getPage(0).getSize();
    expect(Math.round(size.width)).toBe(595);
    expect(Math.round(size.height)).toBe(842);
  });
});
describe("booklet JPEG source-pixel preservation", () => {
  test("retains the exact embedded JPEG byte stream through 9-up placement", async () => {
    installPreviewCanvas();
    const jpegBytes = readFileSync(resolve(import.meta.dir, "..", "..", "icon.jpg"));

    const sourceDraft = await PDFDocument.create();
    const sourcePageDraft = sourceDraft.addPage([300, 420]);
    const originalJpeg = await sourceDraft.embedJpg(jpegBytes);
    sourcePageDraft.drawImage(originalJpeg, { x: 0, y: 0, width: 300, height: 420 });
    const sourceBytes = await sourceDraft.save();
    const sourcePdf = await PDFDocument.load(sourceBytes);
    const sourcePage = sourcePdf.getPage(0);

    const output = await PDFDocument.create();
    const sheet = beginImpositionSheet(output);
    try {
      await sheet.addEmbeddedPage(
        sourcePage,
        { width: 800, height: 1120 },
        0,
        {
          pdfBounds: { left: 10, bottom: 20, right: 290, top: 400 },
          previewBounds: { x: 18, y: 20, width: 764, height: 1080 },
          trimmed: true,
        },
      );
      sheet.finish();
    } finally {
      sheet.dispose();
    }

    const outputBytes = await output.save();
    const outputText = Buffer.from(outputBytes).toString("latin1");

    // A source JPEG must survive as the exact same DCT stream. This catches
    // accidental PDF.js canvas rendering, JPEG recompression, and PNG rebuilds.
    expect(Buffer.from(outputBytes).includes(Buffer.from(jpegBytes))).toBe(true);
    expect(outputText).toContain("/DCTDecode");
    expect(outputText).toContain("/Subtype /Form");
  });
});
describe("appendOriginalPdfPage", () => {
  test("keeps source page vectors and embedded image XObjects in the A4 output", async () => {
    installPreviewCanvas();

    const input = await PDFDocument.create();
    const sourcePage = input.addPage([200, 300]);
    const font = await input.embedFont(StandardFonts.Helvetica);
    sourcePage.drawText("ORIGINAL_VECTOR_TEXT", { x: 24, y: 270, size: 10, font });

    const fixturePath = resolve(import.meta.dir, "..", "fixtures", "in_tilt_plain.png");
    const sourceImage = await input.embedPng(readFileSync(fixturePath));
    sourcePage.drawImage(sourceImage, { x: 20, y: 80, width: 160, height: 170 });

    const output = await PDFDocument.create();
    const previewCanvas = {
      width: 640,
      height: 960,
      toDataURL() { return "data:image/jpeg;base64,AA=="; },
    };
    const result = await appendOriginalPdfPage(
      output,
      sourcePage,
      { left: 10, bottom: 20, right: 190, top: 280 },
      previewCanvas,
      { marginRatio: 0.05 },
    );

    expect(result.qualityPreserved).toBe(true);
    expect(result.width).toBe(640);
    expect(result.height).toBe(960);

    const bytes = await output.save();
    const pdfText = Buffer.from(bytes).toString("latin1");
    expect(pdfText).toContain("/Subtype /Form");
    // The embedded Form XObject must retain a reference to the source page image.
    expect(pdfText).toMatch(/\/Image-[A-Za-z0-9]+ \d+ 0 R/);

    const reopened = await PDFDocument.load(bytes);
    expect(reopened.getPageCount()).toBe(1);
    const size = reopened.getPage(0).getSize();
    expect(Math.round(size.width)).toBe(595);
    expect(Math.round(size.height)).toBe(842);
  });

  test("exports image inputs as PNG rather than JPEG", async () => {
    installPreviewCanvas();
    const fixturePath = resolve(import.meta.dir, "..", "fixtures", "in_tilt_plain.png");
    const pngBytes = readFileSync(fixturePath);
    const sourceCanvas = {
      width: 800,
      height: 1100,
      toBlob(callback, type) {
        expect(type).toBe("image/png");
        callback(new Blob([pngBytes], { type }));
      },
    };
    const output = await PDFDocument.create();

    await appendPage(output, sourceCanvas, {
      pageMode: "a4-margin",
      drawBorder: false,
      imageFormat: "png",
      jpegQuality: 0.82,
      marginRatio: 0.05,
    });

    const bytes = await output.save();
    const pdfText = Buffer.from(bytes).toString("latin1");
    expect(pdfText).toContain("/Subtype /Image");
    expect(pdfText).not.toContain("/DCTDecode");
  });
  test("refuses rotated source pages instead of rasterizing them", async () => {
    installPreviewCanvas();
    const input = await PDFDocument.create();
    const sourcePage = input.addPage([200, 300]);
    sourcePage.setRotation(degrees(90));
    const output = await PDFDocument.create();

    await expect(appendOriginalPdfPage(
      output,
      sourcePage,
      { left: 0, bottom: 0, right: 200, top: 300 },
      { width: 20, height: 30, toDataURL() { return "data:image/jpeg;base64,AA=="; } },
    )).rejects.toThrow(/unrotated PDF page/);
  });
});
