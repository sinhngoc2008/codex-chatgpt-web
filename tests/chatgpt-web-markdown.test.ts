import { expect, test } from "bun:test";
import { ChatGptMarkdownBuffer, chatGptHtmlToMarkdown, type ChatGptLinkTarget } from "../src/adapters/chatgpt-web/markdown";

test("atomic summaries accept a revised draft while ordinary streamed answers still reject changes", () => {
  const first = { key: "a", tag: "p", html: "<p>Earlier summary.</p>", text: "Earlier summary.", streamable: true };
  const second = { key: "b", tag: "p", html: "<p>Final detail.</p>", text: "Final detail.", streamable: true };
  const revised = { ...first, html: "<p>Corrected summary.</p>", text: "Corrected summary." };
  const summary = new ChatGptMarkdownBuffer(undefined, 0, "complete");
  const answer = new ChatGptMarkdownBuffer(undefined, 0);
  for (const draft of [[first, second], [first, second], [second, revised]]) {
    expect(summary.observe(draft)).toBe("");
    answer.observe(draft);
  }
  expect(summary.finish()).toEqual({
    markdown: "Final detail.\n\nCorrected summary.", delta: "Final detail.\n\nCorrected summary.",
  });
  expect(() => answer.finish()).toThrow("completed text block");
});

function katex(source: string, display = false): string {
  const escaped = source.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const math = '<span class="katex"><span class="katex-mathml"><math><semantics>'
    + '<mrow><mi>ACCESSIBLE_COPY</mi><mo>\u2061</mo></mrow>'
    + `<annotation encoding="application/x-tex">${escaped}</annotation>`
    + '</semantics></math></span><span class="katex-html" aria-hidden="true">VISUAL_COPY\u200b</span></span>';
  return display ? `<span class="katex-display">${math}</span>` : math;
}

test("KaTeX inline and display formulas preserve exactly one original LaTeX expression", () => {
  const inline = String.raw`E = mc^2`;
  const display = String.raw`r_{\mathrm{eff}} = \exp\left(-\sum_i q_i \log q_i\right)`;
  expect(chatGptHtmlToMarkdown(`<p>Inline: ${katex(inline)}.</p>${katex(display, true)}`)).toBe(
    `Inline: \\(${inline}\\).\n\n\\[\n${display}\n\\]`,
  );
});

test("math source survives lists, links, nested braces, Unicode, and wiki-shaped expressions", () => {
  const source = String.raw`\operatorname{rank}\left(\frac{α_{i}}{1+β}\right) < 2 \quad [[x]]`;
  expect(chatGptHtmlToMarkdown(
    `<ul><li>Value ${katex(source)}; <a href="https://example.com">reference</a>.</li></ul>`
      + '<p>Open [[Notes/math|notes]].</p>' + katex(`${source}\n+ γ`, true),
  )).toBe(`- Value \\(${source}\\); [reference](https://example.com).\n\n`
    + `Open [notes](<Notes/math.md>).\n\n\\[\n${source}\n+ γ\n\\]`);
  const code = String.raw`\frac{a_b}{c} [[literal]]`;
  expect(chatGptHtmlToMarkdown(`<p><code>${code}</code></p><pre><code>${code}</code></pre>`))
    .toBe(`\`${code}\`\n\n\`\`\`\n${code}\n\`\`\``);
});

test("LaTeX comment newlines survive generic HTML whitespace normalization", () => {
  const source = "a % comment\n+ b";
  expect(chatGptHtmlToMarkdown(katex(source, true))).toBe(`\\[\n${source}\n\\]`);
});

test("unknown or ambiguous KaTeX source fails instead of inventing a formula", () => {
  const formula = katex("x");
  expect(() => chatGptHtmlToMarkdown(formula.replace(/<annotation[^>]*>.*?<\/annotation>/, "")))
    .toThrow("one unambiguous LaTeX source");
  expect(() => chatGptHtmlToMarkdown(formula.replace("</semantics>",
    '<annotation encoding="application/x-tex">y</annotation></semantics>')))
    .toThrow("one unambiguous LaTeX source");
});

