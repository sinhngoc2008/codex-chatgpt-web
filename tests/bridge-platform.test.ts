import { expect, test } from "bun:test";
import { bridgeToResponsesSSE } from "../src/bridge";
import type { AdapterEvent } from "../src/types";

async function* completedEvents(chunks = 1): AsyncGenerator<AdapterEvent> {
  for (let index = 0; index < chunks; index++) {
    yield { type: "text_delta", text: `chunk-${index}:` + "x".repeat(2_048) };
  }
  yield { type: "done", endTurn: true };
}

function responseStream(platform: NodeJS.Platform, events = completedEvents()): ReadableStream<Uint8Array> {
  return bridgeToResponsesSSE(
    events,
    "chatgpt-web/test",
    undefined,
    undefined,
    undefined,
    undefined,
    2_000,
    { streamPlatform: platform },
  );
}

test("Responses SSE completes through the Windows push stream", async () => {
  const body = await new Response(responseStream("win32")).text();

  expect(body).toContain("event: response.completed");
  expect(body).toEndWith("data: [DONE]\n\n");
});

test("Darwin SSE remains decodable through Bun.serve under sustained chunking", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(responseStream("darwin", completedEvents(64)), {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "X-Accel-Buffering": "no",
        },
      });
    },
  });

  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/responses`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(body).toContain("chunk-63:");
    expect(body).toContain("event: response.completed");
    expect(body).toEndWith("data: [DONE]\n\n");
  } finally {
    await server.stop(true);
  }
});

test.each(["win32", "darwin"] as const)("Responses SSE preserves split Markdown link targets on %s", async (platform) => {
  const markdown = "[Workspace notes](<C:/Users/Agent/Project Files/日本語/notes.md:42>)\n"
    + "[Online docs](https://example.com/reference?q=link%20target&lang=ko#section-2)";

  async function* linkEvents(): AsyncGenerator<AdapterEvent> {
    for (const text of [
      "[Workspace notes](<C:/Users/Agent/Project ",
      "Files/日本",
      "語/notes.md:",
      "42>)\n[Online docs](https://example.com/ref",
      "erence?q=link%20",
      "target&lang=ko#sec",
      "tion-2)",
    ]) {
      yield { type: "text_delta", text };
    }
    yield { type: "done", endTurn: true };
  }

  const body = await new Response(responseStream(platform, linkEvents())).text();
  const payloads = body.split("\n")
    .filter(line => line.startsWith("data: "))
    .map(line => line.slice("data: ".length));
  const events = payloads.filter(payload => payload !== "[DONE]").map(payload => JSON.parse(payload));

  expect(events.filter(event => event.type === "response.output_text.delta")
    .map(event => event.delta).join("")).toBe(markdown);
  expect(events.filter(event => event.type === "response.output_text.done")
    .map(event => event.text)).toEqual([markdown]);

  const terminalEvents = events.filter(event => [
    "response.completed", "response.incomplete", "response.failed", "error",
  ].includes(event.type));
  expect(terminalEvents.map(event => event.type)).toEqual(["response.completed"]);
  expect(terminalEvents[0].response.output).toEqual([
    expect.objectContaining({
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: markdown, annotations: [] }],
    }),
  ]);
  expect(payloads.filter(payload => payload === "[DONE]")).toEqual(["[DONE]"]);
  expect(events.at(-1)?.type).toBe("response.completed");
  expect(body).toEndWith("data: [DONE]\n\n");
});
