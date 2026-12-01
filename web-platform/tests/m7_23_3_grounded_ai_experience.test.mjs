// M7.23.3 grounded AI research experience regression tests.
//
// Pure helper behaviour plus static source assertions. No model provider is
// enabled, contacted or simulated. No scientific job is submitted or executed.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as D from "../public/js/workbench-data.js";
import { buildModelContext } from "../functions/api/assistant/orchestration.js";
import { classifyQuestion, EXPLICIT_IDENTIFICATION_PATTERN } from "../functions/api/assistant/research.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const controller = read("../public/js/workbench.js");
const html = read("../public/workbench.html");
const data = read("../public/js/workbench-data.js");
const research = read("../functions/api/assistant/research.js");
const researchAssistant = read("../public/js/research-assistant.js");
const orchestration = read("../functions/api/assistant/orchestration.js");

test("scientific intent classification keeps diversity/result questions out of BLAST", () => {
  assert.equal(classifyQuestion("Explain the microbial diversity in these results."), "result_interpretation");
  assert.equal(classifyQuestion("What does the Shannon index tell us?"), "result_interpretation");
  assert.equal(classifyQuestion("How should I interpret the Bray-Curtis distance?"), "result_interpretation");
  assert.equal(classifyQuestion("Explain the PCoA."), "result_interpretation");
  assert.equal(classifyQuestion("Which taxa differ between groups?"), "taxa_association");
  assert.equal(classifyQuestion("Identify this nucleotide sequence."), "sequence_comparison");
});

test("explicit identification pattern is exported and preserves BLAST wording", () => {
  assert.ok(EXPLICIT_IDENTIFICATION_PATTERN instanceof RegExp);
  assert.equal(EXPLICIT_IDENTIFICATION_PATTERN.test("Identify this nucleotide sequence by BLASTN"), true);
  assert.equal(EXPLICIT_IDENTIFICATION_PATTERN.test("Which taxa differ between groups?"), false);
});

test("buildModelContext carries genuine result observations and bounds size", () => {
  const context = { project: { id: "proj_a1b2c3d4e5f60718", name: "Moving Pictures", dataset_count: 1, run_count: 1 }, datasets: [], runs: [] };
  const observations = [
    "Stored result sample count: 34",
    "Stored result ASV/feature count: 702",
    "Stored result assignable reads: 134820"
  ];
  const minimized = buildModelContext({ context, resultObservations: observations });
  assert.ok(minimized.chars <= 6000);
  assert.deepEqual(minimized.context.result_observations, observations);
  assert.match(minimized.text, /134820/);
});

test("workbench rendering distinguishes evidence, interpretation and next steps", () => {
  assert.match(controller, /Evidence considered/);
  assert.match(controller, /What the data shows/);
  assert.match(controller, /Scientific interpretation/);
  assert.match(controller, /What cannot yet be concluded/);
  assert.match(controller, /Missing information/);
  assert.match(controller, /Suggested next steps/);
  assert.match(controller, /<details>|createElement\("details"\)/);
  assert.match(controller, /summary/);
});

test("follow-up helper is bounded and deterministic", () => {
  const payload = {
    generated: { clarifying_questions: ["Q1", "Q1", "Q2"] },
    app_state: { plan: { clarifying_questions: ["Q3"], required_inputs: ["input A", "input A"] } }
  };
  const list = D.orchestrationFollowUps(payload, 3);
  assert.deepEqual(list, ["Q1", "Q2", "Q3"]);
  assert.equal(D.orchestrationFollowUps({}, 2).length, 2);
});

test("unavailable provider path keeps deterministic facts and no fake answers", () => {
  assert.match(orchestration, /available: false/);
  assert.match(orchestration, /generated: false/);
  assert.match(orchestration, /Nothing was generated/);
  assert.match(controller, /no model generated; verified app facts only/);
});

test("account-scoped conversation buckets are not shared", () => {
  assert.match(researchAssistant, /storageKeyFor/);
  assert.match(researchAssistant, /never read an unscoped or previous account's bucket/);
});
