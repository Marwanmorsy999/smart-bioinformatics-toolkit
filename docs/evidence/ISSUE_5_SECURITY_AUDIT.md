# Issue #5 — dynamic DOM security audit

Baseline: `60cb1c320536e6afd2e103195da3b186315ca0f0`. This patch does not change scientific calculations, thresholds, taxonomy ranking or evidence semantics.

| Source | Sink | Audit result |
| --- | --- | --- |
| BLAST TSV query IDs, taxon names, candidates, evidence, warnings and verdict text | `taxonomy-app.js` | Previously used several `innerHTML` fragments. Most fields were escaped; computed support values were not. The reviewed analysis path derives those values from numeric hit data, and no demonstrated raw-string-to-executable-markup exploit was confirmed. The renderer is now DOM/textContent-only. |
| Checked-in difficult-group source references | Evidence link `href` | Repository-controlled in current code but assigned without validation. Now accepts only absolute HTTP(S), with a hostname and no credentials. |
| Computed consensus/verdict status strings | Dynamic CSS class | Values are not raw markup, but now pass through fixed allowlists with fail-closed fallback. |
| Hard-coded benchmark fixtures/thresholds | `benchmark-app.js` HTML strings | Static local fixture source; interpolated values pass through escaping. No user-controlled source was found. |
| Analysis metadata and results | `report.js` HTML builder | Dynamic values are escaped for `& < > " '`. No unescaped interpolation identified. |
| Workbench, Workspace and Assistant state | DOM/text renderers | Existing tests guard Workbench/Workspace against HTML parser sinks; Assistant uses text/DOM APIs. |

## Remediation and tests

- Replaced taxonomy result HTML parsing with DOM nodes and `textContent`.
- Added fixed consensus and verdict status allowlists.
- Validated evidence URLs before setting `href`.
- Added hostile status/URL regression cases for HTML/event handlers, malformed/relative/protocol-relative URLs, credentials, `javascript:` and `data:`.
- Kept scientific analysis modules unchanged.

## Conclusion

**No exploitable XSS was confirmed in this focused source-to-sink audit.** This is defense in depth, not a formal security certification of the full repository. The benchmark page has a separately documented inline-script/style conflict with strict CSP; that is an availability issue, not demonstrated XSS, and is not changed here.
