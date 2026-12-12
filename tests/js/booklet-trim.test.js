import { describe, expect, test } from "bun:test";
import { detectPdfPageContentCrop } from "../../public/static/js/features/pdf-scan/booklet-trim.js";

describe("lossless booklet content-margin trim", () => {
  test("maps detected blank margins back to source PDF points with safety padding", () => {
    let detectorOptions = null;
    const detector = {
      detectContentBox(_rgba, width, height, options) {
        expect(width).toBe(100);
        expect(height).toBe(200);
        detectorOptions = options;
        return { x: 20, y: 40, width: 60, height: 120, cropped: true };
      },
    };
    const canvas = {
      width: 100,
      height: 200,
      getContext() {
        return { getImageData() { return { data: new Uint8ClampedArray(100 * 200 * 4) }; } };
      },
    };
    const viewport = {
      convertToPdfPoint(x, y) {
        return [10 + x * 2, 20 + (200 - y) * 1.5];
      },
    };
    const sourcePage = {
      getCropBox() { return { x: 10, y: 20, width: 200, height: 300 }; },
      getRotation() { return { angle: 0 }; },
    };

    const crop = detectPdfPageContentCrop(canvas, viewport, sourcePage, { detector });

    expect(crop.trimmed).toBe(true);
    expect(crop.pdfBounds).toEqual({
      left: 48,
      bottom: 77,
      right: 172,
      top: 263,
    });
    expect(crop.previewBounds).toEqual({
      x: 19,
      y: 38,
      width: 62,
      height: 124,
    });
    expect(detectorOptions).toEqual({ allowDistantRegions: true });
  });

  test("keeps the entire original page if detection reports no crop", () => {
    const canvas = {
      width: 20,
      height: 30,
      getContext() {
        return { getImageData() { return { data: new Uint8ClampedArray(20 * 30 * 4) }; } };
      },
    };
    const sourcePage = {
      getCropBox() { return { x: 5, y: 7, width: 200, height: 300 }; },
      getRotation() { return { angle: 0 }; },
    };
    const crop = detectPdfPageContentCrop(
      canvas,
      { convertToPdfPoint(x, y) { return [x, y]; } },
      sourcePage,
      { detector: { detectContentBox() { return { x: 0, y: 0, width: 20, height: 30, cropped: false }; } } },
    );

    expect(crop.trimmed).toBe(false);
    expect(crop.pdfBounds).toEqual({ left: 5, bottom: 7, right: 205, top: 307 });
    expect(crop.previewBounds).toEqual({ x: 0, y: 0, width: 20, height: 30 });
  });

  test("keeps rotated pages unchanged until their crop transform is explicitly supported", () => {
    const canvas = {
      width: 20,
      height: 30,
      getContext() { throw new Error("should not read the canvas"); },
    };
    const sourcePage = {
      getCropBox() { return { x: 0, y: 0, width: 200, height: 300 }; },
      getRotation() { return { angle: 90 }; },
    };
    const crop = detectPdfPageContentCrop(
      canvas,
      {},
      sourcePage,
      { detector: { detectContentBox() { throw new Error("should not run"); } } },
    );

    expect(crop.trimmed).toBe(false);
    expect(crop.pdfBounds).toEqual({ left: 0, bottom: 0, right: 200, top: 300 });
  });
});
