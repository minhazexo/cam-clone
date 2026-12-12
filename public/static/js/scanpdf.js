/**
 * Scan PDF page entrypoint (`/scan-pdf`).
 *
 * This tool only performs the full-quality on-device PDF scan. Booklet 9-up
 * and Auto Crop have their own routes, entrypoints and feature pipelines.
 */

import { ACCEPT, PDF_PROFILES } from "./core/constants.js";
import { $, downloadUrl, onReady, safeFilename } from "./core/dom.js";
import { logger, setDebug } from "./core/logger.js";
import { getState, resetResults, setLocalPdfBlob } from "./core/state.js";
import { assertLocalScanAvailable, runOnDevicePdfScan } from "./features/pdf-scan/on-device-pdf-scan.js";
import { askPageLimit } from "./ui/modal.js";
import { createProcessingPanel } from "./ui/progress.js";
import { renderLocalPageGrid, setDownloadAllHandler } from "./ui/results.js";
import {
  clearResultsGrid,
  resultsGrid,
  showProcessingView,
  showResultsView,
  showUploadView,
} from "./ui/sections.js";
import { bindFilePickerButton, bindUploadZone, resetFileInput } from "./ui/upload-zone.js";
import { engine, shutdownEngine } from "./workers/engine-loader.js";

const panel = createProcessingPanel();
let engineReady = false;

onReady(init);

function init() {
  setDebug(new URLSearchParams(window.location.search).has("debug"));

  const fileInput = $("fileInput");
  const scanButton = $("btnPdf");
  if (scanButton) scanButton.disabled = true;

  engine.ready(
    (info) => {
      engineReady = true;
      const status = $("engineStatus");
      if (status) status.textContent = `● Scan engine ready (${info.source})`;
      updateScanButtonState();
      logger.info("engine ready", info.source);
    },
    (error) => {
      const status = $("engineStatus");
      const message = error?.message ? error.message : String(error);
      if (status) status.textContent = `● Engine failed to load: ${message}`;
      logger.error("engine warm-up failed", error);
      updateScanButtonState();
    },
  );

  bindUploadZone({
    zone: $("uploadZone"),
    input: fileInput,
    accept: ACCEPT.pdfOnly,
    multiple: false,
    onFiles: (files) => {
      if (files.length !== 1) {
        notifyScanFailure(new Error("Select one PDF at a time."));
        return;
      }
      handleFile(files[0]);
    },
  });
  bindFilePickerButton({
    button: scanButton,
    input: fileInput,
    accept: ACCEPT.pdfOnly,
    multiple: false,
  });

  const scanMore = $("btnScanMore");
  if (scanMore) scanMore.addEventListener("click", resetToUpload);
  window.addEventListener("pagehide", shutdownEngine);

  logger.debug("on-device PDF scan page ready");
}

async function handleFile(file) {
  if (!file || getState().busy) return;
  resetFileInput($("fileInput"));

  if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name || "")) {
    notifyScanFailure(new Error("Scan PDF accepts PDF files only. Use Auto Crop for image inputs."));
    return;
  }

  try {
    assertLocalScanAvailable(file, engineReady, PDF_PROFILES.full);
  } catch (error) {
    notifyScanFailure(error);
    return;
  }

  let pageLimit;
  try {
    pageLimit = await askPageLimit();
  } catch (_error) {
    resetToUpload();
    return;
  }

  const state = getState();
  state.busy = true;
  showProcessingView();
  panel.reset();
  setScanButtonEnabled(false);

  try {
    const { bytes, pageImages } = await runOnDevicePdfScan(
      file, pageLimit, panel, PDF_PROFILES.full,
    );
    const blobUrl = setLocalPdfBlob(new Blob([bytes], { type: "application/pdf" }));
    const downloadName =
      `${safeFilename(String(file.name || "").replace(/\.pdf$/i, ""), "scanned_document")}.pdf`;

    setDownloadAllHandler($("btnDownloadAll"), () => downloadUrl(blobUrl, downloadName));
    clearResultsGrid();
    renderLocalPageGrid(resultsGrid(), file.name, pageImages);
    showResultsView();
  } catch (error) {
    notifyScanFailure(error);
  } finally {
    state.busy = false;
    updateScanButtonState();
  }
}

function notifyScanFailure(error) {
  const message = error?.message ? error.message : String(error);
  logger.error("on-device PDF scan failed", error);
  panel.beginStep("Scan failed");
  panel.finishStep(`Error: ${message}`);
  panel.title("Scan failed — try again");
}

function updateScanButtonState() {
  setScanButtonEnabled(!getState().busy && engineReady);
}

function setScanButtonEnabled(enabled) {
  const scanButton = $("btnPdf");
  if (scanButton) scanButton.disabled = !enabled;
}

function resetToUpload() {
  if (getState().busy) return;
  resetResults();
  clearResultsGrid();
  setDownloadAllHandler($("btnDownloadAll"), null);
  panel.reset();
  showUploadView();
}
