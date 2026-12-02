# 9Router strict zero-cost routing policy

**Status: model inference is DISABLED by default.** This document defines the
exact, enforceable conditions under which the existing **9Router** provider
(`providers/ninerouter/index.js`, adapter id `ninerouter`, model
`NINEROUTER_MODEL=auto`) may make **any** model-discovery or inference call.
Nothing in this document claims a live test passed; no live provider was
contacted while writing it, no credential was read, and no inference request
was made. **No paid fallback exists.** If zero cost cannot be established, the
provider stays disabled and callers receive the honest typed reason
**`zero_cost_unverified`**; the app falls back only to its own deterministic,
app-owned facts and conservative plan (never to a paid route and never to
fabricated model output).

The 9Router integration itself, its API key, its model
`NINEROUTER_MODEL=auto`, all existing secrets, existing staging config names
and existing staging data are **preserved unchanged**. Production is untouched.

---

## 1. Exact required server-only environment

The gate is **fail-closed**. ALL of the following must hold, with exactly these
values (no trimming, no case-folding, no alternatives). They are read **only
from server-side environment** (Cloudflare Worker `env`, e.g. `wrangler secret
put` / staging `[env.staging.vars]`); they are **never** read from a request
body, query string, header, cookie, tool argument or any provider-supplied
field, and a caller can never satisfy the gate.

| Variable | Required value | Meaning |
|---|---|---|
| `NINEROUTER_ZERO_COST_VERIFIED` | `true` (exactly) | **Operator attestation.** The operator asserts that the upstream 9Router deployment is configured so that **every route and every fallback is zero-cost**, and that upstream paid providers are denied. Unset, `"1"`, `"TRUE"`, `"yes"`, empty, or any other value keeps the gate closed. **This app cannot independently prove upstream account billing** — see §3. |
| `NINEROUTER_MODEL` | `auto` (exactly) | Server-selected model id is exactly `auto`. Request-supplied `model` fields are never trusted and never override it; no manual model selection is possible. Any other value keeps the gate closed. |
| `NINEROUTER_ZERO_COST_POLICY` | `zero-cost-only` (exactly) | **Documented server-side router policy variable.** The operator attests that the upstream router is configured to **enumerate ONLY zero-cost routes/fallbacks and DENY paid providers**. Any other value keeps the gate closed. |

In addition, the pre-existing requirements still apply (the gate is **in
addition to**, never a replacement for, them):

- `NINEROUTER_ENABLED === "true"` (feature flag; default off);
- `NINEROUTER_BASE_URL` — a **stable HTTPS** endpoint reachable from the
  deployed Worker (see §4); no loopback/`127.0.0.1`/`localhost` default exists;
- `NINEROUTER_API_KEY` — server-only secret; never read into any response,
  log, commit or document; never read or printed by this app's code; **never
  rotated** as part of enabling this policy.

**If the upstream 9Router version exposes its own native no-paid /
zero-cost-only setting**, the operator MUST also enable it upstream; the
`NINEROUTER_ZERO_COST_POLICY=zero-cost-only` value here records that
operator attestation but the app cannot verify the upstream setting. **No
paid provider fallback** may be configured upstream. (We could not inspect
the deployed 9Router version or its upstream account billing from the
available configuration; nothing is asserted about a native setting name.)

### Where the gate is enforced (central, single source)

`providers/ninerouter/zero-cost.js` exports `zeroCostGate(env)`,
`requireZeroCost(env)`, `ZERO_COST_REASON = "zero_cost_unverified"`. It is
applied **centrally**, **before any network call**, on **every** path:

- **Provider `call()` choke point** in `providers/ninerouter/index.js`:
  every HTTP request (model discovery `GET /v1/models`, inference
  `POST /v1/chat/completions`, chat, JSON-mode plan, SSE streaming) is
  blocked before `fetch`. Also explicitly on `models`, `chat`,
  `openChatStream`, `streamChat`, `streamChatResponse`, `submitJob`,
  `buildChatBody`, `healthCheck`, `getCapabilities`, `status`, and
  `submitJob` returns a typed `failed` result with `zero_cost_unverified`.
- **Assistant `/api/assistant/chat`** (JSON and SSE streaming paths) and
  **`GET /api/assistant/status`** (`functions/api/assistant/index.js`):
  blocked before any provider call; honest `zero_cost_unverified`.
- **Orchestration** `/api/assistant/orchestration/status` and
  `/orchestration/reason` (`functions/api/assistant/_orchestration-model.js`):
  model discovery blocked; `reason=zero_cost_unverified`; **conservative
  deterministic plan fallback is preserved** (app-owned `app_state`,
  unsubmitted proposal, `submitted:false`, `requires_approval:true`,
  `executable:false`, nothing generated). `POST .../reason` returns 503
  `assistant_provider_unavailable` with `reason=zero_cost_unverified` and a
  fully populated deterministic `app_state`.
- **Workflow provider gate** `requireEnabled(...)` and provider usage
  (`functions/api/providers/_lib.js`, `/api/providers/*`, `/api/workflow`):
  `ninerouter` is refused with 403 `zero_cost_unverified` before any provider
  call. `/api/workflow` reports model `ai.available=false` and
  `reason=zero_cost_unverified`; deterministic project facts are unaffected.
- **`POST /api/providers/chat`, `POST /api/providers/plan`, chat/plan/stream
  paths, orchestration**: all funnel through the above.
