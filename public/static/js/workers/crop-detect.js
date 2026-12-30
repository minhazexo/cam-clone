/* Content bounding-box detection for the Auto Crop page (`/auto-crop`).
 *
 * Finds the tight rectangle around the real content of a page (text, photos,
 * tables, coloured stamps) so the blank paper around it can be cropped away
 * while preserving the native crop size.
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
 * coarse cell grid, uses the largest connected ink mass as its anchor, and
 * also retains other components with meaningful ink area. PDF pages enable
 * whole-page region retention because each PDF page is already isolated;
 * camera-image mode keeps a horizontal proximity guard so a neighbouring
 * sheet is not merged. Tiny isolated components are treated as noise.
 *
 * Rules:
 *  - paper = 75th percentile luma across the page, plus local estimates
 *    for faint ink and uneven illumination;
 *  - ink = clearly darker than the paper, or saturated colour (keeps photos
 *    and coloured ink that barely differ in brightness);
 *  - the outer `edgeBandRatio` band is ignored: that is the frame an earlier
 *    scan drew around the page image, not content;
 *  - repeated, nearly full-width rows with regular spacing are classified as
 *    notebook ruling and ignored only for crop geometry; a lone graph axis
 *    is retained, and overlapping vertical separators protect table grids;
 *  - the dominant mass is trimmed at `trimQuantile` to drop small outliers;
 *    PDF pages retain meaningful disconnected regions anywhere on the page;
 *    camera photos keep a horizontal proximity guard against neighbouring sheets;
 *  - repeated notebook rules are ignored only in the geometry mask; source
 *    pixels are never modified by the detector;
 *  - the source RGBA pixels are read-only: ruling-line analysis never paints
 *    over handwriting, graph strokes or table borders;
 *  - the box follows the ink bounds with no added white margin and is
 *    abandoned for tiny regions without evidence of a line of text.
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
    /** Local contrast required for pencil and faded print. */
    localInkDelta: 26,
    /** Tile side as a share of the shorter image dimension. */
    paperTileRatio: 0.04,
    /** Saturation (max - min channel) that marks coloured content. */
    satThreshold: 40,
    /** Outer band ignored as the previous scan's frame (share of short side). */
    edgeBandRatio: 0.012,
    /** Grid cell size (share of the short side). */
    cellRatio: 0.006,
    /** Share of a cell's pixels that must be ink for the cell to count. */
    cellInkRatio: 0.08,
    /** Cells bridging small gaps inside one connected text region. */
    cellGapCells: 1,
    /** Secondary components need at least this many grid cells to count. */
    secondaryMinCells: 2,
    /** Image scans reject distant regions to avoid merging a neighbouring sheet. */
    allowDistantRegions: false,
    /** Max horizontal gap accepted for image-only secondary regions. */
    secondaryHorizontalGapRatio: 0.08,

    /** A row this dense across the page may be a notebook ruling line. */
    ruleRowCoverageRatio: 0.58,
    /** Rules must reach both outer margins to distinguish inset print. */
    ruleMarginRatio: 0.15,
    /** Repeated ruled rows needed before suppressing them for crop geometry. */
    ruleRowMinCount: 6,
    /** Repeated rules must span this much of the page height. */
    ruleRowMinSpanRatio: 0.25,
    /** Fundamental ruling spacing bounds, relative to page height. */
    ruleSpacingMinRatio: 0.015,
    ruleSpacingMaxRatio: 0.09,
    /** A gap should be close to an integer multiple of the base rule spacing. */
    ruleSpacingToleranceRatio: 0.18,
    /** Share of gaps that must fit the repeated-spacing model. */
    ruleSpacingMinFitRatio: 0.65,
    /** Vertical table rules must occupy this share of page height. */
    verticalGridCoverageRatio: 0.20,
    verticalGridMinRunRatio: 0.12,
    /** Two vertical rules must overlap this much to protect a table grid. */
    verticalGridMinOverlapRatio: 0.12,
    verticalGridMinSpacingRatio: 0.07,
    /** Small outlier trim; keep long connected graph/table axes near a component edge. */
    trimQuantile: 0.001,
    /** A trim closer than this many cells keeps the untrimmed edge. */
    trimSnapCells: 1,
    /** Padding around the detected box (share of each dimension). */
    padRatio: 0,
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

  // Measure the bright end of each tile, then borrow paper from adjacent
  // tiles so a solid stamp or a thick stroke cannot set its own threshold.
  // Reuse one histogram even for long receipts.
  function paperMap(rgba, width, height, side, cols, rows, hist) {
    var tones = new Uint8Array(cols * rows);
    var local = new Int32Array(256);
    for (var ty = 0; ty < rows; ty++) {
      for (var tx = 0; tx < cols; tx++) {
        local.fill(0);
        var right = Math.min(width, (tx + 1) * side);
        var bottom = Math.min(height, (ty + 1) * side);
        for (var y = ty * side; y < bottom; y++) {
          for (var x = tx * side; x < right; x++) {
            var i = (y * width + x) * 4;
            var g = luma(rgba[i], rgba[i + 1], rgba[i + 2]);
            local[g]++;
            hist[g]++;
          }
        }
        var area = (right - tx * side) * (bottom - ty * side);
        tones[ty * cols + tx] = percentile(local, area, 0.90);
      }
    }
    var paper = new Uint8Array(tones.length);
    for (var row = 0; row < rows; row++) {
      for (var col = 0; col < cols; col++) {
        var brightest = 0;
        for (var dy = Math.max(0, row - 1); dy <= Math.min(rows - 1, row + 1); dy++) {
          for (var dx = Math.max(0, col - 1); dx <= Math.min(cols - 1, col + 1); dx++) {
            brightest = Math.max(brightest, tones[dy * cols + dx]);
          }
        }
        paper[row * cols + col] = brightest;
      }
    }
    return paper;
  }

  // Printed notebook stationery has two intersecting pale blue rules. Require
  // both, well outside the body, before treating blue print as background.
  function notebookGuides(rgba, width, height) {
    var cols = new Uint32Array(Math.floor(width * 0.18));
    var rows = new Uint32Array(Math.floor(height * 0.21));
    for (var y = 0; y < height; y += 2) {
      var stop = y < rows.length ? width : cols.length;
      for (var x = 0; x < stop; x += 2) {
        var i = (y * width + x) * 4;
        if (rgba[i + 2] < 140 || rgba[i + 2] - rgba[i] < 12) continue;
        if (x < cols.length) cols[x] += 2;
        if (y < rows.length) rows[y] += 2;
      }
    }
    var left = 0, top = 0;
    for (x = Math.floor(width * 0.05); x < cols.length; x++) {
      if (cols[x] > height * 0.55) left = x;
    }
    for (y = Math.floor(height * 0.05); y < rows.length; y++) {
      if (rows[y] > width * 0.55) top = y;
    }
    if (!left || !top) return null;
    return { left: left + Math.ceil(width * 0.008), top: top + Math.ceil(height * 0.006) };
  }

  // A partly exposed coil may sit beyond the usual edge band. Only extend
  // the search when adjacent columns show the same repeated spacing and
  // there is a quiet gutter before the body. Keep isolated text and rules.
  function spiralInset(rgba, width, height, right) {
    var limit = Math.floor(width * 0.12);
    var step = Math.max(1, Math.round(width / 900));
    var minGap = Math.max(4, Math.floor(height * 0.009));
    var maxGap = Math.ceil(height * 0.07);
    var bins = new Int32Array(Math.ceil(maxGap / minGap * 4) + 2);
    var end = 0, count = 0, period = 0, quiet = 0;
    // Keep the irregular, full-height coil fallback in the same pass.
    var narrow = Math.floor(width * 0.065), hits = 0, inner = 0;
    for (var off = 0; off < limit; off += step) {
      var x = right ? width - 1 - off : off;
      var last = -height, dark = 0, previous = false;
      var starts = 0, first = height, finalStart = 0;
      bins.fill(0);
      for (var y = 0; y < height; y++) {
        var i = (y * width + x) * 4;
        var ink = luma(rgba[i], rgba[i + 1], rgba[i + 2]) < 135;
        if (ink) {
          dark++;
          if (!previous) {
            starts++;
            first = Math.min(first, y);
            finalStart = y;
          }
          if (!previous && y - last >= minGap) {
            var gap = y - last;
            if (gap <= maxGap) bins[Math.round(gap * 4 / minGap)]++;
            last = y;
          }
        }
        previous = ink;
      }
      if (off < narrow && dark > height * 0.12 && starts >= 14 && finalStart - first > height * 0.55) {
        hits += step;
        inner = off + step;
      }
      var peak = 0, best = 0;
      for (var k = 4; k < bins.length - 1; k++) {
        var support = bins[k - 1] + bins[k] + bins[k + 1];
        if (support > best) { best = support; peak = k; }
      }
      if (dark > height * 0.105 && best >= 9 && (!period || Math.abs(peak - period) <= 2)) {
        if (!period) period = peak;
        end = off + step;
        count++;
      }
      quiet = dark < height * 0.018 ? quiet + step : 0;
      if (quiet >= width * 0.008 && end) {
        if (count * step >= width * 0.005 && end < width * 0.10) return off;
        count = end = period = 0;
      }
    }
    return hits >= Math.max(3, width * 0.005) && inner < narrow
      ? inner + Math.ceil(width * 0.006) : 0;
  }

  // Raster-only scans have no PDF text label. Recognize an isolated scanner
  // badge by its two-tone square, white lettering, and shorter wordmark.
  // Nothing else may occupy the strip, including a left-hand page number.
  function badgeTop(rgba, width, height, band) {
    if (height < 400 || width < 300) return height;
    var start = Math.floor(height * 0.92);
    var stop = height - Math.max(2, Math.round(band * 0.65));
    var bottom = -1, top = -1, left = width, right = 0;
    for (var y = stop - 1; y >= start; y--) {
      var found = false;
      for (var x = band; x < width - band; x++) {
        var i = (y * width + x) * 4;
        if (luma(rgba[i], rgba[i + 1], rgba[i + 2]) >= 190) continue;
        found = true;
        if (x < width * 0.70) return height;
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
      if (found) {
        if (bottom < 0) bottom = y;
        top = y;
      }
      if (top >= 0 && top - y > height * 0.008) break;
    }
    var size = bottom - top + 1;
    var ratio = (right - left + 1) / size;
    if (top < 0 || top - y < height * 0.008 || size < width * 0.02 ||
        size > width * 0.065 || ratio < 3.4 || ratio > 5.5) return height;
    var black = 0, white = 0, gray = 0, letters = 0;
    for (y = 0; y < size; y++) {
      for (x = 0; x <= right - left; x++) {
        i = ((top + y) * width + left + x) * 4;
        var tone = luma(rgba[i], rgba[i + 1], rgba[i + 2]);
        if (x >= size) {
          if (tone < 140) letters++;
        } else if (y >= size * 0.86) {
          if (tone > 65 && tone < 210) gray++;
        } else if (tone < 80) black++;
        else if (tone > 220) white++;
      }
    }
    var area = size * size;
    return black > area * 0.45 && white > area * 0.10 &&
      gray > area * 0.06 && letters > area * 0.10 ? top - Math.ceil(height * 0.004) : height;
  }

  // On high-key scans with a baked-in scanner badge, tiny JPEG flecks,
  // narrow scanner streaks and dark corner wedges can anchor a whole margin.
  // Measure actual connected ink here, including faint annotations that
  // fail the coarse cell density gate. Never edit the source image.
  function scanBounds(mask, rgba, width, height, bottom, left, right) {
    var scale = Math.min(width, height);
    var minMass = Math.max(6, Math.round(scale * scale * 0.000012));
    var queue = new Int32Array(Math.min(width * height, 131072));
    var x0 = width, y0 = height, x1 = 0, y1 = 0;
    var count = 0;
    for (var y = 1; y < bottom; y++) {
      for (var x = left; x < width - right; x++) {
        var start = y * width + x;
        if (mask[start] !== 1) continue;
        var head = 0, tail = 1;
        var l = x, r = x, t = y, b = y;
        queue[0] = start;
        mask[start] = 2;
        var mass = 0, core = 0;
        while (head < tail) {
          var at = queue[head++], px = at % width, py = Math.floor(at / width);
          var i = at * 4;
          var gray = luma(rgba[i], rgba[i + 1], rgba[i + 2]);
          if (gray < 205) mass++;
          if (gray < 155) core++;
          l = Math.min(l, px); r = Math.max(r, px);
          t = Math.min(t, py); b = Math.max(b, py);
          for (var dy = -1; dy <= 1; dy++) {
            var base = at + dy * width;
            for (var k = base - 1; k <= base + 1; k++) {
              if (mask[k] !== 1) continue;
              if (tail === queue.length) return null;
              mask[k] = 2;
              queue[tail++] = k;
            }
          }
        }
        // Keep small but coherent marks as candidates near the final box.
        if (mass >= Math.max(4, minMass * 0.32)) {
          for (var member = 0; member < tail; member++) mask[queue[member]] = 3;
        }
        if (mass < minMass) continue;
        // Interpolation can merge faint scanner dust into a single blob.
        if (mass < minMass * 1.5 && (core < minMass * 0.45 || t > height * 0.92)) continue;
        var side = r < width * 0.055 || l > width * 0.945;
        var corner = t > height * 0.91 || b < height * 0.045;
        var streak = r - l < width * 0.014 && b - t > height * 0.10;
        var outerFragment = (r < width * 0.032 || l > width * 0.968) &&
          r - l < width * 0.012 && (t > height * 0.80 || b < height * 0.20);
        var cornerDust = (r < width * 0.08 || l > width * 0.92) &&
          corner && mass < minMass * 2;
        if (cornerDust || (side && (corner || streak || outerFragment))) continue;
        x0 = Math.min(x0, l); x1 = Math.max(x1, r);
        y0 = Math.min(y0, t); y1 = Math.max(y1, b);
        count++;
      }
    }
    if (count < 10 || x1 - x0 <= width * 0.35 || y1 - y0 <= height * 0.35) return null;

    // Recover nearby punctuation and fine stroke ends without padding.
    // Fix the search window before expanding so dust cannot chain outward.
    var reach = Math.ceil(scale * 0.006);
    var minX = Math.max(left, x0 - reach), maxX = Math.min(width - right - 1, x1 + reach);
    var minY = Math.max(1, y0 - reach), maxY = Math.min(bottom - 1, y1 + reach);
    for (y = minY; y <= maxY; y++) {
      for (x = minX; x <= maxX; x++) {
        if (y >= y0 && y <= y1 && x >= x0 && x <= x1) {
          x = x1;
          continue;
        }
        at = y * width + x;
        if (mask[at] !== 3) continue;
        i = at * 4;
        if (luma(rgba[i], rgba[i + 1], rgba[i + 2]) >= 205) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
    }
    return [x0, y0, x1, y1];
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

    // Pass 1: estimate page-wide paper tone and reserve the outer band for
    // frame artifacts.
    var hist = new Int32Array(256);
    var x, y, i;
    var band = Math.max(2, Math.round(Math.min(width, height) * opts.edgeBandRatio));
    var side = Math.max(12, Math.round(Math.min(width, height) * opts.paperTileRatio));
    var cols = Math.ceil(width / side);
    var paper = paperMap(rgba, width, height, side, cols, Math.ceil(height / side), hist);
    var background = percentile(hist, width * height, 0.75);
    var threshold = Math.max(40, Math.min(240, background - opts.inkDelta));
    var satMin = opts.satThreshold;
    // Keep explicit inkDelta overrides calibrated to the global estimate.
    var adaptive = !options || options.inkDelta === undefined;
    var mask = new Uint8Array(width * height);

    function isInk(i, tone) {
      var r = rgba[i];
      var gg = rgba[i + 1];
      var b = rgba[i + 2];
      var g = (r * 77 + gg * 150 + b * 29) >> 8;
      // Dark tiles may be filled artwork. Preserve the global test there.
      var cutoff = adaptive && tone >= 110 ? tone - opts.localInkDelta : threshold;
      if (g <= cutoff) return true;
      if (g > (adaptive ? tone : background) - 4) return false;
      var mx = r > gg ? (r > b ? r : b) : (gg > b ? gg : b);
      var mn = r < gg ? (r < b ? r : b) : (gg < b ? gg : b);
      return mx - mn >= satMin;
    }

    // Estimate notebook ruling from repeated, nearly full-width rows. A
    // single long line (graph axis, underline, table edge) is not enough:
    // notebook rules repeat at an approximately constant vertical spacing.
    var bandCols = band;
    var bandRows = band;
    var footer = badgeTop(rgba, width, height, band);
    var guides = notebookGuides(rgba, width, height);
    var leftInset = Math.max(band, spiralInset(rgba, width, height, false));
    var rightInset = Math.max(band, spiralInset(rgba, width, height, true));
    var sampleOffset = Math.max(1, Math.round(width * 0.001));
    var usableWidth = Math.max(1, width - bandCols * 2);
    var usableHeight = Math.max(1, height - bandRows * 2);
    var rowInkCounts = new Int32Array(height);
    var ruleMargins = new Uint8Array(height);
    var margin = Math.round(width * opts.ruleMarginRatio);
    var columnInkCounts = new Int32Array(width);
    for (y = bandRows; y < Math.min(footer, height - bandRows); y++) {
      var rowBaseRules = y * width * 4;
      for (x = leftInset; x < width - rightInset; x++) {
        var tone = paper[Math.floor(y / side) * cols + Math.floor(x / side)];
        var pixel = rowBaseRules + x * 4;
        if (!isInk(pixel, tone)) continue;
        if (guides && (x <= guides.left || y <= guides.top)) {
          var blue = rgba[pixel + 2];
          // Require stronger evidence inside the printed header and gutter.
          // JPEG halos around the blue rules can be nearly neutral grey.
          if (blue > 95 && blue - rgba[pixel] >= 8) continue;
          if (x <= guides.left) {
            // Distinguish dark print fragments from notes by the surrounding
            // cyan ink. Use both axes to catch slightly skewed rules.
            var cyan = 0;
            for (var dy = -1; dy <= 1; dy++) {
              for (var dx = -1; dx <= 1; dx++) {
                var atPixel = pixel + (dy * width + dx) * sampleOffset * 4;
                cyan += rgba[atPixel + 2] - rgba[atPixel];
              }
            }
            if (cyan > 90) continue;
          }
          if (luma(rgba[pixel], rgba[pixel + 1], blue) > 155) continue;
        }
        mask[y * width + x] = 1;
        if (x < margin) ruleMargins[y] |= 1;
        if (x >= width - margin) ruleMargins[y] |= 2;
        rowInkCounts[y]++;
        columnInkCounts[x]++;
      }
    }

    // Find dense horizontal rows and merge their one-to-three-pixel thickness.
    var ruleRuns = [];
    var ruleStart = -1;
    for (y = bandRows; y < height - bandRows; y++) {
      if (ruleMargins[y] === 3 && rowInkCounts[y] >= usableWidth * opts.ruleRowCoverageRatio) {
        if (ruleStart < 0) ruleStart = y;
      } else if (ruleStart >= 0) {
        ruleRuns.push({
          start: ruleStart,
          end: y - 1,
          center: (ruleStart + y - 1) / 2
        });
        ruleStart = -1;
      }
    }
    if (ruleStart >= 0) {
      ruleRuns.push({
        start: ruleStart,
        end: height - bandRows - 1,
        center: (ruleStart + height - bandRows - 1) / 2
      });
    }

    // A real table has vertical separators that continue through the same
    // region as its horizontal rows. A graph normally has only one vertical
    // axis; it must not disable notebook-rule detection or be mistaken for a
    // table. Check the longest continuous vertical run and its overlap.
    var columnRuns = [];
    var columnStart = -1;
    var minColumnInk = usableHeight * opts.verticalGridCoverageRatio;
    // The outer 5% can contain spiral rings, page shadows and camera frames;
    // only internal vertical runs are considered structural table separators.
    var gridColumnStart = Math.max(bandCols, Math.round(width * 0.05));
    var gridColumnEnd = Math.min(width - bandCols - 1, Math.round(width * 0.95) - 1);
    for (x = gridColumnStart; x <= gridColumnEnd; x++) {
      if (columnInkCounts[x] >= minColumnInk) {
        if (columnStart < 0) columnStart = x;
      } else if (columnStart >= 0) {
        columnRuns.push({ start: columnStart, end: x - 1 });
        columnStart = -1;
      }
    }
    if (columnStart >= 0) {
      columnRuns.push({ start: columnStart, end: gridColumnEnd });
    }

    var verticalRules = [];
    for (i = 0; i < columnRuns.length; i++) {
      var columnRun = columnRuns[i];
      var verticalStart = -1;
      var longestStart = -1;
      var longestEnd = -1;
      var longestLength = 0;
      for (y = bandRows; y < height - bandRows; y++) {
        var verticalFound = false;
        var verticalBase = y * width;
        for (x = Math.max(bandCols, columnRun.start - 1);
          x <= Math.min(width - bandCols - 1, columnRun.end + 1); x++) {
          if (mask[verticalBase + x]) {
            verticalFound = true;
            break;
          }
        }
        if (verticalFound) {
          if (verticalStart < 0) verticalStart = y;
        } else if (verticalStart >= 0) {
          var verticalLength = y - verticalStart;
          if (verticalLength > longestLength) {
            longestLength = verticalLength;
            longestStart = verticalStart;
            longestEnd = y - 1;
          }
          verticalStart = -1;
        }
      }
      if (verticalStart >= 0) {
        var trailingLength = height - bandRows - verticalStart;
        if (trailingLength > longestLength) {
          longestLength = trailingLength;
          longestStart = verticalStart;
          longestEnd = height - bandRows - 1;
        }
      }
      if (longestLength >= height * opts.verticalGridMinRunRatio) {
        verticalRules.push({ x: Math.floor((columnRun.start + columnRun.end) / 2),
          start: longestStart, end: longestEnd });
      }
    }

    var hasTableGrid = false;
    for (i = 0; i < verticalRules.length && !hasTableGrid; i++) {
      for (var v = i + 1; v < verticalRules.length; v++) {
        var leftRule = verticalRules[i];
        var rightRule = verticalRules[v];
        if (Math.abs(rightRule.x - leftRule.x) < width * opts.verticalGridMinSpacingRatio) continue;
        var overlap = Math.min(leftRule.end, rightRule.end) - Math.max(leftRule.start, rightRule.start) + 1;
        if (overlap >= height * opts.verticalGridMinOverlapRatio) {
          hasTableGrid = true;
          break;
        }
      }
    }

    // Estimate the base spacing robustly: missing/faint rules may produce a
    // gap of 2x, 3x, ... the notebook's normal row interval.
    var gaps = [];
    for (i = 1; i < ruleRuns.length; i++) {
      gaps.push(ruleRuns[i].center - ruleRuns[i - 1].center);
    }
    var sortedGaps = gaps.slice().sort(function (a, b) { return a - b; });
    var rulePeriod = sortedGaps.length
      ? sortedGaps[Math.floor(sortedGaps.length / 2)]
      : 0;
    var alignedGaps = 0;
    if (rulePeriod > 0) {
      for (i = 0; i < gaps.length; i++) {
        var multiple = Math.max(1, Math.round(gaps[i] / rulePeriod));
        var expectedGap = multiple * rulePeriod;
        if (multiple <= 12 &&
            Math.abs(gaps[i] - expectedGap) <= Math.max(3, rulePeriod * opts.ruleSpacingToleranceRatio)) {
          alignedGaps++;
        }
      }
    }
    var regularGapRatio = gaps.length ? alignedGaps / gaps.length : 0;
    var repeatedRules =
      !hasTableGrid &&
      ruleRuns.length >= opts.ruleRowMinCount &&
      ruleRuns[ruleRuns.length - 1].center - ruleRuns[0].center >= height * opts.ruleRowMinSpanRatio &&
      rulePeriod >= height * opts.ruleSpacingMinRatio &&
      rulePeriod <= height * opts.ruleSpacingMaxRatio &&
      regularGapRatio >= opts.ruleSpacingMinFitRatio;

    // Ignore only repeated paper-rule rows while measuring the content box.
    // The input image itself is never modified; handwriting and diagrams are
    // preserved in the PDF output.
    var ruledRows = new Uint8Array(height);
    if (repeatedRules) {
      for (i = 0; i < ruleRuns.length; i++) {
        var markStart = Math.max(bandRows, ruleRuns[i].start - 1);
        var markEnd = Math.min(height - bandRows - 1, ruleRuns[i].end + 1);
        for (y = markStart; y <= markEnd; y++) ruledRows[y] = 1;
      }
    }

    // A narrow camera border can sit above the header or below the last
    // line. Reject only isolated thin strips on recognized notebook pages.
    if (guides) {
      // The last scanned row can be a dark desk edge directly below
      // handwriting. Ignore only the dense strip with empty paper below it.
      var bottom = height - band - 1;
      while (bottom > height * 0.89 && rowInkCounts[bottom] < width * 0.01) bottom--;
      if (bottom > height * 0.89 && rowInkCounts[bottom] > width * 0.45) {
        var strip = bottom;
        while (strip > 0 && rowInkCounts[strip] > width * 0.1) strip--;
        if (bottom - strip < height * 0.009) ruledRows.fill(1, strip + 1);
      }
      for (var direction = -1; direction <= 1; direction += 2) {
        var outer = direction === 1 ? band : height - 1 - band;
        var firstRow = -1;
        var lastRow = -1;
        for (var step = 0; step < height * 0.08; step++) {
          var row = outer + step * direction;
          if (rowInkCounts[row] > width * 0.005) {
            if (firstRow < 0) firstRow = step;
            lastRow = step;
          }
          if (lastRow >= 0 && step - lastRow > height * 0.009) break;
        }
        if (firstRow >= 0 && lastRow - firstRow < height * 0.006 &&
            step - lastRow > height * 0.009) {
          for (step = 0; step <= lastRow; step++) ruledRows[outer + step * direction] = 1;
        }
      }
    }

    // Pass 2: ink cells on a coarse grid, excluding confirmed ruling rows.
    var cell = Math.max(6, Math.round(Math.min(width, height) * opts.cellRatio));
    var gw = Math.ceil(width / cell);
    var gh = Math.ceil(height / cell);
    var cellInk = new Int32Array(gw * gh);
    var cellArea = new Int32Array(gw * gh);

    for (y = bandRows; y < height - bandRows; y++) {
      if (ruledRows[y]) continue;
      var gy = (y / cell) | 0;
      var rowBase = y * width;
      for (x = bandCols; x < width - bandCols; x++) {
        var ci = gy * gw + ((x / cell) | 0);
        cellArea[ci]++;
        if (mask[rowBase + x]) cellInk[ci]++;
      }
    }
    var grid = new Uint8Array(gw * gh);
    for (i = 0; i < grid.length; i++) {
      var inGutter = guides && ((i % gw) + 1) * cell < guides.left;
      var required = inGutter ? Math.max(0.20, opts.cellInkRatio) : opts.cellInkRatio;
      if (cellArea[i] > 0 && cellInk[i] >= cellArea[i] * required) grid[i] = 1;
    }

    // Pass 3: find every connected ink region. The dominant region anchors
    // the crop; credible secondary regions preserve disconnected headings,
    // equations, diagrams, tables and footers without expanding to tiny dust.
    var reach = Math.max(0, Math.round(opts.cellGapCells));
    var seen = new Uint8Array(gw * gh);
    var queue = new Int32Array(gw * gh);
    var components = [];
    var bestComponent = null;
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
      var component = { cells: cells, mass: mass };
      components.push(component);
      if (mass > bestMass) {
        bestMass = mass;
        bestComponent = component;
      }
    }
    if (!bestComponent || bestMass <= 0) return full(background, threshold);

    // Trim small outliers from the dominant component as before. Secondary
    // components are added by their full bounds so a short footer or a
    // separate diagram cannot disappear inside the percentile trim.
    var xs = [];
    var ys = [];
    var j;
    for (j = 0; j < bestComponent.cells.length; j++) {
      xs.push(bestComponent.cells[j] % gw);
      ys.push((bestComponent.cells[j] / gw) | 0);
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

    // Identify repetitive spiral/ring binding marks near either outside edge.
    // They form many small, similarly aligned components down one side of
    // notebook scans. Treating each as meaningful content would keep the
    // binding in the crop even though the actual writing starts inward.
    var edgeLimit = Math.round(width * 0.06);
    var bindingCandidates = { left: [], right: [] };
    for (i = 0; i < components.length; i++) {
      component = components[i];
      if (component === bestComponent || component.cells.length > 36 ||
          component.mass > bestMass * 0.05) continue;
      var candidateXs = [];
      var candidateYs = [];
      for (j = 0; j < component.cells.length; j++) {
        candidateXs.push(component.cells[j] % gw);
        candidateYs.push((component.cells[j] / gw) | 0);
      }
      var minX = Math.min.apply(null, candidateXs) * cell;
      var maxX = Math.min(width - 1, (Math.max.apply(null, candidateXs) + 1) * cell - 1);
      var minY = Math.min.apply(null, candidateYs) * cell;
      var maxY = Math.min(height - 1, (Math.max.apply(null, candidateYs) + 1) * cell - 1);
      if (maxX - minX + 1 > width * 0.055 || maxY - minY + 1 > height * 0.03) continue;
      if (maxX < edgeLimit) {
        bindingCandidates.left.push({ component: component, minY: minY, maxY: maxY, minX: minX, maxX: maxX, centerX: (minX + maxX) / 2 });
      } else if (minX > width - 1 - edgeLimit) {
        bindingCandidates.right.push({ component: component, minY: minY, maxY: maxY, minX: minX, maxX: maxX, centerX: (minX + maxX) / 2 });
      }
    }
    var bindingComponents = [];
    var bindingZones = [];
    var bindingCropLimits = { minX: null, maxX: null };
    [bindingCandidates.left, bindingCandidates.right].forEach(function (candidates, sideIndex) {
      if (candidates.length < 6) return;
      var minY = height;
      var maxY = 0;
      var centerTotal = 0;
      for (var c = 0; c < candidates.length; c++) {
        minY = Math.min(minY, candidates[c].minY);
        maxY = Math.max(maxY, candidates[c].maxY);
        centerTotal += candidates[c].centerX;
      }
      var centerMean = centerTotal / candidates.length;
      var variance = 0;
      for (c = 0; c < candidates.length; c++) {
        var delta = candidates[c].centerX - centerMean;
        variance += delta * delta;
      }
      var centerStd = Math.sqrt(variance / candidates.length);
      if (maxY - minY < height * 0.25 || centerStd > edgeLimit * 0.35) return;
      bindingZones.push({
        side: sideIndex === 0 ? "left" : "right",
        minY: minY,
        maxY: maxY
      });
      if (sideIndex === 0) {
        var bindingRight = 0;
        for (c = 0; c < candidates.length; c++) bindingRight = Math.max(bindingRight, candidates[c].maxX);
        bindingCropLimits.minX = bindingRight;
      } else {
        var bindingLeft = width - 1;
        for (c = 0; c < candidates.length; c++) bindingLeft = Math.min(bindingLeft, candidates[c].minX);
        bindingCropLimits.maxX = bindingLeft;
      }
      for (c = 0; c < candidates.length; c++) bindingComponents.push(candidates[c].component);
    });

    // PDF pages are already separated by the PDF container, so meaningful
    // disconnected regions must survive anywhere on the page. Camera images
    // default to a horizontal proximity guard to avoid merging a neighbour.
    // The ignored edge band, repeated-binding filter, cell minimum and ink
    // mass threshold reject frames and small isolated dust.
    var dominantGX0 = gx0;
    var dominantGX1 = gx1;
    var maxSecondaryHorizontalGap = Math.max(1, Math.round(gw * opts.secondaryHorizontalGapRatio));
    var minSecondaryMass = Math.max(16, bestMass * 0.0015);
    for (i = 0; i < components.length; i++) {
      component = components[i];
      if (component === bestComponent ||
          bindingComponents.indexOf(component) !== -1 ||
          component.cells.length < opts.secondaryMinCells ||
          component.mass < minSecondaryMass) continue;

      // The lower/upper end of a spiral binding can touch a small corner
      // border fragment. When a repeated binding cluster is confirmed, ignore
      // only tiny edge-side continuations in that same vertical band.
      var componentMinGX = gw;
      var componentMaxGX = 0;
      var componentMinGY = gh;
      var componentMaxGY = 0;
      for (j = 0; j < component.cells.length; j++) {
        var edgeCell = component.cells[j];
        var edgeX = edgeCell % gw;
        var edgeY = (edgeCell / gw) | 0;
        if (edgeX < componentMinGX) componentMinGX = edgeX;
        if (edgeX > componentMaxGX) componentMaxGX = edgeX;
        if (edgeY < componentMinGY) componentMinGY = edgeY;
        if (edgeY > componentMaxGY) componentMaxGY = edgeY;
      }
      var componentLeft = componentMinGX * cell;
      var componentRight = Math.min(width - 1, (componentMaxGX + 1) * cell - 1);
      var componentTop = componentMinGY * cell;
      var componentBottom = Math.min(height - 1, (componentMaxGY + 1) * cell - 1);
      var continuesBinding = bindingZones.some(function (zone) {
        var nearSide = zone.side === "left"
          ? componentLeft < width * 0.15
          : componentRight > width * 0.85;
        var smallEdgeFragment = componentRight - componentLeft + 1 <= width * 0.15 &&
          componentBottom - componentTop + 1 <= height * 0.03;
        var nearBindingRun = componentBottom >= zone.minY - height * 0.03 &&
          componentTop <= zone.maxY + height * 0.03;
        return nearSide && smallEdgeFragment && nearBindingRun;
      });
      if (continuesBinding) continue;

      var minCellX = gw;
      var maxCellX = 0;
      var minCellY = gh;
      var maxCellY = 0;
      for (j = 0; j < component.cells.length; j++) {
        var componentCell = component.cells[j];
        var componentX = componentCell % gw;
        var componentY = (componentCell / gw) | 0;
        if (componentX < minCellX) minCellX = componentX;
        if (componentX > maxCellX) maxCellX = componentX;
        if (componentY < minCellY) minCellY = componentY;
        if (componentY > maxCellY) maxCellY = componentY;
      }
      var horizontalGap = maxCellX < dominantGX0
        ? dominantGX0 - maxCellX
        : (minCellX > dominantGX1 ? minCellX - dominantGX1 : 0);
      if (!opts.allowDistantRegions && horizontalGap > maxSecondaryHorizontalGap) continue;
      gx0 = Math.min(gx0, minCellX);
      gx1 = Math.max(gx1, maxCellX);
      gy0 = Math.min(gy0, minCellY);
      gy1 = Math.max(gy1, maxCellY);
    }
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
      if (y < bandRows || y >= height - bandRows || ruledRows[y]) continue;
      var rowBase2 = y * width;
      for (x = startX; x <= endX; x++) {
        if (x < bandCols || x >= width - bandCols) continue;
        if (!mask[rowBase2 + x]) continue;
        found = true;
        if (x < rx0) rx0 = x;
        if (x > rx1) rx1 = x;
        if (y < ry0) ry0 = y;
        if (y > ry1) ry1 = y;
      }
    }
    if (!found) return full(background, threshold);

    // A thin endpoint can fall in an adjacent cell below the density cutoff.
    // Follow contiguous ink up to one cell beyond the coarse bounds, stopping
    // at the first blank row/column instead of adding a fixed white border.
    function columnHasInk(col) {
      for (var row = ry0; row <= ry1; row++) {
        if (!ruledRows[row] && mask[row * width + col]) return true;
      }
      return false;
    }
    function rowHasInk(row) {
      if (ruledRows[row]) return false;
      for (var col = rx0; col <= rx1; col++) {
        if (mask[row * width + col]) return true;
      }
      return false;
    }
    while (rx0 > Math.max(leftInset, startX - cell) && columnHasInk(rx0 - 1)) rx0--;
    while (rx1 < Math.min(width - rightInset - 1, endX + cell) && columnHasInk(rx1 + 1)) rx1++;
    while (ry0 > Math.max(band, startY - cell) && rowHasInk(ry0 - 1)) ry0--;
    while (ry1 < Math.min(height - band - 1, endY + cell) && rowHasInk(ry1 + 1)) ry1++;

    if (footer < height && background >= 245 && !guides) {
      var bounds = scanBounds(mask, rgba, width, height, footer, leftInset, rightInset);
      if (bounds) {
        // The old grid-based estimate can mistake faint margin notes
        // for rings. The pixel pass already excluded the measured coils.
        bindingCropLimits.minX = bindingCropLimits.maxX = null;
        rx0 = bounds[0]; ry0 = bounds[1];
        rx1 = bounds[2]; ry1 = bounds[3];
      }
    }

    // Ink reaches the ignored band on every side: the page is already
    // full-bleed (ink covers the whole sheet), so nothing can be cut.
    if (rx0 <= band && ry0 <= band &&
        rx1 >= width - 1 - band && ry1 >= height - 1 - band) {
      return full(background, threshold);
    }

    // Clamp the crop to the inner side of a confirmed spiral-binding run.
    // This also removes edge-shadow components that connect several rings
    // into one large component (and therefore cannot be filtered individually).
    var bindingPadX = Math.max(0, Math.round(width * opts.padRatio));
    if (bindingCropLimits.minX !== null) {
      rx0 = Math.max(rx0, bindingCropLimits.minX + bindingPadX + 1);
    }
    if (bindingCropLimits.maxX !== null) {
      rx1 = Math.min(rx1, bindingCropLimits.maxX - bindingPadX - 1);
    }
    if (rx1 < rx0) return full(background, threshold);

    var boxW = rx1 - rx0 + 1;
    var boxH = ry1 - ry0 + 1;
    // A single short line may be below the area gate on an otherwise
    // empty page. Require a substantial span and multiple occupied cells.
    var singleLine = boxW >= width * 0.20 && boxH >= cell && bestComponent.cells.length >= 4;
    if (!singleLine && boxW * boxH < width * height * opts.minAreaRatio) {
      return full(background, threshold);
    }
    // Already full-bleed (a dense photo, or every cell inked): nothing to cut.
    if (boxW * boxH > width * height * opts.fullBleedRatio) {
      return full(background, threshold);
    }

    var padX = Math.max(0, Math.round(width * opts.padRatio));
    var padY = Math.max(0, Math.round(height * opts.padRatio));
    // The outer strip was excluded during layout analysis to reject frames.
    // When a real stroke touches it, extend only through contiguous ink.
    function stripHasInk(pos, vertical) {
      var first = vertical ? ry0 : rx0;
      var last = vertical ? ry1 : rx1;
      for (var k = first; k <= last; k++) {
        var px = vertical ? pos : k;
        var py = vertical ? k : pos;
        var localTone = paper[Math.floor(py / side) * cols + Math.floor(px / side)];
        if (isInk((py * width + px) * 4, localTone)) return true;
      }
      return false;
    }
    if (rx0 <= band && bindingCropLimits.minX === null) {
      while (rx0 > 0 && stripHasInk(rx0 - 1, true)) rx0--;
    }
    if (rx1 >= width - 1 - band && bindingCropLimits.maxX === null) {
      while (rx1 < width - 1 && stripHasInk(rx1 + 1, true)) rx1++;
    }
    if (ry0 <= band) {
      while (ry0 > 0 && stripHasInk(ry0 - 1, false)) ry0--;
    }
    if (ry1 >= height - 1 - band) {
      while (ry1 < height - 1 && stripHasInk(ry1 + 1, false)) ry1++;
    }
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
