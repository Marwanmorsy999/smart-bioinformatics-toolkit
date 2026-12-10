import test from "node:test";
import assert from "node:assert/strict";
import { defaultObjectiveFor, fillDefaultObjective } from "../public/js/workflow-defaults.js";

test("all specialist workflows have a conservative objective default", () => {
  for (const workflow of ["16s", "phylogenetics", "protein", "microbiome"]) {
    assert.ok(defaultObjectiveFor(workflow).length > 30);
  }
});

test("default objective fills an empty input", () => {
  const field = { value: "" };
  assert.equal(fillDefaultObjective(field, "protein"), true);
  assert.match(field.value, /protein sequence/i);
});

test("researcher-written objectives are preserved", () => {
  const field = { value: "Compare two specified cohorts" };
  assert.equal(fillDefaultObjective(field, "microbiome"), false);
  assert.equal(field.value, "Compare two specified cohorts");
});

test("unknown workflows do not receive fabricated objectives", () => {
  const field = { value: "" };
  assert.equal(defaultObjectiveFor("unknown"), "");
  assert.equal(fillDefaultObjective(field, "unknown"), false);
  assert.equal(field.value, "");
});
