const MAX_PDF_OBJECTS = 30000;
const MAX_PDF_PAGES = 2000;
const MAX_PDF_EXPANDED_BYTES = 16 * 1024 * 1024;
const MAX_PDF_TEXT_CHARS = 1_000_000;

function latin1(bytes) {
  return new TextDecoder("latin1").decode(bytes);
}

function bytesFromLatin1(value) {
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) bytes[i] = value.charCodeAt(i) & 255;
  return bytes;
}

function readReferences(value) {
  return [...String(value ?? "").matchAll(/(\d+)\s+\d+\s+R\b/g)]
    .map((match) => Number(match[1]));
}

function readPdfObjects(bytes) {
  const source = latin1(bytes);
  const objects = new Map();
  const objectStart = /(\\d+)\\s+(\\d+)\\s+obj\\b/g;
  let match;
  while ((match = objectStart.exec(source))) {
    if (objects.size >= MAX_PDF_OBJECTS) throw new Error("This PDF contains too many indirect objects to inspect safely.");
    const objectNumber = Number(match[1]);
    const bodyStart = objectStart.lastIndex;
    const streamMatch = /\\bstream\\r?\\n/.exec(source.slice(bodyStart));
    let dictionary;
    let stream = null;
    let next;
    if (streamMatch) {
      const streamToken = bodyStart + streamMatch.index;
      const endOfObjectBeforeStream = source.indexOf("endobj", bodyStart);
      if (endOfObjectBeforeStream >= 0 && endOfObjectBeforeStream < streamToken) {
        dictionary = source.slice(bodyStart, endOfObjectBeforeStream);
        next = endOfObjectBeforeStream + 6;
      } else {
        dictionary = source.slice(bodyStart, streamToken);
        const dataStart = streamToken + streamMatch[0].length;
        const directLength = /\\/Length\\s+(\\d+)\\b/.exec(dictionary);
        let dataEnd;
        if (directLength) {
          dataEnd = dataStart + Number(directLength[1]);
          if (dataEnd > bytes.length) throw new Error("A PDF stream extends beyond the file.");
        } else {
          const marker = source.indexOf("endstream", dataStart);
          if (marker < 0) throw new Error("A PDF stream has no end marker.");
          dataEnd = marker;
          while (dataEnd > dataStart && (bytes[dataEnd - 1] === 10 || bytes[dataEnd - 1] === 13)) dataEnd -= 1;
        }
        stream = bytes.slice(dataStart, dataEnd);
        const endStream = source.indexOf("endstream", dataEnd);
        const endObject = source.indexOf("endobj", endStream >= 0 ? endStream + 9 : dataEnd);
        if (endObject < 0) throw new Error("A PDF stream object has no end marker.");
        next = endObject + 6;
      }
    } else {
      const endObject = source.indexOf("endobj", bodyStart);
      if (endObject < 0) throw new Error("This PDF has an unterminated indirect object.");
      dictionary = source.slice(bodyStart, endObject);
      next = endObject + 6;
    }
    objects.set(objectNumber, { number: objectNumber, dictionary, stream });
    objectStart.lastIndex = next;
  }
  return { source, objects };
}
async function expandPdfStream(object, budget) {
  if (!object || !object.stream) return "";
  const filters = object.dictionary.match(/\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/)?.[1] ?? "";
  if (!filters) return latin1(object.stream);
  if (!/FlateDecode/.test(filters) || /ASCII85Decode|LZWDecode|RunLengthDecode|DCTDecode|JPXDecode|CCITTFaxDecode/.test(filters)) {
    return "";
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser cannot decompress text streams in this PDF.");
  }
  const reader = new Blob([object.stream]).stream()
    .pipeThrough(new DecompressionStream("deflate")).getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      budget.total += value.byteLength;
      if (budget.total > MAX_PDF_EXPANDED_BYTES || size > MAX_PDF_EXPANDED_BYTES) {
        await reader.cancel();
        throw new Error("The PDF expands beyond the safe text-extraction limit.");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* reader already closed or cancelled */ }
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return latin1(result);
}

function utf16beHex(value) {
  const clean = String(value ?? "").replace(/\s+/g, "");
  const units = [];
  for (let i = 0; i + 3 < clean.length; i += 4) units.push(Number.parseInt(clean.slice(i, i + 4), 16));
  return String.fromCharCode(...units);
}

