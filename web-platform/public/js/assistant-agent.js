// Carries out an agent plan from the Research Assistant chat.
//
// The Worker builds the plan from the platform's real tools and runs the steps
// that stay on the platform. This module runs the rest, in order, after the
// researcher's single "Run all steps" click: it starts each step when the
// steps it depends on have succeeded, passes their output on, follows running
// jobs, retries only what is safe to retry and skips a step whose input never
// arrived. It does no network work itself: the page supplies one executor per
// step, so every call goes through the same Worker routes as the tool pages.
//
// Pure apart from the executors it is given; the state it returns is plain
// JSON so it can be saved with the conversation and resumed after a reload.

export const AGENT_PLAN_TOOL_ID = "workflow.agent-plan";
export const MAX_STEP_ERRORS = 6;
// A step summary must hold one short line for every record (for example six proteins).
export const MAX_STEP_SUMMARY = 1600;

const FINAL = new Set(["succeeded", "failed", "skipped", "blocked"]);
const ACTIVE = new Set(["queued", "running"]);

export const STEP_STATUS_WORDS = Object.freeze({
  waiting: "Waiting for your approval",
  queued: "Queued",
  running: "Running",
  succeeded: "Done",
  failed: "Failed",
  skipped: "Skipped",
  blocked: "Cannot run"
});

function planSteps(plan) {
  return Array.isArray(plan?.steps) ? plan.steps.filter((step) => step && typeof step.id === "string") : [];
}

function titleOf(plan, id) {
  return planSteps(plan).find((step) => step.id === id)?.title ?? id;
}

/** The run state for a freshly received plan. */
export function initialAgentRun(plan) {
  const steps = {};
  for (const step of planSteps(plan)) {
    const status = ["succeeded", "failed", "blocked", "waiting"].includes(step.status) ? step.status : "blocked";
    steps[step.id] = {
      status,
      message: typeof step.reason === "string" ? step.reason.slice(0, 400) : "",
      summary: typeof step.summary === "string" ? step.summary.slice(0, MAX_STEP_SUMMARY) : "",
      errors: 0,
      next_at: 0
    };
  }
  const waiting = Object.values(steps).some((step) => step.status === "waiting");
  return { state: waiting ? "ready" : "finished", steps, outputs: {}, summarized: false, started_at: null, finished_at: waiting ? null : "server" };
}

/** The researcher pressed Run all steps: queue every step that was waiting. */
export function approveAgentRun(run, { now = Date.now } = {}) {
  if (!run || run.state !== "ready") return run;
  for (const step of Object.values(run.steps)) {
    if (step.status === "waiting") {
      step.status = "queued";
      step.next_at = 0;
    }
  }
  run.state = "running";
  run.started_at = new Date(now()).toISOString();
  return run;
}

function dependenciesOf(plan, id) {
  const step = planSteps(plan).find((item) => item.id === id);
  return Array.isArray(step?.depends_on) ? step.depends_on.filter((dep) => typeof dep === "string") : [];
}

/**
 * When the next piece of work is due (ms timestamp), 0 for now, or null when
 * nothing is left to do.
 */
export function nextAgentDue(plan, run) {
  if (!run || run.state !== "running") return null;
  let due = null;
  for (const step of planSteps(plan)) {
    const state = run.steps[step.id];
    if (!state || !ACTIVE.has(state.status)) continue;
    if (state.status === "queued") {
      const deps = dependenciesOf(plan, step.id).map((dep) => run.steps[dep]?.status);
      if (deps.some((status) => !FINAL.has(status))) continue;
    }
    const at = Number(state.next_at) || 0;
    due = due === null ? at : Math.min(due, at);
  }
  return due;
}

function finishIfDone(run, now) {
  if (Object.values(run.steps).some((step) => ACTIVE.has(step.status))) return;
  run.state = "finished";
  run.finished_at = new Date(now()).toISOString();
}

function backoffMs(errors) {
  return Math.min(120000, 5000 * 2 ** Math.max(0, errors - 1));
}

function applyOutcome(run, id, outcome, now) {
  const step = run.steps[id];
  const status = ["running", "succeeded", "failed", "skipped"].includes(outcome?.status) ? outcome.status : "failed";
  step.status = status;
  step.errors = 0;
  step.message = typeof outcome?.message === "string" ? outcome.message.slice(0, 400) : "";
  if (outcome?.job !== undefined) step.job = outcome.job;
  if (typeof outcome?.summary === "string") step.summary = outcome.summary.slice(0, MAX_STEP_SUMMARY);
  if (outcome?.result !== undefined) step.result = outcome.result;
  if (outcome?.output !== undefined) run.outputs[id] = outcome.output;
  step.next_at = status === "running" ? (Number(outcome?.next_at) || now() + 15000) : 0;
}

