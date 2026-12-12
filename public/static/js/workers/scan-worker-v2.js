"use strict";
if (typeof importScripts === 'function') {
  importScripts('/static/vendor/opencv.js');
  importScripts('/static/js/workers/scan-geometry.js');
  importScripts('/static/js/workers/crop-detect.js');
}
// Geometry module: worker global (importScripts order above) or Node harness
// (sets globalThis.RScanGeometry before requiring this file).
function GEO() {
  if (typeof RScanGeometry !== 'undefined') return RScanGeometry;
  throw new Error('scan-geometry.js not loaded');
}
// Content-box detector for `mode: 'crop'` (worker global or Node harness).
function CROP() {
  if (typeof RScanCropDetect !== 'undefined') return RScanCropDetect;
  throw new Error('crop-detect.js not loaded');
}

/* Step 2 photometry port of RScan/Python/scan/auto_scan.py — same math, same constants.
 *
 * Ports ONLY: high_pass_flatten (cv.blur box math, separable), white_point_stretch
 * (DEFAULT_WHITE_POINT=127), black_point_stretch (66, twice with BLACK_POINT2=20),
 * auto_black_point (pct=8.0, sort-based percentile), enhance_reference_look
 * (ksize default 101, saturate=1.25), plus the scale-1.0 light unsharp
 * (Gaussian sigma 0.8, addWeighted 1.3/-0.3).
 *
 * Works in RGB: the pipeline math is channel-symmetric, so BGR<->RGB order does
 * not matter. Worker protocol: onmessage {width,height,pixels:ArrayBuffer RGBA,
 * mode?} -> posts {width,height,pixels:ArrayBuffer RGBA, stats:{sharpness}}.
 * `mode: 'flat'` runs the photometry-only path (processImage) for rendered PDF
 * pages, which are already rectified; the default runs the full photo pipeline
 * (processPage).
 * Alpha is stripped on input, re-added opaque (255) on output.
 *
 * Mat discipline: every cv.Mat is deleted in try/finally. One leaked Mat per
 * page = tab crash on big PDFs.
 */

// Defaults matching the original RScan GCMODE (auto_scan.py lines 26-31).
var DEFAULT_WHITE_POINT = 127;
var DEFAULT_BLACK_POINT = 66;
var DEFAULT_BLACK_POINT2 = 20;
var DEFAULT_SATURATE = 1.25;
var DEFAULT_KSIZE_DIVISOR = 8;

function oddKernel(minDim, divisor, minimum, maximum) {
  if (divisor === undefined || divisor === null) divisor = DEFAULT_KSIZE_DIVISOR;
  if (minimum === undefined || minimum === null) minimum = 21;
  if (maximum === undefined || maximum === null) maximum = 101;
  var ksize = Math.max(minimum, Math.floor(minDim / divisor));
  ksize = Math.min(maximum, ksize);
  if (ksize % 2 === 0) ksize += 1;
  return ksize;
}

// Mirror of np.clip(x, 0, 255) on a float32 Mat (exact for floats).
function clipFloat(m) {
  cv.threshold(m, m, 0, 255, cv.THRESH_TOZERO);
  cv.threshold(m, m, 255, 255, cv.THRESH_TRUNC);
}

// Mirror of np.clip(x, 0, 255).astype(np.uint8) (truncation, not rounding).
function truncateFloatToU8(floatMat) {
  var out = new cv.Mat(floatMat.rows, floatMat.cols, cv.CV_8UC3);
  var src = floatMat.data32F;
  var dst = out.data;
  for (var i = 0; i < dst.length; i++) {
    var v = src[i];
    dst[i] = v <= 0 ? 0 : v >= 255 ? 255 : Math.floor(v);
  }
  return out;
}

// Flatten uneven lighting: img - background + 127, per channel.
// NOTE: cv.blur with ksize, NOT filter2D — identical box math, separable.
function highPassFlatten(src, ksize) {
  if (ksize === undefined || ksize === null) {
    ksize = oddKernel(Math.min(src.rows, src.cols));
  }
  if (ksize % 2 === 0) ksize += 1;
  var bg = new cv.Mat();
  var fSrc = new cv.Mat();
  var fBg = new cv.Mat();
  var flatF = new cv.Mat();
  try {
    cv.blur(src, bg, new cv.Size(ksize, ksize));
    src.convertTo(fSrc, cv.CV_32FC3);
    bg.convertTo(fBg, cv.CV_32FC3);
    cv.subtract(fSrc, fBg, fSrc);
    fSrc.convertTo(flatF, cv.CV_32FC3, 1.0, 127.0);
    return truncateFloatToU8(flatF);
  } finally {
    bg.delete();
    fSrc.delete();
    fBg.delete();
    flatF.delete();
  }
}

