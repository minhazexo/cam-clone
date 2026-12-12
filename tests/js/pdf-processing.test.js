/**
 * Regression test for the Auto Crop worker client canvas contract.
 *
 * A crop operation must return an independent output canvas even when the
 * detected content box has the same dimensions as the source page. Otherwise
 * the pipeline cannot release its large source canvas without erasing output.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cropCanvas } from "../../public/static/js/features/pdf-shared/pdf-processing.js";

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
    let requestSeen = null;
    const worker = {
      postMessage(request) {
        requestSeen = request;
        const pixels = new Uint8Array(request.width * request.height * 4);
        this.onmessage({
          data: {
            width: request.width,
            height: request.height,
            pixels: pixels.buffer,
            cropBox: { x: 0, y: 0, width: request.width, height: request.height },
          },
        });
      },
    };

    const output = await cropCanvas(source, worker, { clean: false, allowDistantRegions: true });

    expect(created).toHaveLength(1);
    expect(output.canvas).toBe(created[0]);
    expect(output.canvas).not.toBe(source);
    expect(output.canvas.width).toBe(source.width);
    expect(output.canvas.height).toBe(source.height);
    expect(output.cropBox).toEqual({ x: 0, y: 0, width: 32, height: 24 });
    expect(requestSeen.allowDistantRegions).toBe(true);
  });
});
