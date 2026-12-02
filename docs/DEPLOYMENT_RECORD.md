# Deployment record — exact Git commit ↔ Cloudflare Worker version

**Environment:** `staging` (non-production Worker `smart-bioinformatics-toolkit-staging`, account `d2209cda…`,
`wrangler deploy --env staging`, `--keep-vars`). **Production is completely untouched.** No paid calls.
Staging URL: `https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev` (HTTP 200 verified).

## Integrated change set

- **Git commit (app + evidence):** `156cf3e3a03de9152e284cf8c11bcbc6b38fc3f7`
- **Branch(es):** `phase-1-robustness-safety` (public default) and `work/full-product-completion`, both at this commit.
- **CI:** `tests` workflow — `python-tests`, `javascript-tests` (1396/1396), `plugin-compliance`, then `deploy-staging`,
  on pushes to **both** `phase-1-robustness-safety` and `work/full-product-completion` (needs all tests). No production deploy.
- **Deploy trigger message:** `GitHub 156cf3e3a03de9152e284cf8c11bcbc6b38fc3f7`.

## Cloudflare Worker version(s) for commit `156cf3e3a03de9152e284cf8c11bcbc6b38fc3f7`

Two identical deployments were created (one per branch push); latest serving (100%) is **bold**:

1. `7c4c56a4-0a86-42a6-95bd-1c93b270bc02` created `2026-12-02T16:59:55Z`
2. **`4efad9f7-c3a3-4a48-8584-d598efdccf34` created `2026-12-02T17:00:31Z` (serving 100%)**

Verified via Cloudflare API `GET /accounts/d2209cda…/workers/scripts/smart-bioinformatics-toolkit-staging/deployments`.
Production worker `smart-bioinformatics-toolkit` was not modified.

## This record commit

This file is added in a follow-up commit on top of `156cf3e…`; that follow-up commit will itself be deployed to
**staging** by CI, creating a new staging version, but it changes **documentation only** (no application code, no
production). The app+evidence commit ↔ version mapping recorded above is unaffected.

## Note

Staging `NINEROUTER_*` zero-cost settings and `NINEROUTER_BASE_URL` are server-only secrets; their values are not
recorded. See `docs/ZERO_COST_ROUTING_EVIDENCE.md`. 9Router local upstream changes (restricting `auto`, disabling
paid connections, operational request budget) are outside this repo; DB backed up.