- **Honest availability**: `providerStatusFromEnv`, `adapter.status`,
  `adapter.config().zero_cost`, `healthCheck`, `getCapabilities`,
  `getLimits.availability`, registry listing — never claim live availability
  while `zero_cost_unverified`.
- **Model selection**: `selectedModel` ignores request `model`; when the gate
  is open the outgoing model is exactly server-configured `auto`.
  `NINEROUTER_MAX_TOKENS` remains server-only; `max_tokens` is always set and
  bounded; no request field can raise it. **No paid fallback** at any layer.

**Recoverable errors**: blocked calls return typed, non-retryable
`zero_cost_unverified` (HTTP 403/503; SSE `event: error` with the same
`reason`; orchestration typed `app_state` fallback). No model text, no
scientific value, no fake output is ever generated. Request fields cannot
open the gate; **no `fetch` is issued** when it is closed. In tests, a
**fetch spy proves zero outbound calls** (`tests/ninerouter_zero_cost.test.mjs`).

### Honest status reason

The exact reason string is **`zero_cost_unverified`**. It is surfaced as
`reason` (assistant/orchestration/workflow `ai`), `code`, `X-Error-Detail`,
provider `healthCheck.reason`, and
`zero_cost.reason`. It is distinct from `no_enabled_llm_provider`,
`feature_flag_disabled`, `missing_configuration`, `provider_unavailable`,
`connection_failed`, `auth_failed` and `zero_cost_unverified`.

---

## 2. What the app does and does NOT guarantee

- **Guaranteed (app-enforced):** no model discovery or inference network call
  is made unless all §1 conditions hold; no request field can open the gate;
  no paid fallback; no manual model selection; `NINEROUTER_MODEL=auto`; no
  fabricated output; verified scientific results are kept **separate from AI
  hypotheses** (`app_state` vs `generated`, `evidence_status:"unverified"`,
  `validated:false`); nothing is submitted/approved/executed.
- **NOT guaranteed (external, operator-attested):** the app **cannot
  independently prove upstream account billing**, that the upstream 9Router
  version actually enforces its no-paid policy, that no paid provider is
  reachable upstream, or that upstream route/fallback enumeration is
  zero-cost. `NINEROUTER_ZERO_COST_VERIFIED=true` and
  `NINEROUTER_ZERO_COST_POLICY=zero-cost-only` are **operator attestations**
  of upstream configuration. **If 9Router cannot guarantee zero cost, leave
  the provider disabled (`zero_cost_unverified`) and report this external
  blocker.** No live test is claimed.

---

## 3. Operator checklist (no secrets are read or printed by this app)

1. Run 9Router yourself on a **stable HTTPS** endpoint (§4). Never expose a
   plaintext HTTP or loopback endpoint to the Worker.
2. Configure upstream 9Router so that **only zero-cost routes/fallbacks are
   enumerated and paid providers are denied**; enable any native no-paid
   switch the installed 9Router version supports; confirm with the upstream
   docs for the exact installed version (not asserted here).
3. Confirm upstream **account billing** cannot incur charges; the app cannot
   check this for you.
4. Set server-only `NINEROUTER_ENABLED=true`, `NINEROUTER_MODEL=auto`, keep
   the existing `NINEROUTER_API_KEY` secret and `NINEROUTER_BASE_URL`, then
   set `NINEROUTER_ZERO_COST_VERIFIED=true` and
   `NINEROUTER_ZERO_COST_POLICY=zero-cost-only`. `wrangler secret put` for
   secrets; no value is committed.
5. Only after operator verification is `zero_cost_unverified` cleared. No
   live test is performed by `npm test`; tests never make inference and use a
   fetch spy to prove zero outbound calls. Do not claim a live pass.

---

## 4. Stable connectivity — exact external limitation

**A temporary Cloudflare Quick Tunnel is NOT long-term.** No paid
infrastructure is created and no new tunnel is created here; no existing
infrastructure is renamed.

- A previously recorded staging note (`STAGING_ACCEPTANCE_REPORT.md`, repo
  root; not re-verified, no credential read) documents staging
  `NINEROUTER_BASE_URL` pointing at a **temporary account-less Cloudflare
  Quick Tunnel** (`cloudflared tunnel --url http://127.0.0.1:20128`, ephemeral
  `*.trycloudflare.com/v1`, **no uptime guarantee**, Cloudflare Online
  Services Terms, local machine must stay up) — and earlier **HTTP 530**
  origin-unreachable / `model_discovery_failed`. `127.0.0.1` on the operator
  host is **not** reachable from a Cloudflare Worker without such a relay.
- The current deployed `NINEROUTER_BASE_URL` value is a server-only secret
  and **cannot be read, printed, or verified here**; no network call was made.
- **Exact external limitation:** stable remote 9Router reachable over
  **stable HTTPS** from the deployed Worker **cannot be established from the
  available configuration in this task**. A temporary Quick Tunnel must not
  be relied on long-term. Therefore model discovery and inference remain
  **disabled** until (a) `NINEROUTER_BASE_URL` is a stable HTTPS endpoint
  with valid TLS reachable from the Worker (existing name preserved; not
  renamed; no new/paid tunnel; no value disclosed) AND (b) the §1 zero-cost
  conditions are operator-verified. This is an **external blocker**, not a
  simulated success; no live test passed.