test("streaming formulas once still rejects a rewrite of committed math", () => {
  const buffer = new ChatGptMarkdownBuffer(undefined, 0);
  const segment = (source: string) => ({
    key: "formula", tag: "p", text: `ACCESSIBLE_COPY${source}VISUAL_COPY`,
    html: `<p>${katex(source)}</p>`, streamable: true,
  });
  expect(buffer.observe([segment("x_1")], 0)).toBe(String.raw`\(x_1\)`);
  expect(buffer.observe([segment("x_1")], 1)).toBe("");
  buffer.observe([segment("x_2")], 2);
  expect(() => buffer.finish()).toThrow("changed a completed text block");
});

test("turns observed inline file path formats into Markdown links", () => {
  const cases = [
    {
      path: "output/path-format-probe/alpha-notes.md",
      target: "output/path-format-probe/alpha-notes.md",
    },
    {
      path: "output/path-format-probe/beta-report.json",
      target: "output/path-format-probe/beta-report.json",
    },
    {
      path: "/Users/example/codex-chatgpt-web/src/path-format-probe/gamma-helper.ts",
      target: "/Users/example/codex-chatgpt-web/src/path-format-probe/gamma-helper.ts",
    },
    {
      path: "/Users/example/codex-chatgpt-web/output/path-format-probe/epsilon-report.pdf",
      target: "/Users/example/codex-chatgpt-web/output/path-format-probe/epsilon-report.pdf",
    },
    {
      path: String.raw`C:\Users\Dev\Documents\Codex\path-format-probe\zeta-result.pdf`,
      target: "C:/Users/Dev/Documents/Codex/path-format-probe/zeta-result.pdf",
    },
    {
      path: String.raw`C:\Codex_Project_Unity\_Editor\file.cs`,
      target: "C:/Codex_Project_Unity/_Editor/file.cs",
    },
    {
      path: String.raw`C:\Codex_Project_Unity\_file.cs`,
      target: "C:/Codex_Project_Unity/_file.cs",
    },
    {
      path: String.raw`\\server\share_name\_Editor\file.cs`,
      target: "//server/share_name/_Editor/file.cs",
    },
    {
      path: "src/_private_/file_name.ts",
      target: "src/_private_/file_name.ts",
    },
    {
      path: "src/adapters/chatgpt-web/markdown.ts:47:3",
      target: "src/adapters/chatgpt-web/markdown.ts:47:3",
    },
  ];

  for (const { path, target } of cases) {
    const markdown = chatGptHtmlToMarkdown(`<p>Created <code>${path}</code>.</p>`);
    expect(markdown).toContain(`](<${target}>)`);
    expect(Bun.markdown.html(markdown))
      .toBe(`<p>Created <a href="${target}">${path}</a>.</p>\n`);
  }
});

test("preserves inline code that is not an unambiguous file path", () => {
  const html = [
    "<p>",
    "Run <code>bun test tests/example.test.ts</code>, inspect <code>FileChangeItem</code>, ",
    "and retain <code>turn/diff/updated</code>, <code>https://example.com/report.pdf</code>, ",
    "and <code>src/path without-extension</code>, <code>src/.</code>, and <code>src/..</code>.",
    "</p>",
    "<pre><code>src/example.ts</code></pre>",
  ].join("");

  expect(chatGptHtmlToMarkdown(html)).toBe([
    "Run `bun test tests/example.test.ts`, inspect `FileChangeItem`, and retain `turn/diff/updated`, `https://example.com/report.pdf`, and `src/path without-extension`, `src/.`, and `src/..`.",
    "",
    "```",
    "src/example.ts",
    "```",
  ].join("\n"));
});

test("does not nest a generated file link inside an existing link", () => {
  expect(chatGptHtmlToMarkdown(
    '<p>Open <a href="https://example.com/source"><code>src/example.ts</code></a>.</p>',
  )).toBe("Open [`src/example.ts`](https://example.com/source).");
});

