/**
 * Canonical 9-up booklet ordering and A4 cell geometry.
 *
 * Each 18-page group produces two portrait A4 pages:
 *   FRONT: 1,3,5 / 7,9,11 / 13,15,17
 *   BACK:  6,4,2 / 12,10,8 / 18,16,14
 *
 * The reverse page is viewed after turning the sheet over its vertical
 * (long) edge, so each front cell physically backs onto its next even page.
 */

import {
  A4_PAGE,
  IMPOSITION_BACK,
  IMPOSITION_FRONT,
  IMPOSITION_GROUP,
} from "../../core/constants.js";

/**
 * Plan every front/back sheet. Page numbers are absolute and 1-based;
 * null means a deliberately blank cell in the final partial group.
 *
 * @param {number} totalPages source PDF page count
 * @returns {Array<{start:number,end:number,front:Array<number|null>,back:Array<number|null>}>}
 */
export function buildBookletPlan(totalPages) {
  if (!Number.isInteger(totalPages) || totalPages < 0) {
    throw new RangeError("Booklet page count must be a non-negative integer.");
  }

  const groups = [];
  for (let start = 1; start <= totalPages; start += IMPOSITION_GROUP) {
    const pagesForSide = (order) => order.map((offset) => {
      const pageNumber = start + offset - 1;
      return pageNumber <= totalPages ? pageNumber : null;
    });

    groups.push({
      start,
      end: Math.min(start + IMPOSITION_GROUP - 1, totalPages),
      front: pagesForSide(IMPOSITION_FRONT),
      back: pagesForSide(IMPOSITION_BACK),
    });
  }

  return groups;
}

/**
 * Fit one rendered source page into a row-major A4 cell, matching the former
 * /scan-pdf appendImpositionSheet geometry exactly.
 *
 * Returned x/y use PDF coordinates (origin at bottom-left).
 *
 * @param {number} imageWidth rendered source canvas width
 * @param {number} imageHeight rendered source canvas height
 * @param {number} cellIndex row-major cell 0..8
 * @returns {{x:number,y:number,width:number,height:number,row:number,col:number}}
 */
export function getImpositionCellRect(imageWidth, imageHeight, cellIndex) {
  if (!Number.isFinite(imageWidth) || imageWidth <= 0 ||
      !Number.isFinite(imageHeight) || imageHeight <= 0) {
    throw new RangeError("Booklet source page dimensions must be positive.");
  }
  if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex > 8) {
    throw new RangeError("Booklet cell index must be between 0 and 8.");
  }

  const [sheetWidth, sheetHeight] = A4_PAGE.portrait;
  const cellWidth = sheetWidth / 3;
  const cellHeight = sheetHeight / 3;
  const col = cellIndex % 3;
  const row = Math.floor(cellIndex / 3);
  const fit = Math.min(cellWidth / imageWidth, cellHeight / imageHeight);
  const width = imageWidth * fit;
  const height = imageHeight * fit;

  return {
    x: col * cellWidth + (cellWidth - width) / 2,
    y: sheetHeight - (row + 1) * cellHeight + (cellHeight - height) / 2,
    width,
    height,
    row,
    col,
  };
}
