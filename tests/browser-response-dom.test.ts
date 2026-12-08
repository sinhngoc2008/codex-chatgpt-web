import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import type { Locator } from "playwright-core";
import { ChatGptBrowserWorker, ChatGptCompletionTracker, ChatGptVisibleTraceTracker, CHATGPT_COMPLETION_SETTLE_MS } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptHtmlToMarkdown, ChatGptMarkdownBuffer, ChatGptMarkdownConsistencyError, recoverChatGptMermaidFromCopy, type ChatGptMarkdownSegment } from "../src/adapters/chatgpt-web/markdown";

const smokeHtml = readFileSync(new URL("./fixtures/chatgpt-dil-smoke.html", import.meta.url), "utf8");
const powerCompleteHtml = readFileSync(new URL("./fixtures/chatgpt-power-complete.html", import.meta.url), "utf8");
const powerStreamingHtml = readFileSync(new URL("./fixtures/chatgpt-power-streaming.html", import.meta.url), "utf8");
// These captures are also edited as strings below. Windows checkouts use CRLF;
// normalize before inserting test variants so they exercise the same DOM everywhere.
const powerActivityHtml = readFileSync(new URL("./fixtures/chatgpt-power-activity.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const activitySummariesHtml = readFileSync(new URL("./fixtures/chatgpt-activity-summaries.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
type Snapshot = {
  responsePresent: boolean;
  visibleText: string;
  fullHtml: string;
  markdownSegments: ChatGptMarkdownSegment[];
  pendingMermaid: boolean;
  completionActionVisible: boolean;
  traceBlocks: { kind: "answer" | "commentary" | "status"; text: string }[];
};

// Execute the production page callback, with only missing Domino browser APIs supplied.
async function snapshot(html: string): Promise<Snapshot> {
  return (await snapshots(html, []))[0]!;
}

async function snapshots(html: string, changes: Array<(document: Document) => void>): Promise<Snapshot[]> {
  const { createWindow } = require("@mixmark-io/domino");
  const window = createWindow(html);
  const innerText = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "innerText");
  const append = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "append");
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    configurable: true, get() { return this.textContent; },
  });
  Object.defineProperty(window.HTMLElement.prototype, "append", {
    configurable: true, value(this: HTMLElement, ...nodes: Node[]) { nodes.forEach(node => this.appendChild(node)); },
  });
  const collections = [window.document.querySelectorAll("div"), window.document.body.children].map(Object.getPrototypeOf);
  const iterators = collections.map(prototype => Object.getOwnPropertyDescriptor(prototype, Symbol.iterator));
  for (const prototype of collections) Object.defineProperty(prototype, Symbol.iterator, {
    configurable: true, value: Array.prototype[Symbol.iterator],
  });
  try {
    const context = createContext({
      document: window.document, HTMLElement: window.HTMLElement, Element: window.Element,
      Node: window.Node, NodeFilter: window.NodeFilter, performance: { timeOrigin: 1 },
      getComputedStyle: (element: HTMLElement) => ({
        display: element.style.display || "block",
        visibility: element.style.visibility || "visible",
        opacity: element.style.opacity || "1",
      }),
      MutationObserver: class { observe() {} },
    });
    const errors: unknown[] = [];
    const locator = {
      evaluate: async (callback: Function, options: unknown) => {
        try { return runInContext(`(${callback.toString()})`, context)(window.document.getElementById("turn"), options); }
        catch (error) { errors.push(error); throw error; }
      },
      page: () => ({ isClosed: () => false }),
    } as unknown as Locator;
    const worker = Object.create(ChatGptBrowserWorker.prototype) as {
      responseDomSnapshot(locator: Locator): Promise<Snapshot>;
    };
    const result = [await worker.responseDomSnapshot(locator)];
    for (const change of changes) {
      change(window.document);
      result.push(await worker.responseDomSnapshot(locator));
    }
    expect(errors).toEqual([]);
    return result;
  } finally {
    collections.forEach((prototype, index) => {
      if (iterators[index]) Object.defineProperty(prototype, Symbol.iterator, iterators[index]!);
      else delete prototype[Symbol.iterator];
    });
    if (innerText) Object.defineProperty(window.HTMLElement.prototype, "innerText", innerText);
    else delete window.HTMLElement.prototype.innerText;
    if (append) Object.defineProperty(window.HTMLElement.prototype, "append", append);
    else delete window.HTMLElement.prototype.append;
  }
}

const followupFixture = (root = 'data-markdown-text-style="assistant-message"') => `<section id="turn"><div data-content-search-unit-key="answer"><h4 data-conversation-role="assistant"></h4><div ${root}>
<p>The report is complete.</p>
<div class="relative min-w-0 px-3"><div class="flex min-w-0 flex-col items-start">
<button class="group/suggested-followup"><span>Clarify the result</span></button>
<button class="group/suggested-followup"><span>Shorten the report</span></button>
</div><div aria-hidden="true" class="pointer-events-none start-0 top-0 w-max">
<div><span>Clarify the result</span><span>Shorten the report</span></div>
</div></div></div></div><button data-testid="copy-turn-action-button" aria-label="Copy"></button></section>`;