function applyError(run, id, error, now, starting) {
  const step = run.steps[id];
  const message = String(error?.message || "The step did not complete.").slice(0, 300);
  // Retry only what is safe: a refused start that sent nothing (rate limit) or
  // a failed status check of a job that already exists. A start whose outcome
  // is unknown is never repeated, so the same work is never submitted twice.
  if (error?.transient === true && step.errors + 1 < MAX_STEP_ERRORS) {
    step.errors += 1;
    step.message = `${message} Trying again shortly.`;
    step.next_at = now() + (Number(error.retryAfterMs) > 0 ? Number(error.retryAfterMs) : backoffMs(step.errors));
    return;
  }
  step.status = "failed";
  step.next_at = 0;
  step.message = error?.transient === true
    ? `Stopped after ${MAX_STEP_ERRORS} attempts: ${message}`
    : starting && error?.unconfirmed === true
      ? `${message} It may already have been received, so it was not sent again.`
      : message;
}

/**
 * Do the next piece of work, if one is due. At most one network action per
 * call, so two steps never race on the same rate limit. Returns true when the
 * run changed.
 */
export async function advanceAgentRun(plan, run, executors, { now = Date.now, context = {} } = {}) {
  if (!run || run.state !== "running") return false;
  for (const step of planSteps(plan)) {
    const state = run.steps[step.id];
    if (!state || !ACTIVE.has(state.status)) continue;

    if (state.status === "queued") {
      const deps = dependenciesOf(plan, step.id);
      const pending = deps.filter((dep) => !FINAL.has(run.steps[dep]?.status));
      if (pending.length) continue;
      const missing = deps.filter((dep) => run.steps[dep]?.status !== "succeeded");
      if (missing.length) {
        state.status = "skipped";
        state.message = `Skipped because ${missing.map((dep) => `"${titleOf(plan, dep)}"`).join(" and ")} did not finish.`;
        finishIfDone(run, now);
        return true;
      }
      const ready = run.outputs ? deps.every((dep) => run.outputs[dep] !== undefined) : true;
      if (!ready) {
        state.status = "skipped";
        state.message = "Skipped because the previous step returned nothing to pass on.";
        finishIfDone(run, now);
        return true;
      }
    }
    if ((Number(state.next_at) || 0) > now()) continue;

    const executor = executors?.[step.id];
    const action = state.status === "queued" ? executor?.start : executor?.poll;
    if (typeof action !== "function") {
      state.status = "failed";
      state.message = "This step has no runner in this browser.";
      finishIfDone(run, now);
      return true;
    }
    const starting = state.status === "queued";
    try {
      const outcome = await action({
        step, state, job: state.job, outputs: run.outputs, now, ...context
      });
      applyOutcome(run, step.id, outcome, now);
    } catch (error) {
      applyError(run, step.id, error, now, starting);
    }
    finishIfDone(run, now);
    return true;
  }
  finishIfDone(run, now);
  return false;
}

/** Progress counts for the plan card. */
export function agentProgress(plan, run) {
  const steps = planSteps(plan).map((step) => run?.steps?.[step.id]?.status ?? "blocked");
  return {
    total: steps.length,
    done: steps.filter((status) => FINAL.has(status)).length,
    succeeded: steps.filter((status) => status === "succeeded").length,
    running: steps.filter((status) => status === "running").length,
    failed: steps.filter((status) => status === "failed").length
  };
}

/**
 * The model's input for the final write-up: the request, the input check and
 * each step's real outcome. No sequence, read or record header is included.
 */
export function agentSummaryText(plan, run) {
  const lines = [
    "Summarize the results of the workflow I approved. Say what each step found and what it means, then name anything that did not run and why. Use only the facts below and claim nothing they do not support.",
    ""
  ];
  if (Array.isArray(plan?.tasks) && plan.tasks.length) lines.push(`Requested: ${plan.tasks.join(", ")}.`);
  const input = plan?.input;
  if (input?.kind === "dna") lines.push(`Input checked: ${input.valid_records} valid DNA sequences (${input.distinct} different), ${input.invalid_records} invalid.`);
  if (input?.kind === "protein") lines.push(`Input checked: ${input.records} protein sequences.`);
  for (const step of planSteps(plan)) {
    const state = run?.steps?.[step.id] ?? {};
    const word = STEP_STATUS_WORDS[state.status] ?? state.status ?? "unknown";
    const detail = state.status === "succeeded" ? state.summary : state.message;
    lines.push(`- ${step.title}: ${word}${detail ? ` (${String(detail).slice(0, MAX_STEP_SUMMARY)})` : ""}`);
  }
  if (Array.isArray(plan?.unknown_tools) && plan.unknown_tools.length) {
    lines.push(`No tool on this platform is called ${plan.unknown_tools.join(" or ")}; the platform's own tools were used instead.`);
  }
  if (Array.isArray(plan?.unsupported) && plan.unsupported.length) {
    lines.push(`Not available on this platform: ${plan.unsupported.join(", ")}.`);
  }
  for (const note of Array.isArray(plan?.notes) ? plan.notes.slice(0, 4) : []) lines.push(`Note: ${String(note).slice(0, 300)}`);
  // Keep the text free of anything the gateway would treat as pasted data.
  return lines.join("\n")
    .replace(/^\s*(reads|barcodes|metadata|hits|tsv|blast_tsv|query_lengths|sequence)\s*[:=]/gim, "$1 -")
    .slice(0, 6000);
}
