import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { createDocument } from "@mixmark-io/domino";

const turndown = new TurndownService({
  headingStyle: "atx",
  bulletListMarker: "-",
  codeBlockStyle: "fenced",
  fence: "```",
  emDelimiter: "*",
  strongDelimiter: "**",
  linkStyle: "inlined",
});

turndown.use(gfm);
turndown.remove(["button", "script", "style"]);
turndown.addRule("removeImages", {
  filter: node => ["IMG", "PICTURE", "SOURCE"].includes(node.nodeName),
  replacement: () => "",
});
turndown.addRule("removeSvg", {
  filter: node => node.nodeName === "SVG",
  replacement: () => "",
});
turndown.addRule("preserveCodexPlanBlockTags", {
  filter: "p",
  replacement: content => {
    // Codex recognizes these standalone control lines verbatim. Restore only paragraph text:
    // a post-conversion replacement would also rewrite literal escapes in fenced code.
    const paragraph = content.replace(/^([ \t]*)<(\/?)proposed\\_plan>([ \t]*)$/gm, "$1<$2proposed_plan>$3");
    return `\n\n${paragraph}\n\n`;
  },
});
turndown.addRule("linkInlineFilePaths", {
  filter: node => inlineFilePath(node) !== undefined,
  replacement: (_content, node) => {
    const path = node.textContent!;
    const target = path.replaceAll("\\", "/");
    // Code text becomes a plain link label, where backslashes and emphasis must be escaped.
    return `[${turndown.escape(path)}](<${target}>)`;
  },
});
turndown.addRule("compactListItem", {
  filter: "li",
  replacement: (content, node, options) => {
    const parent = node.parentNode as HTMLElement | null;
    let prefix = `${options.bulletListMarker} `;
    if (parent?.nodeName === "OL") {
      const start = Number(parent.getAttribute("start") ?? "1");
      const index = Array.prototype.indexOf.call(parent.children, node) as number;
      prefix = `${start + index}. `;
    }
    const normalized = content
      .replace(/^\n+|\n+$/g, "")
      .replace(/\n/g, `\n${" ".repeat(prefix.length)}`);
    return `${prefix}${normalized}${node.nextSibling ? "\n" : ""}`;
  },
});
turndown.addRule("preserveKatexSource", {
  filter: node => node.classList.contains("katex") && node.hasAttribute("data-codex-latex"),
  replacement: (_content, node) => {
    const source = (node as HTMLElement).getAttribute("data-codex-latex")!;
    return node.parentElement?.classList.contains("katex-display")
      ? `\n\n\\[\n${source}\n\\]\n\n`
      : `\\(${source}\\)`;
  },
});

function detachedMarkdownRoot(html: string): HTMLElement {
  const root = createDocument().createElement("div");
  root.innerHTML = html;
  return root;
}

function safeDestinationSyntax(href: string): boolean {
  return Boolean(href && href === href.trim() && !/[\u0000-\u001f\u007f<>]/.test(href)
    && !/^(?:javascript|vbscript|data):/i.test(href.replace(/[\u0000-\u0020\u007f]/g, "")));
}

