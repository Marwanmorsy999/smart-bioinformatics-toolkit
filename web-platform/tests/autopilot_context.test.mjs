import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAutomaticPlanQuestion,
  chooseDefaultDataset,
  chooseDefaultProject
} from "../public/js/autopilot-context.js";

const project = (id, status = "active") => ({ id, status });
const dataset = (id, validation_state, created_at, extra = {}) => ({
  id, validation_state, created_at, filename: `dataset-${id.slice(-4)}.fasta`,
  file_format: "fasta", fasta_text_present: false, ...extra
});

test("remembered project is retained only while present in the server-owned list", () => {
  const projects = [project("proj_aaaaaaaaaaaaaaaa"), project("proj_bbbbbbbbbbbbbbbb")];
  assert.equal(chooseDefaultProject(projects, "proj_bbbbbbbbbbbbbbbb"), projects[1]);
  assert.equal(chooseDefaultProject(projects, "proj_cccccccccccccccc"), null);
});

test("one active project is selected without forcing a project form", () => {
  const projects = [
    project("proj_aaaaaaaaaaaaaaaa", "archived"),
    project("proj_bbbbbbbbbbbbbbbb", "active")
  ];
  assert.equal(chooseDefaultProject(projects), projects[1]);
});

test("ambiguous active projects are not guessed", () => {
  const projects = [project("proj_aaaaaaaaaaaaaaaa"), project("proj_bbbbbbbbbbbbbbbb")];
  assert.equal(chooseDefaultProject(projects), null);
});

test("a sole non-archived project is a safe default", () => {
  const projects = [project("proj_aaaaaaaaaaaaaaaa", "paused")];
  assert.equal(chooseDefaultProject(projects), projects[0]);
});

test("most recently recorded validated dataset is selected by default", () => {
  const datasets = [
    dataset("ds_aaaaaaaaaaaaaaaa", "passed", "2026-12-08T00:00:00.000Z"),
    dataset("ds_bbbbbbbbbbbbbbbb", "pending", "2026-12-10T00:00:00.000Z"),
    dataset("ds_cccccccccccccccc", "passed", "2026-12-09T00:00:00.000Z")
  ];
  assert.equal(chooseDefaultDataset(datasets)?.id, "ds_cccccccccccccccc");
});

test("existing dataset selection is retained when it still belongs to project context", () => {
  const datasets = [
    dataset("ds_aaaaaaaaaaaaaaaa", "passed", "2026-12-08T00:00:00.000Z"),
    dataset("ds_bbbbbbbbbbbbbbbb", "pending", "2026-12-10T00:00:00.000Z")
  ];
  assert.equal(chooseDefaultDataset(datasets, "ds_bbbbbbbbbbbbbbbb"), datasets[1]);
});

test("dataset selector falls back to most recent metadata when nothing is validated", () => {
  const datasets = [
    dataset("ds_aaaaaaaaaaaaaaaa", "pending", "2026-12-08T00:00:00.000Z"),
    dataset("ds_bbbbbbbbbbbbbbbb", "unvalidated", "2026-12-10T00:00:00.000Z")
  ];
  assert.equal(chooseDefaultDataset(datasets)?.id, "ds_bbbbbbbbbbbbbbbb");
});

test("demo or malformed dataset ids are never selected", () => {
  const datasets = [
    dataset("ds_aaaaaaaaaaaaaaaa", "passed", "2026-12-08T00:00:00.000Z", { is_demo: true }),
    dataset("ds_bad", "passed", "2026-12-10T00:00:00.000Z")
  ];
  assert.equal(chooseDefaultDataset(datasets), null);
});

test("automatic plan prompt warns when dataset bytes are metadata-only", () => {
  const prompt = buildAutomaticPlanQuestion({
    project: project("proj_aaaaaaaaaaaaaaaa"),
    dataset: dataset("ds_aaaaaaaaaaaaaaaa", "passed", "2026-12-10T00:00:00.000Z")
  });
  assert.match(prompt, /metadata-only/i);
  assert.match(prompt, /do not claim the data can be executed as-is/i);
  assert.match(prompt, /live site catalog marks available/i);
  assert.match(prompt, /do not submit, execute, approve or grant consent/i);
});

test("automatic plan prompt never includes dataset names or sequence contents", () => {
  const prompt = buildAutomaticPlanQuestion({
    project: { ...project("proj_aaaaaaaaaaaaaaaa"), name: "Private study title" },
    dataset: dataset("ds_aaaaaaaaaaaaaaaa", "passed", "2026-12-10T00:00:00.000Z", {
      filename: "patient_sequence_secret.fasta"
    })
  });
  assert.equal(prompt.includes("Private study title"), false);
  assert.equal(prompt.includes("patient_sequence_secret.fasta"), false);
  assert.equal(prompt.includes("ACGT"), false);
});


test("projects belonging only to archived studies are never silently selected", () => {
  const projects = [
    project("proj_aaaaaaaaaaaaaaaa", "archived"),
    project("proj_bbbbbbbbbbbbbbbb", "archived")
  ];
  assert.equal(chooseDefaultProject(projects), null);
});

test("malformed project ids cannot become automatic selections", () => {
  const projects = [
    project("proj_not-a-public-id", "active"),
    project("proj_aaaaaaaaaaaaaaaa", "archived")
  ];
  assert.equal(chooseDefaultProject(projects), null);
});


test("local browser project and dataset ids remain valid conservative defaults", () => {
  const localProject = project("proj_local_abc_123");
  const localDataset = dataset("ds_local_def_456", "passed", "2026-12-10T00:00:00.000Z");
  assert.equal(chooseDefaultProject([localProject]), localProject);
  assert.equal(chooseDefaultDataset([localDataset]), localDataset);
});