// TRUNC highlights above white_point, then stretch [0, wp] -> [0, 255].
function whitePointStretch(src, whitePoint) {
  if (whitePoint === undefined || whitePoint === null) whitePoint = DEFAULT_WHITE_POINT;
  var wp = Math.min(255, Math.max(1, whitePoint));
  var truncated = new cv.Mat();
  var f = new cv.Mat();
  try {
    cv.threshold(src, truncated, wp, 255, cv.THRESH_TRUNC);
    truncated.convertTo(f, cv.CV_32FC3);
    f.convertTo(f, cv.CV_32FC3, 255.0 / wp, 0);
    clipFloat(f);
    return truncateFloatToU8(f);
  } finally {
    truncated.delete();
    f.delete();
  }
}

// Push shadows to black: (img - bp) * 255 / (255 - bp).
function blackPointStretch(src, blackPoint) {
  if (blackPoint === undefined || blackPoint === null) blackPoint = DEFAULT_BLACK_POINT;
  var bp = Math.min(254, Math.max(0, blackPoint));
  if (bp <= 0) return src.clone();
  var f = new cv.Mat();
  try {
    src.convertTo(f, cv.CV_32FC3);
    f.convertTo(f, cv.CV_32FC3, 1.0, -bp);
    f.convertTo(f, cv.CV_32FC3, 255.0 / (255.0 - bp), 0);
    clipFloat(f);
    return truncateFloatToU8(f);
  } finally {
    f.delete();
  }
}

// Pick a black point from the dark-text tail of the histogram (sort-based
// percentile mirroring np.percentile linear interpolation; clamped 10..120).
function autoBlackPoint(src, pct) {
  if (pct === undefined || pct === null) pct = 8.0;
  var gray = new cv.Mat();
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGB2GRAY);
    var arr = new Uint8Array(gray.data);
    arr.sort();
    var n = arr.length;
    var rank = (n - 1) * (pct / 100);
    var lo = Math.floor(rank);
    var hi = Math.ceil(rank);
    var value = arr[lo] + (arr[hi] - arr[lo]) * (rank - lo);
    return Math.min(120, Math.max(10, value));
  } finally {
    gray.delete();
  }
}

// Per-channel chroma boost around the mean, mirroring the numpy float32 math
// bit-closely via Math.fround (lum=(r+g+b)/3, out=lum+(c-lum)*saturate).
function saturateBoostInPlace(m, saturate) {
  var d = m.data32F;
  for (var i = 0; i < d.length; i += 3) {
    var r = d[i], g = d[i + 1], b = d[i + 2];
    var lum = Math.fround(Math.fround(Math.fround(r + g) + b) / 3);
    d[i] = Math.fround(lum + Math.fround(Math.fround(r - lum) * saturate));
    d[i + 1] = Math.fround(lum + Math.fround(Math.fround(g - lum) * saturate));
    d[i + 2] = Math.fround(lum + Math.fround(Math.fround(b - lum) * saturate));
  }
}

// Photometric pass reproducing the reference's white background.
function enhanceReferenceLook(src, opts) {
  opts = opts || {};
  var ksize = (opts.ksize === undefined || opts.ksize === null) ? 101 : opts.ksize;
  var saturate = (opts.saturate === undefined || opts.saturate === null) ? DEFAULT_SATURATE : opts.saturate;
  var wp = (opts.whitePoint === undefined || opts.whitePoint === null) ? DEFAULT_WHITE_POINT : opts.whitePoint;
  var bp = (opts.blackPoint === undefined || opts.blackPoint === null) ? DEFAULT_BLACK_POINT : opts.blackPoint;
  var bp2 = (opts.blackPoint2 === undefined || opts.blackPoint2 === null) ? DEFAULT_BLACK_POINT2 : opts.blackPoint2;
  var flat = highPassFlatten(src, ksize);
  var cur = new cv.Mat();
  try {
    flat.convertTo(cur, cv.CV_32FC3);
    if (Math.abs(saturate - 1.0) > 1e-6) saturateBoostInPlace(cur, saturate);
    cv.threshold(cur, cur, wp, 255, cv.THRESH_TRUNC);
    cur.convertTo(cur, cv.CV_32FC3, 255.0 / wp, 0);
    clipFloat(cur);
    cur.convertTo(cur, cv.CV_32FC3, 1.0, -bp);
    cur.convertTo(cur, cv.CV_32FC3, 255.0 / (255.0 - bp), 0);
    clipFloat(cur);
    cur.convertTo(cur, cv.CV_32FC3, 1.0, -bp2);
    cur.convertTo(cur, cv.CV_32FC3, 255.0 / (255.0 - bp2), 0);
    clipFloat(cur);
    cv.threshold(cur, cur, 0, 255, cv.THRESH_TOZERO);
    return truncateFloatToU8(cur);
  } finally {
    flat.delete();
    cur.delete();
  }
}

