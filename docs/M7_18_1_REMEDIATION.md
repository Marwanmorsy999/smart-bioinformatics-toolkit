# M7.18.1 — Research assistant backend security remediation

Local implementation only. No deploy, push, provider activation, outbound/paid
call, scientific job submission, credential change or remote migration was made.
The LLM provider remains disabled (`PROVIDER_STATUS.available === false`,
`reason: "no_enabled_llm_provider"`); every endpoint stays deterministic.

This document records the backend decisions that close the independent M7.18
audit findings C1, H1, M1, the q-value mislabelling and the `taxa_association`
planner mismatch. UI and browser-e2e work belongs to a separate worker.

## 1. Shared result-access policy (`functions/api/assistant/_result-access.js`)

`loadInterpretationResult(request, env, runId)` is the only path from the
assistant to a stored microbiome result.

1. **Grammar:** `^job_[0-9a-f]{16}$` only. `run_` ids, malformed ids and
   non-strings get `400 { code: "invalid_run_id" }` — the M7.16B grammar, fail
   closed.
2. **Gate:** the M7.16B `authorizeMicrobiomeAccess(request, env, runId, …)` is
   called with the **original authenticated request**. Its principal resolver
   is bound to that request, so the server verifies the session cookie itself;
   no client header, owner or project field is ever forwarded or trusted.
   Gate denials (`401 sign_in_required`, `403 no_access`, `503 db_unavailable`,
   `400 invalid_run_id`) are returned **verbatim**, with no scientific field.
3. **Internal read:** only after authorization, a synthetic `GET` is built with
   the validated run id and a fixed internal origin (`https://research-assistant.local`)
   and **no client headers**. `handleResult` is called with the same bound
   resolver. Non-OK responses are propagated with their truthful status.
4. **409:** "no result stored yet" is the only failure that may be rendered as a
   `200` `not_available` payload, and it still carries a server-derived
   `access` classification. No scientific value is reconstructed.
5. **Errors:** a thrown reader or unparseable result becomes `503`, never `200`.
   `access` is `public_demo` only when the genuine result body itself says
   `access === "public_demo"`; otherwise it is `private_owner`.

`onInterpret` no longer flattens failures, no longer accepts `run_` ids and no
longer reads a caller-supplied owner/project. Success payloads include `access`;
`status` remains truthful.

## 2. Question policy (`POST /api/assistant/questions`)

A verified **human** session is now required for every question brief, with or
without `project` (`requireHumanPrincipal`; `503 auth_unconfigured` when a
cookie is present but auth is unconfigured, `401` when absent, expired, invalid
or operator-only). With `project`, the owner passed to the owner-scoped loader
is the verified principal's owner, not a body field. Brief responses include a
`notice` and an `epistemic_note` stating that generic projectless briefs are
deterministic and contain **no project data**. The operator token is never
promoted to a human identity.

## 3. Browser-local account scope (`GET /api/assistant/identity`)

Response: `{ authenticated, account_scope, mode, notice }`.

- Verified human: `authenticated: true`, `mode: "human_session"`, and
  `account_scope = "scope_" + first 16 hex chars of SHA-256(principal.owner)`
  computed with WebCrypto. It is stable but opaque.
- Anonymous or operator-only: `authenticated: false`, `account_scope: null`,
  `mode: "anonymous"`.
- Auth unconfigured: `503 { code: "auth_unconfigured" }`.

**`account_scope` is only a browser `localStorage` namespace so conversations
do not carry over between accounts on the same device. It is NOT an
authorization token, user id, email or credential**, and must never be used to
authorize a result read. The Worker router has one explicit static route for it;
no catch-all or asset fallback is involved.

## 4. Statistical terminology

`statisticalFindingsFrom` no longer collapses p, adjusted p and q into one
"p-value" string. Exact source keys map as follows:

| Source key | Label |
|---|---|
| `p_value`, `pvalue`, `p` (only when no adjusted/q field is present) | `p-value` |
| `q_value`, `qvalue`, `fdr`, `bh_q_value` | `q-value` |
| `adjusted_p_value` | `adjusted p-value` |

Unknown keys are not relabelled. Each finding is
`{ field, label, value, source, text }` with the original value preserved
verbatim and a sentence using the correct label. No correction method is
claimed unless the source explicitly supplies a method field, and no result is
called significant. The genuine Moving Pictures snapshot has none of these
fields, so `statistical_findings: []` and explicit `unavailable` entries remain.
The non-empty branch is supported **only for genuinely stored test fields** and
is exercised in tests by a clearly labelled **TEST DOUBLE**, never presented as
a real result.

## 5. `taxa_association` planner fix

Deterministic classification distinguishes explicit identification/homology
wording from association wording. An **association hard-override** runs before
keyword scoring: association wording (`association(s)`, `associated`,
`correlat…`, `relationship between`, `linked to`) in a taxa/abundance context
is classified `taxa_association` even when group-comparison tokens such as
"treatment group" would otherwise score higher. The only exception is
unambiguous identification wording (`identify`, `blast`, `homolog`, `homology`,
`similarity`), which is also required — together with the absence of
association wording — before any identification alternative may be offered. A
planner `identify_taxa` intent alone never authorizes BLAST/taxonomy for an
association question.

`associationBlocked` is computed from the direct wording detector, independent
of the scored `question_kind`, so a blocked question never produces
`ncbi.blastn` or `microbiome-16s.taxonomy` steps or alternatives. It returns
`status: "blocked"` and `plan_status: "incomplete"`, zero executable steps,
required inputs for a per-feature abundance table, sample metadata and a
group/explanatory variable, a catalog-backed check confirming that no
association/differential-abundance/statistical-test tool is registered, a
method named **as a proposal only**, expected outputs, limitations stating no
analysis ran and no finding exists, and clarifying questions. No executable
tool is invented. Explicit identification questions (for example "Identify this
sequence with BLAST") still produce the existing consent-gated BLASTN
alternative and step; that path is unchanged.

## 6. Verification and scope

Relevant offline suites: `tests/m7_18_research_context.test.mjs`,
`tests/m7_18_research_questions.test.mjs`, `tests/m7_18_research_plan.test.mjs`,
`tests/m7_18_research_interpret.test.mjs`. The browser e2e file is owned by the
frontend worker and was run and edited by that worker; this backend-only change
did not touch it. No original M7.16B/M7.18 branch, worktree, commit, deployment
or remote resource was touched.
