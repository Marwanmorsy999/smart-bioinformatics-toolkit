// Restore an explicitly linked three-file microbiome bundle from this browser.
// The helper verifies current project ownership and all SHA-256 values before
// placing the files into existing inputs. This module never calls plan or run.
import { loadLocalDatasetBundle } from "./local-dataset-handoff.js?v=local-dataset-handoff-20261210-2";

const params = new URLSearchParams(window.location.search);
const projectId = params.get("project");
const datasetIds = {
  reads: params.get("reads"),
  barcodes: params.get("barcodes"),
  metadata: params.get("metadata")
};
const note = document.getElementById("mb-local-bundle-status");

function show(message) {
  if (!note) return;
  note.textContent = message;
  note.hidden = false;
}

function placeFile(inputId, item) {
  const input = document.getElementById(inputId);
  if (!input) throw new Error(`The Microbiome page is missing its ${inputId} input.`);
  const file = new File([item.blob], item.filename, { type: "application/octet-stream" });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function restore() {
  const anyParam = projectId || datasetIds.reads || datasetIds.barcodes || datasetIds.metadata;
  if (!anyParam) return;
  if (!projectId || !datasetIds.reads || !datasetIds.barcodes || !datasetIds.metadata) {
    show("The microbiome bundle link is incomplete. Select all three files manually; nothing was loaded.");
    return;
  }
  show("Checking project ownership and verifying all three browser-local files…");
  const result = await loadLocalDatasetBundle({ projectId, datasetIds });
  if (result.status !== "loaded") {
    show(`${result.message ?? "The microbiome bundle could not be restored."} Select all three files manually; nothing was submitted.`);
    return;
  }
  try {
    placeFile("mb-reads", result.files.reads);
    placeFile("mb-barcodes", result.files.barcodes);
    placeFile("mb-metadata", result.files.metadata);
    show("Restored reads FASTQ, barcode FASTQ and sample metadata from this browser. All three files passed SHA-256 checks against the active project. Review workflow plan when ready; no plan, consent, upload or job was submitted by restoring them.");
  } catch (error) {
    show(`The bundle was verified but could not be placed in the input controls: ${error.message}. Nothing was submitted.`);
  }
}

restore().catch(() => show("The browser-local microbiome bundle could not be restored. Select all three files manually; nothing was submitted."));
