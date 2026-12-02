# 9Router connectivity and zero-cost gate â€” investigation record

**Branch:** `work/infra-zero-cost` (base `bf7ecfe`). **Scope:** investigation only. No
inference request, no chat completion, no deployment, no secret value read/printed,
no credential rotation, no tunnel or proxy creation, no production change. Access
date: 2026-12-02 (local machine) / repository evidence recorded earlier in
`STAGING_ACCEPTANCE_REPORT.md`.

The strict app-side gate remains **CLOSED**. Zero cost upstream is **NOT proven**;
do not set the attestation variables on the basis of this record alone.

---

## 1. Existing tunnel / 9Router configuration â€” exact evidence

### Repository

Commands (from the worktree root):

```
git ls-files | Select-String -Pattern 'vercel|tunnel|cloudflared|9router|ninerouter|tt-config|turbotunnel'
Get-ChildItem -Recurse -Force -File -Include 'vercel.json','.vercel*','*.vercel*'
Select-String -Path web-platform/wrangler.toml -Pattern 'NINEROUTER'
```

Results:

- No `vercel.json`, `.vercel/`, `.vercel*`, `cloudflared` config or `tt`/
  `turbotunnel` config file exists in the worktree.
- `web-platform/wrangler.toml:18,53-56`: only `NINEROUTER_ENABLED` (false at top
  level, `true` at `[env.staging.vars]`), `NINEROUTER_MODEL = "auto"`,
  `NINEROUTER_TIMEOUT = "60"` are plain vars. `NINEROUTER_BASE_URL` and
  `NINEROUTER_API_KEY` are staging-only secrets (names only; values never read).
- `STAGING_ACCEPTANCE_REPORT.md:85-110` records that the earlier tunnel was an
  account-less Cloudflare **Quick Tunnel** (`cloudflared tunnel --url
  http://127.0.0.1:20128`, ephemeral `*.trycloudflare.com/v1`) and that the
  hostname was deliberately withheld. It also records that the earlier Vercel
  tunnel claim could not be verified: no Vercel CLI/project/credentials were
  found. This investigation found no new evidence of a Vercel tunnel.

### Machine

```
Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node|cloudflared|vercel|tt|tunnel' -or $_.CommandLine -match '9router|cloudflared|vercel|turbotunnel|20128' }
Get-NetTCPConnection -LocalPort 20128
Get-ChildItem "$env:USERPROFILE\.9router", "$env:USERPROFILE\.cloudflared", "$env:USERPROFILE\AppData\Roaming\9router" -Recurse -File
Get-Command vercel,tt,turbotunnel,cloudflared,wrangler
Get-ChildItem $env:USERPROFILE,'D:\DevCache\Temp\opencode\wt\infra' -Filter '.vercel' -Directory -Force -Recurse
```

Results:

- 9Router **is running locally**: `node.exe` PID 13336
  (`...\v24.21.0\node_modules\9router\cli.js --tray --skip-update`), PID 13804
  (`...\9router\app\custom-server.js`), plus a tray helper whose tooltip is
  `9Router - Port 20128`. Global install `9router@0.5.119` at
  `D:\tools\nvm\v24.21.0\node_modules\9router`.
- `Get-NetTCPConnection -LocalPort 20128`: `0.0.0.0:20128 Listen` and
  `127.0.0.1:20128 Established`, owner PID 13804.
- **No** `vercel`, `tt`, `turbotunnel` or `wrangler` executable; no
  `cloudflared` process. `cloudflared.exe` exists at
  `C:\Users\maram\AppData\Local\Microsoft\WinGet\Links\cloudflared.exe` but
  `C:\Users\maram\.cloudflared` is **empty** (no `cert.pem`, no config).
  No `.vercel` directory under the user profile or the worktree.
- 9Router state lives at `C:\Users\maram\AppData\Roaming\9router`
  (`db/data.sqlite`, `model-catalog*.json`, `headroom/`, `jwt-secret`,
  `auth/cli-secret`). Secret files were **not read and not printed**.

Local liveness check (model listing only; **no inference**, no key sent):

```
Invoke-WebRequest -Uri 'http://127.0.0.1:20128/v1/models' -Method Get -TimeoutSec 15
```

Result: `HTTP 200`, `models=570`, `auto_present=True`. This proves the local
origin is alive; it does **not** prove the public tunnel is alive, nor that
`auto` is free. The staging `NINEROUTER_BASE_URL` secret cannot be read here,
so the previously used tunnel endpoint was not inspected or recreated.

**Verdict on tunnels:** no existing Vercel tunnel configuration is discoverable
on this machine or in the repo; nothing was created or changed.

---

## 2. Zero-cost gate audit (code)

All provider egress in `web-platform/providers/ninerouter/index.js` funnels
through `call()`, which calls `requireZeroCost(ctx)` before `fetch`.
`serverEnv(ctx)` uses **only** server env (`ctx.env` if supplied, otherwise the
construction-time env); no request body/header/query field is read into it.
Fresh checks were verified on: `models`, `chat`, `buildChatBody`,
`openChatStream`, `streamEvents`, `streamChatResponse`, `consumeChatStream`,
`streamChat`, `submitJob`, `healthCheck`, `getCapabilities`, `status`, and the
central `call()`.

