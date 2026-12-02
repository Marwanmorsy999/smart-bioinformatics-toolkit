# Frontend quality + evidence (genuine Playwright captures)

All screenshots are REAL Chromium captures via Playwright (no fabrication).
Pages: index.html, workbench.html, research-assistant.html, microbiome-studio.html.
Viewports: desktop 1440x900, mobile 390x844.

## Changes
- Fix mobile chart-label overflow on .composition-frame .bar-value
  (microbiome-studio.css): robust flex min-width=0 + safe wrapping; no clipping.
- Cohesive scientific polish for Workbench, Research Assistant, Results Studio:
  hierarchy, spacing, tokenized accent/surface use, honest provenance and
  genuine-vs-demo labelling preserved; no synthetic scientific data added.

## Before/after measurements
- BEFORE (deployed staging, unauthenticated): horizontalOverflowCount=0,
  barValueOverflowCount=1 (6 span.bar-value, right overflow up to ~10px @390px),
  pageErrorCount=0, 8 screenshots.
- AFTER (local modified public/, unauthenticated): horizontalOverflowCount=0,
  barValueOverflowCount=0, pageErrorCount=0, 8 screenshots.
  Only API error is expected unauthenticated 401 on /api/workspace/projects
  on a static local server (no Worker API). On staging/authenticated this is absent.

## Files
See metrics-before.json, metrics-after.json, metrics.json, before-*/after-*.png.
Harness (reusable): web-platform/capture-quality-evidence.mjs + serve-quality-evidence.mjs.

## No
No paid calls, no secrets, no production, no synthetic scientific results.