function safeReferenceDestination(href: string): boolean {
  if (!safeDestinationSyntax(href)) return false;
  if (/^[a-z]:[\\/]/i.test(href) || /^\/[^/]/.test(href)) return true;
  if (!/^(?:https?|file):\/\//i.test(href)) return false;
  try {
    const url = new URL(href);
    return url.protocol === "file:" ? Boolean(url.pathname && url.pathname !== "/") : Boolean(url.hostname);
  } catch {
    return false;
  }
}

const markdownEntityReference = /&(?=(?:#[xX]?[\da-fA-F]+|[a-zA-Z][a-zA-Z\d]*);)/g;

function escapeMarkdownEntities(value: string): string {
  return value.replace(markdownEntityReference, "&amp;");
}

function literalLinkLabel(value: string): string {
  return escapeMarkdownEntities(value).replaceAll("[", "&#91;").replaceAll("]", "&#93;");
}

function protectWikiBrackets(value: string): string {
  return value.replace(/\[{2,}|\]{2,}/g, brackets => literalLinkLabel(brackets));
}

// Turndown's default link rule leaves spaces unescaped and treats backslashes
// as Markdown escapes. Angle destinations preserve these original targets.
turndown.addRule("preserveComplexAnchorDestination", {
  filter: node => node.nodeName === "A" && Boolean(node.getAttribute("href")),
  replacement: (content, node) => {
    const anchor = node as HTMLElement;
    const rawHref = anchor.getAttribute("href")!;
    if (!safeDestinationSyntax(rawHref)) return content;
    // Markdown decodes entity references in destinations. Escape their leading
    // ampersand so the renderer sees the original literal sequence.
    const href = protectWikiBrackets(escapeMarkdownEntities(rawHref.replaceAll("\\", "\\\\")));
    const destination = /[\s()\\]/.test(rawHref) ? `<${href}>` : href;
    const title = anchor.getAttribute("title")?.replace(/\s+/g, " ").trim();
    const escapedTitle = title && protectWikiBrackets(escapeMarkdownEntities(title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')));
    return `[${content}](${destination}${escapedTitle ? ` "${escapedTitle}"` : ""})`;
  },
});

function restoreVerifiedReferences(html: string | HTMLElement, targets: readonly ChatGptLinkTarget[]): string | HTMLElement {
  if (!targets.some(target => target.source === "verified-reference")) return html;
  const root = typeof html === "string" ? detachedMarkdownRoot(html) : html;
  const markers = Array.from(root.querySelectorAll<HTMLElement>("[data-codex-link-occurrence]"));
  // The occurrence must be both unique and in its original segment-local order.
  const markerCounts = new Map<string, number>();
  for (const marker of markers) {
    const occurrence = marker.getAttribute("data-codex-link-occurrence")!;
    markerCounts.set(occurrence, (markerCounts.get(occurrence) ?? 0) + 1);
  }
  const targetsByOccurrence = new Map<number, ChatGptLinkTarget[]>();
  for (const target of targets) {
    const matches = targetsByOccurrence.get(target.occurrence) ?? [];
    matches.push(target);
    targetsByOccurrence.set(target.occurrence, matches);
  }
  for (const [index, marker] of markers.entries()) {
    const occurrence = marker.getAttribute("data-codex-link-occurrence")!;
    if (occurrence !== String(index) || markerCounts.get(occurrence) !== 1) continue;
    const matches = targetsByOccurrence.get(index);
    if (matches?.length !== 1) continue;
    const target = matches[0]!;
    if (target.source !== "verified-reference" || !target.label || marker.textContent?.trim() !== target.label
      || !safeReferenceDestination(target.href) || marker.tagName !== "SPAN"
      || marker.closest('a, pre, code, .katex, button, [data-markdown-copy="code-block"], [hidden], [aria-hidden="true"]')
      || marker.querySelector("a, [data-codex-link-occurrence]")) continue;
    const anchor = root.ownerDocument.createElement("a");
    anchor.setAttribute("href", target.href);
    while (marker.firstChild) anchor.appendChild(marker.firstChild);
    marker.replaceWith(anchor);
  }
  return root;
}

const inlineTextBoundary = "address, article, aside, blockquote, br, dd, div, dl, dt, figure, figcaption, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, section, table, td, th, ul, a, code, pre, .katex";

function precedingInlineText(anchor: Element, root: HTMLElement): Node | undefined {
  let cursor: Node = anchor;
  while (cursor !== root) {
    if (cursor.previousSibling) {
      cursor = cursor.previousSibling;
      while (cursor.nodeType === 1) {
        if ((cursor as Element).matches(inlineTextBoundary)) return undefined;
        if (!cursor.lastChild) break;
        cursor = cursor.lastChild;
      }
      if (cursor.nodeType === 3 && cursor.nodeValue) return cursor;
    } else {
      const parent = cursor.parentNode;
      if (!parent || parent === root || (parent.nodeType === 1 && (parent as Element).matches(inlineTextBoundary))) return undefined;
      cursor = parent;
    }
  }
  return undefined;
}

function preserveLinkLabelLiterals(html: string | HTMLElement): string | HTMLElement {
  if (typeof html === "string" && !/<a\b|data-codex-link-occurrence/i.test(html)) return html;
  const root = typeof html === "string" ? detachedMarkdownRoot(html) : html;
  const literalContext = "code, pre, .katex, button";
  const labels = 'a[href]:not([href=""]), span[data-codex-link-occurrence], a[data-codex-link-occurrence]:not([href]), a[data-codex-link-occurrence][href=""]';
  const encoded = new Set<Node>();
  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      if (!encoded.has(node)) {
        node.nodeValue = literalLinkLabel(node.nodeValue ?? "");
        encoded.add(node);
      }
    } else if (node.nodeType === 1 && !(node as Element).matches(literalContext)) {
      for (const child of Array.from(node.childNodes)) visit(child);
    }
  };
  for (const label of Array.from(root.querySelectorAll(labels))) {
    if (label.matches("a") && label.closest("code, pre")) {
      // Literal code uses its text, including any anchor-shaped DOM children.
      label.replaceWith(root.ownerDocument.createTextNode(label.textContent ?? ""));
      continue;
    }
    if (label.closest(literalContext)) continue;
    if (label.matches('a[href]:not([href=""])')) {
      // A literal exclamation mark immediately before a link would turn it
      // into Markdown image syntax. Encode only that punctuation in prose.
      const previous = precedingInlineText(label, root);
      if (previous?.nodeType === 3 && previous.nodeValue?.endsWith("!")) {
        previous.nodeValue = previous.nodeValue.slice(0, -1) + "&#33;";
      }
    }
    visit(label);
  }
  return root;
}

function preserveKatexSource(html: string | HTMLElement): string | HTMLElement {
  if (typeof html === "string" && !html.includes("katex")) return html;
  const root = typeof html === "string" ? detachedMarkdownRoot(html) : html;
  for (const math of Array.from(root.querySelectorAll(".katex"))) {
    if (math.closest("pre, code")) continue;
    const sources = math.querySelectorAll('annotation[encoding="application/x-tex"]');
    if (sources.length !== 1) throw new Error("ChatGPT formula does not contain one unambiguous LaTeX source");
    const source = sources[0]!.textContent ?? "";
    // Capture before Turndown collapses whitespace: newlines matter in TeX
    // comments. Carry the source as data while removing the duplicated MathML
    // and visual layers from this conversion-only DOM.
    math.setAttribute("data-codex-latex", source);
    math.textContent = source;
  }
  return root;
}

function inlineFilePath(node: Node): string | undefined {
  if (node.nodeName !== "CODE") return undefined;
  for (let ancestor = node.parentNode; ancestor; ancestor = ancestor.parentNode) {
    if (["A", "PRE"].includes(ancestor.nodeName)) return undefined;
  }

  const path = node.textContent ?? "";
  if (path !== path.trim() || /[\s`<>()[\]]/.test(path)) return undefined;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(path)) return undefined;

  const withoutLocation = path.replace(/:\d+(?::\d+)?$/, "");
  const separator = Math.max(withoutLocation.lastIndexOf("/"), withoutLocation.lastIndexOf("\\"));
  if (separator < 0) return undefined;

  const basename = withoutLocation.slice(separator + 1);
  if (!/\.[a-z\d][a-z\d._-]*$/i.test(basename)) return undefined;
  return path;
}

function obsidianWikiLink(value: string): string | undefined {
  const separator = value.indexOf("|");
  const target = (separator >= 0 ? value.slice(0, separator) : value).trim();
  const label = (separator >= 0 ? value.slice(separator + 1) : value).trim();
  if (!target || !label || /[<>]/.test(target)) return undefined;

  const fragmentAt = target.indexOf("#");
  const note = fragmentAt >= 0 ? target.slice(0, fragmentAt) : target;
  const fragment = fragmentAt >= 0 ? target.slice(fragmentAt) : "";
  const extension = note.slice(note.lastIndexOf("/") + 1).includes(".");
  const path = note && !extension ? `${note}.md` : note;
  return `[${label}](<${path}${fragment}>)`;
}

function linkObsidianWikiLinks(markdown: string): string {
  let fence: { marker: "`" | "~"; length: number } | undefined;
  let mathEnd: "\\)" | "\\]" | undefined;
  return markdown.split("\n").map(line => {
    const fenceRun = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      const closingRun = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
      if (closingRun?.[0] === fence.marker && closingRun.length >= fence.length) fence = undefined;
      return line;
    }
    if (!mathEnd && fenceRun) {
      fence = { marker: fenceRun[0] as "`" | "~", length: fenceRun.length };
      return line;
    }

    let result = "";
    let inlineCodeTicks = 0;
    for (let index = 0; index < line.length;) {
      if (mathEnd) {
        const end = line.indexOf(mathEnd, index);
        if (end < 0) return result + line.slice(index);
        result += line.slice(index, end + mathEnd.length);
        index = end + mathEnd.length;
        mathEnd = undefined;
        continue;
      }
      if (line[index] === "`") {
        let end = index + 1;
        while (line[end] === "`") end += 1;
        const ticks = end - index;
        inlineCodeTicks = inlineCodeTicks === 0 ? ticks : ticks === inlineCodeTicks ? 0 : inlineCodeTicks;
        result += line.slice(index, end);
        index = end;
        continue;
      }
      if (inlineCodeTicks === 0 && line.startsWith("\\\\", index)) {
        result += "\\\\";
        index += 2;
        continue;
      }
      // Restore Turndown-escaped wiki brackets only in prose, never inside a
      // formula or code example. Double brackets can be valid LaTeX content.
      const escapedWiki = line.startsWith("\\[\\[", index);
      if (inlineCodeTicks === 0 && (escapedWiki || line.startsWith("[[", index))) {
        const delimiterLength = escapedWiki ? 4 : 2;
        const end = line.indexOf(escapedWiki ? "\\]\\]" : "]]", index + delimiterLength);
        if (end >= 0) {
          const value = line.slice(index + delimiterLength, end);
          const linked = line[index - 1] !== "!" ? obsidianWikiLink(value) : undefined;
          result += linked ?? `[[${value}]]`;
          index = end + delimiterLength;
          continue;
        }
      }
      if (inlineCodeTicks === 0 && (line.startsWith("\\(", index) || line.startsWith("\\[", index))) {
        mathEnd = line[index + 1] === "(" ? "\\)" : "\\]";
        result += line.slice(index, index + 2);
        index += 2;
        continue;
      }
      result += line[index];
      index += 1;
    }
    return result;
  }).join("\n");
}

export function chatGptHtmlToMarkdown(html: string, linkTargets: readonly ChatGptLinkTarget[] = []): string {
  if (!html.trim()) return "";
  const restored = restoreVerifiedReferences(normalizeInlineCode(html), linkTargets);
  return linkObsidianWikiLinks(turndown.turndown(preserveLinkLabelLiterals(preserveKatexSource(restored)))).trim();
}

function normalizeInlineCode(html: string): string | HTMLElement {
  if (!html.includes("data-markdown-copy")) return html;
  const root = detachedMarkdownRoot(html);
  // ChatGPT may render inline code as a marked span rather than a CODE element.
  // Restore its semantics before reference, link-label and Markdown conversion.
  for (const span of Array.from(root.querySelectorAll('span[data-markdown-copy="inline-code"]'))) {
    if (span.closest("pre, code, .katex")) continue;
    const code = root.ownerDocument.createElement("code");
    for (const attribute of Array.from(span.attributes)) code.setAttribute(attribute.name, attribute.value);
    while (span.firstChild) code.appendChild(span.firstChild);
    span.replaceWith(code);
  }
  return root;
}

export interface ChatGptLinkTarget {
  occurrence: number;
  label: string;
  href: string;
  source: "anchor" | "verified-reference";
}

export interface ChatGptMarkdownSegment {
  key: string;
  tag?: string;
  html: string;
  text: string;
  linkTargets?: ChatGptLinkTarget[];
  group?: string;
  sourceStart?: number;
  sourceEnd?: number;
  streamable: boolean;
  /** File-reference controls can replace their label, spinner and download link until completion. */
  mutableReference?: boolean;
  /** One entry per diagram container, including previews whose source has not hydrated. */
  mermaidCount?: number;
  /** Renderer-scoped React code block index, stable across preview remounts. */
  mermaidPosition?: string;
  pendingMermaid?: boolean;
  /** Alt labels of explicitly owned standalone Markdown image placeholders. */
  imageLabels?: string[];
  /** Original image Markdown verified against the assistant's Copy Response. */
  recoveredImageMarkdown?: string;
}

type CopyRecoveryBlock = { kind: "mermaid"; source: string } | { kind: "image"; label: string; markdown: string };

function decodeMarkdownLiteral(value: string): string {
  const unescaped = value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, "$1");
  // Decode Markdown entities without interpreting markup or creating active elements.
  const root = detachedMarkdownRoot(`<textarea>${unescaped.replaceAll("<", "&lt;")}</textarea>`);
  return root.firstElementChild!.textContent ?? "";
}

function standaloneMarkdownImage(line: string): Extract<CopyRecoveryBlock, { kind: "image" }> | undefined {
  const match = line.match(/^ {0,3}!\[((?:\\.|[^\]\\])*)\]\((.*)\)[ \t]*$/);
  if (!match) return undefined;
  const contents = match[2]!.trim();
  let end = 0;
  let destination: string;
  if (contents.startsWith("<")) {
    end = contents.indexOf(">", 1) + 1;
    if (end === 0) return undefined;
    destination = contents.slice(1, end - 1);
  } else {
    let depth = 0;
    for (; end < contents.length; end++) {
      const character = contents[end]!;
      if (character === "\\" && /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/.test(contents[end + 1] ?? "")) { end++; continue; }
      if (/\s/.test(character)) break;
      if (character === "(") depth++;
      if (character === ")" && --depth < 0) return undefined;
    }
    if (depth !== 0) return undefined;
    destination = contents.slice(0, end);
  }
  // Optional Markdown titles are permitted, but no trailing prose or second image.
  const remainder = contents.slice(end);
  if (remainder && !/^\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))$/.test(remainder)) return undefined;
  if (!safeReferenceDestination(decodeMarkdownLiteral(destination))) return undefined;
  return { kind: "image", label: decodeMarkdownLiteral(match[1]!), markdown: line.trim() };
}

