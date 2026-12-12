/* Content bounding-box detection for the Auto Crop page (`/auto-crop`).
 *
 * Finds the tight rectangle around the real content of a page (text, photos,
 * tables, coloured stamps) so the blank paper around it can be cropped away
 * and the content re-laid-out on an A4 sheet.
 *
 * Pure JS, no OpenCV: the same file runs inside the scan worker
 * (`importScripts`) and in `tests/js/auto-crop.test.js` under bun.
 *
 * Why a grid blob and not a row/column profile:
 *
 * A phone photo of a notebook page keeps the desk, the spiral binding and
 * often the next page beside it. Ink profiles are 1D, so a thin sheet-edge
 * line or a page beside the sheet glues its ink onto the page's profile and
 * the box grows over the neighbour. The detector therefore groups ink into a
 * coarse cell grid, keeps the largest connected ink mass (the page's own
 * writing), and only then takes its bounding box. Ink that is not part of
 * that mass (desk edges, the page beyond the shadow gap) is left out.
 *
 * Rules:
 *  - paper = 75th percentile luma of the frame, so a grey-ish scan is still
 *    split from its darker content;
 *  - ink = clearly darker than the paper, or saturated colour (keeps photos
 *    and coloured ink that barely differ in brightness);
 *  - the outer `edgeBandRatio` band is ignored: that is the frame an earlier
 *    scan drew around the page image, not content;
 *  - the winning mass is trimmed at `trimQuantile` to drop thin outliers
 *    (the sheet border line, a shadow crease), then refined to the exact ink
 *    edges of the kept region;
 *  - the box is padded slightly so glyph edges are never clipped, and it is
 *    abandoned (full page returned) when it would cover less than 1% of the
 *    page, which is noise rather than content.
 *
 * DUAL USE: worker (classic script, sets `self.RScanCropDetect`) and Node
 * (`module.exports = factory`). No browser-only API is used.
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.RScanCropDetect = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  var DEFAULTS = {
    /** A pixel this much darker than the paper counts as content. */
    inkDelta: 60,
    /** Saturation (max - min channel) that marks coloured content. */
    satThreshold: 40,
    /** Outer band ignored as the previous scan's frame (share of short side). */
    edgeBandRatio: 0.012,
    /** Grid cell size (share of the short side). */
    cellRatio: 0.006,
    /** Share of a cell's pixels that must be ink for the cell to count. */
    cellInkRatio: 0.08,
    /** Cells bridging gap between two parts of the same text mass. */
    cellGapCells: 1,
    /** Share of the mass trimmed from each side before the exact fit. */
    trimQuantile: 0.005,
    /** A trim closer than this many cells keeps the untrimmed edge. */
    trimSnapCells: 1,
    /** Padding around the detected box (share of each dimension). */
    padRatio: 0.005,
    /** Below this share of the page the box is noise. */
    minAreaRatio: 0.01,
    /** Above this share of the page the content is already full-bleed. */
    fullBleedRatio: 0.97
  };

  function resolveOptions(options) {
    var opts = {};
    var key;
    for (key in DEFAULTS) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
        opts[key] = options && options[key] !== undefined ? options[key] : DEFAULTS[key];
      }
    }
    return opts;
  }

  /** Value at quantile `q` (0..1) of a 256-bin histogram. */
  function percentile(hist, total, q) {
    if (total <= 0) return 255;
    var target = total * q;
    var seen = 0;
    var i;
    for (i = 0; i < 256; i++) {
      seen += hist[i];
      if (seen >= target) return i;
    }
    return 255;
  }

  /** Luma of an RGBA pixel, scaled by 256 (0.299/0.587/0.114). */
  function luma(r, g, b) {
    return (r * 77 + g * 150 + b * 29) >> 8;
  }

  /**
   * Detect the content box of one page.
   *
   * @param {Uint8Array|Uint8ClampedArray} rgba RGBA pixels, 4 bytes per pixel
   * @param {number} width
   * @param {number} height
   * @param {object} [options] overrides for `DEFAULTS`
   * @returns {{x: number, y: number, width: number, height: number,
   *            background: number, threshold: number, cropped: boolean}}
   */
  function detectContentBox(rgba, width, height, options) {
    var expected = width * height * 4;
    if (!rgba || !width || !height) {
      throw new Error('detectContentBox: needs pixels, width and height');
    }
    if (rgba.length < expected) {
      throw new Error('detectContentBox: expected ' + expected + ' bytes, got ' + rgba.length);
    }
    var opts = resolveOptions(options);
    var full = function (bg, thr) {
      return {
        x: 0, y: 0, width: width, height: height,
        background: bg, threshold: thr, cropped: false
      };
    };

    // Pass 1: paper colour and the outer band the previous scan drew.
    var hist = new Int32Array(256);
    var x, y, i;
    var band = Math.max(2, Math.round(Math.min(width, height) * opts.edgeBandRatio));
    for (y = 0; y < height; y++) {
      var rowBase0 = y * width * 4;
      for (x = 0; x < width; x++) {
        i = rowBase0 + x * 4;
        hist[luma(rgba[i], rgba[i + 1], rgba[i + 2])]++;
      }
    }
    var background = percentile(hist, width * height, 0.75);
    var threshold = Math.max(40, Math.min(240, background - opts.inkDelta));
    var satMin = opts.satThreshold;
    var satLimit = background - 4;

    function isInk(i) {
      var r = rgba[i];
      var gg = rgba[i + 1];
      var b = rgba[i + 2];
      var g = (r * 77 + gg * 150 + b * 29) >> 8;
      if (g <= threshold) return true;
      if (g > satLimit) return false;
      var mx = r > gg ? (r > b ? r : b) : (gg > b ? gg : b);
      var mn = r < gg ? (r < b ? r : b) : (gg < b ? gg : b);
      return mx - mn >= satMin;
    }

    // Pass 2: ink cells on a coarse grid.
    var cell = Math.max(6, Math.round(Math.min(width, height) * opts.cellRatio));
    var gw = Math.ceil(width / cell);
    var gh = Math.ceil(height / cell);
    var cellInk = new Int32Array(gw * gh);
    var cellArea = new Int32Array(gw * gh);
    var bandCols = band;
    var bandRows = band;
    for (y = 0; y < height; y++) {
      var gy = (y / cell) | 0;
      var rowBase = y * width * 4;
      var inRows = y >= bandRows && y < height - bandRows;
      for (x = 0; x < width; x++) {
        var ci = gy * gw + ((x / cell) | 0);
        cellArea[ci]++;
        if (!inRows || x < bandCols || x >= width - bandCols) continue;
        if (isInk(rowBase + x * 4)) cellInk[ci]++;
      }
    }
    var grid = new Uint8Array(gw * gh);
    for (i = 0; i < grid.length; i++) {
      if (cellArea[i] > 0 && cellInk[i] >= cellArea[i] * opts.cellInkRatio) grid[i] = 1;
    }

    // Pass 3: biggest connected mass, with a small gap bridge so line spacing
    // inside one page does not split it.
    var reach = Math.max(0, Math.round(opts.cellGapCells));
    var seen = new Uint8Array(gw * gh);
    var queue = new Int32Array(gw * gh);
    var best = null;
    var bestMass = 0;
    for (i = 0; i < grid.length; i++) {
      if (!grid[i] || seen[i]) continue;
      var head = 0;
      var tail = 0;
      queue[tail++] = i;
      seen[i] = 1;
      var cells = [];
      var mass = 0;
      while (head < tail) {
        var at = queue[head++];
        cells.push(at);
        mass += cellInk[at];
        var cx = at % gw;
        var cy = (at / gw) | 0;
        for (var ny = cy - reach; ny <= cy + reach; ny++) {
          if (ny < 0 || ny >= gh) continue;
          for (var nx = cx - reach; nx <= cx + reach; nx++) {
            if (nx < 0 || nx >= gw) continue;
            var nb = ny * gw + nx;
            if (!grid[nb] || seen[nb]) continue;
            seen[nb] = 1;
            queue[tail++] = nb;
          }
        }
      }
      if (mass > bestMass) {
        bestMass = mass;
        best = cells;
      }
    }
    if (!best || bestMass <= 0) return full(background, threshold);

    // Percentile trim over the cells of the winning mass: a thin sheet line
    // adds a few cells at one edge, real writing adds many.
    var xs = [];
    var ys = [];
    var j;
    for (j = 0; j < best.length; j++) {
      xs.push(best[j] % gw);
      ys.push((best[j] / gw) | 0);
    }
    xs.sort(function (a, b) { return a - b; });
    ys.sort(function (a, b) { return a - b; });
    function quantile(sorted, q) {
      var at = Math.floor(sorted.length * q);
      return sorted[Math.min(sorted.length - 1, Math.max(0, at))];
    }
    function edge(sorted, q, lo, hi) {
      var v = quantile(sorted, q);
      // Snap: a trim of one cell is grid noise, keep the untrimmed edge.
      return Math.abs(v - (q < 0.5 ? lo : hi)) <= opts.trimSnapCells
        ? (q < 0.5 ? lo : hi)
        : v;
    }
    var gx0 = edge(xs, opts.trimQuantile, xs[0], xs[xs.length - 1]);
    var gx1 = edge(xs, 1 - opts.trimQuantile, xs[0], xs[xs.length - 1]);
    var gy0 = edge(ys, opts.trimQuantile, ys[0], ys[ys.length - 1]);
    var gy1 = edge(ys, 1 - opts.trimQuantile, ys[0], ys[ys.length - 1]);

    // Refine to the exact ink edges inside the kept cells.
    var rx0 = width - 1;
    var ry0 = height - 1;
    var rx1 = 0;
    var ry1 = 0;
    var found = false;
    var startX = gx0 * cell;
    var endX = Math.min(width - 1, (gx1 + 1) * cell - 1);
    var startY = gy0 * cell;
    var endY = Math.min(height - 1, (gy1 + 1) * cell - 1);
    for (y = startY; y <= endY; y++) {
      if (y < bandRows || y >= height - bandRows) continue;
      var rowBase2 = y * width * 4;
      for (x = startX; x <= endX; x++) {
        if (x < bandCols || x >= width - bandCols) continue;
        if (!isInk(rowBase2 + x * 4)) continue;
        found = true;
        if (x < rx0) rx0 = x;
        if (x > rx1) rx1 = x;
        if (y < ry0) ry0 = y;
        if (y > ry1) ry1 = y;
      }
    }
    if (!found) return full(background, threshold);

    // Ink reaches the ignored band on every side: the page is already
    // full-bleed (ink covers the whole sheet), so nothing can be cut.
    if (rx0 <= band && ry0 <= band &&
        rx1 >= width - 1 - band && ry1 >= height - 1 - band) {
      return full(background, threshold);
    }

    var boxW = rx1 - rx0 + 1;
    var boxH = ry1 - ry0 + 1;
    if (boxW * boxH < width * height * opts.minAreaRatio) {
      return full(background, threshold);
    }
    // Already full-bleed (a dense photo, or every cell inked): nothing to cut.
    if (boxW * boxH > width * height * opts.fullBleedRatio) {
      return full(background, threshold);
    }

    var padX = Math.max(2, Math.round(width * opts.padRatio));
    var padY = Math.max(2, Math.round(height * opts.padRatio));
    var x0 = Math.max(0, rx0 - padX);
    var y0 = Math.max(0, ry0 - padY);
    var x1 = Math.min(width - 1, rx1 + padX);
    var y1 = Math.min(height - 1, ry1 + padY);
    var outW = x1 - x0 + 1;
    var outH = y1 - y0 + 1;
    var cropped = outW < width || outH < height;
    return {
      x: x0, y: y0, width: outW, height: outH,
      background: background, threshold: threshold, cropped: cropped
    };
  }

  return {
    detectContentBox: detectContentBox,
    DEFAULTS: DEFAULTS
  };
});