// Scale-1.0 light unsharp: Gaussian sigma 0.8, addWeighted 1.3/-0.3.
function unsharpLight(src) {
  var blur = new cv.Mat();
  var out = null;
  try {
    cv.GaussianBlur(src, blur, new cv.Size(0, 0), 0.8, 0);
    out = new cv.Mat();
    cv.addWeighted(src, 1.3, blur, -0.3, 0, out);
    var res = out;
    out = null;
    return res;
  } finally {
    blur.delete();
    if (out) out.delete();
  }
}

// Laplacian variance of an RGB Mat (population variance, like ndarray.var()).
function sharpnessOf(src) {
  var gray = new cv.Mat();
  var lap = new cv.Mat();
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGB2GRAY);
    cv.Laplacian(gray, lap, cv.CV_64F);
    var d = lap.data64F;
    var mean = 0;
    var i;
    for (i = 0; i < d.length; i++) mean += d[i];
    mean /= d.length;
    var va = 0;
    for (i = 0; i < d.length; i++) {
      var t = d[i] - mean;
      va += t * t;
    }
    return va / d.length;
  } finally {
    gray.delete();
    lap.delete();
  }
}

// Full Step-2 photometry: enhance + scale-1.0 light unsharp. Strips alpha on
// input, re-adds opaque alpha (255) on output.
function processImage(rgba, w, h) {
  var bytes = rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba);
  if (bytes.length !== w * h * 4) {
    throw new Error('processImage: expected ' + (w * h * 4) + ' bytes, got ' + bytes.length);
  }
  var rgb = new Uint8Array(w * h * 3);
  for (var i = 0, j = 0; i < bytes.length; i += 4, j += 3) {
    rgb[j] = bytes[i];
    rgb[j + 1] = bytes[i + 1];
    rgb[j + 2] = bytes[i + 2];
  }
  var src = cv.matFromArray(h, w, cv.CV_8UC3, rgb);
  var enh = null;
  var sharp = null;
  try {
    enh = enhanceReferenceLook(src);
    sharp = unsharpLight(enh);
    var sharpness = sharpnessOf(sharp);
    var sdata = sharp.data;
    var out = new Uint8ClampedArray(w * h * 4);
    for (var p = 0, q = 0; p < sdata.length; p += 3, q += 4) {
      out[q] = sdata[p];
      out[q + 1] = sdata[p + 1];
      out[q + 2] = sdata[p + 2];
      out[q + 3] = 255;
    }
    return { data: out, width: w, height: h, sharpness: sharpness };
  } finally {
    src.delete();
    if (enh) enh.delete();
    if (sharp) sharp.delete();
  }
}

// Python int(round(x)) is banker's (half-to-even); 1px matters for parity.
function pyRound(x) {
  var f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return (f % 2 === 0) ? f : f + 1;
}

var REF_ASPECT_FALLBACK = 893.0 / 1263.0;

