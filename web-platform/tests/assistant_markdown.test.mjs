import test from "node:test";
import assert from "node:assert/strict";
import { parseAssistantMarkdown } from "../public/js/assistant-markdown.js";

test("parses headings, rich inline text, lists, tables, quotes and fenced code", () => {
  const blocks = parseAssistantMarkdown([
    "# Result summary", "", "The **protein** was retrieved.", "",
    "## Evidence", "- UniProt record", "- AlphaFold metadata", "",
    "| Field | Value |", "| --- | --- |", "| Length | 142 aa |", "",
    "\x60\x60\x60python", "print('hello')", "\x60\x60\x60"
  ].join("\n"));
  assert.deepEqual(blocks.map((item) => item.type), ["heading", "paragraph", "heading", "ul", "table", "code"]);
  assert.deepEqual(blocks[3].items, ["UniProt record", "AlphaFold metadata"]);
  assert.equal(blocks[4].rows[0][1], "142 aa");
  assert.equal(blocks[5].language, "python");
  assert.equal(blocks[5].text, "print('hello')");
  const quote = parseAssistantMarkdown("> Caveat\n> No run was submitted.");
  assert.equal(quote[0].type, "quote");
});

test("HTML is preserved as plain text; links and image syntax require HTTPS URLs", () => {
  assert.equal(parseAssistantMarkdown("<img src=x onerror=alert(1)>")[0].text, "<img src=x onerror=alert(1)>");
  assert.equal(parseAssistantMarkdown("[unsafe](javascript:alert(1))")[0].text, "[unsafe](javascript:alert(1))");
});