function incrementUtf16Hex(value, increment) {
  const clean = String(value ?? "").replace(/\s+/g, "").toUpperCase();
  if (clean.length < 4 || clean.length % 4 !== 0) return clean;
  const units = [];
  for (let i = 0; i < clean.length; i += 4) units.push(Number.parseInt(clean.slice(i, i + 4), 16));
  for (let i = units.length - 1; i >= 0 && increment > 0; i -= 1) {
    const sum = units[i] + (increment % 65536);
    increment = Math.floor(increment / 65536) + Math.floor(sum / 65536);
    units[i] = sum % 65536;
  }
  return units.map((unit) => unit.toString(16).padStart(4, "0")).join("").toUpperCase();
}

function parseToUnicodeMap(cmap) {
  const map = new Map();
  const add = (source, destination) => {
    const key = source.replace(/\s+/g, "").toUpperCase();
    if (/^(?:[0-9A-F]{2})+$/.test(key) && destination) map.set(key, utf16beHex(destination));
  };
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) add(pair[1], pair[2]);
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const rows = block[1].split(/\r?\n/);
    for (const row of rows) {
      const range = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]+)>|\[([^\]]*)\])/.exec(row);
      if (!range) continue;
      const first = Number.parseInt(range[1], 16);
      const last = Number.parseInt(range[2], 16);
      if (!Number.isFinite(first) || !Number.isFinite(last) || last < first || last - first > 4096) continue;
      const sourceWidth = range[1].length;
      if (range[5] !== undefined) {
        const values = [...range[5].matchAll(/<([0-9A-Fa-f]+)>/g)].map((item) => item[1]);
        for (let offset = 0; offset <= last - first && offset < values.length; offset += 1) {
          add((first + offset).toString(16).padStart(sourceWidth, "0"), values[offset]);
        }
      } else {
        for (let offset = 0; offset <= last - first; offset += 1) {
          add((first + offset).toString(16).padStart(sourceWidth, "0"), incrementUtf16Hex(range[4], offset));
        }
      }
    }
  }
  return map;
}

function decodePdfString(raw, cmap) {
  const bytes = bytesFromLatin1(raw);
  if (!cmap || cmap.size === 0) {
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return utf16beHex([...bytes.slice(2)].map((item) => item.toString(16).padStart(2, "0")).join(""));
    }
    return new TextDecoder("windows-1252").decode(bytes);
  }
  const widths = [...new Set([...cmap.keys()].map((key) => key.length / 2))].sort((a, b) => b - a);
  let output = "";
  for (let offset = 0; offset < bytes.length;) {
    let found = false;
    for (const width of widths) {
      if (offset + width > bytes.length) continue;
      const key = [...bytes.slice(offset, offset + width)].map((item) => item.toString(16).padStart(2, "0")).join("").toUpperCase();
      if (!cmap.has(key)) continue;
      output += cmap.get(key);
      offset += width;
      found = true;
      break;
    }
    if (!found) {
      output += String.fromCharCode(bytes[offset]);
      offset += 1;
    }
  }
  return output;
}

function parseLiteralString(source, start) {
  let depth = 1;
  let output = "";
  let index = start + 1;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (char === "\\") {
      if (index >= source.length) break;
      const escaped = source[index++];
      const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
      if (Object.hasOwn(simple, escaped)) output += simple[escaped];
      else if (escaped === "\r" || escaped === "\n") {
        if (escaped === "\r" && source[index] === "\n") index += 1;
      } else if (/[0-7]/.test(escaped)) {
        let octal = escaped;
        for (let count = 0; count < 2 && /[0-7]/.test(source[index] ?? ""); count += 1) octal += source[index++];
        output += String.fromCharCode(Number.parseInt(octal, 8) & 255);
      } else output += escaped;
    } else if (char === "(") {
      depth += 1;
      output += char;
    } else if (char === ")") {
      depth -= 1;
      if (depth > 0) output += char;
    } else output += char;
  }
  if (depth !== 0) throw new Error("A PDF text string is not terminated.");
  return { value: output, end: index };
}

