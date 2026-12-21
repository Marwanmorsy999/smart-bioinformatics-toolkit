function safeHttpsHref(value) {
  return typeof value === "string" && /^https:\/\/[^\s"'<>]+$/i.test(value) ? value : "";
}

function safeScientificImageHref(value) {
  const href = safeHttpsHref(value);
  if (!href) return "";
  try {
    const hostname = new URL(href).hostname.toLowerCase();
    return ["alphafold.ebi.ac.uk", "www.ebi.ac.uk", "www.ncbi.nlm.nih.gov", "europepmc.org", "pubmed.ncbi.nlm.nih.gov"].includes(hostname)
      ? href : "";
  } catch { return ""; }
}

function cellsFromRow(line) {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) value = value.slice(0, -1);
  return value.split("|").map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isTableDivider(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function isBlockStart(lines, index) {
  const line = lines[index] ?? "";
  return /^ {0,3}(\x60\x60\x60|#{1,6}\s|>|[-*+]\s|\d+[.)]\s|---+\s*$)/.test(line)
    || (line.includes("|") && isTableDivider(lines[index + 1] ?? ""));
}

export function parseAssistantMarkdown(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    const fence = /^ {0,3}(\x60{3,})([a-zA-Z0-9_+.-]*)\s*$/.exec(line);
    if (fence) {
      const code = [];
      index += 1;
      while (index < lines.length && !/^ {0,3}\x60{3,}\s*$/.test(lines[index])) code.push(lines[index++]);
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", language: fence[2] || "", text: code.join("\n") });
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) { blocks.push({ type: "heading", level: heading[1].length, text: heading[2] }); index += 1; continue; }
    if (/^ {0,3}(---+|\*\*\*+|___+)\s*$/.test(line)) { blocks.push({ type: "rule" }); index += 1; continue; }
    if (/^\s*>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) quote.push(lines[index++].replace(/^\s*>\s?/, ""));
      blocks.push({ type: "quote", text: quote.join("\n") });
      continue;
    }
    if (line.includes("|") && isTableDivider(lines[index + 1] ?? "")) {
      const header = cellsFromRow(line);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) rows.push(cellsFromRow(lines[index++]));
      blocks.push({ type: "table", header, rows });
      continue;
    }
    const listMatch = /^(\s*)([-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (listMatch) {
      const ordered = /^\d/.test(listMatch[2]);
      const items = [];
      while (index < lines.length) {
        const match = /^(\s*)([-*+]|\d+[.)])\s+(.+)$/.exec(lines[index]);
        if (!match || /^\d/.test(match[2]) !== ordered) break;
        items.push(match[3]);
        index += 1;
      }
      blocks.push({ type: ordered ? "ol" : "ul", items });
      continue;
    }
    const paragraph = [line];
    index += 1;
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines, index)) paragraph.push(lines[index++]);
    blocks.push({ type: "paragraph", text: paragraph.join("\n") });
  }
  return blocks;
}

