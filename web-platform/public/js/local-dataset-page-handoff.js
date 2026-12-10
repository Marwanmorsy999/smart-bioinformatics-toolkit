// Restore an explicitly linked Workbench dataset from this browser only.
// The helper verifies current project ownership and recomputes SHA-256 before
// placing bytes into the existing file input. It never submits a request/job.
import { loadLocalDatasetCopy } from "./local-dataset-handoff.js?v=local-dataset-handoff-20261210-1";

const params = new URLSearchParams(window.location.search);
const projectId = params.get("project");
const datasetId = params.get("dataset");
const note = document.getElementById("project-context");

function show(message) {
  if (!note) return;
  note.textContent = message;
  note.hidden = false;
}

async function restore() {
  if (!projectId && !datasetId) return;
  if (!projectId || !datasetId) {
    show("The dataset link is incomplete. Choose a FASTA file manually; no data was loaded.");
    return;
  }
  show("Checking this project's registered metadata and the browser-local FASTA copy…");
  const input = document.getElementById("fasta-file") || document.getElementById("phylo-file");
  if (!input) {
    show("This page cannot accept a FASTA file. No data was loaded.");
    return;
  }
  const result = await loadLocalDatasetCopy({ projectId, datasetId });
  if (result.status !== "loaded") {
    show(`${result.message ?? "The browser-local dataset could not be loaded."} Choose a FASTA file manually; nothing was submitted.`);
    return;
  }
  try {
    const file = new File([result.blob], result.filename, { type: "text/plain" });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    show(`Loaded ${result.filename} from this browser and verified SHA-256 against the registered dataset. The sequence stayed on this device. Review the analysis plan; nothing has been submitted or sent to a provider.`);
  } catch {
    show("The browser verified the local copy but could not place it in the file input. Choose the file manually; nothing was submitted.");
  }
}

restore().catch(() => show("The browser-local dataset could not be restored. Choose a FASTA file manually; nothing was submitted."));