// Auto-crop page (mode 'crop'): cut the blank paper around the content and
// optionally clean the paper. Detection is pure JS (crop-detect.js) so it is
// unit-tested outside the browser. `clean` is off by default: crop only, keep
// the original tones.
//
// Cleanup for this page is a *division* flatten (out = px * 255 / local mean),
// NOT the scan photometry: the photometry's chroma boost and black-point
// stretch turn phone-camera noise into coloured speckles, and its 101px window
// leaves uneven paper. Division maps smooth paper (and a smooth desk around
// it) to white while leaving ink dark, so it also improves detection.
function flattenPaper(src, ksize) {
  if (ksize === undefined || ksize === null) {
    ksize = oddKernel(Math.min(src.rows, src.cols));
  }
  if (ksize % 2 === 0) ksize += 1;
  var bg = new cv.Mat();
  var f = new cv.Mat();
  var b = new cv.Mat();
  var out = new cv.Mat();
  try {
    cv.blur(src, bg, new cv.Size(ksize, ksize));
    src.convertTo(f, cv.CV_32FC3);
    bg.convertTo(b, cv.CV_32FC3);
    var fd = f.data32F;
    var bd = b.data32F;
    for (var i = 0; i < fd.length; i += 3) {
      var r = fd[i] * (255 / Math.max(8, bd[i]));
      var g = fd[i + 1] * (255 / Math.max(8, bd[i + 1]));
      var bl = fd[i + 2] * (255 / Math.max(8, bd[i + 2]));
      fd[i] = r > 255 ? 255 : r;
      fd[i + 1] = g > 255 ? 255 : g;
      fd[i + 2] = bl > 255 ? 255 : bl;
      // Paper goes white with a colour cast left over (warm lamp, camera
      // white balance): fade bright pixels towards their own luma. Dark ink
      // (text, pen) keeps its colour.
      var l = (fd[i] * 77 + fd[i + 1] * 150 + fd[i + 2] * 29) / 256;
      var t = (l - 150) / 70;
      if (t <= 0) continue;
      if (t > 1) t = 1;
      fd[i] += (l - fd[i]) * t;
      fd[i + 1] += (l - fd[i + 1]) * t;
      fd[i + 2] += (l - fd[i + 2]) * t;
    }
    f.convertTo(out, cv.CV_8UC3);
    return out;
  } finally {
    bg.delete();
    f.delete();
    b.delete();
  }
}

function rgbaOfRgb(rgb, w, h) {
  var out = new Uint8ClampedArray(w * h * 4);
  for (var p = 0, q = 0; p < rgb.length; p += 3, q += 4) {
    out[q] = rgb[p];
    out[q + 1] = rgb[p + 1];
    out[q + 2] = rgb[p + 2];
    out[q + 3] = 255;
  }
  return out;
}

function rgbOfRgba(bytes, w, h) {
  var rgb = new Uint8Array(w * h * 3);
  for (var p = 0, q = 0; q < bytes.length; p += 3, q += 4) {
    rgb[p] = bytes[q];
    rgb[p + 1] = bytes[q + 1];
    rgb[p + 2] = bytes[q + 2];
  }
  return rgb;
}

/** Copy one detected box out of an RGB buffer. */
function cropRgb(rgb, w, box) {
  var cw = box.width, ch = box.height;
  var out = new Uint8Array(cw * ch * 3);
  for (var y = 0; y < ch; y++) {
    var src = ((box.y + y) * w + box.x) * 3;
    out.set(rgb.subarray(src, src + cw * 3), y * cw * 3);
  }
  return out;
}

/** Value at quantile `q` (0..1) of an 8-bit buffer histogram. */
function percentileOf(data, q) {
  var hist = new Int32Array(256);
  var i;
  for (i = 0; i < data.length; i++) hist[data[i]]++;
  var target = data.length * q;
  var seen = 0;
  for (i = 0; i < 256; i++) {
    seen += hist[i];
    if (seen >= target) return i;
  }
  return 255;
}

