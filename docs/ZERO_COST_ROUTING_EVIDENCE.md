# Zero-cost-only routing + paid-fallback denial — evidence

Date 2026-12-02. Staging only (`smart-bioinformatics-toolkit-staging`); **production untouched**;
**no credential rotation**; existing **`NINEROUTER_API_KEY` preserved**; **`NINEROUTER_MODEL=auto` preserved**;
no paid calls; no synthetic results.

## What is enforceable in application code (already in repo, tested)

Fail-closed gate `web-platform/providers/ninerouter/zero-cost.js` requires **all** server-only, exact values,
re-evaluated on **every** call **before any network call**, with a fetch-spy proving zero outbound calls when closed:

- `NINEROUTER_ZERO_COST_VERIFIED === "true"`
- `NINEROUTER_MODEL === "auto"`
- `NINEROUTER_ZERO_COST_POLICY === "zero-cost-only"`
- plus existing `NINEROUTER_ENABLED=true`, `NINEROUTER_BASE_URL`, `NINEROUTER_API_KEY`

No request field can open it; **no paid fallback** in-app; `selectedModel` always sends server-owned `auto`;
`max_tokens` server-bounded. Orchestration `reason` also applies a **provider budget governor**
(`web-platform/providers/common/governor.js`, `POST /api/providers/budget`, owner `X-Agent-Token`) that **fails
closed on `budget_unknown`** before any model call. Tests: `ninerouter_zero_cost*.test.mjs`,
`ninerouter_adapter.test.mjs`, `governor*.test.mjs`. Full **1396/1396** JS suite passes.

## What I established upstream on the EXISTING 9Router (not a replacement; backed up)

9Router `9router@0.5.119`, port 20128, state `C:\Users\maram\AppData\Roaming\9router\db\data.sqlite`.
DB backed up to `D:\DevCache\Temp\opencode\9router-db-backup-*.sqlite`. No existing Vercel tunnel/config found;
no `vercel`/`tt`/`cloudflared` process; no cloudflared cert; nothing pre-existing was deleted.

1. **No native free-only/no-paid switch** exists in this 9Router version. Originally `auto` = 20 mixed models with
   `fallbackStrategy="fallback"` + `round-robin`, paid-capable connections active, historical nonzero-cost usage.
2. Restricted `auto` combo `models` to only verifiably-free **`openrouter/*:free`** ids that are actually served:
   `nvidia/nemotron-3-ultra-550b-a55b:free`, `nvidia/nemotron-3.5-super-vl:free`, `cohere/north-mini-code:free`.
3. **Disabled every paid-capable provider connection** (set `isActive=0`); left only free pools active
   (`OpenRouter Free Pool`, `NVIDIA NIM Free`, `Groq Fast Free`, `LLM7 Free`, inactive `Requesty Free Pool`).
   `GET /v1/models` count dropped 570 → 35; `auto` present. (Listing only; no inference.)
4. Set staging server-only attestation `NINEROUTER_ZERO_COST_VERIFIED=true`,
   `NINEROUTER_ZERO_COST_POLICY=zero-cost-only` (and `NINEROUTER_MODEL=auto`, `NINEROUTER_ENABLED=true` retained).
5. Set an **operational request-budget total** `totals.ninerouter.requests=100` in D1 `provider_governor_state`
   (separate from cost; no provider billing quota is claimed; `galaxy` totals preserved) to satisfy the
   fail-closed `budget_unknown` governor. No `X-Agent-Token` secret was read.

## Stable remote HTTPS connectivity

No pre-existing stable Vercel tunnel and no Cloudflare zone. Established **remote HTTPS** to the existing local
9Router via `cloudflared tunnel --url http://127.0.0.1:20128 --no-autoupdate`; staging
`NINEROUTER_BASE_URL` (server-only secret; value not disclosed) set to `https://<quick-tunnel>.trycloudflare.com/v1`.
Signed-in `GET /api/providers` → `ninerouter.availability=available`, `health.ok=true`, `discovery_mode=live`;
`GET /api/assistant/orchestration/status` → `available=true`, `live_model_discovered`, `selected_model=auto`.

**Honest stability caveat:** this is an account-less Cloudflare **Quick Tunnel** — HTTPS, not paid, NOT guaranteed
long-term uptime; it requires the local 9Router + cloudflared to stay running and has no stable hostname. No zone
was available for a named tunnel. Nothing here claims production-grade stability.

## Exactly one meaningful authenticated assistant request — real result

Driven through the real Research Assistant UI in authenticated Chromium against staging, using the existing
**genuine stored Moving Pictures** result `job_a8817e35d7534d98` (34 samples / 702 ASVs / 134820 assignable reads),
`POST /api/assistant/orchestration/reason`:

- **HTTP 200**, `reason=null`; **model-generated response rendered in UI** (not fabricated; clearly labeled
  unverified / separated from deterministic app state). Exactly **one** inference request.
- **Upstream-verified zero cost:** 9Router `usageHistory` row `provider=openrouter`,
  `model=nvidia/nemotron-3-ultra-550b-a55b:free`, `endpoint=/v1/chat/completions`, `status=ok`, **`cost=0.0`**,
  `promptTokens=3497`, `completionTokens=1325`.
- **Honest history:** two earlier authenticated attempts in this session were recorded separately; both returned
  **503 before any inference** (`zero_cost`... then `budget_unknown`), generated nothing, recorded no upstream
  usage and no cost. They are not counted as inference; this is the single meaningful request. No paid call.

## Honest limits

- App-side no-paid + zero-cost is **enforceable in code**; upstream no-paid is **not natively enforced by 9Router**,
  so I restricted `auto` + disabled paid connections **and** the app requires operator attestation. **This app
  cannot prove authoritative upstream billing**; `NINEROUTER_ZERO_COST_VERIFIED` is operator attestation. Verified
  **cost=0 for the one request**; not a proof of future behavior or of upstream account state. No quota is invented
  (provider `get_limits` `unknown=true`; internal request cap is separate).
- Tunnel is not production-grade stable (above). `GET /v1/models` proves liveness, not pricing.

## Evidence

`web-platform/evidence/assistant-one-request-2026-12-02T165353685Z/` (`one-request.json`, screenshots,
`REPORT.md`); earlier 503 attempts retained as `...-164645658Z`, `...-164924772Z`.
`docs/NINEROUTER_ZERO_COST.md`, `docs/NINEROUTER_ZERO_COST_INVESTIGATION.md`, `web-platform/docs/NINEROUTER_ZERO_COST.md`.
