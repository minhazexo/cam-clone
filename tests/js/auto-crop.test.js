/**
 * Unit tests for the Auto Crop content-box detector (bun test).
 *
 * `crop-detect.js` is pure JS (no OpenCV), so the exact behaviour of the
 * `/auto-crop` page can be tested outside the browser: paper estimation, the
 * frame skip, the noise guard and the colour rule.
 *
 * Run: bun test tests/js
 */

import { describe, expect, test } from "bun:test";

import { AUTO_CROP } from "../../public/static/js/core/constants.js";
import cropDetect from "../../public/static/js/workers/crop-detect.js";
import { excludeScannerFooter, viewportCropToPdfBounds } from "../../public/static/js/features/auto-crop/auto-crop-scan.js";

const { detectContentBox } = cropDetect;

const WHITE = 255;

/** A blank RGBA page (opaque white by default). */
function blankPage(width, height, value = WHITE) {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = value;
    pixels[i + 1] = value;
    pixels[i + 2] = value;
    pixels[i + 3] = 255;
  }
  return pixels;
}

/** Fill an inclusive rectangle with one colour. */
function fillRect(pixels, width, x0, y0, x1, y1, r, g, b) {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * width + x) * 4;
      pixels[i] = r;
      pixels[i + 1] = g;
      pixels[i + 2] = b;
    }
  }
}