/** Recover original media sources from the assistant's own Copy Response text.
 * Match positions against the ordinary projected Markdown before accepting any
 * copied source. Existing prose, links, and other code blocks remain authoritative.
 */
export function recoverChatGptMermaidFromCopy(
  segments: ChatGptMarkdownSegment[], copiedMarkdown: string,
): ChatGptMarkdownSegment[] | undefined {
  const normalizeProse = (value: string): string => value
    // The Copy Response serializer and DOM table converter use different padding
    // and dash counts for GFM delimiter rows. Keep column count and alignment.
    .replace(/^ {0,3}\|(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*$/gm, row => row.replace(/[ \t]/g, "").replace(/-+/g, "---"))
    .replace(/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/gm, "---")
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, "$1")
    .replace(/\s+/g, " ").trim();
  // Use the same fence parser for copied Markdown and projected DOM blocks.
  // Copy recovery requires complete fences; projected prose may contain literal delimiters.
  const normalize = (value: string, copied?: Map<number, CopyRecoveryBlock[]>): string | undefined => {
    const lines = value.replace(/\r\n?/g, "\n").split("\n");
    let text = "";
    let prose: string[] = [];
    const append = (part: string): void => {
      if (part) text += text ? ` ${part}` : part;
    };
    const flushProse = (): void => {
      append(normalizeProse(prose.join("\n")));
      prose = [];
    };
    const addRecovery = (block: CopyRecoveryBlock): void => {
      const group = copied!.get(text.length) ?? [];
      group.push(block);
      copied!.set(text.length, group);
    };
    for (let index = 0; index < lines.length; index++) {
      const opening = lines[index]!.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (!opening) {
        const image = copied && standaloneMarkdownImage(lines[index]!);
        if (image) {
          flushProse();
          addRecovery(image);
        } else {
          prose.push(lines[index]!);
        }
        continue;
      }
      const fence = opening[1]!;
      const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
      let end = index + 1;
      while (end < lines.length && !closing.test(lines[end]!)) end++;
      if (end === lines.length) {
        if (copied) return undefined;
        prose.push(lines[index]!);
        continue;
      }
      flushProse();
      const language = opening[2]!.trim();
      const body = lines.slice(index + 1, end);
      if (copied && /^mermaid(?:\s|$)/i.test(language)) {
        const source = body.join("\n");
        if (!source.trim()) return undefined;
        addRecovery({ kind: "mermaid", source });
      } else {
        // Fence delimiters may differ, but code whitespace and escapes are literal.
        append(`\u0000${JSON.stringify([language, body])}\u0000`);
      }
      index = end;
    }
    flushProse();
    return text;
  };
  const copied = new Map<number, CopyRecoveryBlock[]>();
  const prose = normalize(copiedMarkdown, copied);
  if (prose === undefined || !copied.size) return undefined;

  const ordinary: ChatGptMarkdownSegment[] = [];
  const boundaries = new Map<number, number>([[0, 0]]);
  type Observed = { segment: ChatGptMarkdownSegment; kind: "mermaid"; source?: string }
    | { segment: ChatGptMarkdownSegment; kind: "image"; label: string };
  const observed = new Map<number, Observed[]>();
  let projected = "";
  for (const segment of segments) {
    if (segment.mermaidCount || segment.imageLabels?.length) {
      const root = detachedMarkdownRoot(segment.html);
      const occurrences = root.querySelectorAll('[data-codex-mermaid-occurrence], [data-codex-image-label]');
      // A standalone Mermaid may be wrapped in transparent DIVs that retain
      // the original source range. Verify the entire chain has no other content.
      if (occurrences.length !== 1) return undefined;
      let boundary: Element = root;
      while (boundary.firstElementChild !== occurrences[0] && segment.mermaidCount === 1
        && boundary.children.length === 1 && boundary.firstElementChild?.tagName === "DIV"
        && !boundary.firstElementChild.matches('[data-chatgpt-copy-reference], [data-markdown-copy="rich-block"]')
        && Array.from(boundary.childNodes).every(node => node === boundary.firstElementChild || !node.textContent?.trim())) {
        boundary = boundary.firstElementChild;
      }
      if (occurrences[0] !== boundary.firstElementChild || boundary.children.length !== 1
        || Array.from(boundary.childNodes).some(node => node !== occurrences[0] && node.textContent?.trim())) return undefined;
      const occurrence = occurrences[0]!;
      const group = observed.get(projected.length) ?? [];
      if (segment.imageLabels?.length) {
        if (segment.imageLabels.length !== 1 || segment.mermaidCount || occurrence.getAttribute("data-codex-image-label") !== segment.imageLabels[0]) return undefined;
        group.push({ segment, kind: "image", label: segment.imageLabels[0]! });
      } else {
        const code = occurrence.querySelector("code.language-mermaid");
        group.push({ segment, kind: "mermaid", source: segment.pendingMermaid ? undefined : code?.textContent ?? undefined });
      }
      observed.set(projected.length, group);
      continue;
    }
    const value = normalize(chatGptHtmlToMarkdown(segment.html, segment.linkTargets));
    if (!value) return undefined;
    ordinary.push(segment);
    projected += projected ? ` ${value}` : value;
    boundaries.set(projected.length, ordinary.length);
  }
  if (projected !== prose || [...copied.keys()].some(offset => !boundaries.has(offset))) return undefined;
  const matches = (occurrence: Observed, block: CopyRecoveryBlock): boolean => {
    if (occurrence.kind === "image") return block.kind === "image" && occurrence.label === block.label;
    return block.kind === "mermaid" && (occurrence.source === undefined
      || occurrence.source.replace(/\r\n?/g, "\n").replace(/\n$/, "") === block.source.replace(/\n$/, ""));
  };
  for (const [offset, sources] of copied) {
    const occurrences = observed.get(offset) ?? [];
    // Every copied image must have its own observed placeholder at this gap.
    // Mermaid may have duplicate or disappearing preview shells, as before.
    const images = sources.filter(block => block.kind === "image");
    const observedImages = occurrences.filter(occurrence => occurrence.kind === "image");
    if (images.length !== observedImages.length || observedImages.some((image, index) => !matches(image, images[index]!))) return undefined;
  }
  for (const [offset, occurrences] of observed) {
    const sources = copied.get(offset);
    if (!sources) return undefined;
    let next = 0;
    for (const [index, occurrence] of occurrences.entries()) {
      if (sources.length === occurrences.length) {
        if (!matches(occurrence, sources[index]!)) return undefined;
      } else {
        // Pending duplicate Mermaid shells have no source to disambiguate them.
        if (occurrence.kind === "mermaid" && occurrence.source === undefined) continue;
        while (next < sources.length && !matches(occurrence, sources[next]!)) next++;
        if (next === sources.length) return undefined;
        next++;
      }
    }
  }
  const recovered: ChatGptMarkdownSegment[] = [];
  for (const [offset, index] of boundaries) {
    const sources = copied.get(offset) ?? [];
    const occurrences = observed.get(offset) ?? [];
    const observedImages = occurrences.filter(occurrence => occurrence.kind === "image");
    let imageIndex = 0;
    sources.forEach((block, ordinal) => {
      if (block.kind === "image") {
        const original = observedImages[imageIndex++]!.segment;
        recovered.push({ ...original, streamable: false, recoveredImageMarkdown: block.markdown });
        return;
      }
      const root = detachedMarkdownRoot('<div data-codex-mermaid-occurrence="copy-response"><pre><code class="language-mermaid"></code></pre></div>');
      root.querySelector("code")!.textContent = block.source;
      const original = sources.length === occurrences.length ? occurrences[ordinal]?.segment : undefined;
      recovered.push({
        ...original,
        key: original?.key ?? `copy-mermaid:${offset}:${ordinal}`,
        tag: original?.tag ?? "div",
        html: root.innerHTML,
        text: block.source.trim(),
        streamable: false,
        mermaidCount: 1,
        pendingMermaid: false,
      });
    });
    if (index < ordinary.length) recovered.push(ordinary[index]!);
  }
  return recovered;
}