// Paint long straight lines out of the frame.
//
// The photographed sheet keeps a dark border line, a shadow crease and the
// spiral binding; the old scan frame is a line too. Those lines cross the paper
// gap between the sheet and the next page and glue the two ink profiles
// together, so the content box grew over the neighbouring page. A Hough pass
// finds the straight runs (a pen stroke never forms one) and their pixels are
// replaced with paper.
function blankLongLines(rgb, w, h, detectRgb) {
  var src = cv.matFromArray(h, w, cv.CV_8UC3, rgb);
  var gray = new cv.Mat();
  var blur = new cv.Mat();
  var edges = new cv.Mat();
  var mask = null;
  var lines = null;
  try {
    cv.cvtColor(src, gray, cv.COLOR_RGB2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    cv.Canny(blur, edges, 40, 120);
    lines = new cv.Mat();
    var minLen = Math.max(20, Math.round(Math.min(w, h) * 0.18));
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, 60, minLen, 10);
    mask = new cv.Mat.zeros(h, w, cv.CV_8UC1);
    var data = lines.data32S;
    var found = 0;
    for (var i = 0; i + 3 < data.length; i += 4) {
      var x1 = data[i], y1 = data[i + 1], x2 = data[i + 2], y2 = data[i + 3];
      var dx = Math.abs(x2 - x1), dy = Math.abs(y2 - y1);
      // Sheet borders are near-vertical or near-horizontal; anything else is
      // a stroke or a shadow, which must stay.
      if (dx > dy * 2) {
        cv.line(mask, new cv.Point(x1, y1), new cv.Point(x2, y2), new cv.Scalar(255), 5);
        found++;
      } else if (dy > dx * 2) {
        cv.line(mask, new cv.Point(x1, y1), new cv.Point(x2, y2), new cv.Scalar(255), 5);
        found++;
      }
    }
    if (!found) return rgb;
    var paper = percentileOf(gray.data, 0.75);
    // Suppress every detected line pixel in the detection copy so blank
    // ruled rows do not expand the content bounding box.
    var m = mask.data;
    var grayData = gray.data;
    var preserveInkBelow = Math.max(100, paper - 85);
    for (var p = 0, q = 0; q < m.length; p += 3, q += 1) {
      if (!m[q]) continue;
      if (detectRgb) {
        detectRgb[p] = paper;
        detectRgb[p + 1] = paper;
        detectRgb[p + 2] = paper;
      }
      // Keep dark pen strokes where they overlap the long rule.
      if (grayData[q] <= preserveInkBelow) continue;
      rgb[p] = paper;
      rgb[p + 1] = paper;
      rgb[p + 2] = paper;
    }
    return rgb;
  } finally {
    [src, gray, blur, edges, mask, lines].forEach(function (mat) {
      try { if (mat && !mat.isDeleted()) mat.delete(); } catch (e) { /*noop*/ }
    });
  }
}

function cropPage(rgba, w, h, clean) {
  var bytes = rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba);
  if (bytes.length !== w * h * 4) {
    throw new Error('cropPage: expected ' + (w * h * 4) + ' bytes, got ' + bytes.length);
  }
  var rgb = rgbOfRgba(bytes, w, h);

  // Remove long notebook rules and edge artifacts from the detection image,
  // but keep the original dark pen pixels in the output image. A rule often
  // runs through handwritten strokes; whitening it on the output can cut
  // Bengali characters and equations into visible horizontal gaps.
  var detectRgb = new Uint8Array(rgb);
  blankLongLines(rgb, w, h, detectRgb);

  // Detect on the line-suppressed copy; photometric cleaning is applied only
  // after the crop bounds are fixed.
  var box = CROP().detectContentBox(rgbaOfRgb(detectRgb, w, h), w, h);

  if (clean) {
    var srcMat = cv.matFromArray(h, w, cv.CV_8UC3, rgb);
    var flat = null;
    try {
      flat = flattenPaper(srcMat);
      rgb = new Uint8Array(flat.data);
    } finally {
      srcMat.delete();
      if (flat) flat.delete();
    }
  }

  var cropped = cropRgb(rgb, w, box);
  return {
    data: rgbaOfRgb(cropped, box.width, box.height),
    width: box.width,
    height: box.height,
    sharpness: 0
  };
}