describe("detectContentBox", () => {
  test("crops to the content block without padding", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    fillRect(pixels, width, 80, 120, 319, 379, 20, 20, 20);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect([box.x, box.y, box.width, box.height]).toEqual([80, 120, 240, 260]);
    expect(box.x).toBeLessThanOrEqual(80);
    expect(box.y).toBeLessThanOrEqual(120);
    expect(box.x + box.width).toBeGreaterThanOrEqual(320);
    expect(box.y + box.height).toBeGreaterThanOrEqual(380);
    expect(box.width).toBeLessThan(280);
    expect(box.height).toBeLessThan(300);
  });

  test("keeps disconnected headings, body text and footers in one crop", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    fillRect(pixels, width, 110, 35, 289, 54, 20, 20, 20);   // heading
    fillRect(pixels, width, 70, 170, 329, 339, 20, 20, 20);  // body block
    fillRect(pixels, width, 105, 415, 294, 434, 20, 20, 20); // footer

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeLessThanOrEqual(70);
    expect(box.y).toBeLessThanOrEqual(35);
    expect(box.x + box.width).toBeGreaterThanOrEqual(330);
    expect(box.y + box.height).toBeGreaterThanOrEqual(435);
  });

  test("ignores a small isolated speck when a real content block exists", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    fillRect(pixels, width, 80, 100, 319, 399, 20, 20, 20);
    fillRect(pixels, width, 12, 20, 14, 22, 0, 0, 0);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeGreaterThan(50);
    expect(box.y).toBeGreaterThan(70);
    expect(box.x + box.width).toBeLessThan(350);
    expect(box.y + box.height).toBeLessThan(430);
  });

  test("keeps distant columns and separated sections on one PDF page", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    fillRect(pixels, width, 25, 70, 125, 95, 20, 20, 20);     // heading on the left
    fillRect(pixels, width, 55, 150, 205, 350, 20, 20, 20);   // main body
    fillRect(pixels, width, 275, 165, 365, 325, 20, 20, 20);  // far-right column
    fillRect(pixels, width, 260, 405, 350, 430, 20, 20, 20);  // separate footer

    const box = detectContentBox(pixels, width, height, { allowDistantRegions: true });

    expect(box.cropped).toBe(true);
    expect(box.x).toBeLessThanOrEqual(25);
    expect(box.x + box.width).toBeGreaterThanOrEqual(365);
    expect(box.y).toBeLessThanOrEqual(70);
    expect(box.y + box.height).toBeGreaterThanOrEqual(430);
  });

  test("rejects distant neighbouring-page content in camera-image mode", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    fillRect(pixels, width, 80, 120, 239, 379, 20, 20, 20);  // target page
    fillRect(pixels, width, 300, 140, 379, 359, 20, 20, 20); // neighbouring sheet

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeLessThanOrEqual(80);
    expect(box.x + box.width).toBeLessThan(260);
  });
  test("removes a repeated spiral binding run without cropping the page text", () => {
    const width = 1200;
    const height = 1500;
    const pixels = blankPage(width, height);

    // A dense notebook page body is separated from the binding by a broad gap.
    fillRect(pixels, width, 140, 120, 1049, 1409, 20, 20, 20);

    // Thin, repeated rings near the right edge mimic a notebook spiral.
    for (let y = 35; y < 1470; y += 58) {
      fillRect(pixels, width, 1140, y, 1181, y, 20, 20, 20);
      fillRect(pixels, width, 1140, y + 19, 1181, y + 19, 20, 20, 20);
      fillRect(pixels, width, 1140, y, 1140, y + 19, 20, 20, 20);
      fillRect(pixels, width, 1181, y, 1181, y + 19, 20, 20, 20);
    }

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeLessThanOrEqual(140);
    expect(box.x + box.width).toBeLessThan(1120);
  });
  test("suppresses repeated notebook ruling rows for crop bounds", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);

    // Regular full-width notebook rules create a false full-page bounding box.
    for (let y = 70; y <= 430; y += 40) {
      fillRect(pixels, width, 0, y, width - 1, y, 80, 80, 80);
    }

    // Handwriting is represented by separated word/stroke blocks between rules.
    for (let line = 0; line < 8; line += 1) {
      const y = 90 + line * 40;
      fillRect(pixels, width, 80, y, 145, y + 7, 20, 20, 20);
      fillRect(pixels, width, 165, y, 230, y + 7, 20, 20, 20);
    }

    const original = pixels.slice();
    const box = detectContentBox(pixels, width, height);

    expect(pixels).toEqual(original);
    expect(box.cropped).toBe(true);
    expect(box.x).toBeGreaterThan(50);
    expect(box.x + box.width).toBeGreaterThanOrEqual(230);
    expect(box.x + box.width).toBeLessThan(250);
  });

  test("keeps a single long graph axis instead of treating it as notebook ruling", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    fillRect(pixels, width, 20, 250, 379, 251, 20, 20, 20);
    fillRect(pixels, width, 100, 150, 101, 350, 20, 20, 20);
    fillRect(pixels, width, 105, 170, 290, 330, 30, 30, 30);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeLessThanOrEqual(20);
    expect(box.x + box.width).toBeGreaterThanOrEqual(380);
  });

  test("preserves a table grid with overlapping vertical separators", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);

    for (let y = 80; y <= 400; y += 40) {
      fillRect(pixels, width, 35, y, 365, y + 1, 20, 20, 20);
    }
    fillRect(pixels, width, 150, 80, 151, 400, 20, 20, 20);
    fillRect(pixels, width, 260, 80, 261, 400, 20, 20, 20);
    fillRect(pixels, width, 55, 120, 125, 130, 20, 20, 20);
    fillRect(pixels, width, 175, 190, 245, 200, 20, 20, 20);
    fillRect(pixels, width, 280, 320, 345, 330, 20, 20, 20);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeLessThanOrEqual(35);
    expect(box.x + box.width).toBeGreaterThanOrEqual(365);
    expect(box.y).toBeLessThanOrEqual(80);
    expect(box.y + box.height).toBeGreaterThanOrEqual(400);
  });
  test("returns the whole page when the content is already full-bleed", () => {
    const width = 300;
    const height = 400;
    const pixels = blankPage(width, height, 40);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(false);
    expect([box.x, box.y, box.width, box.height]).toEqual([0, 0, width, height]);
  });

  test("ignores a thin scan frame around the page", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    // A 2 px black frame, like the one a previous scan draws.
    fillRect(pixels, width, 0, 0, width - 1, 1, 0, 0, 0);
    fillRect(pixels, width, 0, height - 2, width - 1, height - 1, 0, 0, 0);
    fillRect(pixels, width, 0, 0, 1, height - 1, 0, 0, 0);
    fillRect(pixels, width, width - 2, 0, width - 1, height - 1, 0, 0, 0);
    fillRect(pixels, width, 100, 150, 299, 349, 25, 25, 25);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeGreaterThanOrEqual(90);
    expect(box.y).toBeGreaterThanOrEqual(140);
    expect(box.x + box.width).toBeLessThanOrEqual(310);
    expect(box.y + box.height).toBeLessThanOrEqual(360);
  });

  test("ignores a frame that sits inside a blank margin", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    // Real PDF page images keep a few blank pixels outside a dark border;
    // that gap used to hide the frame and kept the box on the whole page.
    const off = 3;
    fillRect(pixels, width, off, off, width - 1 - off, off + 1, 0, 0, 0);
    fillRect(pixels, width, off, height - 2 - off, width - 1 - off, height - 1 - off, 0, 0, 0);
    fillRect(pixels, width, off, off, off + 1, height - 1 - off, 0, 0, 0);
    fillRect(pixels, width, width - 2 - off, off, width - 1 - off, height - 1 - off, 0, 0, 0);
    fillRect(pixels, width, 100, 150, 299, 349, 25, 25, 25);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.x).toBeGreaterThanOrEqual(90);
    expect(box.y).toBeGreaterThanOrEqual(140);
    expect(box.x + box.width).toBeLessThanOrEqual(310);
    expect(box.y + box.height).toBeLessThanOrEqual(360);
  });

  test("crops a short line smaller than one percent of the page", () => {
    const pixels = blankPage(600, 800);
    fillRect(pixels, 600, 200, 300, 399, 311, 20, 20, 20);
    const box = detectContentBox(pixels, 600, 800);
    expect([box.x, box.y, box.width, box.height]).toEqual([200, 300, 200, 12]);
  });

  test("does not crop a page that only holds a tiny speck", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    fillRect(pixels, width, 200, 250, 202, 252, 0, 0, 0);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(false);
  });

  test("counts saturated colour even when it is as bright as the paper", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    // Luma ~243 (above the ink threshold) but clearly coloured.
    fillRect(pixels, width, 60, 80, 339, 419, 255, 245, 200);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.width).toBeLessThan(width);
  });

  test("works on a grey page: paper is estimated, not assumed to be white", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height, 220);
    fillRect(pixels, width, 50, 60, 349, 439, 30, 30, 30);

    const box = detectContentBox(pixels, width, height);

    expect(box.cropped).toBe(true);
    expect(box.background).toBeGreaterThan(200);
    expect(box.width).toBeLessThan(width);
  });

  test("finds faint strokes across a shadow gradient without keeping the shadow", () => {
    const width = 600;
    const height = 800;
    const pixels = blankPage(width, height);
    for (let x = 0; x < width; x++) {
      const paper = 150 + Math.floor(100 * x / width);
      fillRect(pixels, width, x, 0, x, height - 1, paper, paper, paper);
      if (x < 120 || x >= 480) continue;
      for (let y = 140; y <= 640; y += 25) {
        const ink = paper - 35;
        fillRect(pixels, width, x, y, x, y + 2, ink, ink, ink);
      }
    }
    const before = pixels.slice();
    const box = detectContentBox(pixels, width, height);
    expect([box.x, box.y, box.width, box.height]).toEqual([120, 140, 360, 503]);
    expect(pixels).toEqual(before);
  });

  test("keeps a faint PDF footer below dark text and rejects background grain", () => {
    const width = 400;
    const height = 500;
    const pixels = blankPage(width, height);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels.fill(235 + ((i * 7) % 17), i, i + 3);
    }
    fillRect(pixels, width, 100, 80, 299, 300, 25, 25, 25);
    fillRect(pixels, width, 165, 450, 234, 453, 211, 211, 211);
    const box = detectContentBox(pixels, width, height, { allowDistantRegions: true });
    expect(box.y + box.height).toBe(454);
    expect(box.x).toBe(100);
  });

  test("keeps the entire edge when a diagram extends into the frame band", () => {
    const pixels = blankPage(600, 800);
    fillRect(pixels, 600, 0, 150, 400, 500, 30, 30, 30);
    const box = detectContentBox(pixels, 600, 800);
    expect(box.x).toBe(0);
    expect(box.width).toBe(401);
  });

  test("follows strokes partway into the frame band on opposing edges", () => {
    const pixels = blankPage(600, 800);
    fillRect(pixels, 600, 4, 100, 596, 650, 10, 10, 10);
    const box = detectContentBox(pixels, 600, 800);
    expect([box.x, box.y, box.width, box.height]).toEqual([4, 100, 593, 551]);
  });

  test("ignores connected spiral loops on either side without losing inset notes", () => {
    for (const x of [0, 580]) {
      const pixels = blankPage(600, 800);
      for (let y = 20; y < 770; y += 20) {
        fillRect(pixels, 600, x, y, x + 19, y + 9, 20, 20, 20);
      }
      fillRect(pixels, 600, x + 10, 20, x + 11, 779, 20, 20, 20);
      fillRect(pixels, 600, 90, 140, 500, 699, 10, 10, 10);
      const box = detectContentBox(pixels, 600, 800, { allowDistantRegions: true });
      expect([box.x, box.y, box.width, box.height]).toEqual([90, 140, 411, 560]);
    }
  });

  test("retains dark writing above and across printed notebook rules", () => {
    const pixels = blankPage(600, 800);
    fillRect(pixels, 600, 60, 30, 63, 770, 130, 190, 225);
    fillRect(pixels, 600, 0, 105, 599, 108, 130, 190, 225);
    fillRect(pixels, 600, 42, 70, 225, 83, 35, 35, 35);
    fillRect(pixels, 600, 80, 130, 500, 690, 20, 20, 20);
    const box = detectContentBox(pixels, 600, 800, { allowDistantRegions: true });
    expect([box.x, box.y, box.width, box.height]).toEqual([42, 70, 459, 621]);
  });

  test("removes partial inset coils on either side and keeps nearby handwriting", () => {
    for (const x of [32, 730]) {
      const pixels = blankPage(800, 1100);
      // Only the top half has visible loops. Some extend past the old 6.5% limit.
      for (let y = 24; y < 520; y += 30) {
        fillRect(pixels, 800, x, y, x + 37, y + 11, 12, 12, 12);
      }
      fillRect(pixels, 800, x + 16, 24, x + 17, 531, 35, 35, 35);
      fillRect(pixels, 800, 101, 120, 699, 979, 25, 25, 25);
      const box = detectContentBox(pixels, 800, 1100, { allowDistantRegions: true });
      expect([box.x, box.y, box.width, box.height]).toEqual([101, 120, 599, 860]);
    }
  });

  test("keeps an inset vertical diagram axis without a repeated binding pattern", () => {
    const pixels = blankPage(800, 1100);
    fillRect(pixels, 800, 110, 100, 670, 900, 20, 20, 20);
    fillRect(pixels, 800, 730, 100, 736, 900, 20, 20, 20);
    const box = detectContentBox(pixels, 800, 1100, { allowDistantRegions: true });
    expect(box.x + box.width).toBe(737);
  });

  test("filters an isolated raster badge and streak but protects a real footer", () => {
    const pixels = blankPage(800, 1100);
    for (let y = 80; y <= 880; y += 40) {
      fillRect(pixels, 800, 112, y, 680, y + 8, 25, 25, 25);
    }
    fillRect(pixels, 800, 29, 450, 32, 710, 45, 45, 45);
    fillRect(pixels, 800, 650, 1040, 679, 1064, 0, 0, 0);
    fillRect(pixels, 800, 656, 1047, 673, 1056, 255, 255, 255);
    fillRect(pixels, 800, 650, 1065, 679, 1069, 150, 150, 150);
    fillRect(pixels, 800, 685, 1050, 770, 1059, 20, 20, 20);
    const options = { allowDistantRegions: true };
    const box = detectContentBox(pixels, 800, 1100, options);
    expect([box.x, box.y, box.width, box.height]).toEqual([112, 80, 569, 809]);
    fillRect(pixels, 800, 104, 1045, 200, 1060, 40, 40, 40);
    const withFooter = detectContentBox(pixels, 800, 1100, options);
    expect(withFooter.y + withFooter.height).toBeGreaterThanOrEqual(1061);
  });

  test("rejects an undersized pixel buffer", () => {
    expect(() => detectContentBox(new Uint8Array(16), 10, 10))
      .toThrow(/expected 400 bytes/);
  });
});

