import test from "node:test";
import assert from "node:assert/strict";
import {
  createIdentifierLedger, createStreamingIdentifierFilter, UNVERIFIED_ID_MARKER as X
} from "../functions/api/assistant/_id-grounding.js";

const stream = (ledger, text, size) => {
  const filter = createStreamingIdentifierFilter(ledger);
  let out = "";
  for (let i = 0; i < text.length; i += size) out += filter.push(text.slice(i, i + size));
  return out + filter.flush();
};

test("invented identifiers are removed and supplied ones are kept", () => {
  const ledger = createIdentifierLedger();
  ledger.add({ drugs: [{ id: "CHEMBL939" }], pmid: "12345678", pathway: "R-HSA-69620" });
  const text = "Gefitinib CHEMBL939, erlotinib CHEMBL63. PMID: 12345678, PMID 99999999. R-HSA-69620 and R-HSA-111465; hsa04115.";
  assert.equal(ledger.filter(text),
    `Gefitinib CHEMBL939, erlotinib ${X}. PMID: 12345678, PMID ${X}. R-HSA-69620 and ${X}; ${X}.`);
  assert.equal(ledger.removedCount(), 4);
  assert.match(ledger.notice(), /4 database IDs were removed/);
});

test("ordinary prose, numbers and sequences are never altered", () => {
  const ledger = createIdentifierLedger();
  const text = "In 2026 the RNA (1,500 bp) had 10.5% error; HP rank 10. R-squared 0.9, CHO cells, ENSURE results, GO terms, version 10.17.0.";
  assert.equal(ledger.filter(text), text);
  for (const size of [1, 2, 3, 7]) assert.equal(stream(ledger, text, size), text);
  assert.equal(ledger.notice(), "");
});

test("streamed output equals whole-text filtering for every fragment size", () => {
  const text = "**Erlotinib**: CHEMBL63 (rs28934578)\n**PMID:** 99999999, doi 10.1000/xyz.123, https://pubmed.ncbi.nlm.nih.gov/88888888/ IPR011615, IPR000001 GO:0005515 end CHEMBL12";
  const make = () => { const l = createIdentifierLedger(); l.add("IPR011615"); return l; };
  const expected = make().filter(text);
  assert.doesNotMatch(expected, /CHEMBL|rs289|99999999|88888888|10\.1000|IPR000001/);
  assert.match(expected, /IPR011615/);
  for (let size = 1; size <= 40; size += 1) assert.equal(stream(make(), text, size), expected, `size ${size}`);
});

test("an identifier is not accepted because it merely starts with a known one", () => {
  const ledger = createIdentifierLedger();
  ledger.add("CHEMBL93");
  assert.equal(stream(ledger, "CHEMBL939 CHEMBL93", 4), `${X} CHEMBL93`);
});