test("Mermaid copy metadata recovers loading shells in place before and after remount", async () => {
  const first = "flowchart TD\n    A --> B";
  const second = "sequenceDiagram\n    A->>B: Hello";
  const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\``;
  const shell = (id: string, source: string) => `<div id="${id}" data-markdown-copy="code-block" data-markdown-copy-text="${fence(source).replaceAll(">", "&gt;")}"><div data-loading-indicator role="status" aria-label="Loading Mermaid diagram"></div></div>`;
  const frames = await snapshots(`<section id="turn"><div class="markdown"><p>Start.</p>${shell("one", first)}<pre data-markdown-copy="code-block" data-markdown-copy-text="\`\`\`python\nprint(1)\n\`\`\`"><code class="language-python">print(1)</code></pre><p>Between.</p>${shell("two", second)}<p>End.</p></div></section>`, [doc => {
    const one = doc.getElementById("one")!;
    one.outerHTML = one.outerHTML;
    doc.getElementById("two")!.innerHTML = '<div data-chatgpt-mermaid-preview><svg></svg></div>';
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  for (const [index, frame] of frames.entries()) {
    expect(frame.markdownSegments.filter(segment => segment.mermaidCount)).toHaveLength(2);
    expect(frame.pendingMermaid).toBeFalse();
    buffer.observe(frame.markdownSegments, index);
  }
  const copied = `Start.\n\n${fence(first)}\n\n\`\`\`python\nprint(1)\n\`\`\`\n\nBetween.\n\n${fence(second)}\n\nEnd.`;
  // An unindexed remount has no stable position identity until Copy confirms it.
  expect(buffer.needsMermaidRecovery).toBeTrue();
  expect(buffer.recoverMarkdownFromCopy(copied.replace(first, "flowchart LR\nX-->Y"))).toBeUndefined();
  expect(buffer.recoverMarkdownFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);
});

test("Nested code-block wrapper preserves independent Mermaid metadata even with identical sources", async () => {
  const fence = "```mermaid\nflowchart TD\nA-->B\n```";
  const shell = `<div data-markdown-copy="code-block" data-markdown-copy-text="${fence.replaceAll(">", "&gt;")}"><div data-chatgpt-mermaid-preview><pre><code class="language-mermaid">flowchart TD\nA--&gt;B</code></pre></div></div>`;
  const frame = await snapshot(`<section id="turn"><div class="markdown"><p>Start.</p><div data-markdown-copy="code-block"><div data-markdown-copy="code-block">${shell}</div><div data-markdown-copy="code-block">${shell}</div></div><p>End.</p></div></section>`);
  expect(frame.markdownSegments.filter(segment => segment.mermaidCount)).toHaveLength(2);
  expect(frame.pendingMermaid).toBeFalse();
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(frame.markdownSegments, 0);
  const copied = `Start.\n\n${fence}\n\n${fence}\n\nEnd.`;
  expect(buffer.recoverMarkdownFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);
});

test("Copy recovery accepts a standalone Mermaid inside a ranged wrapper", async () => {
  const frame = await snapshot(`<section id="turn"><div class="markdown"><p>Start.</p><div data-start="8" data-end="40"><div><div data-chatgpt-mermaid-preview></div></div></div><p>End.</p></div></section>`);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(frame.markdownSegments, 0);
  const copied = "Start.\n\n```mermaid\nflowchart TD\nA-->B\n```\n\nEnd.";
  expect(frame.markdownSegments[1]).toMatchObject({sourceStart: 8, sourceEnd: 40});
  expect(buffer.recoverMarkdownFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);
});

test("Copy recovery keeps two independent diagrams within a shared source range", async () => {
  const frame = await snapshot(`<section id="turn"><div class="markdown"><p>Start.</p><div data-start="8" data-end="80"><div data-chatgpt-mermaid-preview></div><div><div data-chatgpt-mermaid-preview></div></div></div><p>End.</p></div></section>`);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(frame.markdownSegments, 0);
  const copied = "Start.\n\n```mermaid\nflowchart TD\nA-->B\n```\n\n```mermaid\nflowchart LR\nC-->D\n```\n\nEnd.";
  expect(frame.markdownSegments.filter(segment => segment.mermaidCount)).toHaveLength(2);
  expect(buffer.recoverMarkdownFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);
});

test("Copy recovery retains two independent Mermaid diagrams inside nested wrappers", async () => {
  const first = "```mermaid\nflowchart TD\nA-->B\n```";
  const second = "```mermaid\nsequenceDiagram\nA->>B: Hello\n```";
  const frame = await snapshot(`<section id="turn"><div class="markdown"><p>Start.</p><div><div><div data-chatgpt-mermaid-preview></div></div><div><div data-chatgpt-mermaid-preview></div></div></div><p>End.</p></div></section>`);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(frame.markdownSegments, 0);
  expect(buffer.needsMermaidRecovery).toBeTrue();
  const copied = `Start.\n\n${first}\n\n${second}\n\nEnd.`;
  expect(buffer.recoverMarkdownFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);
});

test("Nested Mermaid wrapper preserves intervening prose and ordinary code during Copy recovery", async () => {
  const frame = await snapshot(`<section id="turn"><div class="markdown"><p>Start.</p><div><div data-chatgpt-mermaid-preview></div><p>Between.</p><pre><code class="language-python">print(1)</code></pre><div><div data-chatgpt-mermaid-preview></div></div></div><p>End.</p></div></section>`);
  const copied = "Start.\n\n```mermaid\nflowchart TD\nA-->B\n```\n\nBetween.\n\n```python\nprint(1)\n```\n\n```mermaid\nflowchart LR\nC-->D\n```\n\nEnd.";
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(frame.markdownSegments, 0);
  expect(buffer.recoverMarkdownFromCopy(copied.replace("Between.", "Wrong."))).toBeUndefined();
  expect(buffer.recoverMarkdownFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);
});

test("Incomplete Mermaid copy metadata holds the occurrence until the closing fence arrives", async () => {
  const [before, after] = await snapshots('<section id="turn"><div class="markdown"><p>Start.</p><div id="diagram" data-markdown-copy="code-block" data-markdown-copy-text="```mermaid\nflowchart TD\nA--&gt;B"><div aria-label="Loading Mermaid diagram"></div></div><p>End.</p></div></section>', [doc => {
    doc.getElementById("diagram")!.setAttribute("data-markdown-copy-text", "```mermaid\r\nflowchart TD\r\nA-->B\r\n```");
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(before!.pendingMermaid).toBeTrue();
  expect(buffer.observe(before!.markdownSegments, 0)).toBe("Start.");
  expect(after!.pendingMermaid).toBeFalse();
  buffer.observe(after!.markdownSegments, 1);
  expect(buffer.finish().markdown).toBe("Start.\n\n```mermaid\nflowchart TD\nA-->B\n```\n\nEnd.");
});

test("Windows and Linux file reference metadata preserves links during Mermaid Copy recovery", async () => {
  const reference = (href: string, copy: string, label: string) => `<span data-file-reference="true" data-markdown-copy-text="${copy}" data-prompt-link-href="${href}" data-prompt-link-label="${label}" role="button"><span>${label}</span></span>`;
  const windows = reference("D:/CodingAgents/project/plan.md", String.raw`D:\CodingAgents\project\plan.md`, "Plan");
  const linux = reference("/repo/project/resume.md", "/repo/project/resume.md", "Checkpoint");
  const observed = await snapshot(`<section id="turn"><div class="markdown"><p>Start.</p><div data-chatgpt-mermaid-preview></div><p>${windows} and ${linux}.</p></div></section>`);
  const copied = "Start.\n\n```mermaid\nflowchart TD\nA-->B\n```\n\n[Plan](D:/CodingAgents/project/plan.md) and [Checkpoint](/repo/project/resume.md).";
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(observed.markdownSegments, 0);
  expect(buffer.recoverMarkdownFromCopy(copied.replace("project/plan.md", "other/plan.md"))).toBeUndefined();
  expect(buffer.recoverMarkdownFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);

  const invalid = await snapshot(`<section id="turn"><div class="markdown"><p>${reference("/repo/project/plan.md", String.raw`/repo\project\plan.md`, "Linux")}</p><p>${reference("D:/repo/plan.md", String.raw`E:\repo\plan.md`, "Drive")}</p><p>${reference("D:/repo/plan.md", String.raw`D:\repo\other.md`, "File")}</p></div></section>`);
  expect(invalid.markdownSegments.flatMap(segment => segment.linkTargets ?? [])).toEqual([]);
});

test("Mermaid previews preserve independent occurrences and recover associated React source", async () => {
  const source = "flowchart TD\n  A --> B";
  const [unresolved, recovered] = await snapshots(`<section id="turn"><div class="markdown">
    <p>Start.</p><div id="one" data-chatgpt-mermaid-preview></div><p>Between.</p>
    <div id="two" data-chatgpt-mermaid-preview></div><p>End.</p></div></section>`, [doc => {
    for (const id of ["one", "two"]) {
      Object.defineProperty(doc.getElementById(id)!, "__reactFiber$test", {
        value: { memoizedProps: { language: "mermaid", code: source } },
      });
    }
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(unresolved!.pendingMermaid).toBeTrue();
  expect(buffer.observe(unresolved!.markdownSegments, 0)).toBe("Start.");
  expect(() => buffer.finish()).toThrow(/Mermaid/i);
  expect(recovered!.pendingMermaid).toBeFalse();
  buffer.observe(recovered!.markdownSegments, 1);
  expect(buffer.finish().markdown).toBe(`Start.\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\nBetween.\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\nEnd.`);
});

test("five Mermaid previews recover the content prop used by the live ChatGPT renderer", async () => {
  const sources = Array.from({ length: 5 }, (_, index) => `flowchart TD\n  A${index} --> B${index}`);
  const html = `<section id="turn"><div class="markdown">${sources.map((_, index) =>
    `<h2>Section ${index + 1}</h2><div id="diagram-${index}" data-chatgpt-mermaid-preview><svg></svg></div>`
  ).join("")}<p>End.</p></div></section>`;
  const [, recovered] = await snapshots(html, [doc => {
    sources.forEach((content, codeBlockIndex) => {
      const owner = { memoizedProps: { language: "mermaid", codeBlockInfo: "mermaid", content, codeBlockIndex, isCodeFenceOpen: false } };
      Object.defineProperty(doc.getElementById(`diagram-${codeBlockIndex}`)!, "__reactFiber$test", {
        value: { memoizedProps: { "data-chatgpt-mermaid-preview": "" }, return: owner },
      });
    });
  }]);
  expect(recovered!.pendingMermaid).toBeFalse();
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(recovered!.markdownSegments, 0);
  expect(buffer.finish().markdown).toBe(sources.map((source, index) =>
    `## Section ${index + 1}\n\n\`\`\`mermaid\n${source}\n\`\`\``
  ).join("\n\n") + "\n\nEnd.");
});

test("Fiber code block indices preserve five diagrams across preview remounts", async () => {
  const sources = Array.from({ length: 5 }, (_, index) => `flowchart TD\n  A${index} --> B${index}`);
  const html = `<section id="turn"><div data-content-search-unit-key="answer"><h4 data-conversation-role="assistant"></h4><div class="markdown">${sources.map((_, index) =>
    `<h2>Section ${index + 1}</h2><div id="diagram-${index}" data-chatgpt-mermaid-preview></div>`
  ).join("")}</div></div></section>`;
  const attach = (doc: Document, remount: boolean) => sources.forEach((content, codeBlockIndex) => {
    const id = `diagram-${codeBlockIndex}`;
    if (remount) doc.getElementById(id)!.outerHTML = doc.getElementById(id)!.outerHTML;
    const props = { language: "mermaid", codeBlockIndex, content, isCodeFenceOpen: false };
    Object.defineProperty(doc.getElementById(id)!, "__reactFiber$test", {
      value: { memoizedProps: {}, return: { memoizedProps: props } },
    });
  });
  const [, before, after, missing] = await snapshots(html, [doc => attach(doc, false), doc => attach(doc, true), doc => {
    doc.getElementById("diagram-0")!.remove();
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(before!.markdownSegments, 0);
  buffer.observe(after!.markdownSegments, 1);
  expect(buffer.needsMermaidRecovery).toBeFalse();
  const lost = new ChatGptMarkdownBuffer(undefined, 0);
  lost.observe(after!.markdownSegments, 0);
  lost.observe(missing!.markdownSegments, 1);
  expect(lost.needsMermaidRecovery).toBeTrue();
  expect(buffer.finish().markdown).toBe(sources.map((source, index) =>
    `## Section ${index + 1}\n\n\`\`\`mermaid\n${source}\n\`\`\``
  ).join("\n\n"));
});

test("Single answer retains Mermaid positions when the streaming renderer acquires its final scope", async () => {
  const sources = ["flowchart TD\n  A --> B", "flowchart TD\n  A --> B", "sequenceDiagram\n  A->>B: Hello", "flowchart LR\n  X --> Y"];
  const body = sources.map((_, index) => `<h2>Section ${index + 1}</h2><div id="diagram-${index}" data-chatgpt-mermaid-preview></div>`).join("");
  const attach = (doc: Document) => sources.forEach((content, codeBlockIndex) => {
    Object.defineProperty(doc.getElementById(`diagram-${codeBlockIndex}`)!, "__reactFiber$test", {
      value: { memoizedProps: {}, return: { memoizedProps: { language: "mermaid", codeBlockIndex, content, isCodeFenceOpen: false } } },
    });
  });
  const [, streaming, empty, final, missing] = await snapshots(`<section id="turn"><div id="unit" data-chatgpt-selection-conversation-id="local-chatgpt:streaming"><div class="markdown">${body}</div></div></section>`, [
    attach,
    doc => { doc.getElementById("unit")!.innerHTML = '<div class="markdown"></div>'; },
    doc => {
      const unit = doc.getElementById("unit")!;
      unit.removeAttribute("data-chatgpt-selection-conversation-id");
      unit.setAttribute("data-content-search-unit-key", "final:2:assistant");
      unit.setAttribute("data-chatgpt-selection-message-id", "final-message");
      unit.innerHTML = `<div class="markdown">${body}</div>`;
      attach(doc);
    },
    doc => { doc.getElementById("diagram-0")!.remove(); },
  ]);
  expect(streaming!.markdownSegments.filter(segment => segment.mermaidCount)).toHaveLength(4);
  expect(final!.markdownSegments.filter(segment => segment.mermaidCount)).toHaveLength(4);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0, "complete");
  buffer.observe(streaming!.markdownSegments, 0);
  buffer.observe(empty!.markdownSegments, 1);
  expect(buffer.needsMermaidRecovery).toBeTrue();
  buffer.observe(final!.markdownSegments, 2);
  expect(buffer.needsMermaidRecovery).toBeFalse();
  expect(buffer.finish().markdown.match(/^```mermaid$/gm)).toHaveLength(4);
  const lost = new ChatGptMarkdownBuffer(undefined, 0, "complete");
  lost.observe(streaming!.markdownSegments, 0);
  lost.observe(missing!.markdownSegments, 1);
  expect(lost.needsMermaidRecovery).toBeTrue();
});

test("Explicit prompt file references in tables preserve original destinations and allow Mermaid copy recovery", async () => {
  const source = "flowchart TD\n  A --> B";
  const reference = '<span data-file-reference="true" data-markdown-copy-text="/repo/src/server.ts" data-prompt-link-href="/repo/src/server.ts" data-prompt-link-label="server.ts" role="button"><span>server.ts</span></span>';
  const observed = await snapshot(`<section id="turn"><div class="markdown"><p>Start.</p><div data-chatgpt-mermaid-preview><pre><code class="language-mermaid">${source.replaceAll(">", "&gt;")}</code></pre></div><div data-markdown-table="true"><table><thead><tr><th>Component</th><th>File</th></tr></thead><tbody><tr><td>Server</td><td>${reference}</td></tr></tbody></table></div></div></section>`);
  const copied = "Start.\n\n```mermaid\n" + source + "\n```\n\n| Component | File |\n|---|---|\n| Server | [server.ts](/repo/src/server.ts) |";
  const table = observed.markdownSegments.find(segment => segment.text.includes("Server"))!;
  expect(chatGptHtmlToMarkdown(table.html, table.linkTargets)).toContain("[server.ts](/repo/src/server.ts)");
  expect(recoverChatGptMermaidFromCopy(observed.markdownSegments, copied)).toBeDefined();
  const invalid = await snapshot(`<section id="turn"><div class="markdown"><p>${reference.replace('data-markdown-copy-text="/repo/src/server.ts"', 'data-markdown-copy-text="/repo/other.ts"')}</p><p>${reference.replaceAll('/repo/src/server.ts', 'javascript:alert(1)')}</p><p><span hidden>${reference}</span></p></div></section>`);
  expect(invalid.markdownSegments.flatMap(segment => segment.linkTargets ?? [])).toEqual([]);
});

test("Mermaid previews recover the live renderer's content prop independently", async () => {
  const sources = ["flowchart TD\n  A --> B", "sequenceDiagram\n  A->>B: Hello", "flowchart TD\n  A --> B"];
  const [before, after] = await snapshots(`<section id="turn"><div class="markdown">
    <p>Start.</p><div data-chatgpt-mermaid-preview><div data-code-block-preview-pane="mermaid"></div></div><p>Between.</p>
    <div data-chatgpt-mermaid-preview><div data-code-block-preview-pane="mermaid"></div></div>
    <div data-chatgpt-mermaid-preview><div data-code-block-preview-pane="mermaid"></div></div><p>End.</p></div></section>`, [doc => {
    Array.from(doc.querySelectorAll('[data-chatgpt-mermaid-preview]')).forEach((preview, index) => {
      const content = sources[index]!;
      const props = { language: "mermaid", codeBlockInfo: "mermaid", codeBlockIndex: index, content };
      Object.defineProperty(preview, "__reactFiber$test", {
        value: { memoizedProps: { "data-chatgpt-mermaid-preview": "" }, return: {
          memoizedProps: props, return: { memoizedProps: props, return: {
            memoizedProps: { language: "mermaid", content, rawText: `\`\`\`mermaid\n${content}\n\`\`\`` },
          } },
        } },
      });
    });
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(before!.pendingMermaid).toBeTrue();
  buffer.observe(before!.markdownSegments, 0);
  expect(after!.pendingMermaid).toBeFalse();
  buffer.observe(after!.markdownSegments, 1);
  expect(buffer.needsMermaidRecovery).toBeFalse();
  const fences = sources.map(source => `\`\`\`mermaid\n${source}\n\`\`\``);
  expect(buffer.finish().markdown).toBe(`Start.\n\n${fences[0]}\n\nBetween.\n\n${fences[1]}\n\n${fences[2]}\n\nEnd.`);
});

test("Copy Response restores missing and adjacent identical Mermaid occurrences at their original positions", async () => {
  const source = "flowchart LR\n  A --> B";
  const fence = `\`\`\`mermaid\n${source}\n\`\`\``;
  const [before, after] = await snapshots(`<section id="turn"><div class="markdown">
    <p>Start.</p><div id="vanishing" data-chatgpt-mermaid-preview></div><p>Middle.</p>
    <div data-chatgpt-mermaid-preview><pre><code class="language-mermaid">${source.replaceAll(">", "&gt;")}</code></pre></div>
    <p>End.</p></div></section>`, [doc => {
    doc.getElementById("vanishing")!.remove();
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(buffer.observe(before!.markdownSegments, 0)).toBe("Start.");
  buffer.observe(after!.markdownSegments, 1);
  expect(buffer.needsMermaidRecovery).toBeTrue();
  const copied = `Start.\n\n${fence}\n\nMiddle.\n\n${fence}\n\n${fence}\n\nEnd.`;
  expect(recoverChatGptMermaidFromCopy(after!.markdownSegments, copied.replace("Middle.", "Wrong."))).toBeUndefined();
  expect(recoverChatGptMermaidFromCopy(after!.markdownSegments, copied.replaceAll(source, "graph TD\nX --> Y"))).toBeUndefined();
  const recovered = recoverChatGptMermaidFromCopy(after!.markdownSegments, copied);
  expect(recovered?.filter(segment => segment.mermaidCount)).toHaveLength(3);
  buffer.observe(recovered!, 2, true);
  expect(buffer.finish().markdown).toBe(copied);
});

test("a disappeared Mermaid occurrence triggers Copy recovery even when the visible diagram count stays constant", async () => {
  const [first, second] = await snapshots(`<section id="turn"><div class="markdown">
    <p>Start.</p><div id="first" data-chatgpt-mermaid-preview><pre><code class="language-mermaid">graph TD\nA--&gt;B</code></pre></div>
    <p id="middle">Middle.</p><p>End.</p></div></section>`, [doc => {
    doc.getElementById("first")!.remove();
    doc.getElementById("middle")!.insertAdjacentHTML("afterend", '<div data-chatgpt-mermaid-preview><pre><code class="language-mermaid">graph LR\nC--&gt;D</code></pre></div>');
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(first!.markdownSegments, 0);
  buffer.observe(second!.markdownSegments, 1);
  expect(buffer.needsMermaidRecovery).toBeTrue();
  expect(() => buffer.finish()).toThrow(/Mermaid/i);
});

test("a Mermaid occurrence can acquire its range and remount at that range without Copy recovery", async () => {
  const frames = await snapshots(`<section id="turn"><div class="markdown">
    <p>Start.</p><div id="diagram" data-chatgpt-mermaid-preview><pre><code class="language-mermaid">graph TD\nA--&gt;B</code></pre></div><p>End.</p></div></section>`, [doc => {
    const diagram = doc.getElementById("diagram")!;
    diagram.setAttribute("data-start", "10");
    diagram.setAttribute("data-end", "40");
  }, doc => { const diagram = doc.getElementById("diagram")!; diagram.outerHTML = diagram.outerHTML; }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  for (const [index, frame] of frames.entries()) {
    buffer.observe(frame.markdownSegments, index);
    expect(buffer.needsMermaidRecovery).toBeFalse();
  }
  expect(buffer.finish().markdown).toBe("Start.\n\n```mermaid\ngraph TD\nA-->B\n```\n\nEnd.");
});

test("Copy reconciliation accepts equivalent table delimiters in a two-diagram launcher response", async () => {
  const ring = "flowchart TD\n" + Array.from({ length: 10 }, (_, i) =>
    `    R${String(i + 1).padStart(2, "0")} --> R${String((i + 1) % 10 + 1).padStart(2, "0")}`).join("\n");
  const star = "flowchart TD\n" + Array.from({ length: 9 }, (_, i) =>
    `    S01 --> S${String(i + 2).padStart(2, "0")}`).join("\n");
  const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\``;
  const final = await snapshot(`<section id="turn"><div class="markdown">
    <h1>Ring and Star Workflows</h1><p>Start.</p><div data-chatgpt-mermaid-preview></div>
    <h2>Star Topology</h2><div data-chatgpt-mermaid-preview><pre><code class="language-mermaid">${star.replaceAll(">", "&gt;")}</code></pre></div>
    <h2>Summary</h2><table><thead><tr><th>Topology</th><th align="right">Nodes</th><th align="right">Edges</th><th>Structure</th></tr></thead>
    <tbody><tr><td>Ring</td><td>10</td><td>10</td><td>Closed loop</td></tr><tr><td>Star</td><td>10</td><td>9</td><td>Central hub</td></tr></tbody></table><p>WORKFLOW_COMPLETE</p>
    </div></section>`);
  const copied = `# Ring and Star Workflows\n\nStart.\n\n${fence(ring)}\n\n## Star Topology\n\n${fence(star)}\n\n## Summary\n\n| Topology | Nodes | Edges | Structure |\n|---|---:|---:|---|\n| Ring | 10 | 10 | Closed loop |\n| Star | 10 | 9 | Central hub |\n\nWORKFLOW_COMPLETE`;
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(final.markdownSegments, 0);
  expect(buffer.needsMermaidRecovery).toBeTrue();
  expect(buffer.recoverMermaidFromCopy(copied.replace("|---|---:|---:|---|", "|---|:---|---:|---|"))).toBeUndefined();
  expect(buffer.recoverMermaidFromCopy(copied.replace("Closed loop", "Wrong"))).toBeUndefined();
  expect(buffer.recoverMermaidFromCopy(copied)).toBeDefined();
  const markdown = buffer.finish().markdown;
  expect(markdown).toContain(fence(ring));
  expect(markdown).toContain(fence(star));
  expect(markdown).toContain("| --- | --: | --: | --- |");
  expect(markdown).toEndWith("WORKFLOW\\_COMPLETE");
});

test("Copy reconciliation preserves marked inline code surrounding an unresolved Mermaid preview", async () => {
  const final = await snapshot(`<section id="turn"><div class="markdown">
    <p>Không có thẻ <span data-markdown-copy="inline-code">&lt;img&gt;</span> hay <span data-markdown-copy="inline-code">&lt;svg&gt;</span>.</p>
    <div data-chatgpt-mermaid-preview></div>
    <p>Không có thuộc tính <span data-markdown-copy="inline-code">src</span>.</p>
    </div></section>`);
  const copied = "Không có thẻ `<img>` hay `<svg>`.\n\n```mermaid\ngraph TD\nA-->B\n```\n\nKhông có thuộc tính `src`.";
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(final.markdownSegments, 0);
  expect(buffer.needsMermaidRecovery).toBeTrue();
  expect(buffer.recoverMermaidFromCopy(copied.replace("`src`", "`href`"))).toBeUndefined();
  expect(buffer.recoverMermaidFromCopy(copied)).toBeDefined();
  expect(buffer.finish().markdown).toBe(copied);
});

test("Copy reconciliation includes a virtualized committed prefix and verifies literal ordinary code", async () => {
  const [before, after] = await snapshots(`<section id="turn"><div class="markdown">
    <p id="prefix" data-start="0" data-end="6">Start.</p>
    <div data-chatgpt-mermaid-preview data-start="8" data-end="50"></div>
    <pre data-start="52" data-end="80"><code class="language-python">if True:\n    print(1)</code></pre>
    <p>End.</p></div></section>`, [doc => { doc.getElementById("prefix")!.remove(); }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(buffer.observe(before!.markdownSegments, 0)).toBe("Start.");
  expect(buffer.observe(after!.markdownSegments, 1)).toBe("");
  const copied = "Start.\n\n```mermaid\ngraph TD\nA-->B\n```\n\n```python\nif True:\n    print(1)\n```\n\nEnd.";
  expect(buffer.recoverMermaidFromCopy(copied.replace("    print(1)", " print(1)"))).toBeUndefined();
  expect(buffer.recoverMermaidFromCopy(copied)).toBe("");
  expect(buffer.finish().markdown).toBe(copied);
});

test("#974 remounting captured Mermaid previews cannot interrupt the surrounding answer", async () => {
  const captured = readFileSync(new URL("./fixtures/chatgpt-mermaid-preview-2026-11-10.html", import.meta.url), "utf8");
  const code = '<pre><code class="language-mermaid">flowchart TD\n  A --&gt; B</code></pre>';
  const html = `<section id="turn"><div class="markdown">${captured}${code}<p id="tail">Final text.</p></div></section>`;
  const frames = await snapshots(html, [doc => {
    // A new node has no source offsets; its empty rendered shell must not become answer text.
    for (const preview of Array.from(doc.querySelectorAll('[data-chatgpt-mermaid-preview]'))) {
      preview.outerHTML = preview.outerHTML;
    }
  }, doc => { doc.querySelector("h2")!.textContent = "Changed answer heading."; }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  const delivered = buffer.observe(frames[0]!.markdownSegments, 0);
  expect(delivered).toContain("## 1\\. Architecture");
  expect(delivered).not.toContain("```mermaid");
  expect(buffer.observe(frames[1]!.markdownSegments, 1)).toBe("");
  expect(() => buffer.finish()).toThrow(/Mermaid/i);
  // The capture contains rendered previews, not their original source. Supply
  // synthetic Copy Response evidence at each captured position.
  let ordinal = 0;
  const copied = frames[0]!.markdownSegments.map(segment => segment.pendingMermaid
    ? `\`\`\`mermaid\ngraph TD\n  N${++ordinal} --> End\n\`\`\``
    : chatGptHtmlToMarkdown(segment.html)).join("\n\n");
  const recovered = recoverChatGptMermaidFromCopy(frames[1]!.markdownSegments, copied);
  expect(recovered).toBeDefined();
  buffer.observe(recovered!, 2, true);
  expect(buffer.finish().markdown).toBe(copied);
  expect(frames[1]!.fullHtml).not.toContain("data-chatgpt-mermaid-preview");
  buffer.observe(frames[2]!.markdownSegments, 3);
  expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
});

test("suggested follow-up sizing copies stay out of the answer", async () => {
  for (const root of ['class="markdown"', 'data-markdown-text-style="assistant-message"']) {
    const result = await snapshot(followupFixture(root));
    expect(result.visibleText).toBe("The report is complete.");
    expect(chatGptHtmlToMarkdown(result.fullHtml)).toBe("The report is complete.");
    expect(result.markdownSegments.map(segment => segment.text).join("\n")).not.toContain("Clarify the result");
    expect(result.fullHtml).not.toContain("Shorten the report");
    expect(result.completionActionVisible).toBeTrue();
  }
});

test("changing follow-up sizing labels cannot rewrite delivered answer text", async () => {
  const [before, after] = await snapshots(followupFixture(), [document => {
    document.querySelector('[aria-hidden="true"] span')!.textContent = "A hydrated suggestion";
  }]);
  expect(before!.visibleText).toBe("The report is complete.");
  expect(after!.visibleText).toBe(before!.visibleText);
  expect(after!.fullHtml).toBe(before!.fullHtml);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(before!.markdownSegments, 0);
  buffer.observe(after!.markdownSegments, 1);
  expect(buffer.finish().markdown).toBe("The report is complete.");
});

test("follow-up filtering preserves unrelated content and file-reference labels", async () => {
  const html = followupFixture().replace('<p>The report is complete.</p>', `<p>The report is complete.</p>
<p><span aria-hidden="true">Unrelated answer content.</span><button class="behavior-btn entity-underline">report.pdf</button></p>
<pre><code>&lt;button class="group/suggested-followup"&gt;example&lt;/button&gt;</code></pre>`);
  const result = await snapshot(html);
  expect(result.visibleText).toContain("Unrelated answer content.");
  expect(result.visibleText).toContain("report.pdf");
  expect(chatGptHtmlToMarkdown(result.fullHtml)).toContain('class="group/suggested-followup"');
  expect(result.visibleText).not.toContain("Clarify the result");
});

test("captured Activity progress is commentary before any assistant answer exists", async () => {
  const progress = await snapshot(powerActivityHtml);
  expect(progress.responsePresent).toBeTrue();
  expect(progress.markdownSegments).toEqual([]);
  expect(progress.completionActionVisible).toBeFalse();
  expect(progress.traceBlocks.filter(block => block.kind === "commentary").map(block => block.text)).toEqual(["Text 5\nText 6\nText 4\nText 8"]);
  const marker = '<span hidden="" data-chatgpt-agent-turn-start="">\n</span>';
  expect(powerActivityHtml).toContain(marker);
  const combined = powerActivityHtml.replace(marker, marker + '<div data-content-search-unit-key="answer"><h4 data-conversation-role="assistant"></h4><div data-markdown-text-style="assistant-message"><p>Final answer.</p></div></div>');
  const answer = await snapshot(combined);
  expect(answer.visibleText).toBe("Final answer.");
  expect(answer.traceBlocks.some(block => block.kind === "commentary")).toBeTrue();
});

test("captured activity summaries use the status stream and keep actual commentary and answers separate", async () => {
  const result = await snapshot(activitySummariesHtml);
  expect(result.visibleText).toBe("answer 1");
  expect(result.traceBlocks.filter(block => block.kind === "status").map(block => block.text))
    .toEqual(Array.from({ length: 10 }, (_, index) => `status ${index + 1}`));
  expect(result.traceBlocks.filter(block => block.kind === "commentary").map(block => block.text))
    .toEqual(["commentary 1", "commentary 2"]);
  const tracker = new ChatGptVisibleTraceTracker(0);
  const events = tracker.observe(result.traceBlocks, true);
  expect(events.map(event => event.kind)).toEqual([
    "reasoning", "commentary", ...Array(8).fill("reasoning"), "commentary", "reasoning",
  ]);
  expect(tracker.observe(result.traceBlocks, true)).toEqual([]);

  // Text, colour, and header placement do not determine the channel. The final
  // answer owns its own unit even if its renderer uses the same tone attribute.
  const changed = await snapshot(activitySummariesHtml
    .replaceAll("status 1", "commentary 1")
    .replace('data-markdown-text-style="assistant-message">\n<p>answer 1',
      'data-markdown-text-style="assistant-message" data-markdown-text-tone="tertiary">\n<p>answer 1'));
  expect(changed.visibleText).toBe("answer 1");
  expect(changed.traceBlocks.filter(block => block.kind === "commentary").map(block => block.text))
    .toEqual(["commentary 1", "commentary 2"]);
  expect(changed.traceBlocks.find(block => block.kind === "status")?.text).toBe("commentary 1");

  const hidden = await snapshot(activitySummariesHtml
    .replace('<div data-markdown-text-style="assistant-message" data-markdown-text-tone="tertiary">',
      '<div style="display:none"><div data-markdown-text-style="assistant-message" data-markdown-text-tone="tertiary">')
    .replace('<p>status 1</p>\n</div>', '<p>status 1</p>\n</div></div>'));
  expect(hidden.traceBlocks.some(block => block.text === "status 1")).toBeFalse();
});

test("keeps an unfinished hyperlink buffered and detects changed destinations after delivery", async () => {
  const page = (href: string) => `<section id="turn"><div class="markdown"><p data-start="0" data-end="99"><strong><a${href}>Open report</a></strong>.</p><p data-start="100" data-end="115">Next paragraph.</p></div></section>`;
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown, 0);
  const pending = await snapshot(page(""));
  expect(pending.markdownSegments[0]!.linkTargets ?? []).toEqual([]);
  expect(pending.markdownSegments[0]!.streamable).toBeFalse();
  expect(buffer.observe(pending.markdownSegments, 0)).toBe("");
  const linked = await snapshot(page(' href="https://example.com/report#details"'));
  expect(linked.markdownSegments[0]!.linkTargets).toEqual([
    { occurrence: 0, label: "Open report", href: "https://example.com/report#details", source: "anchor" },
  ]);
  expect(buffer.observe(linked.markdownSegments, 1000)).toBe("**[Open report](https://example.com/report#details)**.");
  expect(buffer.finish().markdown).toBe("**[Open report](https://example.com/report#details)**.\n\nNext paragraph.");
  const changed = await snapshot(page(' href="https://example.com/different"'));
  buffer.observe(changed.markdownSegments, 2000);
  expect(buffer.currentSnapshotIsConsistent()).toBeFalse();
  expect(() => buffer.finish()).toThrow("completed text block");
});

test("projection distinguishes duplicate link labels from identical plain prose", async () => {
  const html = `<section id="turn"><div class="markdown"><p>report.pdf
    <a href="C:/work/a/report.pdf:12">report.pdf</a>
    <a href="C:/work/b/report.pdf:9"><code>report.pdf</code></a></p></div></section>`;
  const [result] = await snapshots(html, [doc => {
    const paragraph = doc.querySelector("p")!;
    expect(paragraph.querySelectorAll("a").length).toBe(2);
    expect(paragraph.querySelector("a code")!.textContent).toBe("report.pdf");
    expect(paragraph.querySelectorAll("[data-codex-link-occurrence]").length).toBe(0);
  }]);
  expect(result!.markdownSegments).toHaveLength(1);
  const segment = result!.markdownSegments[0]!;
  expect(segment.linkTargets).toEqual([
    { occurrence: 0, label: "report.pdf", href: "C:/work/a/report.pdf:12", source: "anchor" },
    { occurrence: 1, label: "report.pdf", href: "C:/work/b/report.pdf:9", source: "anchor" },
  ]);
  expect(segment.html).toContain("<code>report.pdf</code>");
  expect(segment.html.match(/data-codex-link-occurrence="\d+"/g)).toEqual([
    'data-codex-link-occurrence="0"', 'data-codex-link-occurrence="1"',
  ]);
});

test("link occurrences restart in split list items, inline runs and block roots", async () => {
  const result = await snapshot(`<section id="turn">
    <div class="markdown"><a href="https://example.com/root">Root</a></div>
    <div class="markdown"><strong><a href="https://example.com/before">Before</a></strong>
      <p><a href="https://example.com/block">Block</a></p>
      <ol start="3" data-start="20" data-end="80">
        <li data-start="20" data-end="49"><a href="https://example.com/first">First</a></li>
        <li data-start="50" data-end="80"><em><a href="https://example.com/second">Second</a></em></li>
      </ol><a href="https://example.com/after">After</a>
    </div></section>`);
  const segments = result.markdownSegments;
  expect(segments.map(segment => segment.tag)).toEqual(["root", "inline", "p", "ol:item", "ol:item", "inline"]);
  const labels = ["Root", "Before", "Block", "First", "Second", "After"];
  for (const [index, segment] of segments.entries()) {
    const label = labels[index]!;
    expect(segment.linkTargets).toEqual([
      { occurrence: 0, label, href: `https://example.com/${label.toLowerCase()}`, source: "anchor" },
    ]);
    expect(segment.html.match(/data-codex-link-occurrence="\d+"/g)).toEqual(['data-codex-link-occurrence="0"']);
  }
  expect(segments[3]!.group).toBeDefined();
  expect(segments[4]!.group).toBe(segments[3]!.group);
  expect(segments[3]!.sourceStart).toBe(20);
  expect(segments[4]!.sourceStart).toBe(50);
  expect(segments[3]!.html).toContain('start="3"');
  expect(segments[4]!.html).toContain('start="4"');
});

test("page-supplied occurrence markers and unverified controls cannot supply link targets", async () => {
  const html = `<section id="turn"><div class="markdown"><p>
    <span data-codex-link-occurrence="0">Same label</span>
    <a data-codex-link-occurrence="99" href="https://example.com/real">Same label</a>
    <button class="behavior-btn entity-underline" href="https://example.com/fake" data-codex-link-occurrence="0">Fake link</button>
    <button class="behavior-btn entity-underline">Label only</button>
    <a hidden href="https://example.com/hidden">Hidden link</a>
    <a aria-hidden="true" href="https://example.com/aria-hidden">Hidden link</a>
    </p></div></section><section><div class="markdown"><a href="https://example.com/other-turn">Other turn</a></div></section>`;
  const [result] = await snapshots(html, [doc => {
    expect(doc.querySelector('span[data-codex-link-occurrence="0"]')!.textContent).toBe("Same label");
    expect(doc.querySelector('a[data-codex-link-occurrence="99"]')!.getAttribute("href")).toBe("https://example.com/real");
    expect(doc.querySelector('button[href]')!.getAttribute("href")).toBe("https://example.com/fake");
  }]);
  expect(result!.markdownSegments).toHaveLength(1);
  const segment = result!.markdownSegments[0]!;
  expect(segment.linkTargets).toEqual([
    { occurrence: 0, label: "Same label", href: "https://example.com/real", source: "anchor" },
  ]);
  expect(segment.html).toContain("<span>Same label</span>");
  expect(segment.html).not.toContain('data-codex-link-occurrence="99"');
  expect(segment.html).not.toContain("https://example.com/fake");
  expect(segment.text).toContain("Fake link");
  expect(segment.text).toContain("Label only");
  expect(segment.text).not.toContain("Other turn");
});

test("an unresolved anchor reserves its occurrence before a resolved anchor", async () => {
  const result = await snapshot(`<section id="turn"><div class="markdown">
    <p><a>Pending</a> and <a href="https://example.com/ready">Ready</a></p><p>Tail.</p>
  </div></section>`);
  const segment = result.markdownSegments[0]!;
  expect(segment.streamable).toBeFalse();
  expect(segment.linkTargets).toEqual([
    { occurrence: 1, label: "Ready", href: "https://example.com/ready", source: "anchor" },
  ]);
  expect(segment.html.match(/data-codex-link-occurrence="\d+"/g)).toEqual([
    'data-codex-link-occurrence="0"', 'data-codex-link-occurrence="1"',
  ]);
});

test("reference projection excludes CSS-hidden labels and controls", async () => {
  const result = await snapshot(`<section id="turn"><div class="markdown">
    <p><button class="behavior-btn entity-underline"><span style="display:none">hidden-display.pdf</span><span style="visibility:hidden">hidden-visibility.pdf</span><span style="opacity:0">hidden-opacity.pdf</span>report.pdf</button></p>
    <div data-chatgpt-copy-reference="0" data-markdown-copy="contents"><span style="display:none">hidden-card.pdf</span><span style="visibility:hidden">hidden-card-label</span>View report</div>
    <p>Done.<button class="behavior-btn entity-underline" style="display:none">hidden-button.pdf</button><button class="behavior-btn entity-underline" style="visibility:hidden">hidden-button-label</button><button class="behavior-btn entity-underline" style="opacity:0">hidden-button-opacity</button></p>
  </div></section>`);
  expect(result.markdownSegments.map(segment => segment.text)).toEqual(["report.pdf", "View report", "Done."]);
  for (const segment of result.markdownSegments.slice(0, 2)) {
    expect(segment.mutableReference).toBeTrue();
    expect(segment.linkTargets).toEqual([]);
    expect(segment.html.match(/data-codex-link-occurrence="\d+"/g)).toEqual(['data-codex-link-occurrence="0"']);
  }
  expect(result.markdownSegments[2]!.mutableReference).toBeUndefined();
  expect(result.markdownSegments[2]!.html).not.toContain("data-codex-link-occurrence");
  expect(result.fullHtml).not.toContain("hidden-");
});

test("literal code and KaTeX exclude link evidence and entity control labels", async () => {
  const result = await snapshot(`<section id="turn"><div class="markdown">
    <div data-markdown-copy="code-block"><div class="cm-content" data-language="python"><div class="cm-line">print(<a href="https://example.com/editor">1</a>)<button class="behavior-btn entity-underline">editor-control.pdf</button></div></div></div>
    <pre><code class="language-python">print(<a href="https://example.com/pre">2</a>)<button class="behavior-btn entity-underline">pre-control.pdf</button></code></pre>
    <p><code><a href="https://example.com/inline">literal</a><button class="behavior-btn entity-underline">inline-control.pdf</button></code> <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">x_1</annotation></semantics></math></span><span class="katex-html"><a href="https://example.com/math">rendered formula</a><button class="behavior-btn entity-underline">math-control.pdf</button></span></span> <a href="https://example.com/real">Real link</a></p>
  </div></section>`);
  const [editor, pre, prose] = result.markdownSegments;
  expect(editor!.text).toBe("print(1)");
  expect(pre!.text).toBe("print(2)");
  expect(prose!.text).toBe("literal x_1 Real link");
  for (const segment of [editor!, pre!]) {
    expect(segment.linkTargets).toEqual([]);
    expect(segment.mutableReference).toBeUndefined();
    expect(segment.html).not.toContain("data-codex-link-occurrence");
  }
  expect(prose!.linkTargets).toEqual([
    { occurrence: 0, label: "Real link", href: "https://example.com/real", source: "anchor" },
  ]);
  expect(prose!.mutableReference).toBeUndefined();
  expect(prose!.html.match(/data-codex-link-occurrence="\d+"/g)).toEqual(['data-codex-link-occurrence="0"']);
  expect(result.fullHtml).not.toContain("-control.pdf");
});

test("a resource card owning a Markdown root preserves block identities through hydration", async () => {
  const html = `<section id="turn"><div class="markdown"><p>Intro.</p></div>
    <div class="markdown" data-chatgpt-copy-reference="0" data-markdown-copy="contents"><p id="label" data-start="10" data-end="20">View report</p><p data-start="21" data-end="30">Details.</p></div>
    <div class="markdown"><p>Done.</p></div></section>`;
  const [before, after] = await snapshots(html, [doc => {
    doc.getElementById("label")!.innerHTML = '<a href="https://example.com/report">Download report</a>';
  }]);
  for (const frame of [before!, after!]) {
    expect(frame.markdownSegments.map(segment => segment.tag)).toEqual(["p", "p", "p", "p"]);
    expect(frame.markdownSegments.slice(1, 3).map(segment => [segment.sourceStart, segment.sourceEnd])).toEqual([[10, 20], [21, 30]]);
  }
  expect(before!.markdownSegments.map(segment => segment.key)).toEqual(after!.markdownSegments.map(segment => segment.key));
  expect(before!.markdownSegments[1]!.linkTargets).toEqual([]);
  expect(after!.markdownSegments[1]!.linkTargets).toEqual([
    { occurrence: 0, label: "Download report", href: "https://example.com/report", source: "anchor" },
  ]);
});

test("a resource card with only a literal-code anchor retains an unresolved occurrence", async () => {
  const result = await snapshot(`<section id="turn"><div class="markdown">
    <div data-chatgpt-copy-reference="0" data-markdown-copy="contents">View <code><a href="https://example.com/literal">report.pdf</a></code></div>
    <p>Done.</p></div></section>`);
  const segment = result.markdownSegments[0]!;
  expect(segment.text).toBe("View report.pdf");
  expect(segment.mutableReference).toBeTrue();
  expect(segment.linkTargets).toEqual([]);
  expect(segment.html.match(/data-codex-link-occurrence="\d+"/g)).toEqual(['data-codex-link-occurrence="0"']);
  expect(segment.html).not.toMatch(/<a\b[^>]*data-codex-link-occurrence/);
});

test("resource preview rows with ineligible anchors retain an empty mutable boundary", async () => {
  const row = (content: string) => `<span class="group/resource-row">${content}</span>`;
  const html = `<section id="turn"><div class="markdown"><p>Intro.</p>
    <div id="preview" data-chatgpt-copy-reference="0" data-markdown-copy="contents">${row('report.pdf PDF<code><a href="https://example.com/literal">literal</a></code>')}</div>
    <p>Done.</p></div></section>`;
  const [literal, button, resolved] = await snapshots(html, [
    doc => { doc.getElementById("preview")!.innerHTML = row('report.pdf PDF<button><a href="https://example.com/button">Nested anchor</a></button>'); },
    doc => { doc.getElementById("preview")!.innerHTML = row('<a href="https://example.com/report">Download report</a>'); },
  ]);
  for (const frame of [literal!, button!]) {
    expect(frame.markdownSegments.map(segment => segment.text)).toEqual(["Intro.", "", "Done."]);
    const boundary = frame.markdownSegments[1]!;
    expect(boundary.mutableReference).toBeTrue();
    expect(boundary.linkTargets ?? []).toEqual([]);
    expect(frame.fullHtml).not.toContain("report.pdf");
    expect(frame.fullHtml).not.toContain("https://example.com/");
  }
  expect(resolved!.markdownSegments[1]!.linkTargets).toEqual([
    { occurrence: 0, label: "Download report", href: "https://example.com/report", source: "anchor" },
  ]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(buffer.observe(literal!.markdownSegments, 0)).toBe("Intro.");
  expect(buffer.observe(button!.markdownSegments, 1)).toBe("");
  expect(buffer.observe(resolved!.markdownSegments, 2)).toBe("");
  expect(buffer.finish().markdown).toBe("Intro.\n\n[Download report](https://example.com/report)\n\nDone.");
});

test("observed resource preview hydration cannot rewrite delivered answer text", async () => {
  // Structural fragment supplied in #769; only the title/filename/type are generic.
  for (const root of ['class="markdown"', 'data-markdown-text-style="assistant-message"']) {
    const page = (label: string, type: string) => `<section id="turn"><div data-content-search-unit-key="answer">
      <h4 data-conversation-role="assistant"></h4><div ${root}>
      <p>The layout was updated.</p>
      <div data-chatgpt-copy-reference="0" data-markdown-copy="contents">
        <div><span><span class="group/resource-row relative"><span>
          <span title="${label}">${label}</span><span>${type}</span>
        </span></span></span></div>
      </div><p>Validation completed.</p>
    </div></div><button aria-label="Copy"></button></section>`;
    const before = await snapshot(page("Layout", ""));
    const after = await snapshot(page("candidate-overview.png", "PNG"));
    const buffer = new ChatGptMarkdownBuffer(undefined, 0);
    expect(buffer.observe(before.markdownSegments, 0)).toBe("The layout was updated.");
    expect(buffer.observe(after.markdownSegments, 1)).toBe("");
    expect(buffer.finish().markdown).toBe("The layout was updated.\n\nValidation completed.");
    // These snapshots use different documents; node identities must not be reused.
    expect(before.markdownSegments.map(({ key, ...content }) => content))
      .toEqual(after.markdownSegments.map(({ key, ...content }) => content));
    expect(after.markdownSegments.map(segment => segment.html).join("")).not.toContain("candidate-overview.png");
    expect(after.fullHtml).not.toContain("candidate-overview.png");
    await snapshots(page("candidate-overview.png", "PNG"), [doc => {
      // Only the readback is projected; the actual browser document stays intact.
      expect(doc.getElementById("turn")!.innerHTML).toContain("candidate-overview.png");
    }]);

    buffer.observe((await snapshot(page("Layout", "").replace("The layout was updated.", "Changed answer."))).markdownSegments, 2);
    expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
  }
});

test("file preview removal preserves a pending paragraph through movement and remounting", async () => {
  for (const remount of [false, true]) {
    const html = `<div id="turn"><div class="markdown">
      <p>Report saved:</p><p id="file">report.md</p><p id="tail">Validation completed.</p>
    </div><button aria-label="Copy"></button></div>`;
    const [before, moved, repeated, continued, changed] = await snapshots(html, [
      document => {
        const root = document.querySelector(".markdown")!;
        const file = document.querySelector("#file")!;
        root.parentElement!.appendChild(file);
        if (remount) root.innerHTML = root.innerHTML;
      },
      () => {},
      document => {
        const next = document.createElement("p");
        next.textContent = "The task is finished.";
        document.querySelector(".markdown")!.appendChild(next);
      },
      document => { document.querySelector(".markdown p")!.textContent = "A changed report."; },
    ]);
    const buffer = new ChatGptMarkdownBuffer(undefined, 0);
    expect(buffer.observe(before!.markdownSegments, 0)).toBe("Report saved:\n\nreport.md");
    expect(buffer.observe(moved!.markdownSegments, 1)).toBe("");
    expect(buffer.observe(repeated!.markdownSegments, 2)).toBe("");
    if (!remount) expect(moved!.markdownSegments.at(-1)!.key).toBe(before!.markdownSegments.at(-1)!.key);
    expect(buffer.observe(continued!.markdownSegments, 3)).toBe("\n\nValidation completed.");
    expect(buffer.finish().markdown).toBe("Report saved:\n\nreport.md\n\nValidation completed.\n\nThe task is finished.");
    buffer.observe(changed!.markdownSegments, 4);
    expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
  }
});

test("resource preview filtering preserves actual links, plain file labels and ordinary wrappers", async () => {
  const result = await snapshot(`<section id="turn"><div class="markdown">
    <div data-markdown-copy="contents">Ordinary content.</div>
    <div data-chatgpt-copy-reference="0" data-markdown-copy="contents">report.md</div>
    <div><span class="group/resource-row">Ordinary label.</span></div>
    <div data-chatgpt-copy-reference="1" data-markdown-copy="contents">
      <span class="group/resource-row"><a href="https://example.com/report">Download report</a></span>
    </div><p>Done.</p>
  </div><button aria-label="Copy"></button></section>`);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(result.markdownSegments, 0);
  expect(buffer.finish().markdown).toBe("Ordinary content.\n\nreport.md\n\nOrdinary label.\n\n[Download report](https://example.com/report)\n\nDone.");
});

test("captured DIL smoke response reaches Markdown delivery and stable completion", async () => {
  // Also cover a changed CSS module hash and nested Markdown without duplicate delivery.
  for (const html of [
    smokeHtml,
    smokeHtml.replaceAll("fv0XaG_", "changed_"),
    smokeHtml.replace('<p class="w6asjq_TextBase _85PZeG_Text">', '<p class="markdown">'),
    '<section id="turn"><div class="markdown"><p>CODEX WEB GPT READY</p></div><button data-testid="copy-turn-action-button"></button></section>',
  ]) {
    const response = await snapshot(html);
    expect(response.visibleText).toBe("CODEX WEB GPT READY");
    expect(response.completionActionVisible).toBeTrue();
    const buffer = new ChatGptMarkdownBuffer();
    buffer.observe(response.markdownSegments, 0);
    expect(buffer.finish().markdown).toBe("CODEX WEB GPT READY");
    const tracker = new ChatGptCompletionTracker();
    const state = { ...response, running: false, currentText: response.visibleText, currentHtml: response.fullHtml };
    expect(tracker.update({ ...state, running: true }, 0)).toBeFalse();
    expect(tracker.update(state, 1)).toBeFalse();
    expect(tracker.update(state, 1 + CHATGPT_COMPLETION_SETTLE_MS)).toBeTrue();
    expect(response.traceBlocks.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "answer", text: "CODEX WEB GPT READY" },
    ]);
  }
});

test("captured power UI excludes the user footer during streaming and completes the assistant answer", async () => {
  // Captured from the same live DEV turn on 2026-09-25. The user already has Copy/Share
  // controls while the assistant streams; both live under one data-turn-key.
  const streaming = await snapshot(powerStreamingHtml);
  expect(streaming.visibleText).toContain("How a Rainbow Begins");
  expect(streaming.visibleText).not.toContain("No tools or apps");
  expect(streaming.completionActionVisible).toBeFalse();
  const complete = await snapshot(powerCompleteHtml);
  expect(complete.visibleText).toEndWith("STREAM_END_927");
  expect(complete.completionActionVisible).toBeTrue();
  const buffer = new ChatGptMarkdownBuffer();
  buffer.observe(complete.markdownSegments, 0);
  const markdown = buffer.finish().markdown;
  expect(markdown).toContain("## How a Rainbow Begins");
  expect(markdown).toContain("1. Sunlight enters the droplet and refracts.");
  expect(markdown).toEndWith("STREAM\\_END\\_927");
  const translated = await snapshot(powerCompleteHtml.replaceAll('aria-label="Copy"', 'aria-label="복사"'));
  expect(translated.completionActionVisible).toBeTrue();
  const noAssistant = await snapshot(powerCompleteHtml.replaceAll('data-conversation-role="assistant"', 'data-conversation-role="user"'));
  expect(noAssistant.visibleText).toBe("");
  expect(noAssistant.completionActionVisible).toBeFalse();
  const userMarkdown = await snapshot(powerCompleteHtml.replace('data-user-message-bubble="true">',
    'data-user-message-bubble="true"><div class="markdown">USER CONTENT</div>'));
  expect(userMarkdown.visibleText).toBe(complete.visibleText);
});

test("captured power response keeps its Markdown ledger through final rendering", async () => {
  const streaming = await snapshot(powerStreamingHtml);
  const complete = await snapshot(powerCompleteHtml);
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown, 0);
  buffer.observe(streaming.markdownSegments, 0);
  buffer.observe(complete.markdownSegments, 1000);
  expect(buffer.currentSnapshotIsConsistent()).toBeTrue();
  expect(buffer.finish().markdown).toEndWith("STREAM\\_END\\_927");
});

test("reported code-block containers preserve code while their localized toolbar changes", async () => {
  // #631 supplied the finished structure: a generic DIV around
  // [data-markdown-copy="code-block"] > DIV > CODE, without a PRE.
  // Exercise changing UI text inside that container through the production extraction callback.
  const code = '  first = "コード"\n\n  print(first)\n  # ```\n';
  for (const block of ["div", "pre"]) {
    for (const label of ["コード", "Code", "代码"]) {
      const html = (toolbar: string, value = code) => `<section id="turn" data-turn-key="response">
        <div data-content-search-unit-key="response:assistant"><h4 data-conversation-role="assistant">ChatGPT said:</h4>
        <div data-markdown-text-style="assistant-message">
          <p data-start="0" data-end="10">Example</p>
          <div data-start="12" data-end="100"><${block} data-markdown-copy="code-block">
            ${toolbar}<div class="overflow-auto p-2"><code class="language-python whitespace-pre block"><span>${value}</span></code></div>
          </${block}></div>
          <p data-start="102" data-end="120">Done.</p>
        </div></div></section>`;
      const during = await snapshot(html(`<div>${label}<button>Copy</button></div>`));
      const after = await snapshot(html(""));
      expect(during.markdownSegments[1]?.text).toBe(code.trim());
      expect(after.markdownSegments[1]?.text).toBe(code.trim());
      expect(during.markdownSegments[1]).toMatchObject({ sourceStart: 12, sourceEnd: 100 });
      const buffer = new ChatGptMarkdownBuffer(markdown => markdown, 0);
      buffer.observe(during.markdownSegments, 0);
      buffer.observe(after.markdownSegments, 1000);
      expect(buffer.currentSnapshotIsConsistent()).toBeTrue();
      expect(buffer.finish().markdown).toBe(`Example\n\n\`\`\`python\n${code}\`\`\`\n\nDone.`);

      // Ignore the toolbar, never an actual change to code already sent to Codex.
      const changed = await snapshot(html("", code.replace("print(first)", "print(other)")));
      buffer.observe(changed.markdownSegments, 2000);
      expect(() => buffer.finish()).toThrow("ChatGPT changed a completed text block");
    }
  }
});

test("captured CodeMirror reply preserves its language, fences and line boundaries", async () => {
  const html = readFileSync(new URL("./fixtures/chatgpt-codemirror-reply-2026-10-11.html", import.meta.url), "utf8");
  const captured = await snapshot(html);
  expect(chatGptHtmlToMarkdown(captured.fullHtml)).toBe("# Probe\n\n- First item\n- Second item\n\n```python\nprint(1)\n```");
  const code = 'def sample():\n    value = "日本語 & <x>"\n\n    return value\n';
  const frames = await snapshots(html, [
    doc => {
      const editor = doc.querySelector(".cm-content")!;
      editor.textContent = "";
      for (const text of code.split("\n")) {
        const line = doc.createElement("div"); line.className = "cm-line";
        if (text) line.textContent = text; else line.appendChild(doc.createElement("br"));
        editor.appendChild(line);
      }
    },
    doc => { doc.querySelector('[data-markdown-copy="exclude"]')!.textContent = "コード"; },
  ]);
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown, 0);
  buffer.observe(frames[1]!.markdownSegments, 0);
  buffer.observe(frames[2]!.markdownSegments, 1000);
  expect(buffer.currentSnapshotIsConsistent()).toBeTrue();
  expect(buffer.finish().markdown).toBe(`# Probe\n\n- First item\n- Second item\n\n\`\`\`python\n${code}\`\`\``);
  expect(frames[2]!.fullHtml).not.toContain("コード");
  expect(frames[2]!.fullHtml).not.toContain("cm-content");
});

test("CodeMirror source changes remain real answer edits and incomplete editors fail explicitly", async () => {
  const html = readFileSync(new URL("./fixtures/chatgpt-codemirror-reply-2026-10-11.html", import.meta.url), "utf8");
  const frames = await snapshots(html, [
    doc => { doc.querySelector(".cm-line")!.textContent = "print(2)"; },
  ]);
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown, 0);
  buffer.observe(frames[0]!.markdownSegments, 0);
  buffer.finish();
  buffer.observe(frames[1]!.markdownSegments, 1000);
  expect(() => buffer.finish()).toThrow("ChatGPT changed a completed text block");
  for (const missingSource of [
    html.replace('<div class="cm-line">', '<div style="height:200px"></div><div class="cm-line">'),
    html.replace('<div class="cm-line">', '<div class="cm-content" data-language="python"></div><div class="cm-line">'),
  ]) {
    await expect(snapshot(missingSource)).rejects.toThrow("one complete set of code lines");
  }
});

test("known rich-content controls cannot keep a finished answer waiting, but answer edits restart settling", async () => {
  // Chart and preview boundaries were captured in DEV; their controls can change
  // after generation has stopped. Completion must use the same content as delivery.
  const html = `<section id="turn"><div class="markdown">
    <p id="prose">Here is the chart.</p><pre><code class="language-json">{"mark":"line"}</code></pre>
    <div class="chart-widget-container" id="chart"><div role="status">Creating chart</div></div>
    <div data-code-block-preview-pane="vega-lite" id="preview">Loading preview</div>
    <p>Done.</p></div><button data-testid="copy-turn-action-button"></button></section>`;
  const frames = await snapshots(html, [
    doc => {
      doc.getElementById("chart")!.innerHTML = '<button>Chart options</button><svg><text>Day 1 Day 2</text></svg>';
      doc.getElementById("preview")!.innerHTML = '<iframe title="Preview"></iframe>';
    },
    doc => { doc.getElementById("chart")!.innerHTML = '<button>Chart options</button><svg><text>Day 3 Day 4</text></svg>'; },
    doc => { doc.getElementById("prose")!.textContent = "Here is the revised chart."; },
  ]);
  const state = (frame: Snapshot) => ({ ...frame, running: false,
    currentText: frame.visibleText, currentHtml: frame.fullHtml });
  const tracker = new ChatGptCompletionTracker();
  expect(frames.every(frame => frame.completionActionVisible)).toBeTrue();
  expect(tracker.update({ ...state(frames[0]!), running: true }, 0)).toBeFalse();
  expect(tracker.update(state(frames[0]!), 1)).toBeFalse();
  expect(frames[1]!.visibleText).toBe(frames[0]!.visibleText);
  expect(frames[2]!.fullHtml).toBe(frames[0]!.fullHtml);
  expect(frames[2]!.fullHtml).not.toContain("Chart options");
  expect(frames[2]!.fullHtml).toContain('{"mark":"line"}');
  expect(tracker.update(state(frames[1]!), 1000)).toBeFalse();
  expect(tracker.update(state(frames[2]!), 1 + CHATGPT_COMPLETION_SETTLE_MS)).toBeTrue();
  expect(tracker.update(state(frames[3]!), 2 + CHATGPT_COMPLETION_SETTLE_MS)).toBeFalse();
  expect(tracker.update(state(frames[3]!), 2 + 2 * CHATGPT_COMPLETION_SETTLE_MS)).toBeTrue();
  // A widget refreshing after a tool call is not a new answer from the model.
  const afterTool = new ChatGptCompletionTracker();
  afterTool.observeToolBatch(1, frames[0]!.visibleText);
  expect(afterTool.update(state(frames[1]!), 0)).toBeFalse();
  expect(afterTool.update(state(frames[2]!), CHATGPT_COMPLETION_SETTLE_MS)).toBeFalse();
  expect(afterTool.update(state(frames[3]!), 1 + CHATGPT_COMPLETION_SETTLE_MS)).toBeFalse();
  expect(afterTool.update(state(frames[3]!), 1 + 2 * CHATGPT_COMPLETION_SETTLE_MS)).toBeTrue();
});

test("writing card controls cannot rewrite delivered content, but edited email text still can", async () => {
  const html = (toolbar: string, body = "Hello <strong>Alex</strong>.") => `<section id="turn"><div class="markdown">
    <p data-start="0" data-end="10">Drafts</p>
    <div data-markdown-copy="rich-block" data-start="12" data-end="200">
      <div>${toolbar}<button>Copy</button></div>
      <div data-markdown-copy-content="true"><p>${body}</p><p>See <a href="https://example.com/">details</a>.</p>
        <pre><code class="language-text">line 1\n  line 2</code></pre></div>
      <footer>Email format</footer>
    </div><p data-start="202" data-end="220">Done.</p></div></section>`;
  const during = await snapshot(html("メール"));
  const complete = await snapshot(html(""));
  // These snapshots use separate documents; their DOM node identities differ.
  expect(during.markdownSegments.map(({ key, ...content }) => content))
    .toEqual(complete.markdownSegments.map(({ key, ...content }) => content));
  expect(during.markdownSegments.map(segment => segment.text).join("\n")).not.toContain("メール");
  expect(during.markdownSegments.map(segment => segment.text).join("\n")).not.toContain("Email format");
  const buffer = new ChatGptMarkdownBuffer(markdown => markdown, 0);
  buffer.observe(during.markdownSegments, 0);
  buffer.observe(complete.markdownSegments, 1000);
  const output = buffer.finish().markdown;
  expect(output).toContain("Hello **Alex**.");
  expect(output).toContain("[details](https://example.com/)");
  expect(output).toContain("line 1\n  line 2");
  buffer.observe((await snapshot(html("", "Hello Sam."))).markdownSegments, 2000);
  expect(() => buffer.finish()).toThrow("ChatGPT changed a completed text block");
});

test("nested writing cards keep the outer prose and cards without a unique body lose nothing", async () => {
  const response = await snapshot(`<section id="turn"><div class="markdown">
    <div data-markdown-copy="rich-block"><p>Outer prose</p>
      <div data-markdown-copy="rich-block"><div>Toolbar</div>
        <div data-markdown-copy-content="true"><p>Inner body</p></div></div></div>
    <div data-markdown-copy="rich-block"><div data-markdown-copy-content="true">First</div>
      <div data-markdown-copy-content="true">Second</div></div>
    <p>End</p></div></section>`);
  const text = response.markdownSegments.map(segment => segment.text).join("\n");
  expect(text).toContain("Outer prose");
  expect(text).toContain("Inner body");
  expect(text).toContain("First");
  expect(text).toContain("Second");
  expect(text).not.toContain("Toolbar");
});

test("ordinary prose, inline code and legacy fenced code keep their meaning", async () => {
  const response = await snapshot(`<section id="turn" data-turn="assistant">
    <div data-message-author-role="assistant"><div class="markdown">
      <p>Code: <code>/tmp/file.ts</code></p>
      <pre data-start="30" data-end="80"><code class="language-text">/tmp/file.ts\n\n[[note]]\n\`\`\`\nend</code></pre>
      <p>Done.</p>
    </div></div></section>`);
  const buffer = new ChatGptMarkdownBuffer();
  buffer.observe(response.markdownSegments, 0);
  expect(buffer.finish().markdown).toBe("Code: [/tmp/file.ts](</tmp/file.ts>)\n\n````text\n/tmp/file.ts\n\n[[note]]\n```\nend\n````\n\nDone.");
});

test("DIL response extraction preserves ownership, commentary and completion boundaries", async () => {
  for (const html of [
    smokeHtml.replace('data-message-author-role="assistant"', 'data-message-author-role="user"'),
    smokeHtml.replace("fv0XaG_DilResponseRoot", "unrelated-widget"),
    smokeHtml.replace('dir="auto"', 'dir="auto" style="display:none"'),
    smokeHtml.replace('class="grow"', 'class="grow" data-streaming-response-status="thinking"'),
    smokeHtml.replace('class="grow"', 'class="grow" data-testid="cot-v5"'),
  ]) {
    const response = await snapshot(html);
    expect(response.visibleText).toBe("");
    expect(response.completionActionVisible).toBeFalse();
  }
  const noCopy = await snapshot(smokeHtml.replace('data-testid="copy-turn-action-button"', 'data-testid="other-action"'));
  expect(noCopy.visibleText).toBe("CODEX WEB GPT READY");
  expect(noCopy.completionActionVisible).toBeFalse();
});

test("KaTeX hydration keeps the same formula identity while real formula edits still fail", async () => {
  const html = (rendered: string, source = "x_1") => `<section id="turn"><div class="markdown">
    <p>Value <span class="katex"><span class="katex-mathml"><math><semantics>
      <mrow><mi>x</mi><mn>1</mn></mrow><annotation encoding="application/x-tex">${source}</annotation>
    </semantics></math></span><span class="katex-html" aria-hidden="true">${rendered}</span></span>.</p>
    <p>Done.</p></div></section>`;
  const initial = await snapshot(html("x 1"));
  const hydrated = await snapshot(html("x1"));
  expect(initial.markdownSegments[0]?.text).toBe("Value x_1.");
  expect(hydrated.markdownSegments[0]?.text).toBe(initial.markdownSegments[0]?.text);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe(initial.markdownSegments, 0);
  buffer.observe(hydrated.markdownSegments, 1);
  expect(buffer.finish().markdown).toBe(String.raw`Value \(x_1\).` + "\n\nDone.");
  buffer.observe((await snapshot(html("x2", "x_2"))).markdownSegments, 2);
  expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
});


// #788 captures the same reference first as text, then an empty loading control.
test("mutable references buffer from the preview while preceding paragraphs keep streaming", async () => {
  const html = `<section id="turn"><div class="markdown"><p>Intro.</p>
    <div id="preview" data-chatgpt-copy-reference="0" data-markdown-copy="contents">View</div>
    <p>Closing note.</p></div><button aria-label="Copy"></button></section>`;
  const frames = await snapshots(html, [
    doc => { doc.getElementById("preview")!.innerHTML = '<div class="motion-safe:animate-spin"></div>'; },
    doc => { doc.getElementById("preview")!.innerHTML = '<span class="group/resource-row">report.pdfPDF</span>'; },
    doc => { doc.getElementById("preview")!.innerHTML = '<span class="group/resource-row"><a href="https://example.com/report">Download report</a></span>'; },
  ]);
  for (const frame of frames.slice(0, 3)) {
    const reference = frame.markdownSegments.find(segment => segment.mutableReference)!;
    expect(reference).toBeDefined();
    expect(reference.linkTargets ?? []).toEqual([]);
  }
  const unresolved = frames[0]!.markdownSegments.find(segment => segment.mutableReference)!;
  expect(unresolved.text).toBe("View");
  expect(unresolved.html).toContain('data-codex-link-occurrence="0"');
  const resolved = frames[3]!.markdownSegments.find(segment => segment.mutableReference)!;
  expect(resolved.linkTargets).toEqual([
    { occurrence: 0, label: "Download report", href: "https://example.com/report", source: "anchor" },
  ]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  const prefix = buffer.observe(frames[0]!.markdownSegments, 0);
  expect(prefix).toBe("Intro.");
  let streamed = prefix;
  for (const [index, frame] of frames.slice(1).entries()) {
    const delta = buffer.observe(frame.markdownSegments, index + 1);
    expect(delta).toBe("");
    streamed += delta;
  }
  const finished = buffer.finish();
  expect(finished).toEqual({
    markdown: "Intro.\n\n[Download report](https://example.com/report)\n\nClosing note.",
    delta: "\n\n[Download report](https://example.com/report)\n\nClosing note.",
  });
  const complete = new ChatGptMarkdownBuffer(undefined, 0, "complete");
  for (const [index, frame] of frames.entries()) expect(complete.observe(frame.markdownSegments, index)).toBe("");
  expect(complete.finish()).toEqual({ markdown: finished.markdown, delta: finished.markdown });
  expect(streamed + finished.delta).toBe(finished.markdown);
  expect(buffer.observe(frames[3]!.markdownSegments, 10)).toBe("");
  expect(buffer.currentSnapshotIsConsistent()).toBeTrue();
  expect(buffer.finish()).toEqual({ markdown: finished.markdown, delta: "" });
});

test("a permanently unresolved preview delivers only its visible label after the stable prefix", async () => {
  const html = `<section id="turn"><div class="markdown"><p>Intro.</p>
    <div id="preview" data-chatgpt-copy-reference="0" data-markdown-copy="contents">View report</div>
    <p>Pending tail.</p><p>Closing.</p></div></section>`;
  const [initial, removed, restored] = await snapshots(html, [
    doc => { doc.getElementById("preview")!.remove(); },
    doc => {
      const preview = doc.createElement("div");
      preview.setAttribute("data-chatgpt-copy-reference", "0");
      preview.setAttribute("data-markdown-copy", "contents");
      preview.textContent = "View report";
      const answer = doc.querySelector(".markdown")!;
      answer.insertBefore(preview, answer.children[1]!);
    },
  ]);
  const boundary = restored!.markdownSegments.find(segment => segment.mutableReference)!;
  expect(boundary.text).toBe("View report");
  expect(boundary.linkTargets ?? []).toEqual([]);
  const stream = new ChatGptMarkdownBuffer(undefined, 750);
  const deltas = [
    stream.observe(initial!.markdownSegments, 0),
    stream.observe(initial!.markdownSegments, 750),
    stream.observe(removed!.markdownSegments, 1500),
    stream.observe(removed!.markdownSegments, 2250),
    stream.observe(restored!.markdownSegments, 3000),
    stream.observe(restored!.markdownSegments, 3750),
  ];
  expect(deltas).toEqual(["", "Intro.", "", "", "", ""]);
  const finished = stream.finish();
  expect(finished.markdown).toBe("Intro.\n\nView report\n\nPending tail.\n\nClosing.");
  expect(deltas.join("") + finished.delta).toBe(finished.markdown);
  const complete = new ChatGptMarkdownBuffer(undefined, 750, "complete");
  expect(complete.observe(restored!.markdownSegments, 3750)).toBe("");
  expect(complete.finish()).toEqual({ markdown: finished.markdown, delta: finished.markdown });
});

test("an unresolved list-item anchor gates its tail until stable hydration and survives remount and replay", async () => {
  const html = `<section id="turn"><div class="markdown">
    <p data-start="0" data-end="6">Intro.</p>
    <ul data-start="8" data-end="48"><li id="reference" data-start="8" data-end="27"><a>Open report</a></li>
    <li data-start="28" data-end="48">Second item</li></ul>
    <p data-start="50" data-end="58">Closing.</p></div></section>`;
  const [initial, hydrated, remounted] = await snapshots(html, [
    doc => { doc.querySelector("#reference a")!.setAttribute("href", "https://example.com/report"); },
    doc => { doc.getElementById("reference")!.outerHTML = doc.getElementById("reference")!.outerHTML; },
  ]);
  const pending = initial!.markdownSegments[1]!;
  const linked = hydrated!.markdownSegments[1]!;
  expect(pending.tag).toBe("ul:item");
  expect(pending.streamable).toBeFalse();
  expect(pending.linkTargets ?? []).toEqual([]);
  expect(linked.linkTargets).toEqual([
    { occurrence: 0, label: "Open report", href: "https://example.com/report", source: "anchor" },
  ]);
  expect(remounted!.markdownSegments[1]!.linkTargets).toEqual(linked.linkTargets);
  const stream = new ChatGptMarkdownBuffer(undefined, 750);
  const deltas = [
    stream.observe(initial!.markdownSegments, 0),
    stream.observe(initial!.markdownSegments, 750),
    stream.observe(hydrated!.markdownSegments, 1000),
    stream.observe(hydrated!.markdownSegments, 1749),
    stream.observe(hydrated!.markdownSegments, 1750),
    stream.observe(remounted!.markdownSegments, 2500),
  ];
  expect(deltas.slice(0, 4)).toEqual(["", "Intro.", "", ""]);
  expect(deltas[4]).toBe("\n\n- [Open report](https://example.com/report)\n- Second item");
  expect(deltas[5]).toBe("");
  expect(stream.currentSnapshotIsConsistent()).toBeTrue();
  const finished = stream.finish();
  expect(finished.markdown).toBe("Intro.\n\n- [Open report](https://example.com/report)\n- Second item\n\nClosing.");
  expect(deltas.join("") + finished.delta).toBe(finished.markdown);
  const complete = new ChatGptMarkdownBuffer(undefined, 750, "complete");
  expect(complete.observe(remounted!.markdownSegments, 2500)).toBe("");
  expect(complete.finish()).toEqual({ markdown: finished.markdown, delta: finished.markdown });
  expect(stream.observe(remounted!.markdownSegments, 3250)).toBe("");
  expect(stream.currentSnapshotIsConsistent()).toBeTrue();
  expect(stream.finish()).toEqual({ markdown: finished.markdown, delta: "" });
});

test("a removed preview cannot release its pending tail even if the prefix was still settling", async () => {
  const html = `<section id="turn"><div class="markdown"><p>Intro.</p>
    <div id="preview" data-chatgpt-copy-reference="0" data-markdown-copy="contents">View</div>
    <p>Pending tail.</p><p>Closing.</p></div></section>`;
  const [first, removed, remounted, edited] = await snapshots(html, [
    doc => { doc.getElementById("preview")!.remove(); },
    doc => { doc.querySelector(".markdown")!.outerHTML = html.match(/<div class="markdown">.*<\/div>/s)![0]; },
    doc => { doc.querySelector("p")!.textContent = "Real edit."; },
  ]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 750);
  expect(buffer.observe(first!.markdownSegments, 0)).toBe("");
  expect(buffer.observe(removed!.markdownSegments, 1000)).toBe("Intro.");
  expect(buffer.observe(removed!.markdownSegments, 2000)).toBe("");
  expect(buffer.observe(remounted!.markdownSegments, 3000)).toBe("");
  buffer.observe(edited!.markdownSegments, 4000);
  expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
});

test("an empty preview that owns its own Markdown root still holds back following text", async () => {
  for (const marker of ['div class="markdown"', 'span']) {
    const html = `<section id="turn"><div class="markdown"><p>Intro.</p></div>
      <${marker} id="preview" data-chatgpt-copy-reference="0" data-markdown-copy="contents"><span class="group/resource-row">preview.pngPNG</span></${marker.split(' ')[0]}>
      <div class="markdown"><p>Tail.</p><p>End.</p></div></section>`;
    // A span belongs inside its containing answer rather than being a separate renderer root.
    const owned = marker === 'span' ? html.replace('</div>\n      <span', '\n      <span').replace('</span>\n      <div class="markdown">', '</span>') : html;
    const [before, after] = await snapshots(owned, [doc => {
      doc.getElementById("preview")!.innerHTML = '<a href="https://example.com/file">File</a>';
    }]);
    const buffer = new ChatGptMarkdownBuffer(undefined, 0);
    expect(buffer.observe(before!.markdownSegments, 0)).toBe("Intro.");
    expect(buffer.observe(after!.markdownSegments, 1)).toBe("");
    expect(buffer.finish().markdown).toBe("Intro.\n\n[File](https://example.com/file)\n\nTail.\n\nEnd.");
  }
});

test("unmatched final blocks report structural evidence without exposing answer contents", () => {
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe([{ key: "original", tag: "p", html: "<p>Private answer</p>", text: "Private answer", streamable: true }]);
  buffer.observe([{ key: "remounted", tag: "div", html: "<div>Private replacement</div>", text: "Private replacement", streamable: false }]);
  try {
    buffer.finish();
    throw new Error("Expected a consistency error");
  } catch (error) {
    expect(error).toBeInstanceOf(ChatGptMarkdownConsistencyError);
    const diagnostic = (error as ChatGptMarkdownConsistencyError).diagnostic;
    expect(diagnostic).toMatchObject({ reason: "unanchored_block", observedTag: "div", committedTag: "p", observedKeyMode: "dom-node", committedKeyMode: "dom-node", observedIndex: 0, committedIndex: 0 });
    expect(JSON.stringify(diagnostic)).not.toContain("Private");
  }
});

test("recreated horizontal rules preserve their Markdown and position among delivered paragraphs", async () => {
  const html = `<section id="turn"><div class="markdown"><p>First.</p><hr><p>Middle.</p><hr><p>Last.</p><p>Pending.</p></div></section>`;
  const frames = await snapshots(html, [doc => {
    for (const hr of Array.from(doc.querySelectorAll("hr"))) hr.replaceWith(doc.createElement("hr"));
  }, doc => {
    doc.querySelector(".markdown")!.firstElementChild!.remove();
    doc.querySelector("p")!.textContent = "Changed delivered text.";
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  const streamed = buffer.observe(frames[0]!.markdownSegments, 0);
  expect(streamed).toContain("First.");
  expect(streamed.match(/\* \* \*/g)).toHaveLength(2);
  expect(buffer.observe(frames[1]!.markdownSegments, 1)).toBe("");
  expect(buffer.finish().markdown).toBe(chatGptHtmlToMarkdown(html));
  buffer.observe(frames[2]!.markdownSegments, 2);
  expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
});

test("repeated rules need ordered anchors and an inserted rule cannot masquerade as delivered content", () => {
  const p = (key: string, text: string): ChatGptMarkdownSegment => ({ key, tag: "p", html: `<p>${text}</p>`, text, streamable: true });
  const hr = (key: string): ChatGptMarkdownSegment => ({ key, tag: "hr", html: "<hr>", text: "", streamable: true });
  const original = [p("a", "First"), hr("r1"), p("b", "Middle"), hr("r2"), p("c", "Last")];
  for (const observed of [
    [hr("new"), p("c", "Last")], // Either rule could be the remounted one.
    [p("b", "Middle"), hr("new"), p("a", "First")], // Real reordering stays invalid.
  ]) {
    const buffer = new ChatGptMarkdownBuffer(undefined, 0);
    buffer.observe(original, 0);
    buffer.observe(observed, 1);
    expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
  }
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  buffer.observe([p("a", "First"), p("c", "Last")], 0);
  buffer.observe([p("a", "First"), hr("inserted"), p("c", "Last")], 1);
  expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
});

test("late source ranges preserve the same answer blocks across subsequent remounts", async () => {
  const html = `<section id="turn" data-turn-key="response">
    <div data-content-search-unit-key="response:assistant"><h4 data-conversation-role="assistant">Assistant</h4>
      <div data-markdown-text-style="assistant-message">
        <p id="first">First paragraph.</p><p id="tail">Tail.</p>
      </div>
    </div></section>`;
  const frames = await snapshots(html, [doc => {
    for (const [id, start, end] of [["first", "0", "16"], ["tail", "18", "23"]]) {
      doc.getElementById(id!)!.setAttribute("data-start", start!);
      doc.getElementById(id!)!.setAttribute("data-end", end!);
    }
  }, doc => {
    const answer = doc.querySelector('[data-markdown-text-style="assistant-message"]')!;
    answer.innerHTML = answer.innerHTML;
  }, doc => {
    doc.getElementById("first")!.remove();
    doc.getElementById("tail")!.textContent = "Tail extended.";
    doc.getElementById("tail")!.setAttribute("data-end", "32");
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(buffer.observe(frames[0]!.markdownSegments, 0)).toBe("First paragraph.");
  for (const [index, frame] of frames.slice(1).entries()) {
    expect(buffer.observe(frame.markdownSegments, index + 1)).toBe("");
    expect(buffer.currentSnapshotIsConsistent()).toBeTrue();
  }
  expect(buffer.finish()).toEqual({ markdown: "First paragraph.\n\nTail extended.", delta: "\n\nTail extended." });
});

test("late source ranges cannot disguise edits, reordered blocks or unknown node replacements", async () => {
  for (const change of ["text", "link", "order", "remount", "overlap"] as const) {
    const html = `<section id="turn"><div class="markdown">
      <p id="first"><a href="https://example.com/original">First</a></p>
      <p id="second">Second.</p><p id="tail">Tail.</p>
    </div></section>`;
    const [before, after] = await snapshots(html, [doc => {
      if (change === "remount") {
        const answer = doc.querySelector(".markdown")!;
        answer.innerHTML = answer.innerHTML;
      }
      if (change === "text") doc.getElementById("first")!.textContent = "Changed.";
      if (change === "link") doc.querySelector("a")!.setAttribute("href", "https://example.com/changed");
      if (change === "order") doc.querySelector(".markdown")!.insertBefore(doc.getElementById("second")!, doc.getElementById("first")!);
      Array.from(doc.querySelectorAll("p")).forEach((node, index) => {
        node.setAttribute("data-start", String(index * 20));
        node.setAttribute("data-end", String(index * 20 + 10));
      });
      if (change === "overlap") doc.getElementById("tail")!.setAttribute("data-start", "25");
    }]);
    const buffer = new ChatGptMarkdownBuffer(undefined, 0);
    expect(buffer.observe(before!.markdownSegments, 0)).toBe("[First](https://example.com/original)\n\nSecond.");
    expect(buffer.observe(after!.markdownSegments, 1)).toBe("");
    expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
  }
});

test("a known answer node cannot move its source range and be emitted again", async () => {
  const [before, shifted] = await snapshots(`<section id="turn"><div class="markdown">
    <p id="first" data-start="0" data-end="16">First paragraph.</p><p>Tail.</p>
  </div></section>`, [doc => {
    doc.getElementById("first")!.setAttribute("data-start", "50");
    doc.getElementById("first")!.setAttribute("data-end", "66");
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(buffer.observe(before!.markdownSegments, 0)).toBe("First paragraph.");
  expect(buffer.observe(shifted!.markdownSegments, 1)).toBe("");
  expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
});

test("remounted Mermaid preview shells do not break alignment while separate Mermaid code stays intact (#974)", async () => {
  const mermaidPreview = `<div class="group/app-widget relative" data-chatgpt-mermaid-preview="" data-search-result-target="">
    <div data-block-actions="true" data-markdown-copy="exclude">
      <button type="button" aria-label="Diagram options"></button>
      <button type="button" aria-label="Expand diagram"></button>
    </div>
    <div data-code-block-preview-pane="mermaid"><div><svg><text>Node A</text></svg></div></div>
  </div>`;
  const html = `<section id="turn"><div class="markdown">
    <p>It keeps each worker within its context window.</p>
    <h2>1. Architecture</h2>
    ${mermaidPreview}
    <pre><code class="language-mermaid">graph TD;\nA--&gt;B;</code></pre>
    <h2>2. Recursive task decomposition</h2>
    <p>Committed explanation.</p>
    <p>Final paragraph.</p>
  </div></section>`;
  const [initial, remounted] = await snapshots(html, [doc => {
    const existing = doc.querySelector("[data-chatgpt-mermaid-preview]")!;
    const replacement = existing.cloneNode(true);
    const duplicate = existing.cloneNode(true);
    existing.replaceWith(replacement, duplicate);
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  const streamed = buffer.observe(initial!.markdownSegments, 0);
  expect(streamed).toContain(String.raw`## 1\. Architecture`);
  expect(streamed).not.toContain("```mermaid");
  expect(streamed).not.toContain("Committed explanation.");
  expect(buffer.observe(remounted!.markdownSegments, 1)).toBe("");
  expect(() => buffer.finish()).toThrow(/Mermaid/i);
  const copied =
    "It keeps each worker within its context window.\n\n"
    + String.raw`## 1\. Architecture` + "\n\n"
    + "```mermaid\ngraph TD;\nA-->B;\n```\n\n"
    + String.raw`## 2\. Recursive task decomposition` + "\n\n"
    + "Committed explanation.\n\n"
    + "Final paragraph.";
  const recovered = recoverChatGptMermaidFromCopy(remounted!.markdownSegments, copied);
  expect(recovered).toBeDefined();
  buffer.observe(recovered!, 2, true);
  expect(buffer.finish().markdown).toBe(copied);

  const codeView = await snapshot(`<section id="turn"><div class="markdown">
    <div data-chatgpt-mermaid-preview="">
      <div data-block-actions="true" data-markdown-copy="exclude">Diagram options</div>
      <div data-markdown-copy="code-block"><code class="language-mermaid">flowchart LR\nX--&gt;Y</code></div>
    </div>
  </div></section>`);
  expect(chatGptHtmlToMarkdown(codeView.fullHtml)).toBe("```mermaid\nflowchart LR\nX-->Y\n```");
});

test("repeated text cannot rebind a known node to another committed source range", async () => {
  const [before, shifted] = await snapshots(`<section id="turn"><div class="markdown">
    <p id="first" data-start="0" data-end="8">Repeated.</p>
    <p id="second" data-start="10" data-end="18">Repeated.</p><p>Tail.</p>
  </div></section>`, [doc => {
    doc.getElementById("first")!.remove();
    doc.getElementById("second")!.setAttribute("data-start", "0");
    doc.getElementById("second")!.setAttribute("data-end", "8");
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(buffer.observe(before!.markdownSegments, 0)).toBe("Repeated.\n\nRepeated.");
  expect(buffer.observe(shifted!.markdownSegments, 1)).toBe("");
  expect(() => buffer.finish()).toThrow(ChatGptMarkdownConsistencyError);
});

test("standalone Markdown image placeholders hold the stream and restore original copy destinations after remount", async () => {
  const labels = ["Square", "Circle", "Triangle", "Hexagon", "Octagon"];
  const placeholder = (label: string) => `<p data-wide-markdown-block="true" data-wide-markdown-block-kind="image"><button disabled aria-label="${label}"><svg><use href="/icon.svg#image"></use></svg></button></p>`;
  const body = labels.map((label, index) => `<h2>${index + 1}. ${label}</h2>${placeholder(label)}<p><a href="/tmp/${label}.svg">SVG file</a></p>`).join("");
  const [before, after] = await snapshots(`<section id="turn"><div class="markdown" id="answer">${body}<hr><p>End.</p></div></section>`, [doc => {
    const root = doc.getElementById("answer")!;
    root.innerHTML = root.innerHTML;
  }]);
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  expect(before!.markdownSegments.filter(segment => segment.imageLabels?.length)).toHaveLength(5);
  const first = buffer.observe(before!.markdownSegments, 0);
  expect(first).toBe("## 1\\. Square");
  const second = buffer.observe(after!.markdownSegments, 1);
  expect(second).toBe("");
  expect(buffer.needsImageRecovery).toBeTrue();
  expect(() => buffer.finish()).toThrow(/image/i);
  const copied = labels.map((label, index) => `## ${index + 1}. ${label}\n\n![${label}](/tmp/${label}.svg)\n\n[SVG file](/tmp/${label}.svg)`).join("\n\n") + "\n\n---\n\nEnd.";
  expect(buffer.recoverMarkdownFromCopy(copied.replace("![Square](/tmp/Square.svg)", "![Wrong](/tmp/Square.svg)"))).toBeUndefined();
  expect(buffer.recoverMarkdownFromCopy(copied.replace("![Square](/tmp/Square.svg)", "![Square](javascript:alert(1))"))).toBeUndefined();
  expect(buffer.recoverMarkdownFromCopy(copied.replace("[SVG file](/tmp/Square.svg)", "[SVG file](/tmp/other.svg)"))).toBeUndefined();
  const recoveredDelta = buffer.recoverMarkdownFromCopy(copied);
  expect(recoveredDelta).toBeDefined();
  const final = buffer.finish();
  expect(final.markdown.match(/^!\[.*\]\/?.*$/gm)).toHaveLength(5);
  for (const label of labels) expect(final.markdown).toContain(`![${label}](/tmp/${label}.svg)`);
  expect(final.markdown).not.toContain("icon.svg");
  expect(first + second + recoveredDelta + final.delta).toBe(final.markdown);
  expect(final.markdown.endsWith("End.")).toBeTrue();
});