// Full page pipeline (auto_scan.scan_photo_to_reference with output_scale=1.0,
// trim=true, reframe=true; SIFT template path skipped — stubbed null in
// geometry, matching reality with no reference asset). Returns RGBA + stats.
function processPage(rgba, w, h) {
  var bytes = rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba);
  if (bytes.length !== w * h * 4) {
    throw new Error('processPage: expected ' + (w * h * 4) + ' bytes, got ' + bytes.length);
  }
  var G = GEO();
  var rgb = new Uint8Array(w * h * 3);
  for (var i = 0, j = 0; i < bytes.length; i += 4, j += 3) {
    rgb[j] = bytes[i];
    rgb[j + 1] = bytes[i + 1];
    rgb[j + 2] = bytes[i + 2];
  }
  var src = cv.matFromArray(h, w, cv.CV_8UC3, rgb);
  var working = null, enh = null, res = null, ref = null, wc = null, wb = null, sharp = null;
  try {
    working = G.scanGeometryChain(src); // deletes src when replaced
    enh = enhanceReferenceLook(working);
    if (enh !== working) working.delete();
    // Reframe-then-bind order mirrors Python: binding needs the upscaled
    // unrotated canvas for its thickness gate; residual rotation would
    // antialias ring cores below it.
    var ref0 = G.reframeLikeReference(enh, { refAspect: REF_ASPECT_FALLBACK });
    if (ref0 !== enh) enh.delete();
    var eb = G.removeBindingRings(ref0);
    ref0.delete();
    enh = eb.mat;
    res = G.residualDeskew(enh);
    if (res !== enh) enh.delete();
    var trimmed = G.autoTrimMargins(res, 0, 0, 0.12, 0);
    if (trimmed !== res) res.delete();
    res = trimmed;
    // Second reframe with halved margins (mirrors Python): restores clean
    // white edges for whitening after rotation/trimming.
    ref = G.reframeLikeReference(res, { refAspect: REF_ASPECT_FALLBACK,
      left: 0.0345, right: 0.0355, top: 0.035, bottom: 0.02 });
    if (ref !== res) res.delete();
    wc = G.whitenCornerSmears(ref);
    ref.delete();
    wb = G.whitenBorderArtifacts(wc);
    wc.delete();
    sharp = unsharpLight(wb);
    wb.delete();
    var targetW = pyRound(sharp.rows * REF_ASPECT_FALLBACK);
    if (targetW !== sharp.cols) {
      var fitted = new cv.Mat();
      cv.resize(sharp, fitted, new cv.Size(targetW, sharp.rows), 0, 0, cv.INTER_LANCZOS4);
      sharp.delete();
      sharp = fitted;
    }
    // Final content-aware crop (mirrors Python): cut empty white borders that
    // carry no dark ink (faint shadow/gradient the reframe box reached).
    var tb = G.trimEmptyBorders(sharp);
    if (tb !== sharp) sharp.delete();
    sharp = tb;
    var sharpness = sharpnessOf(sharp);
    var sdata = sharp.data;
    var out = new Uint8ClampedArray(sharp.rows * sharp.cols * 4);
    for (var p = 0, q = 0; p < sdata.length; p += 3, q += 4) {
      out[q] = sdata[p];
      out[q + 1] = sdata[p + 1];
      out[q + 2] = sdata[p + 2];
      out[q + 3] = 255;
    }
    return { data: out, width: sharp.cols, height: sharp.rows, sharpness: sharpness };
  } finally {
    [src, working, enh, res, ref, wc, wb, sharp].forEach(function (m) {
      try { if (m && !m.isDeleted()) m.delete(); } catch (e) { /*noop*/ }
    });
  }
}

if (typeof importScripts === 'function') {
  self.onmessage = function (e) {
    var msg = e.data || {};
    if (msg.ping) { // engine warmup probe: no pixels involved
      self.postMessage({ ready: true, engine: 'v2-full' });
      return;
    }
    try {
      // Rendered PDF pages are already rectified: geometry would warp/crop
      // them per page. `flat` keeps the photometry gain and the canvas.
      // `crop` cuts the blank paper around the content (Auto Crop page).
      var res;
      if (msg.mode === 'crop') {
        res = cropPage(new Uint8Array(msg.pixels), msg.width, msg.height, msg.clean === true);
      } else if (msg.mode === 'flat') {
        res = processImage(new Uint8Array(msg.pixels), msg.width, msg.height);
      } else {
        res = processPage(new Uint8Array(msg.pixels), msg.width, msg.height);
      }
      self.postMessage(
        { width: res.width, height: res.height, pixels: res.data.buffer, stats: { sharpness: res.sharpness } },
        [res.data.buffer]
      );
    } catch (err) {
      self.postMessage({ error: String((err && err.message) || err) });
    }
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    processImage: processImage,
    processPage: processPage,
    cropPage: cropPage,
    flattenPaper: flattenPaper,
    enhanceReferenceLook: enhanceReferenceLook,
    highPassFlatten: highPassFlatten,
    whitePointStretch: whitePointStretch,
    blackPointStretch: blackPointStretch,
    autoBlackPoint: autoBlackPoint,
    unsharpLight: unsharpLight,
    sharpnessOf: sharpnessOf,
    oddKernel: oddKernel,
    DEFAULT_WHITE_POINT: DEFAULT_WHITE_POINT,
    DEFAULT_BLACK_POINT: DEFAULT_BLACK_POINT,
    DEFAULT_BLACK_POINT2: DEFAULT_BLACK_POINT2,
    DEFAULT_SATURATE: DEFAULT_SATURATE,
    DEFAULT_KSIZE_DIVISOR: DEFAULT_KSIZE_DIVISOR
  };
}