interface ChatGptMarkdownCandidate extends ChatGptMarkdownSegment {
  changedAt: number;
  streamableAt?: number;
}

function sameLinkTargets(left: readonly ChatGptLinkTarget[] = [], right: readonly ChatGptLinkTarget[] = []): boolean {
  return left.length === right.length && left.every((target, index) => {
    const other = right[index]!;
    return target.occurrence === other.occurrence && target.label === other.label
      && target.href === other.href && target.source === other.source;
  });
}

function snapshotSegment(segment: ChatGptMarkdownSegment): ChatGptMarkdownSegment {
  return {
    ...segment,
    ...(segment.linkTargets ? { linkTargets: segment.linkTargets.map(target => ({ ...target })) } : {}),
    ...(segment.imageLabels ? { imageLabels: [...segment.imageLabels] } : {}),
  };
}

export class ChatGptMarkdownConsistencyError extends Error {
  constructor(message: string, readonly diagnostic?: {
    reason: "text_changed" | "link_target_changed" | "block_order_changed" | "source_range_overlap" | "source_range_changed" | "unanchored_block";
    observedStart?: number;
    observedEnd?: number;
    committedStart?: number;
    committedEnd?: number;
    observedTextChars: number;
    committedTextChars: number;
    observedTag?: string;
    committedTag?: string;
    observedIndex: number;
    committedIndex: number;
    observedKeyMode?: "source-range" | "dom-node";
    committedKeyMode?: "source-range" | "dom-node";
  }) {
    super(message);
    this.name = "ChatGptMarkdownConsistencyError";
  }
}