describe("scanner footer measurement", () => {
  test("requires an isolated scanner label and preserves other footer content", async () => {
    const data = new Uint8ClampedArray(400 * 32 * 4).fill(255);
    const cleared = [];
    const context = {
      getImageData: () => ({ data }),
      fillRect: (...rect) => cleared.push(rect),
    };
    const canvas = { width: 400, height: 500, getContext: () => context };
    const viewport = { convertToViewportPoint: () => [350, 485] };
    const item = { str: "Page 10", transform: [1, 0, 0, 1, 350, 15] };
    const page = { getTextContent: async () => ({ items: [item] }) };
    await excludeScannerFooter(page, canvas, viewport);
    item.str = "CamScanner";
    data[400 * 4 * 15] = 0;
    await excludeScannerFooter(page, canvas, viewport);
    expect(cleared).toHaveLength(0);
    data.fill(255);
    await excludeScannerFooter(page, canvas, viewport);
    expect(cleared).toEqual([[328, 468, 72, 32]]);
  });
});

describe("PDF crop coordinate mapping", () => {
  test("maps rendered crop pixels back to PDF user-space coordinates", () => {
    const viewport = {
      convertToPdfPoint(x, y) {
        return [x / 3, 300 - y / 3];
      },
    };
    const sourcePage = {
      getCropBox() { return { x: 0, y: 0, width: 200, height: 300 }; },
    };

    const bounds = viewportCropToPdfBounds(
      viewport,
      { x: 30, y: 60, width: 300, height: 600 },
      sourcePage,
    );

    expect(bounds).toEqual({ left: 10, bottom: 80, right: 110, top: 280 });
  });

  test("clamps viewport crop bounds to the source page crop box", () => {
    const viewport = { convertToPdfPoint(x, y) { return [x, 300 - y]; } };
    const sourcePage = {
      getCropBox() { return { x: 10, y: 20, width: 180, height: 260 }; },
    };
    const bounds = viewportCropToPdfBounds(
      viewport,
      { x: 0, y: 0, width: 250, height: 350 },
      sourcePage,
    );
    expect(bounds).toEqual({ left: 10, bottom: 20, right: 190, top: 280 });
  });
});
describe("auto-crop profile", () => {
  test("keeps each cropped page at its own size with no sheet and no frame", () => {
    expect(AUTO_CROP.profile.pageMode).toBe("source");
    expect(AUTO_CROP.profile.drawBorder).toBe(false);
    expect(AUTO_CROP.profile.renderDpi).toBe(300);
    // No A4 sheet is added after the crop, so there is no sheet margin.
    expect(AUTO_CROP.marginRatio).toBeUndefined();
  });
});
