/**
 * Scan Images page entrypoint (`/`).
 *
 * This page accepts image files only. PDF scanning, Auto Crop and Booklet are
 * separate routes with independent page controllers and feature pipelines.
 */

import { ACCEPT } from "./core/constants.js";
import { $, onReady } from "./core/dom.js";
import { logger, setDebug } from "./core/logger.js";
import { getState, isNewSelection, resetResults } from "./core/state.js";
import { scanImageFiles } from "./features/image-scan/image-scan.js";
import { notifyError } from "./ui/notifications.js";
import { createProcessingPanel } from "./ui/progress.js";
import { bindDownloadAll, renderImageResults } from "./ui/results.js";
import {
  clearResultsGrid,
  resultsGrid,
  showProcessingView,
  showResultsView,
  showUploadView,
} from "./ui/sections.js";
import { bindFilePickerButton, bindUploadZone, resetFileInput } from "./ui/upload-zone.js";

const IMAGE_EXTENSION = /\.(?:jpe?g|png|bmp|tiff?|webp)$/i;
const panel = createProcessingPanel();

onReady(init);

function init() {
  setDebug(new URLSearchParams(window.location.search).has("debug"));

  const fileInput = $("fileInput");
  bindUploadZone({
    zone: $("uploadZone"),
    input: fileInput,
    accept: ACCEPT.images,
    multiple: true,
    onFiles: handleFiles,
  });
  bindFilePickerButton({
    button: $("btnImages"),
    input: fileInput,
    accept: ACCEPT.images,
    multiple: true,
  });
  bindDownloadAll($("btnDownloadAll"));

  const scanMore = $("btnScanMore");
  if (scanMore) scanMore.addEventListener("click", resetToUpload);

  logger.debug("image scan page ready");
}

/**
 * Run only the image scanner. A PDF dropped here is rejected and never
 * forwarded to the PDF scanner or any other tool.
 *
 * @param {FileList|File[]} files
 */
async function handleFiles(files) {
  if (!files?.length) return;

  const state = getState();
  if (state.busy || !isNewSelection(files)) return;

  const selected = Array.from(files);
  resetFileInput($("fileInput"));
  const images = selected.filter((file) => IMAGE_EXTENSION.test(file.name || ""));
  const rejected = selected.length - images.length;

  if (rejected) {
    notifyError(
      `${rejected} unsupported file(s) ignored. Scan Images accepts JPG, PNG, BMP, TIFF and WebP only. Use Scan PDF for PDF documents.`,
    );
  }
  if (!images.length) return;

  state.busy = true;
  showProcessingView();
  panel.reset();

  try {
    const pages = await scanImageFiles(images, panel);
    clearResultsGrid();
    renderImageResults(resultsGrid(), pages);
    showResultsView();
  } catch (error) {
    logger.warn("image scan failed", error);
    showUploadView();
  } finally {
    state.busy = false;
  }
}

function resetToUpload() {
  if (getState().busy) return;
  resetResults();
  clearResultsGrid();
  panel.reset();
  showUploadView();
}
