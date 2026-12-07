/**
 * Worker protocol test (bun test).
 *
 * `enhanceCanvas` is the only place that talks to a scan worker, so the mode
 * it forwards is what decides whether a page runs the photometry-only `flat`
 * path (rendered PDF pages) or the full photo pipeline. The page tests in
 * docs/TESTING.md cannot see the postMessage payload, so it is pinned here
 * with a fake worker.
 *
 * Run: bun test tests/js
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { enhanceCanvas } from "../../static/js/features/pdf-scan/pdf-processing.js";

const realImageData = globalThis.ImageData;

/** A canvas whose pixels are an RGBA buffer of `width * height` zeros. */
function fakeCanvas(width = 4, height = 2) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const canvas = {
    width,
    height,
    putCalls: [],
    getContext: () => ({
      getImageData: () => ({ data: pixels, width, height }),
      putImageData: (image) => canvas.putCalls.push(image),
    }),
  };
  return canvas;
}

/** A worker that records what it was sent and echoes the pixels back. */
function fakeWorker() {
  const worker = {
    sent: [],
    onmessage: null,
    onerror: null,
    postMessage(message) {
      worker.sent.push(message);
      worker.onmessage({
        data: { width: message.width, height: message.height, pixels: message.pixels },
      });
    },
  };
  return worker;
}

beforeEach(() => {
  // Bun has no DOM: `enhanceCanvas` only needs `ImageData` to re-wrap the
  // worker's reply, so a minimal stand-in is enough.
  if (realImageData === undefined) {
    globalThis.ImageData = class ImageData {
      constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    };
  }
});

afterEach(() => {
  if (realImageData === undefined) delete globalThis.ImageData;
  else globalThis.ImageData = realImageData;
});

describe("enhanceCanvas worker protocol", () => {
  test('sends mode "flat" when asked for it', async () => {
    const worker = fakeWorker();
    const canvas = fakeCanvas();
    await enhanceCanvas(canvas, worker, "flat");

    expect(worker.sent).toHaveLength(1);
    expect(worker.sent[0].mode).toBe("flat");
    expect(worker.sent[0].width).toBe(4);
    expect(worker.sent[0].height).toBe(2);
    expect(canvas.putCalls).toHaveLength(1);
  });

  test("omits mode entirely for the photo pipeline (protocol stays compatible)", async () => {
    const worker = fakeWorker();
    await enhanceCanvas(fakeCanvas(), worker);

    expect(worker.sent).toHaveLength(1);
    expect("mode" in worker.sent[0]).toBe(false);
  });

  test("the on-device PDF pipeline asks every page for the flat path", () => {
    // The pipeline itself needs pdf.js, canvases and a real worker, so the call
    // site is pinned at source level: dropping the mode here silently brings
    // back the photo geometry (corner warp, ink reframe) on rendered pages.
    const source = readFileSync(
      join(resolve(import.meta.dir, "..", ".."), "static", "js", "features", "pdf-scan", "on-device-pdf-scan.js"),
      "utf8",
    );
    const calls = [...source.matchAll(/enhanceCanvas\(([^)]*)\)/g)].map((match) => match[1]);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).toContain('"flat"');
  });
});
