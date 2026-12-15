/**
 * Booklet page entrypoint (`/booklet`).
 *
 * Drops a PDF and the browser lays its pages out 9 per A4 side, front and
 * back. Pages are not scanned or enhanced here: the ink stays exactly as it
 * was in the source file. Nothing is uploaded.
 *
 * Composition root only — the layout lives in
 * `features/booklet/booklet-scan.js`.
 */

import { ACCEPT } from "./core/constants.js";
import { $, downloadUrl, onReady, safeFilename } from "./core/dom.js";
import { logger, setDebug } from "./core/logger.js";
import { getState, resetResults, setLocalPdfBlob } from "./core/state.js";
import { runBookletImpose } from "./features/booklet/booklet-scan.js";
import { notifyError } from "./ui/notifications.js";
import { createProcessingPanel } from "./ui/progress.js";
import { renderLocalPageGrid, setDownloadAllHandler } from "./ui/results.js";
import { clearResultsGrid, resultsGrid, showProcessingView, showResultsView, showUploadView } from "./ui/sections.js";
import { bindFilePickerButton, bindUploadZone } from "./ui/upload-zone.js";

const panel = createProcessingPanel();

onReady(init);

function init() {
  setDebug(new URLSearchParams(window.location.search).has("debug"));

  const fileInput = $("fileInput");
  const buildButton = $("btnBooklet");

  bindUploadZone({
    zone: $("uploadZone"),
    input: fileInput,
    accept: ACCEPT.pdfOnly,
    multiple: false,
    onFiles: (files) => handleFile(files[0]),
  });

  bindFilePickerButton({
    button: buildButton,
    input: fileInput,
    accept: ACCEPT.pdfOnly,
    multiple: false,
  });

  const scanMore = $("btnScanMore");
  if (scanMore) scanMore.addEventListener("click", resetToUpload);

  logger.debug("booklet page ready");
}

/** @param {File} file */
async function handleFile(file) {
  if (!file || getState().busy) return;
  if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name || "")) {
    notifyError("Booklet 9-up accepts PDF files only.");
    return;
  }
  const state = getState();
  state.busy = true;
  showProcessingView();
  panel.reset();
  setBuildButtonEnabled(false);

  try {
    const { bytes, pageImages } = await runBookletImpose(file, panel);
    const blobUrl = setLocalPdfBlob(new Blob([bytes], { type: "application/pdf" }));
    const downloadName =
      `${safeFilename(String(file.name || "").replace(/\.pdf$/i, ""), "booklet")}_booklet.pdf`;

    setDownloadAllHandler($("btnDownloadAll"), () => downloadUrl(blobUrl, downloadName));
    clearResultsGrid();
    const grid = resultsGrid();
    // One A4 sheet holds 9 pages. Give it a full-width card, or each page is
    // about 100 px wide on screen and the sheet reads as a blur.
    grid?.classList.add("results-grid--sheet");
    renderLocalPageGrid(grid, file.name, pageImages);
    showResultsView();
  } catch (error) {
    const message = error?.message ? error.message : String(error);
    logger.error("booklet failed", error);
    panel.beginStep("Booklet failed");
    panel.finishStep(`Error: ${message}`);
    panel.title("Booklet failed \u2014 try again");
    notifyError(message);
  } finally {
    state.busy = false;
    setBuildButtonEnabled(true);
  }
}

/** @param {boolean} enabled */
function setBuildButtonEnabled(enabled) {
  const button = $("btnBooklet");
  if (button) button.disabled = !enabled;
}

/** "Start over": clear results and return to the upload view. */
function resetToUpload() {
  if (getState().busy) return;
  resetResults();
  clearResultsGrid();
  resultsGrid()?.classList.remove("results-grid--sheet");
  setDownloadAllHandler($("btnDownloadAll"), null);
  panel.reset();
  showUploadView();
}