Handler paths (`web-platform/functions/`): assistant `onStatus`/`onChat`,
orchestration `status`/`reason`, `requireEnabled` in `providers/_lib.js`, and
every `/api/providers/*` handler (`chat`, `plan`, `jobs`, `[id]`,
`capabilities`, `limits`, `index`, `providers/index`) check the same
server-only gate **before** any provider call. `getCachedCapabilities` and
`getCachedHealth` short-circuit on a closed gate and include the full gate
state in their cache keys, so no stale `available` is reused. `worker.js`
passes the Worker bindings as `env`; `context.deps` is a test seam, not a
request field. `selectedModel()` ignores request `model` and always sends
server-owned `auto`. No paid fallback exists in any layer.

**No functional bypass or code gap was found; no source change was needed.**

Test command and result (`web-platform`):

```
node --test tests/ninerouter_zero_cost.test.mjs tests/ninerouter_zero_cost_cache.test.mjs tests/ninerouter_adapter.test.mjs
```

`tests 25 / pass 25 / fail 0`. The fetch spy recorded **zero outbound calls**
in every closed-gate case; the offline stub used to seed caches while the gate
was open never contacted a real provider. No test env was changed to keep the
gate open in production.

---

## 3. Variables required to OPEN the gate (names only)

Required, all from **server-side env**, with exact values:

| Variable | Required value | Present in `wrangler.toml`? |
|---|---|---|
| `NINEROUTER_ZERO_COST_VERIFIED` | `true` | **No** |
| `NINEROUTER_MODEL` | `auto` | Yes, `[env.staging.vars]` line 54 |
| `NINEROUTER_ZERO_COST_POLICY` | `zero-cost-only` | **No** |

The pre-existing `NINEROUTER_ENABLED=true`, `NINEROUTER_BASE_URL` and
`NINEROUTER_API_KEY` are still required separately. The two missing variables
are **operator attestations**, not measurements of cost.

Staging-only activation (not performed here, and not recommended until آ§4 is
resolved):

```
cd web-platform
wrangler secret put NINEROUTER_ZERO_COST_VERIFIED --env staging
wrangler secret put NINEROUTER_ZERO_COST_POLICY --env staging
```

No `--env` (or `--env production`) command must be run; the existing
`NINEROUTER_API_KEY` and `NINEROUTER_MODEL=auto` are left untouched. Adding the
same keys to `[env.staging.vars]` instead is an alternative, but then the
attestation values would be committed.

---

## 4. Can upstream 9Router be shown to enumerate ONLY zero-cost routes?

Method: read-only inspection of `C:\Users\maram\AppData\Roaming\9router\db\data.sqlite`
via `better-sqlite3` (readonly), redacting every key/value whose name looks
credential-like. No inference, no agent API call.

Evidence **FOR** zero-cost routing:

- Several active connections are explicitly free pools: `OpenRouter Free Pool`,
  `NVIDIA NIM Free`, `Groq Fast Free`, `LLM7 Free`; `Requesty Free Pool` and
  `Z.ai Free API` nodes exist (the latter inactive).
- The `auto` combo includes `:free` / Cloudflare Workers-model ids; many
  historical `usageHistory` rows for those ids have `cost = 0`.
- `disabledModels` scopes disable a number of paid-looking models.

Evidence **AGAINST** zero-cost routing (decisive):

- The `auto` combo (`combos` table) contains ids such as
  `cl/ricursiveai/ripple-65b-preview`, `cl/amazon/nova-pro-v1`,
  `cl/mistralai/mistral-small-3.1-24b-instruct`, `gemini/gemini-3.5-flash-lite`,
  `groq/qwen/qwen3.8-27b`, `agnes/agnes-2.5-flash`, etc. â€” not an exclusively
  free list.
- `settings.data`: `comboStrategies.auto.fallbackStrategy = "fallback"`,
  `comboStrategy = "fallback"`, `fallbackStrategy = "round-robin"`. So `auto`
  walks a fallback chain; no free-only/no-paid restriction appears in
  `settings` or `kv`.
- `usageHistory` shows **nonzero** costs for models that appear in that chain,
  e.g. `gemini-3-flash-preview` (sum 1.2765), `gemini-3.6-flash` (sum 3.0772),
  `gemini-3.5-flash-lite` (sum 0.5464), `gemini-3.1-flash-lite-preview`
  (sum 0.3438), `qwen/qwen3.8-27b` (sum 0.1133), `deepseek-v4-pro`
  (sum 0.4399). Falling back to these would incur cost.
- Active, paid-capable provider connections exist (e.g. `gemini`, `agnes`,
  `cline`, `kilocode`, `tokenrouter`, `openrouter`, `cloudflare-ai`). Their
  model-lock keys include Claude/GPT/Gemini/Pro ids; the `cline` connection
  (used by `cl/` routes in `auto`) includes `amazon/nova-pro-v1`,
  `openai/gpt-6.2-*`, etc. Paid providers are demonstrably reachable.
- `GET /v1/models` exposes no pricing/free/cost field; earlier work recorded
  404 for `/v1/pricing`, `/v1/billing`, `/v1/usage`. Listing a model is not
  proof that its route is free.

**Verdict:** upstream `auto` cannot be shown to enumerate only zero-cost
routes/fallbacks; paid fallbacks are reachable in the inspected local config.
Zero-cost is **NOT established**. The gate must stay closed and no inference
may be sent until an operator attests otherwise (and, ideally, until upstream
offers an enforceable native free-only restriction plus authoritative billing
evidence). Nothing in this record changes staging or production configuration.