function tokenizePdfContent(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char) || char === "\0") { index += 1; continue; }
    if (char === "%") {
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index += 1;
      continue;
    }
    if (char === "(") {
      const parsed = parseLiteralString(source, index);
      tokens.push({ type: "string", value: parsed.value });
      index = parsed.end;
      continue;
    }
    if (char === "<" && source[index + 1] !== "<") {
      const end = source.indexOf(">", index + 1);
      if (end < 0) break;
      const hex = source.slice(index + 1, end).replace(/\s+/g, "").replace(/[^0-9A-Fa-f]/g, "");
      const padded = hex.length % 2 ? hex + "0" : hex;
      tokens.push({ type: "string", value: latin1(Uint8Array.from(padded.match(/.{2}/g) ?? [], (pair) => Number.parseInt(pair, 16))) });
      index = end + 1;
      continue;
    }
    if (char === "[") { tokens.push({ type: "array-start", value: "[" }); index += 1; continue; }
    if (char === "]") { tokens.push({ type: "array-end", value: "]" }); index += 1; continue; }
    if (char === "/" ) {
      const start = ++index;
      while (index < source.length && !/[\s()[\]<>/%]/.test(source[index])) index += 1;
      tokens.push({ type: "name", value: source.slice(start, index) });
      continue;
    }
    if (char === "<" && source[index + 1] === "<") {
      const end = source.indexOf(">>", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    const start = index;
    while (index < source.length && !/[\s()[\]<>/%]/.test(source[index])) index += 1;
    if (index === start) { index += 1; continue; }
    const value = source.slice(start, index);
    tokens.push({ type: /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(value) ? "number" : "word", value });
  }
  return tokens;
}

function decodePageText(content, fontMaps) {
  const tokens = tokenizePdfContent(content);
  let currentFont = "";
  let output = "";
  const cmap = () => fontMaps.get(currentFont) ?? null;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "word") continue;
    if (token.value === "Tf") {
      const font = tokens[index - 2];
      if (font?.type === "name") currentFont = font.value;
    } else if (token.value === "Tj" || token.value === "'") {
      const text = tokens[index - 1];
      if (text?.type === "string") output += (token.value === "'" ? "\n" : "") + decodePdfString(text.value, cmap());
    } else if (token.value === "\"") {
      const text = tokens[index - 1];
      if (text?.type === "string") output += "\n" + decodePdfString(text.value, cmap());
    } else if (token.value === "TJ") {
      let start = index - 1;
      while (start >= 0 && tokens[start].type !== "array-start") start -= 1;
      if (start >= 0) {
        for (let cursor = start + 1; cursor < index - 1; cursor += 1) {
          const item = tokens[cursor];
          if (item.type === "string") output += decodePdfString(item.value, cmap());
          else if (item.type === "number" && Number(item.value) > 180) output += " ";
        }
      }
    } else if (["Td", "TD", "T*", "ET"].includes(token.value)) {
      output += "\n";
    }
  }
  return output;
}

function dictionaryContents(value, key) {
  const pattern = new RegExp("\\/" + key + "\\s*(<<|\\d+\\s+\\d+\\s+R)");
  const match = pattern.exec(value);
  if (!match) return "";
  const start = match.index + match[0].lastIndexOf(match[1]);
  if (match[1].startsWith("<<")) {
    let depth = 0;
    for (let index = start; index < value.length - 1; index += 1) {
      if (value.slice(index, index + 2) === "<<") { depth += 1; index += 1; }
      else if (value.slice(index, index + 2) === ">>") {
        depth -= 1;
        index += 1;
        if (depth === 0) return value.slice(start, index + 1);
      }
    }
    return "";
  }
  const reference = /^(\d+)\s+\d+\s+R/.exec(value.slice(start));
  return reference ? "@" + reference[1] : "";
}

function resourceText(object, objects, depth = 0) {
  if (!object || depth > 4) return "";
  const resource = dictionaryContents(object.dictionary, "Resources");
  if (!resource) {
    const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(object.dictionary);
    return parent ? resourceText(objects.get(Number(parent[1])), objects, depth + 1) : "";
  }
  if (resource.startsWith("@")) return objects.get(Number(resource.slice(1)))?.dictionary ?? "";
  return resource;
}

function fontReferences(resources, objects) {
  const fontSection = dictionaryContents(resources, "Font");
  const fontDictionary = fontSection.startsWith("@")
    ? objects.get(Number(fontSection.slice(1)))?.dictionary ?? ""
    : fontSection;
  const references = new Map();
  for (const item of fontDictionary.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R\b/g)) {
    references.set(item[1], Number(item[2]));
  }
  return references;
}

