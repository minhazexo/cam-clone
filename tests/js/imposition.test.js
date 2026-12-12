/**
 * Unit tests for the 9-up A4 booklet imposition contract (bun test).
 *
 * These prove the FRONT/BACK cell layout pairs each odd page with the next
 * even page on the reverse of the sheet (flip-horizontal), which is the whole
 * point of the imposition. Pure data only — no DOM.
 *
 * Run: bun test tests/js
 */

import { describe, expect, test } from "bun:test";

import {
  IMPOSITION_BACK,
  IMPOSITION_FRONT,
  impositionBackIndex,
} from "../../public/static/js/core/constants.js";
import {
  buildBookletPlan,
  getEmbeddedPageCellTransform,
  getImpositionCellRect,
} from "../../public/static/js/features/pdf-scan/booklet-layout.js";

describe("imposition", () => {
  test("front and back each hold 9 cells", () => {
    expect(IMPOSITION_FRONT.length).toBe(9);
    expect(IMPOSITION_BACK.length).toBe(9);
  });

  test("preserves the exact original front and back cell order", () => {
    expect(IMPOSITION_FRONT).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17]);
    expect(IMPOSITION_BACK).toEqual([6, 4, 2, 12, 10, 8, 18, 16, 14]);
  });

  test("builds one front and one back sheet for every 18-page group", () => {
    const groups = buildBookletPlan(36);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({
      start: 1,
      end: 18,
      front: [1, 3, 5, 7, 9, 11, 13, 15, 17],
      back: [6, 4, 2, 12, 10, 8, 18, 16, 14],
    });
    expect(groups[1].start).toBe(19);
    expect(groups[1].front).toEqual([19, 21, 23, 25, 27, 29, 31, 33, 35]);
    expect(groups[1].back).toEqual([24, 22, 20, 30, 28, 26, 36, 34, 32]);
  });

  test("leaves missing cells blank in the final partial 18-page group", () => {
    const groups = buildBookletPlan(20);
    expect(groups).toHaveLength(2);
    expect(groups[1].front).toEqual([19, null, null, null, null, null, null, null, null]);
    expect(groups[1].back).toEqual([null, null, 20, null, null, null, null, null, null]);
    expect(buildBookletPlan(0)).toEqual([]);
  });

  test("fits all 9 pages into the expected top-to-bottom A4 cell geometry", () => {
    const topLeft = getImpositionCellRect(600, 900, 0);
    const topMiddle = getImpositionCellRect(600, 900, 1);
    const bottomRight = getImpositionCellRect(600, 900, 8);

    expect(topLeft.row).toBe(0);
    expect(topLeft.col).toBe(0);
    expect(topMiddle.row).toBe(0);
    expect(topMiddle.col).toBe(1);
    expect(bottomRight.row).toBe(2);
    expect(bottomRight.col).toBe(2);
    expect(topMiddle.x).toBeGreaterThan(topLeft.x);
    expect(bottomRight.y).toBeLessThan(topLeft.y);
    expect(topLeft.width / topLeft.height).toBeCloseTo(600 / 900, 8);
  });
  test("keeps original page dimensions and fits portrait source pages into A4 cells", () => {
    const rect = getEmbeddedPageCellTransform(595, 842, 0, 0);
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expect(rect.rotationAngle).toBe(0);
    expect(rect.width / rect.height).toBeCloseTo(595 / 842, 8);
  });

  test("applies page rotation as a vector transform without changing source aspect ratio", () => {
    const sourceWidth = 612;
    const sourceHeight = 792;
    const rotated = getEmbeddedPageCellTransform(sourceWidth, sourceHeight, 0, 90);

    expect(rotated.rotationAngle).toBe(-90);
    expect(rotated.width).toBeGreaterThan(0);
    expect(rotated.height).toBeGreaterThan(0);
    expect(rotated.displayWidth / rotated.displayHeight).toBeCloseTo(sourceHeight / sourceWidth, 8);
    expect(rotated.y).toBeGreaterThan(0);
  });

  test("supports all PDF page rotation values and rejects invalid angles", () => {
    expect(getEmbeddedPageCellTransform(600, 800, 0, 0).rotationAngle).toBe(0);
    expect(getEmbeddedPageCellTransform(600, 800, 0, 180).rotationAngle).toBe(180);
    expect(getEmbeddedPageCellTransform(600, 800, 0, 270).rotationAngle).toBe(90);
    expect(() => getEmbeddedPageCellTransform(600, 800, 0, 45)).toThrow(/rotation/);
  });
  test("each odd page's reverse is the next even page (flip-horizontal pairing)", () => {
    for (let i = 0; i < 9; i += 1) {
      expect(IMPOSITION_FRONT[i] + 1).toBe(IMPOSITION_BACK[impositionBackIndex(i)]);
    }
  });
});