/**
 * Converts structurally completed ChatGPT DOM blocks into an append-only Markdown stream.
 *
 * ChatGPT can rewrite old HTML while hydrating citations and controls, so a character prefix is
 * not a safe commit boundary. It can also virtualize an already-rendered prefix, so later DOM
 * snapshots are partial observations rather than the response ledger. The browser supplies source
 * ranges for semantic blocks and marks a block streamable only after a following block exists.
 * Once committed, a missing prefix is harmless; changing text at a committed source range remains
 * an explicit protocol error because Responses deltas cannot be retracted.
 */
export class ChatGptMarkdownBuffer {
  private readonly candidates = new Map<string, ChatGptMarkdownCandidate>();
  private readonly committed: ChatGptMarkdownSegment[] = [];
  private latest: ChatGptMarkdownSegment[] = [];
  private markdown = "";
  private lastGroup: string | undefined;
  private consistencyError: ChatGptMarkdownConsistencyError | undefined;
  private referencePrefix: Set<string> | undefined;
  private observedMermaidCount = 0;
  private latestMermaidCount = 0;
  private readonly observedMermaidPositions: Array<{ key: string; sourceStart?: number; mermaidPosition?: string }> = [];
  private missingMermaidPosition = false;
  private readonly observedImageCounts = new Map<string, number>();
  private latestImageCounts = new Map<string, number>();

