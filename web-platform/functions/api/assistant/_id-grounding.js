// Database-identifier grounding for assistant replies.
//
// A language model can produce plausible but wrong database identifiers. This
// module removes identifiers from generated text unless the same identifier
// was supplied by the researcher or returned by a tool in this conversation.
// It only withholds identifiers: it never corrects, guesses or adds one.

export const UNVERIFIED_ID_MARKER = "[unverified ID removed]";

// Each pattern captures the identifier itself in group "id". Patterns are
// deliberately limited to formats that do not occur in ordinary prose.
const IDENTIFIERS = [
  String.raw`\bCHEMBL\d+\b`,
  String.raw`\bR-[A-Z]{3}-\d+(?:\.\d+)?\b`,
  String.raw`\bhsa:?\d{5}\b`,
  String.raw`\brs\d{3,}\b`,
  String.raw`\bIPR\d{6}\b`,
  String.raw`\bGO:\d{7}\b`,
  String.raw`\bNCT\d{8}\b`,
  String.raw`\bPMC\d{4,}\b`,
  String.raw`\bENS[A-Z]{0,4}[GTPE]\d{11}\b`,
  String.raw`\b(?:MONDO|EFO|HP|DOID)[_:]\d{4,}\b`,
  String.raw`\b10\.\d{4,9}/[^\s"'<>\])}*|]+`
].map((source) => `(?:${source})`).join("|");
// Bare numbers are identifiers only when the text labels them as a PMID.
const LABELLED_PMID = String.raw`(?<=\bPMIDs?\b[^\w\n]{0,6}|pubmed\.ncbi\.nlm\.nih\.gov\/)\d{4,9}\b`;
const IDENTIFIER_PATTERN = new RegExp(`${IDENTIFIERS}|${LABELLED_PMID}`, "gi");

// The end of a streamed fragment that could still grow into an identifier.
// Anything matched here is held until the next fragment settles it.
const PARTIAL_PREFIXES = ["CHEMBL", "PMIDS", "HSA:", "IPR", "GO:", "NCT", "PMC", "MONDO:", "MONDO_", "EFO:", "EFO_", "HP:", "HP_", "DOID:", "DOID_",
  "RS", "ENS", "PUBMED.NCBI.NLM.NIH.GOV/"];
const PARTIAL_COMPLETE = new RegExp([
  String.raw`CHEMBL\d*`, String.raw`R|R-[A-Z]{0,3}|R-[A-Z]{3}-[\d.]*`, String.raw`hsa:?\d*`, String.raw`rs\d*`, String.raw`IPR\d*`,
  String.raw`GO:\d*`, String.raw`NCT\d*`, String.raw`PMC\d*`, String.raw`ENS[A-Z]*\d*`, String.raw`(?:MONDO|EFO|HP|DOID)[_:]\d*`,
  String.raw`1|10|10\.\d*|10\.\d+/\S*`, String.raw`PMIDs?[^\w\n]{0,6}\d*`, String.raw`pubmed\.ncbi\.nlm\.nih\.gov/\d*`
].map((source) => `^(?:${source})$`).join("|"), "i");
const MAX_HELD_CHARS = 200;

const normalize = (value) => String(value).toUpperCase().replace(/[.,;:]+$/, "").replace(/_/g, ":").replace(/^HSA:/, "HSA");

export function extractIdentifiers(text) {
  return [...String(text ?? "").matchAll(IDENTIFIER_PATTERN)].map((match) => normalize(match[0]));
}

/** Track every identifier the researcher or a tool has actually supplied. */
export function createIdentifierLedger() {
  const known = new Set();
  const removed = new Set();
  let numbers = new Set();
  return {
    add(value) {
      const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
      if (!text) return;
      for (const id of extractIdentifiers(text)) known.add(id);
      // Tool payloads label PMIDs by field ("pmid":"123") or list them bare.
      for (const match of text.matchAll(/(?<![\w.])\d{4,9}(?![\w.])/g)) numbers.add(match[0]);
    },
    filter(text) {
      return String(text ?? "").replace(IDENTIFIER_PATTERN, (match) => {
        const trailing = /[.,;:]+$/.exec(match)?.[0] ?? "";
        const id = normalize(match);
        if (known.has(id) || (/^\d+$/.test(id) && numbers.has(id))) return match;
        removed.add(id);
        return UNVERIFIED_ID_MARKER + trailing;
      });
    },
    removedCount: () => removed.size,
    notice() {
      if (!removed.size) return "";
      const one = removed.size === 1;
      return `\n\n**${removed.size} database ID${one ? " was" : "s were"} removed** because no lookup in this chat returned ${one ? "it" : "them"}. Ask me to look ${one ? "it" : "them"} up, or check the source database.`;
    }
  };
}

function heldLength(text) {
  const start = Math.max(0, text.length - MAX_HELD_CHARS);
  const tail = text.slice(start);
  // Try every token boundary; the earliest match holds the most text.
  for (let index = 0; index < tail.length; index += 1) {
    const before = index > 0 ? tail[index - 1] : (start > 0 ? text[start - 1] : "");
    if (/[A-Za-z0-9_]/.test(before)) continue;
    const candidate = tail.slice(index);
    if (!/^[A-Za-z1]/.test(candidate)) continue;
    const upper = candidate.toUpperCase();
    if (PARTIAL_COMPLETE.test(candidate) || PARTIAL_PREFIXES.some((prefix) => prefix.startsWith(upper))) {
      return candidate.length;
    }
  }
  return 0;
}

/** Incremental filter for streamed text; flush() releases the held ending. */
export function createStreamingIdentifierFilter(ledger) {
  let held = "";
  // Look-behind patterns need the text that was already released.
  let context = "";
  const release = (text) => {
    const filtered = ledger.filter(context + text).slice(ledger.filter(context).length);
    context = (context + text).slice(-40).replace(/^\S*/, "");
    return filtered;
  };
  return {
    push(fragment) {
      const text = held + String(fragment ?? "");
      const keep = heldLength(text);
      held = keep ? text.slice(-keep) : "";
      return keep === text.length ? "" : release(text.slice(0, text.length - keep));
    },
    flush() {
      const text = held;
      held = "";
      return text ? release(text) : "";
    }
  };
}