function appendInline(parent, text) {
  const source = String(text ?? "");
  const token = /(!?)\[([^\]]+)\]\((https:\/\/[^\s)]+)(?:\s+"([^"]*)")?\)|\x60([^\x60]+)\x60|\*\*([^*]+)\*\*|~~([^~]+)~~|\*([^*]+)\*/g;
  let cursor = 0;
  let match;
  while ((match = token.exec(source))) {
    if (match.index > cursor) parent.append(document.createTextNode(source.slice(cursor, match.index)));
    const whole = match[0];
    const bang = match[1], label = match[2], rawHref = match[3], title = match[4];
    const code = match[5], strong = match[6], struck = match[7], italic = match[8];
    if (rawHref) {
      const href = safeHttpsHref(rawHref);
      const imageHref = safeScientificImageHref(rawHref);
      if (bang === "!" && imageHref) {
        const figure = document.createElement("figure");
        figure.className = "ra-markdown-figure";
        const image = document.createElement("img");
        image.src = imageHref;
        image.alt = label;
        image.loading = "lazy";
        image.decoding = "async";
        image.referrerPolicy = "no-referrer";
        image.addEventListener("error", () => {
          const fallback = document.createElement("figcaption");
          fallback.textContent = "Image could not be loaded: " + label;
          figure.replaceChildren(fallback);
        }, { once: true });
        figure.append(image);
        if (title) {
          const caption = document.createElement("figcaption");
          caption.textContent = title;
          figure.append(caption);
        }
        parent.append(figure);
      } else if (bang !== "!" && href) {
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.textContent = label;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.referrerPolicy = "no-referrer";
        parent.append(anchor);
      } else parent.append(document.createTextNode(label));
    } else if (code !== undefined) {
      const node = document.createElement("code");
      node.textContent = code;
      parent.append(node);
    } else if (strong !== undefined) {
      const node = document.createElement("strong");
      appendInline(node, strong);
      parent.append(node);
    } else if (struck !== undefined) {
      const node = document.createElement("del");
      appendInline(node, struck);
      parent.append(node);
    } else if (italic !== undefined) {
      const node = document.createElement("em");
      appendInline(node, italic);
      parent.append(node);
    }
    cursor = match.index + whole.length;
  }
  if (cursor < source.length) parent.append(document.createTextNode(source.slice(cursor)));
}

function appendInlineParagraph(parent, text) {
  const lines = String(text ?? "").split("\n");
  lines.forEach((line, index) => {
    if (index) parent.append(document.createElement("br"));
    appendInline(parent, line);
  });
}

export function renderAssistantMarkdown(parent, markdownText) {
  const fragment = document.createDocumentFragment();
  for (const block of parseAssistantMarkdown(markdownText)) {
    if (block.type === "rule") {
      const rule = document.createElement("hr");
      rule.className = "ra-markdown-rule";
      fragment.append(rule);
    } else if (block.type === "heading") {
      const heading = document.createElement("h" + (Math.min(block.level, 4) + 1));
      heading.className = "ra-markdown-heading";
      appendInlineParagraph(heading, block.text);
      fragment.append(heading);
    } else if (block.type === "paragraph") {
      const paragraph = document.createElement("p");
      paragraph.className = "ra-markdown-paragraph";
      appendInlineParagraph(paragraph, block.text);
      fragment.append(paragraph);
    } else if (block.type === "code") {
      const pre = document.createElement("pre");
      pre.className = "ra-markdown-code";
      const code = document.createElement("code");
      if (block.language) code.dataset.language = block.language;
      code.textContent = block.text;
      pre.append(code);
      fragment.append(pre);
    } else if (block.type === "quote") {
      const quote = document.createElement("blockquote");
      quote.className = "ra-markdown-quote";
      appendInlineParagraph(quote, block.text);
      fragment.append(quote);
    } else if (block.type === "ul" || block.type === "ol") {
      const list = document.createElement(block.type);
      list.className = "ra-markdown-list";
      for (const item of block.items) {
        const entry = document.createElement("li");
        appendInlineParagraph(entry, item);
        list.append(entry);
      }
      fragment.append(list);
    } else if (block.type === "table") {
      const wrapper = document.createElement("div");
      wrapper.className = "ra-markdown-table-wrap";
      const table = document.createElement("table");
      table.className = "ra-markdown-table";
      const thead = document.createElement("thead");
      const headerRow = document.createElement("tr");
      for (const cell of block.header.slice(0, 12)) {
        const th = document.createElement("th");
        appendInlineParagraph(th, cell);
        headerRow.append(th);
      }
      thead.append(headerRow);
      const tbody = document.createElement("tbody");
      for (const row of block.rows.slice(0, 100)) {
        const tr = document.createElement("tr");
        block.header.slice(0, 12).forEach((_, column) => {
          const td = document.createElement("td");
          appendInlineParagraph(td, row[column] ?? "");
          tr.append(td);
        });
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrapper.append(table);
      fragment.append(wrapper);
    }
  }
  parent.replaceChildren(fragment);
  return parent;
}
