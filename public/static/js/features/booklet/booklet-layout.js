/**
 * Canonical 9-up booklet ordering and A4 cell geometry.
 *
 * Each 18-page group produces two portrait A4 pages:
 *   FRONT: 1,3,5 / 7,9,11 / 13,15,17
 *   BACK:  6,4,2 / 12,10,8 / 18,16,14
 */

import { A4_PAGE } from "../../core/constants.js";

export const IMPOSITION_FRONT = [1, 3, 5, 7, 9, 11, 13, 15, 17];
export const IMPOSITION_BACK = [6, 4, 2, 12, 10, 8, 18, 16, 14];
export const IMPOSITION_GROUP = 18;

/** Back-side cell behind a front-side cell after a horizontal sheet flip. */
export function impositionBackIndex(cellIndex) {
  return Math.floor(cellIndex / 3) * 3 + (2 - (cellIndex % 3));
}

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
 * Fit one rendered preview into a row-major A4 cell, aspect-fit and centred.
 *
 * @param {number} imageWidth rendered preview width
 * @param {number} imageHeight rendered preview height
 * @param {number} cellIndex row-major cell 0..8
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

/**
 * Compute the PDF draw transform for an original PDF page Form XObject.
 *
 * The input page is embedded directly from its PDF objects. Its CropBox is
 * used as the visible source rectangle. The rotation is applied as a PDF
 * graphics transform, not by rendering/re-encoding the page as pixels.
 *
 * PDF /Rotate is clockwise in the page display. PDF content coordinates have
 * a bottom-left origin, so the draw operator uses the corresponding negative
 * angle and an origin correction for 90/180/270 degrees.
 *
 * @param {number} sourceWidth original PDF CropBox width in points
 * @param {number} sourceHeight original PDF CropBox height in points
 * @param {number} cellIndex row-major cell 0..8
 * @param {number} pageRotation PDF /Rotate angle: 0, 90, 180 or 270
 * @returns {{x:number,y:number,width:number,height:number,rotationAngle:number,
 *            displayWidth:number,displayHeight:number,row:number,col:number}}
 */
export function getEmbeddedPageCellTransform(
  sourceWidth,
  sourceHeight,
  cellIndex,
  pageRotation = 0,
) {
  if (!Number.isFinite(sourceWidth) || sourceWidth <= 0 ||
      !Number.isFinite(sourceHeight) || sourceHeight <= 0) {
    throw new RangeError("Original PDF page dimensions must be positive.");
  }
  if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex > 8) {
    throw new RangeError("Booklet cell index must be between 0 and 8.");
  }

  const rotation = ((pageRotation % 360) + 360) % 360;
  if (![0, 90, 180, 270].includes(rotation)) {
    throw new RangeError("PDF page rotation must be 0, 90, 180 or 270 degrees.");
  }

  const [sheetWidth, sheetHeight] = A4_PAGE.portrait;
  const cellWidth = sheetWidth / 3;
  const cellHeight = sheetHeight / 3;
  const col = cellIndex % 3;
  const row = Math.floor(cellIndex / 3);

  const swapsAxes = rotation === 90 || rotation === 270;
  const displayWidth = swapsAxes ? sourceHeight : sourceWidth;
  const displayHeight = swapsAxes ? sourceWidth : sourceHeight;
  const fit = Math.min(cellWidth / displayWidth, cellHeight / displayHeight);

  // Width/height passed to drawPage are the unrotated source dimensions.
  const drawWidth = sourceWidth * fit;
  const drawHeight = sourceHeight * fit;
  const displayedWidth = displayWidth * fit;
  const displayedHeight = displayHeight * fit;
  const cellX = col * cellWidth + (cellWidth - displayedWidth) / 2;
  const cellY = sheetHeight - (row + 1) * cellHeight
    + (cellHeight - displayedHeight) / 2;

  let x = cellX;
  let y = cellY;
  let rotationAngle = 0;

  if (rotation === 90) {
    // Clockwise: rotate around the lower-left origin, then lift by source width.
    y += drawWidth;
    rotationAngle = -90;
  } else if (rotation === 180) {
    x += drawWidth;
    y += drawHeight;
    rotationAngle = 180;
  } else if (rotation === 270) {
    // Counter-clockwise: shift right by the unrotated source height.
    x += drawHeight;
    rotationAngle = 90;
  }

  return {
    x,
    y,
    width: drawWidth,
    height: drawHeight,
    rotationAngle,
    displayWidth: displayedWidth,
    displayHeight: displayedHeight,
    row,
    col,
  };
}
