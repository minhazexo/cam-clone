/**
 * Regression test for the Auto Crop worker client canvas contract.
 *
 * A crop operation must return an independent output canvas even when the
 * detected content box has the same dimensions as the source page. Otherwise
 * the pipeline cannot release its large source canvas without erasing output.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cropCanvas } from "../../public/static/js/features/pdf-scan/pdf-processing.js";

const originalDocument = globalThis.document;
const originalImageData = globalThis.ImageData;

function makeCanvas(width, height) {
  const context = {
    getImageData() {
      return { data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData() {},
  };
  return {
    width,
    height,
    getContext() { return context; },
  };
}

afterEach(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  if (originalImageData === undefined) delete globalThis.ImageData;
  else globalThis.ImageData = originalImageData;
});

describe("cropCanvas", () => {
  test("returns a separate canvas even when crop dimensions are unchanged", async () => {
    const created = [];
    globalThis.document = {
      createElement(name) {
        expect(name).toBe("canvas");
        const canvas = makeCanvas(32, 24);
        created.push(canvas);
        return canvas;
      },
    };
    globalThis.ImageData = class FakeImageData {
      constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    };

    const source = makeCanvas(32, 24);
    const worker = {
      postMessage(request) {
        const pixels = new Uint8Array(request.width * request.height * 4);
        this.onmessage({
          data: { width: request.width, height: request.height, pixels: pixels.buffer },
        });
      },
    };

    const output = await cropCanvas(source, worker, { clean: false });

    expect(created).toHaveLength(1);
    expect(output).toBe(created[0]);
    expect(output).not.toBe(source);
    expect(output.width).toBe(source.width);
    expect(output.height).toBe(source.height);
  });
});