  constructor(
    private readonly transform: (markdown: string) => string = markdown => markdown,
    private readonly stabilityMs = 750,
    private readonly delivery: "stream" | "complete" = "stream",
  ) {
    if (!Number.isFinite(stabilityMs) || stabilityMs < 0) {
      throw new Error("ChatGPT Markdown stability window must be a non-negative finite number");
    }
  }

  observe(segments: ChatGptMarkdownSegment[], now = Date.now(), verifiedMermaidCopy = false): string {
    const reconciled = this.reconcile(segments);
    if (reconciled instanceof ChatGptMarkdownConsistencyError) {
      this.consistencyError = reconciled;
      return "";
    }
    this.consistencyError = undefined;
    this.latest = reconciled.map(snapshotSegment);
    this.latestImageCounts = new Map();
    for (const segment of this.latest) {
      for (const label of segment.imageLabels ?? []) {
        this.latestImageCounts.set(label, (this.latestImageCounts.get(label) ?? 0) + 1);
      }
    }
    for (const [label, count] of this.latestImageCounts) {
      this.observedImageCounts.set(label, Math.max(this.observedImageCounts.get(label) ?? 0, count));
    }
    this.latestMermaidCount = 0;
    if (verifiedMermaidCopy) this.observedMermaidPositions.length = 0;
    const matchedPositions = new Set<number>();
    for (const segment of segments) {
      if (!segment.mermaidCount) continue;
      this.latestMermaidCount += segment.mermaidCount;
      const index = this.observedMermaidPositions.findIndex((previous, index) => !matchedPositions.has(index)
        && (previous.mermaidPosition !== undefined && segment.mermaidPosition !== undefined
          ? previous.mermaidPosition === segment.mermaidPosition
          : previous.sourceStart !== undefined && segment.sourceStart !== undefined
            ? previous.sourceStart === segment.sourceStart : previous.key === segment.key));
      if (index < 0) {
        matchedPositions.add(this.observedMermaidPositions.length);
        this.observedMermaidPositions.push({ key: segment.key, sourceStart: segment.sourceStart, mermaidPosition: segment.mermaidPosition });
      } else {
        const previous = this.observedMermaidPositions[index]!;
        previous.key = segment.key;
        previous.sourceStart = segment.sourceStart ?? previous.sourceStart;
        previous.mermaidPosition = segment.mermaidPosition ?? previous.mermaidPosition;
        matchedPositions.add(index);
      }
    }
    this.missingMermaidPosition = matchedPositions.size < this.observedMermaidPositions.length;
    this.observedMermaidCount = verifiedMermaidCopy ? this.latestMermaidCount
      : Math.max(this.observedMermaidCount, this.latestMermaidCount);
    // A compaction summary is delivered atomically. Until finish(), edits and reordering
    // revise an undelivered draft rather than contradicting text already sent to Codex.
    if (this.delivery === "complete") return "";

    const referenceIndex = reconciled.findIndex(segment => segment.mutableReference || segment.mermaidCount || segment.imageLabels?.length);
    if (referenceIndex >= 0) {
      const prefix = new Set(reconciled.slice(0, referenceIndex).map(segment => this.candidateId(segment)));
      this.referencePrefix = this.referencePrefix
        ? new Set([...this.referencePrefix].filter(id => prefix.has(id))) : prefix;
    }

    const visibleCandidates = new Set<string>();
    for (const segment of reconciled) {
      const candidateId = this.candidateId(segment);
      visibleCandidates.add(candidateId);
      const previous = this.candidates.get(candidateId);
      const unchanged = previous
        && previous.key === segment.key
        && previous.tag === segment.tag
        && previous.html === segment.html
        && previous.text === segment.text
        && previous.group === segment.group
        && previous.sourceStart === segment.sourceStart
        && previous.sourceEnd === segment.sourceEnd
        && Boolean(previous.mutableReference) === Boolean(segment.mutableReference)
        && previous.mermaidCount === segment.mermaidCount
        && previous.pendingMermaid === segment.pendingMermaid
        && JSON.stringify(previous.imageLabels) === JSON.stringify(segment.imageLabels)
        && previous.recoveredImageMarkdown === segment.recoveredImageMarkdown
        && sameLinkTargets(previous.linkTargets, segment.linkTargets);
      this.candidates.set(candidateId, {
        ...snapshotSegment(segment),
        changedAt: unchanged ? previous.changedAt : now,
        ...(segment.streamable ? {
          streamableAt: unchanged && previous.streamableAt !== undefined
            ? previous.streamableAt
            : now,
        } : {}),
      });
    }
    for (const candidateId of this.candidates.keys()) {
      if (!visibleCandidates.has(candidateId)) this.candidates.delete(candidateId);
    }

    let delta = "";
    let committedCount = 0;
    while (committedCount < reconciled.length) {
      const segment = reconciled[committedCount]!;
      const candidateId = this.candidateId(segment);
      const candidate = this.candidates.get(candidateId);
      // A disappearing or remounted preview must not release text after it. Only
      // blocks already known to precede it may stream; finish() delivers the rest.
      if (this.referencePrefix && !this.referencePrefix.has(candidateId)) break;
      if (!candidate?.streamable || candidate.streamableAt === undefined) break;
      if (now - Math.max(candidate.changedAt, candidate.streamableAt) < this.stabilityMs) break;
      delta += this.commit(candidate);
      this.committed.push(snapshotSegment(candidate));
      this.candidates.delete(candidateId);
      committedCount += 1;
    }
    this.latest = this.latest.slice(committedCount);
    return delta;
  }

