# Issue #5 — tracked media/evidence inventory

Snapshot: `60cb1c320536e6afd2e103195da3b186315ca0f0` on `phase-1-robustness-safety`. Counts are from the recursive Git tree. MiB = bytes / 1,048,576.

| Scope | Files | Bytes | MiB |
| --- | ---: | ---: | ---: |
| All tracked files | 1,257 | 49,025,192 | 46.75 |
| PNG | 377 | 24,541,938 | 23.41 |
| JSON | 120 | 14,378,819 | 13.71 |
| PNG + JSON inventory | 497 | 38920757 | 37.12 |
| Files in evidence-named directories | 279 | 20180260 | 19.25 |

The CSV includes every PNG/JSON path, byte count, Git blob SHA, inferred owner/category, reference hint and conservative keep disposition.

## Representative folders

| Directory | Files | Bytes | MiB |
| `docs/acceptance/evidence/` | 26 | 2480483 | 2.37 |
| `docs/acceptance/m716-evidence/` | 14 | 1420091 | 1.35 |
| `docs/final-delivery-evidence/` | 13 | 955215 | 0.91 |
| `evidence-m7-21/` | 2 | 209018 | 0.20 |
| `evidence-m7-22b/` | 25 | 1829907 | 1.75 |
| `evidence-m7-22c/` | 51 | 2370551 | 2.26 |
| `web-platform/evidence-playwright-JNxXbG/` | 15 | 350349 | 0.33 |
| `web-platform/evidence-playwright-RRUsFg/` | 15 | 340663 | 0.32 |

## Duplicate content

Git blob comparison found 48 groups of identical PNG/JSON files, with 55 additional path copies beyond one path per group. Examples include repeated M7.16/acceptance screenshots, homepage/microbiome captures and duplicate final-delivery images. Equal blob hashes prove equal bytes, not that a file path is unused.

No files were deleted, moved or archived.

## Cleanup order

1. Preserve `docs/acceptance/`, `docs/final-delivery-evidence/`, `evidence-m7-21/`, `evidence-m7-22b/` and `evidence-m7-22c/` until milestone references are checked.
2. Preserve JSON fixtures and preview snapshots as potential automated-test inputs.
3. Review per-run Playwright folders separately. Future regenerated captures may move to GitHub Actions artifacts after their producing scripts/docs are checked; retain a small canonical acceptance set in Git.
4. Remove or re-home duplicate paths only after exhaustive path-reference checks and owner review.
5. Do not add Git LFS by default; revisit only if binary growth materially harms clone/build performance.

## Reference limitations

The CSV supplies known test references for the preview and shared taxonomy fixtures plus milestone/path hints. It does not claim exhaustive text matching through every historical Markdown, HTML and test file. Unresolved rows explicitly say preserve pending reference audit.
