import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { consensusStatusToken, verdictStatusToken, safeEvidenceHref } from "../public/js/taxonomy-render-security.js";

const here=path.dirname(fileURLToPath(import.meta.url));
test("consensus status classes are restricted to known states",()=>{
  for(const value of ["species_agreement","ambiguous_species","higher_rank_only","conflicting_lineages","insufficient_evidence"])assert.equal(consensusStatusToken(value),value);
  for(const value of ["unexpected status","x onmouseover=alert(1)",'"><svg onload=alert(1)>',null,{}])assert.equal(consensusStatusToken(value),"insufficient_evidence");
});
test("verdict status classes are restricted to known states",()=>{
  for(const value of ["species_supported","group_level_only","genus_level_only","below_screening_threshold","insufficient_evidence"])assert.equal(verdictStatusToken(value),value);
  assert.equal(verdictStatusToken('x" onmouseover="alert(1)'),"insufficient_evidence");
  assert.equal(verdictStatusToken(null),"insufficient_evidence");
});
test("evidence hrefs accept explicit absolute HTTP(S) without credentials",()=>{
  assert.equal(safeEvidenceHref("https://example.org/reference"),"https://example.org/reference");
  assert.equal(safeEvidenceHref("http://example.org/reference"),"http://example.org/reference");
  for(const value of ["javascript:alert(1)","data:text/html,<svg onload=alert(1)>","//evil.example/path","/relative/path","https://user:password@example.org/path","https://"," https://example.org/","https://example.org/\n",42,null])assert.equal(safeEvidenceHref(value),null,String(value));
});
test("taxonomy UI source has no HTML parser sink",async()=>{
  const source=await readFile(path.resolve(here,"../public/js/taxonomy-app.js"),"utf8");
  assert.doesNotMatch(source,/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
  assert.match(source,/safeEvidenceHref\(group\.source_url\)/);
  assert.match(source,/consensusStatusToken\(cons\.status\)/);
  assert.match(source,/verdictStatusToken\(verdict\.status\)/);
});