test("preserves ChatGPT's marked inline-code spans using ordinary code semantics", () => {
  const span = (text: string) => `<span data-markdown-copy="inline-code">${text}</span>`;
  expect(chatGptHtmlToMarkdown(`<p>Use ${span("&lt;img&gt;")}, ${span("&lt;svg&gt;")}, ${span("src")}, ${span("a`b")}, ${span("[[literal]]")}.</p>`))
    .toBe("Use `<img>`, `<svg>`, `src`, ``a`b``, `[[literal]]`.");
  expect(chatGptHtmlToMarkdown(`<p>${span("src/example.ts")} <a href="https://example.com">${span("src/example.ts")}</a></p>`))
    .toBe("[src/example.ts](<src/example.ts>) [`src/example.ts`](https://example.com)");
  expect(chatGptHtmlToMarkdown('<p><span>src</span></p><pre><code>src/example.ts</code></pre>'))
    .toBe("src\n\n```\nsrc/example.ts\n```");
});

function reference(occurrence: number, label: string, href: string): ChatGptLinkTarget {
  return { occurrence, label, href, source: "verified-reference" };
}

test("restores exact reference occurrences without linking identical plain prose", () => {
  const html = '<p>report.pdf <span data-codex-link-occurrence="0">report.pdf</span> '
    + '<span data-codex-link-occurrence="1">report.pdf</span></p>';
  const targets = [reference(0, "report.pdf", "C:/work/a/report.pdf:12"),
    reference(1, "report.pdf", "C:/work/b/report.pdf:9")];
  const markdown = chatGptHtmlToMarkdown(html, targets);
  expect(markdown).toBe("report.pdf [report.pdf](C:/work/a/report.pdf:12) [report.pdf](C:/work/b/report.pdf:9)");
  expect(Bun.markdown.html(markdown)).toBe('<p>report.pdf <a href="C:/work/a/report.pdf:12">report.pdf</a> '
    + '<a href="C:/work/b/report.pdf:9">report.pdf</a></p>\n');
});

test.each([
  ["POSIX absolute path", "/work/src/report.ts:12:3"],
  ["file URI", "file:///C:/work/report.pdf"],
  ["HTTPS query and fragment", "https://example.com/report?q=a%20b#details"],
])("restores a verified %s with its exact destination", (_kind, href) => {
  const markdown = chatGptHtmlToMarkdown('<p><span data-codex-link-occurrence="0">source</span></p>',
    [reference(0, "source", href)]);
  expect(Bun.markdown.html(markdown)).toBe(`<p><a href="${href}">source</a></p>\n`);
  if (href.startsWith("https:")) expect(markdown).toBe(`[source](${href})`);
});

test("escapes labels and preserves a Windows destination with spaces, parentheses, brackets and Unicode", () => {
  const href = "C:/work/한글 (draft) [v2]/report.pdf:19";
  const markdown = chatGptHtmlToMarkdown('<p><span data-codex-link-occurrence="0">report [draft] _v2</span></p>',
    [reference(0, "report [draft] _v2", href)]);
  expect(markdown).toContain(`](<${href}>)`);
  expect(Bun.markdown.html(markdown)).toBe('<p><a href="C:/work/%ED%95%9C%EA%B8%80%20(draft)%20%5Bv2%5D/report.pdf:19">report [draft] _v2</a></p>\n');
});

test("preserves an existing marked anchor with inline code and restores the adjacent reference", () => {
  const href = "https://example.com/report?q=a%20b#details";
  const html = `<p><a data-codex-link-occurrence="0" href="${href}"><code>src/example.ts</code></a> `
    + '<span data-codex-link-occurrence="1">report.pdf</span></p>';
  const markdown = chatGptHtmlToMarkdown(html, [
    { occurrence: 0, label: "src/example.ts", href, source: "anchor" },
    reference(1, "report.pdf", "C:/work/report.pdf:9"),
  ]);
  expect(markdown).toBe("[`src/example.ts`](" + href + ") [report.pdf](C:/work/report.pdf:9)");
  expect(Bun.markdown.html(markdown)).toBe(`<p><a href="${href}"><code>src/example.ts</code></a> `
    + '<a href="C:/work/report.pdf:9">report.pdf</a></p>\n');
});

test("preserves wiki-shaped anchor labels and targets while still linking wiki prose", () => {
  const html = '<p><a href="https://example.com/[[note]]">[[note]]</a> '
    + '<span data-codex-link-occurrence="0">[[other]]</span> [[plain]]</p>';
  const markdown = chatGptHtmlToMarkdown(html, [reference(0, "[[other]]", "https://example.com/[[other]]")]);
  expect(Bun.markdown.html(markdown)).toBe('<p><a href="https://example.com/%5B%5Bnote%5D%5D">[[note]]</a> '
    + '<a href="https://example.com/%5B%5Bother%5D%5D">[[other]]</a> <a href="plain.md">plain</a></p>\n');
});

test("preserves multiline anchor labels and literal trailing title backslashes", () => {
  const html = '<p><a href="https://example.com/a" title="path\\">first<br>[[note]]</a> '
    + '<span data-codex-link-occurrence="0">second<br>[[other]]</span></p>';
  const markdown = chatGptHtmlToMarkdown(html, [reference(0, "second[[other]]", "https://example.com/b")]);
  expect(Bun.markdown.html(markdown)).toBe('<p><a href="https://example.com/a" title="path\\">first<br />\n[[note]]</a> '
    + '<a href="https://example.com/b">second<br />\n[[other]]</a></p>\n');
});

test("unresolved and rejected wiki-shaped references remain literal labels", () => {
  const html = '<p><span data-codex-link-occurrence="0">[[note]]</span> '
    + '<a data-codex-link-occurrence="1">[[other]]</a> [[prose]]</p>';
  for (const targets of [[], [reference(0, "[[note]]", "javascript:alert(1)")]]) {
    expect(Bun.markdown.html(chatGptHtmlToMarkdown(html, targets)))
      .toBe('<p>[[note]] [[other]] <a href="prose.md">prose</a></p>\n');
  }
});

test("preserves original and restored links immediately after literal exclamation marks", () => {
  const anchor = '<a href="https://example.com/a">original</a>';
  const marker = '<span data-codex-link-occurrence="0">restored</span>';
  for (const html of [
    `<p>!${anchor} !${marker}</p>`,
    `<p><span>!</span>${anchor} <span>!</span>${marker}</p>`,
    `<p><span><span>!</span></span><span>${anchor}</span> !<span>${marker}</span></p>`,
  ]) {
    const markdown = chatGptHtmlToMarkdown(html, [reference(0, "restored", "https://example.com/b")]);
    expect(Bun.markdown.html(markdown)).toBe('<p>!<a href="https://example.com/a">original</a> '
      + '!<a href="https://example.com/b">restored</a></p>\n');
  }
});

test("keeps literal code and LaTeX unchanged when they contain anchors", () => {
  const anchor = '<a href="https://example.com/a">[[note]] &amp;copy;</a>';
  expect(chatGptHtmlToMarkdown(`<p><code>${anchor}</code></p><pre><code>${anchor}</code></pre>`))
    .toBe('`[[note]] &copy;`\n\n```\n[[note]] &copy;\n```');
  const math = katex('[[note]] &copy;').replace('[[note]] &amp;copy;</annotation>', `${anchor}</annotation>`);
  expect(chatGptHtmlToMarkdown(math)).toBe('\\([[note]] &copy;\\)');
});

test("unresolved labels preserve line breaks and nested formatting", () => {
  const html = '<p>before <span data-codex-link-occurrence="0">one<br><strong>[[two]]</strong></span> after</p>';
  expect(Bun.markdown.html(chatGptHtmlToMarkdown(html)))
    .toBe('<p>before one<br />\n<strong>[[two]]</strong> after</p>\n');
});

test("preserves links after literal backslashes and entity-shaped labels outside inline code", () => {
  const html = '<p>\\<a href="https://example.com/[[note]]">[[note]]</a> '
    + '<span data-codex-link-occurrence="0">&amp;copy;</span> '
    + '<a href="https://example.com/code"><code>&amp;copy;</code></a> [[plain]]</p>';
  const markdown = chatGptHtmlToMarkdown(html, [reference(0, "&copy;", "https://example.com/a")]);
  expect(Bun.markdown.html(markdown)).toBe('<p>\\<a href="https://example.com/%5B%5Bnote%5D%5D">[[note]]</a> '
    + '<a href="https://example.com/a">&amp;copy;</a> '
    + '<a href="https://example.com/code"><code>&amp;copy;</code></a> <a href="plain.md">plain</a></p>\n');
});

test("preserves literal entity-shaped URL query values in genuine and restored links", () => {
  const href = "https://example.com/a?x=&copy;&y=&#65;";
  const html = '<p><a href="https://example.com/a?x=&amp;copy;&amp;y=&amp;#65;">original</a> '
    + '<span data-codex-link-occurrence="0">restored</span></p>';
  const markdown = chatGptHtmlToMarkdown(html, [reference(0, "restored", href)]);
  expect(Bun.markdown.html(markdown)).toBe('<p><a href="https://example.com/a?x=&amp;copy;&amp;y=&amp;#65;">original</a> '
    + '<a href="https://example.com/a?x=&amp;copy;&amp;y=&amp;#65;">restored</a></p>\n');
});

test("preserves a literal Windows backslash destination with parentheses", () => {
  const href = String.raw`C:\work\(draft)\report.pdf:9`;
  const markdown = chatGptHtmlToMarkdown('<span data-codex-link-occurrence="0">report.pdf</span>',
    [reference(0, "report.pdf", href)]);
  expect(Bun.markdown.html(markdown)).toBe('<p><a href="C:%5Cwork%5C(draft)%5Creport.pdf:9">report.pdf</a></p>\n');
});

test("rejects ambiguous, mismatched and unverified reference associations", () => {
  const marker = '<span data-codex-link-occurrence="0">report.pdf</span>';
  const target = reference(0, "report.pdf", "C:/work/report.pdf:9");
  const cases: { html: string; targets: ChatGptLinkTarget[]; text: string }[] = [
    { html: marker + " " + marker, targets: [target], text: "report.pdf report.pdf" },
    { html: marker, targets: [target, reference(0, "report.pdf", "C:/other/report.pdf")], text: "report.pdf" },
    { html: marker, targets: [target, target], text: "report.pdf" },
    { html: marker, targets: [reference(0, "other.pdf", target.href)], text: "report.pdf" },
    { html: "report.pdf", targets: [target], text: "report.pdf" },
    { html: marker, targets: [], text: "report.pdf" },
    { html: marker, targets: [{ ...target, source: "anchor" }], text: "report.pdf" },
    { html: marker.replace('="0"', '="invalid"'), targets: [target], text: "report.pdf" },
  ];
  for (const { html, targets, text } of cases) {
    expect(chatGptHtmlToMarkdown(`<p>${html}</p>`, targets)).toBe(text);
  }
  expect(chatGptHtmlToMarkdown(`<p>${marker}</p>`)).toBe("report.pdf");
});

test.each(["javascript:alert(1)", "data:text/html,example", "https://", "https://example.com/a\nb", "C:/work/bad<file>.pdf", ""])(
  "does not restore unsafe or malformed destination %j", href => {
    expect(chatGptHtmlToMarkdown('<p><span data-codex-link-occurrence="0">report.pdf</span></p>',
      [reference(0, "report.pdf", href)])).toBe("report.pdf");
  },
);

test.each(["javascript:alert(1)", "&#x6a;avascript:example", "JaVa&#x09;ScRiPt:alert(1)", "data:text/html,example", "vbscript:example"])(
  "keeps the visible label of an active-content anchor %j without emitting its destination", href => {
    const html = `<p>Before <a href="${href}"><strong>[[source]]</strong></a> after.</p>`;
    expect(Bun.markdown.html(chatGptHtmlToMarkdown(html))).toBe('<p>Before <strong>[[source]]</strong> after.</p>\n');
    expect(chatGptHtmlToMarkdown(html)).not.toContain("](");
  },
);

test("preserves ordinary relative and mailto anchors", () => {
  expect(chatGptHtmlToMarkdown('<p><a href="guide.md#setup">guide</a> <a href="mailto:help@example.com">email</a></p>'))
    .toBe('[guide](guide.md#setup) [email](mailto:help@example.com)');
  expect(Bun.markdown.html(chatGptHtmlToMarkdown('<a href="relative path/notes.md">notes</a>')))
    .toBe('<p><a href="relative%20path/notes.md">notes</a></p>\n');
});

test("literal entity-shaped genuine anchor destinations cannot decode into a different scheme", () => {
  const html = '<p><a href="&amp;#x6a;avascript:example">one</a> <a href="&amp;#106;avascript:example">two</a></p>';
  expect(Bun.markdown.html(chatGptHtmlToMarkdown(html))).toBe(
    '<p><a href="&amp;#x6a;avascript:example">one</a> <a href="&amp;#106;avascript:example">two</a></p>\n',
  );
});

test("does not promote markers inside existing anchors, inline code, fenced code or math", () => {
  const marker = '<span data-codex-link-occurrence="0">report.pdf</span>';
  const target = reference(0, "report.pdf", "C:/work/report.pdf:9");
  for (const html of [
    `<p><a href="https://example.com/source">${marker}</a></p>`,
    `<p><code>${marker}</code></p>`,
    `<pre><code>${marker}</code></pre>`,
    `<p>${katex("x_1").replace("VISUAL_COPY", marker)}</p>`,
  ]) {
    expect(chatGptHtmlToMarkdown(html, [target])).toBe(chatGptHtmlToMarkdown(html));
  }
});

test("converts Obsidian aliases and headings but preserves code examples and embeds", () => {
  const html = [
    "<p>Open [[Notes/weekly-review|review]] and [[Projects/sample#Status]].</p>",
    "<p>Keep <code>[[wiki/example]]</code> and ![[image.png]] literal.</p>",
    "<pre><code>\`\`\`not a closing fence\n[[wiki/fenced]]</code></pre>",
  ].join("");

  expect(chatGptHtmlToMarkdown(html)).toBe([
    "Open [review](<Notes/weekly-review.md>) and [Projects/sample#Status](<Projects/sample.md#Status>).",
    "",
    "Keep `[[wiki/example]]` and ![[image.png]] literal.",
    "",
    "````",
    "```not a closing fence",
    "[[wiki/fenced]]",
    "````",
  ].join("\n"));
});

test("preserves standalone Codex plan markers in paragraphs and list continuations", () => {
  expect(chatGptHtmlToMarkdown([
    "<p>&lt;proposed_plan&gt;</p>",
    "<h2>Plan</h2>",
    "<ul><li><p>Keep snake_case.</p><p>&lt;/proposed_plan&gt;</p></li></ul>",
  ].join(""))).toBe([
    "<proposed_plan>", "", "## Plan", "", "- Keep snake\\_case.", "  ", "  </proposed_plan>",
  ].join("\n"));
  expect(chatGptHtmlToMarkdown("<p>&lt;proposed_plan&gt;<br>Step<br>&lt;/proposed_plan&gt;</p>"))
    .toBe("<proposed_plan>  \nStep  \n</proposed_plan>");
});

test("preserving plan markers does not rewrite mentions or literal code", () => {
  expect(chatGptHtmlToMarkdown([
    "<p>Mention &lt;proposed_plan&gt; and &lt;/proposed_plan&gt; inline.</p>",
    "<p><code>&lt;proposed_plan&gt;</code> <code>&lt;/proposed_plan&gt;</code></p>",
    "<pre><code>&lt;proposed\\_plan&gt;\n&lt;/proposed\\_plan&gt;</code></pre>",
  ].join(""))).toBe([
    "Mention <proposed\\_plan> and </proposed\\_plan> inline.", "",
    "`<proposed_plan>` `</proposed_plan>`", "",
    "```", "<proposed\\_plan>", "</proposed\\_plan>", "```",
  ].join("\n"));
});


test("repeated report headings can first appear after an earlier copy was committed", () => {
  for (const { count, repeated, tag, text } of [
    { count: 93, repeated: [15, 20, 25, 29], tag: "p", text: "変更済み:" },
    { count: 199, repeated: [40, 83], tag: "h2", text: "Functions" },
  ]) {
    const buffer = new ChatGptMarkdownBuffer(undefined, 0);
    const report = Array.from({ length: count }, (_, index) => {
      const blockTag = repeated.includes(index) ? tag : "p";
      const value = repeated.includes(index) ? text : `Unique block ${index}`;
      return { key: `${index}:${blockTag}`, tag: blockTag, text: value,
        html: `<${blockTag}>${value}</${blockTag}>`, streamable: true };
    });
    for (let length = 2; length <= report.length; length += 1) {
      buffer.observe(report.slice(0, length).map((block, index) => ({
        ...block, streamable: index < length - 1,
      })), length);
      expect(buffer.currentSnapshotIsConsistent()).toBeTrue();
    }
    const expected = report.map(block => chatGptHtmlToMarkdown(block.html)).join("\n\n");
    expect(buffer.finish().markdown).toBe(expected);
    buffer.observe([report[0]!, report[0]!], count + 1);
    expect(() => buffer.finish()).toThrow("changed a completed text block");
  }
});
