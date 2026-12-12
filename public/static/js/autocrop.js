/**
 * Auto Crop page entrypoint (`/auto-crop`).
 *
 * Drops a PDF (or image batch) and the browser: pdf.js renders pages, the
 * scan worker finds the real content box and crops the blank paper around it,
 * pdf-lib places each cropped page on a uniform A4 sheet. Nothing is uploaded.
 *
 * Composition root only — the pipeline lives in
 * `features/auto-crop/auto-crop-scan.js`, detection in
 * `workers/crop-detect.js`.
 */

import { ACCEPT } from "./core/constants.js";
import { $, downloadUrl, onReady, safeFilename } from "./core/dom.js";
import { logger, setDebug } from "./core/logger.js";
import { getState, resetResults, setLocalPdfBlob } from "./core/state.js";
import { runAutoCropImages, runAutoCropPdf } from "./features/auto-crop/auto-crop-scan.js";
import { askPageLimit } from "./ui/modal.js";
import { notifyError } from "./ui/notifications.js";
import { createProcessingPanel } from "./ui/progress.js";
import { renderLocalPageGrid, setDownloadAllHandler } from "./ui/results.js";
import { clearResultsGrid, resultsGrid, showProcessingView, showResultsView, showUploadView } from "./ui/sections.js";
import { bindFilePickerButton, bindUploadZone, resetFileInput } from "./ui/upload-zone.js";
import { engine, shutdownEngine } from "./workers/engine-loader.js";

const panel = createProcessingPanel();

/** The crop runs inside the full (v2) worker; the light fallback cannot crop. */
let engineReady = false;

onReady(init);

function init() {
  setDebug(new URLSearchParams(window.location.search).has("debug"));

  const fileInput = $("fileInput");
  const scanButton = $("btnAutoCrop");
  if (scanButton) scanButton.disabled = true;

  engine.ready(
    (info) => {
      const status = $("engineStatus");
      if (info.source !== "v2-full") {
        if (status) status.textContent = "\u25CF Auto-crop needs the full engine — reload the page and try again";
        logger.error("auto-crop got a fallback engine", info.source);
        return;
      }
      engineReady = true;
      if (status) status.textContent = `\u25CF Auto-crop engine ready (${info.source})`;
      if (scanButton && !getState().busy) scanButton.disabled = false;
      logger.info("auto-crop engine ready", info.source);
    },
    (error) => {
      const status = $("engineStatus");
      const message = error?.message ? error.message : String(error);
      if (status) status.textContent = `\u25CF Engine failed to load: ${message}`;
      logger.error("auto-crop engine warm-up failed", error);
    },
  );

  bindUploadZone({
    zone: $("uploadZone"),
    input: fileInput,
    accept: ACCEPT.all,
    multiple: true,
    onFiles: (files) => handleFiles(files),
  });

  bindFilePickerButton({
    button: scanButton,
    input: fileInput,
    accept: ACCEPT.all,
    multiple: true,
  });

  const scanMore = $("btnScanMore");
  if (scanMore) scanMore.addEventListener("click", resetToUpload);

  window.addEventListener("pagehide", shutdownEngine);
  logger.debug("auto-crop page ready");
}

/** Is this file a PDF (by type or extension)? */
function isPdf(file) {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
}

/** Is this file an image the browser can decode? */
function isImage(file) {
  return file.type.startsWith("image/") ||
    /\.(jpe?g|png|bmp|tiff?|webp)$/i.test(file.name || "");
}

/**
 * Run auto-crop for a new selection: one PDF, or one image batch.
 *
 * @param {FileList|File[]} files
 */
async function handleFiles(files) {
  if (!files?.length) return;
  const list = Array.from(files);
  // Clear even if a selection is ignored while busy, so it can be selected again.
  resetFileInput($("fileInput"));

  const state = getState();
  if (state.busy) return;
  const pdfs = list.filter(isPdf);
  const images = list.filter(isImage);

  if (!engineReady) {
    notifyError("The auto-crop engine is still loading. Wait until the status says ready.");
    return;
  }
  if (pdfs.length > 1 || (pdfs.length && list.length > 1)) {
    notifyError("Select one PDF at a time, or only images.");
    return;
  }
  if (!pdfs.length && !images.length) {
    notifyError("Choose a PDF or image files.");
    return;
  }

  let pageLimit = null;
  if (pdfs.length) {
    try {
      pageLimit = await askPageLimit();
    } catch (_error) {
      resetToUpload();
      return;
    }
  }

  const clean = Boolean($("cleanBackgroundToggle")?.checked);
  state.busy = true;
  showProcessingView();
  panel.reset();
  panel.title(pdfs.length ? "Auto-cropping your PDF\u2026" : "Auto-cropping your images\u2026");
  scanButtonEnabled(false);

  try {
    const { bytes, pageImages } = pdfs.length
      ? await runAutoCropPdf(pdfs[0], pageLimit, panel, { clean })
      : await runAutoCropImages(images, panel, { clean });

    const blobUrl = setLocalPdfBlob(new Blob([bytes], { type: "application/pdf" }));
    const sourceName = pdfs.length ? pdfs[0].name : images[0].name;
    const downloadName =
      `${safeFilename(String(sourceName || "").replace(/\.[^.]+$/, ""), "auto_crop")}_a4.pdf`;

    setDownloadAllHandler($("btnDownloadAll"), () => downloadUrl(blobUrl, downloadName));
    clearResultsGrid();
    renderLocalPageGrid(resultsGrid(), sourceName, pageImages);
    showResultsView();
  } catch (error) {
    const message = error?.message ? error.message : String(error);
    logger.error("auto-crop failed", error);
    panel.beginStep("Auto crop failed");
    panel.finishStep(`Error: ${message}`);
    panel.title("Auto crop failed \u2014 try again");
    notifyError(message);
  } finally {
    state.busy = false;
    scanButtonEnabled(engineReady);
  }
}

/** @param {boolean} enabled */
function scanButtonEnabled(enabled) {
  const scanButton = $("btnAutoCrop");
  if (scanButton) scanButton.disabled = !enabled;
}

/** "Scan more": clear results and return to the upload view. */
function resetToUpload() {
  if (getState().busy) return;
  resetResults();
  clearResultsGrid();
  setDownloadAllHandler($("btnDownloadAll"), null);
  panel.reset();
  showUploadView();
}