async function cmapForFont(fontObject, objects, budget) {
  if (!fontObject) return new Map();
  const reference = /\/ToUnicode\s+(\d+)\s+\d+\s+R\b/.exec(fontObject.dictionary);
  if (!reference) return new Map();
  const stream = await expandPdfStream(objects.get(Number(reference[1])), budget);
  return stream ? parseToUnicodeMap(stream) : new Map();
}

async function pageOrder(objects) {
  const catalog = [...objects.values()].find((item) => /\/Type\s*\/Catalog\b/.test(item.dictionary));
  const root = catalog && /\/Pages\s+(\d+)\s+\d+\s+R\b/.exec(catalog.dictionary);
  const ordered = [];
  const visited = new Set();
  const visit = (number) => {
    if (visited.has(number) || ordered.length >= MAX_PDF_PAGES) return;
    visited.add(number);
    const object = objects.get(number);
    if (!object) return;
    if (/\/Type\s*\/Page\b/.test(object.dictionary) && !/\/Type\s*\/Pages\b/.test(object.dictionary)) {
      ordered.push(object);
      return;
    }
    const kids = dictionaryContents(object.dictionary, "Kids");
    if (kids.startsWith("<<")) return;
    const array = /\[([\s\S]*?)\]/.exec(object.dictionary.slice(object.dictionary.indexOf("/Kids")));
    if (!array) return;
    for (const child of readReferences(array[1])) visit(child);
  };
  if (root) visit(Number(root[1]));
  if (ordered.length) return ordered;
  return [...objects.values()].filter((item) => /\/Type\s*\/Page\b/.test(item.dictionary)
    && !/\/Type\s*\/Pages\b/.test(item.dictionary)).slice(0, MAX_PDF_PAGES);
}

export async function extractPdfTextFromBuffer(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 8 || bytes.length > 8 * 1024 * 1024) {
    throw new Error("PDF files must be between 8 bytes and 8 MB for in-browser text extraction.");
  }
  const header = latin1(bytes.slice(0, 16));
  if (!header.startsWith("%PDF-")) throw new Error("The selected file is not a valid PDF document.");
  const parsed = readPdfObjects(bytes);
  if (/\/Encrypt\b/.test(parsed.source.slice(parsed.source.lastIndexOf("trailer")))) {
    throw new Error("Password-protected PDFs cannot be read in the assistant yet.");
  }
  const budget = { total: 0 };
  const fontCache = new Map();
  const pageTexts = [];
  const pages = await pageOrder(parsed.objects);
  for (const page of pages) {
    const contents = dictionaryContents(page.dictionary, "Contents");
    let contentIds = [];
    if (contents.startsWith("@")) contentIds = [Number(contents.slice(1))];
    else {
      const at = page.dictionary.indexOf("/Contents");
      const array = at >= 0 ? /\[([\s\S]*?)\]/.exec(page.dictionary.slice(at)) : null;
      if (array) contentIds = readReferences(array[1]);
    }
    if (!contentIds.length) continue;
    const resources = resourceText(page, parsed.objects);
    const fonts = fontReferences(resources, parsed.objects);
    const maps = new Map();
    for (const [name, objectId] of fonts) {
      if (!fontCache.has(objectId)) {
        fontCache.set(objectId, cmapForFont(parsed.objects.get(objectId), parsed.objects, budget));
      }
      maps.set(name, await fontCache.get(objectId));
    }
    for (const contentId of contentIds) {
      const stream = await expandPdfStream(parsed.objects.get(contentId), budget);
      if (stream) {
        const extracted = decodePageText(stream, maps).replace(/[ \t]+\n/g, "\n").trim();
        if (extracted) pageTexts.push(extracted);
      }
    }
  }
  const text = pageTexts.join("\n\n").replace(/\u0000/g, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) {
    throw new Error("No selectable text was found. This may be a scanned/image-only PDF or use an unsupported font encoding; OCR is not enabled.");
  }
  if (text.length > MAX_PDF_TEXT_CHARS) {
    throw new Error("Extracted PDF text exceeds the 1,000,000-character extraction limit.");
  }
  return text;
}

export async function extractPdfText(file) {
  if (!file || typeof file.arrayBuffer !== "function") throw new Error("A readable PDF file is required.");
  return extractPdfTextFromBuffer(await file.arrayBuffer());
}