  finish(): { markdown: string; delta: string } {
    if (this.consistencyError) throw this.consistencyError;
    if (this.needsMermaidRecovery) {
      throw new ChatGptMarkdownConsistencyError("ChatGPT completed without recovering every Mermaid diagram source and position");
    }
    if (this.needsImageRecovery) {
      throw new ChatGptMarkdownConsistencyError("ChatGPT completed without recovering every Markdown image destination and position");
    }
    let delta = "";
    for (const segment of this.latest) {
      delta += this.commit(segment);
      this.committed.push(snapshotSegment(segment));
    }
    this.candidates.clear();
    this.latest = [];
    return { markdown: this.markdown, delta };
  }

  get needsMermaidRecovery(): boolean {
    return this.latestMermaidCount < this.observedMermaidCount
      || this.missingMermaidPosition
      || this.latest.some(segment => segment.pendingMermaid);
  }

  get needsImageRecovery(): boolean {
    return [...this.observedImageCounts].some(([label, count]) => (this.latestImageCounts.get(label) ?? 0) < count)
      || this.latest.some(segment => segment.imageLabels?.length && !segment.recoveredImageMarkdown);
  }

  recoverMermaidFromCopy(copiedMarkdown: string, now = Date.now()): string | undefined {
    return this.recoverMarkdownFromCopy(copiedMarkdown, now);
  }

  recoverMarkdownFromCopy(copiedMarkdown: string, now = Date.now()): string | undefined {
    if (this.consistencyError) return undefined;
    // Include already delivered blocks even if the browser virtualized their DOM.
    const recovered = recoverChatGptMermaidFromCopy([...this.committed, ...this.latest], copiedMarkdown);
    if (!recovered) return undefined;
    const delta = this.observe(recovered, now, true);
    return this.consistencyError || this.needsMermaidRecovery || this.needsImageRecovery ? undefined : delta;
  }

  currentSnapshotIsConsistent(): boolean {
    return this.consistencyError === undefined;
  }

  private reconcile(
    segments: ChatGptMarkdownSegment[],
  ): ChatGptMarkdownSegment[] | ChatGptMarkdownConsistencyError {
    if (this.committed.length === 0 || segments.length === 0) return segments;

    const pending: ChatGptMarkdownSegment[] = [];
    let lastRangedIndex = this.committed.findLastIndex(segment => segment.sourceEnd !== undefined);
    let lastRangedCommitted = this.committed[lastRangedIndex];
    let lastCommittedEnd = lastRangedCommitted?.sourceEnd;
    const hydratedRanges: Array<{ index: number; segment: ChatGptMarkdownSegment }> = [];
    let highestCommittedIndex = -1;
    const matchedCommitted = new Set<number>();
    let sawPending = false;
    let previousSourceStart: number | undefined;

    for (const [observedIndex, segment] of segments.entries()) {
      if (segment.sourceStart !== undefined) {
        if (previousSourceStart !== undefined && segment.sourceStart <= previousSourceStart) {
          return new ChatGptMarkdownConsistencyError(
            "ChatGPT final DOM exposed non-monotonic source ranges",
          );
        }
        previousSourceStart = segment.sourceStart;
      }
      const committedIndex = this.committedIndex(segment, highestCommittedIndex, matchedCommitted);
      if (committedIndex instanceof ChatGptMarkdownConsistencyError) return committedIndex;
      if (committedIndex !== undefined) {
        const committed = this.committed[committedIndex]!;
        if (sawPending || committedIndex <= highestCommittedIndex || committed.text !== segment.text) {
          return this.changedCommittedBlockError(
            sawPending || committedIndex <= highestCommittedIndex ? "block_order_changed" : "text_changed",
            segment,
            committed,
            observedIndex,
            committedIndex,
          );
        }
        highestCommittedIndex = committedIndex;
        matchedCommitted.add(committedIndex);
        // Link destinations are answer content even when textContent remains identical.
        // Cosmetic DOM/formatting hydration still does not invalidate a committed paragraph.
        if (!sameLinkTargets(committed.linkTargets, segment.linkTargets)) {
          return this.changedCommittedBlockError("link_target_changed", segment, committed, observedIndex, committedIndex);
        }
        if (committed.sourceStart !== undefined && segment.sourceStart !== undefined
          && committed.sourceStart !== segment.sourceStart) {
          return this.changedCommittedBlockError("source_range_changed", segment, committed, observedIndex, committedIndex);
        }
        // A matching DOM node can acquire its first source range after delivery. Preserve
        // that proven association for later remounts, only after this whole snapshot passes.
        if (committed.sourceStart === undefined && segment.sourceStart !== undefined) {
          const hydrated = { ...committed, sourceStart: segment.sourceStart, sourceEnd: segment.sourceEnd };
          hydratedRanges.push({ index: committedIndex, segment: hydrated });
          if (committedIndex > lastRangedIndex) {
            lastRangedIndex = committedIndex;
            lastRangedCommitted = hydrated;
            lastCommittedEnd = hydrated.sourceEnd;
          }
        }
        continue;
      }

      if (segment.sourceStart !== undefined && lastCommittedEnd !== undefined) {
        if (segment.sourceStart <= lastCommittedEnd) {
          return this.changedCommittedBlockError(
            "source_range_overlap", segment, lastRangedCommitted!, observedIndex,
            lastRangedIndex,
          );
        }
        sawPending = true;
        pending.push(segment);
        continue;
      }

      const followsVisibleCommittedTail = highestCommittedIndex === this.committed.length - 1;
      // A known, undelivered paragraph also anchors new content after a virtualized
      // committed tail. Earlier committed blocks are still checked above for edits/reordering.
      if (!followsVisibleCommittedTail && !sawPending && !this.matchesLatestPending(segment)) {
        const tail = this.committed.at(-1)!;
        return new ChatGptMarkdownConsistencyError(
          "ChatGPT final DOM could not be aligned with text already streamed to Codex",
          {
            reason: "unanchored_block",
            observedStart: segment.sourceStart, observedEnd: segment.sourceEnd,
            committedStart: tail.sourceStart, committedEnd: tail.sourceEnd,
            observedTextChars: segment.text.length, committedTextChars: tail.text.length,
            observedTag: segment.tag, committedTag: tail.tag,
            observedIndex, committedIndex: this.committed.length - 1,
            observedKeyMode: segment.sourceStart === undefined ? "dom-node" : "source-range",
            committedKeyMode: tail.sourceStart === undefined ? "dom-node" : "source-range",
          },
        );
      }
      sawPending = true;
      pending.push(segment);
    }

    for (const hydrated of hydratedRanges) this.committed[hydrated.index] = hydrated.segment;
    return pending;
  }

