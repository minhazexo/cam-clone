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

describe("imposition", () => {
  test("front and back each hold 9 cells", () => {
    expect(IMPOSITION_FRONT.length).toBe(9);
    expect(IMPOSITION_BACK.length).toBe(9);
  });

  test("each odd page's reverse is the next even page (flip-horizontal pairing)", () => {
    for (let i = 0; i < 9; i += 1) {
      expect(IMPOSITION_FRONT[i] + 1).toBe(IMPOSITION_BACK[impositionBackIndex(i)]);
    }
  });
});