  private committedIndex(
    segment: ChatGptMarkdownSegment,
    afterIndex: number,
    matched: ReadonlySet<number>,
  ): number | ChatGptMarkdownConsistencyError | undefined {
    const sameNode = this.committed.findIndex(committed => segment.key === committed.key);
    if (sameNode >= 0) return sameNode;
    const exact = this.committed.findIndex(committed => (
      segment.sourceStart !== undefined && committed.sourceStart !== undefined
        && segment.sourceStart === committed.sourceStart && segment.tag === committed.tag
    ));
    if (exact >= 0) return exact;

    if (segment.sourceStart !== undefined) return undefined;
    if (!segment.tag) return undefined;
    // A horizontal rule has no textContent but does produce Markdown. Match its
    // occurrences in order, just like repeated paragraphs below. Other empty
    // blocks (including images/previews) still require exact DOM keys or ranges.
    if (!segment.text.trim() && segment.tag !== "hr") return undefined;
    const semanticMatches = this.committed
      .map((committed, index) => ({ committed, index }))
      .filter(({ committed }) => committed.tag === segment.tag && committed.text === segment.text);
    // Match each committed occurrence at most once, in response order. A new
    // repeated paragraph must not be rebound to an occurrence already consumed
    // by this snapshot. Counting from zero breaks when earlier blocks disappear.
    const remaining = semanticMatches.filter(match => match.index > afterIndex);
    if (remaining.length === 1) return remaining[0]!.index;
    if (remaining.length > 1) {
      if (afterIndex >= 0 && remaining[0]!.index === afterIndex + 1) return remaining[0]!.index;
      return new ChatGptMarkdownConsistencyError("ChatGPT final DOM has ambiguous repeated text already streamed to Codex");
    }
    // A known pending tail can survive removal of its committed prefix. Without
    // that evidence, an unseen earlier occurrence is a reorder, not new text.
    const earlier = semanticMatches.find(match => !matched.has(match.index));
    if (earlier && !this.matchesLatestPending(segment)) return earlier.index;
    return undefined;
  }

  private matchesLatestPending(segment: ChatGptMarkdownSegment): boolean {
    const exact = this.latest.filter(candidate => (
      segment.sourceStart !== undefined && candidate.sourceStart !== undefined
        ? segment.sourceStart === candidate.sourceStart && segment.tag === candidate.tag
        : segment.key === candidate.key
    ));
    if (exact.length === 1) return true;
    if (segment.sourceStart !== undefined) return false;
    if (!segment.tag) return false;
    if (!segment.text.trim() && segment.tag !== "hr") return false;
    return this.latest.filter(candidate => (
      candidate.tag === segment.tag && candidate.text === segment.text
    )).length === 1;
  }

  private candidateId(segment: ChatGptMarkdownSegment): string {
    return segment.sourceStart !== undefined
      ? `source:${segment.sourceStart}:${segment.tag ?? ""}`
      : `key:${segment.key}`;
  }

  private changedCommittedBlockError(
    reason: NonNullable<ChatGptMarkdownConsistencyError["diagnostic"]>["reason"],
    observed: ChatGptMarkdownSegment,
    committed: ChatGptMarkdownSegment,
    observedIndex: number,
    committedIndex: number,
  ): ChatGptMarkdownConsistencyError {
    return new ChatGptMarkdownConsistencyError(
      "ChatGPT changed a completed text block that was already streamed to Codex",
      {
        reason,
        observedStart: observed.sourceStart,
        observedEnd: observed.sourceEnd,
        committedStart: committed.sourceStart,
        committedEnd: committed.sourceEnd,
        observedTextChars: observed.text.length,
        committedTextChars: committed.text.length,
        observedTag: observed.tag,
        committedTag: committed.tag,
        observedIndex,
        committedIndex,
      },
    );
  }

  private commit(segment: ChatGptMarkdownSegment): string {
    const block = this.transform(segment.recoveredImageMarkdown ?? chatGptHtmlToMarkdown(segment.html, segment.linkTargets));
    if (!block) return "";
    const separator = this.markdown
      ? segment.group !== undefined && segment.group === this.lastGroup ? "\n" : "\n\n"
      : "";
    const delta = `${separator}${block}`;
    this.markdown += delta;
    this.lastGroup = segment.group;
    return delta;
  }
}
