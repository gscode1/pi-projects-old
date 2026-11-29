// A local mock HTTP model provider for tests that run without pp-faux (the S1 fallback, plan §2.1): an
// OpenAI-compatible `/chat/completions` endpoint that streams a scripted reply, reached through a `models.json`
// provider entry. It listens on 127.0.0.1 with an ephemeral port.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

export type MockReply = { text: string } | { tool: { id: string; name: string; args: Record<string, unknown> } };

interface ChatMessage {
  role?: string;
}

export interface MockProvider {
  /** `http://127.0.0.1:<port>/v1` */
  baseUrl: string;
  /** Every request body, in order. */
  requests: { messages: ChatMessage[] }[];
  /** The `models.json` content for provider `mock`, model `mock-1`. */
  modelsJson: string;
}

const MODEL = "mock-1";

function chunk(delta: Record<string, unknown>, finish: string | null): string {
  const c = { id: "cmpl-1", object: "chat.completion.chunk", created: 0, model: MODEL };
  return `data: ${JSON.stringify({ ...c, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

/** Starts the mock; `reply` picks the answer from the request's messages. Closed when the test ends. */
export async function startMockProvider(reply: (messages: ChatMessage[]) => MockReply): Promise<MockProvider> {
  const requests: { messages: ChatMessage[] }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (body += d));
    req.on("end", () => {
      if (req.method !== "POST" || !(req.url ?? "").endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const parsed = JSON.parse(body) as { messages?: ChatMessage[] };
      const messages = parsed.messages ?? [];
      requests.push({ messages });
      const r = reply(messages);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if ("text" in r) {
        res.write(chunk({ role: "assistant", content: r.text }, null));
        res.write(chunk({}, "stop"));
      } else {
        const call = {
          index: 0,
          id: r.tool.id,
          type: "function",
          function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) },
        };
        res.write(chunk({ role: "assistant", tool_calls: [call] }, null));
        res.write(chunk({}, "tool_calls"));
      }
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      res.write(`data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [], usage })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const modelsJson = JSON.stringify({
    providers: {
      mock: { baseUrl, api: "openai-completions", apiKey: "mock-key", models: [{ id: MODEL }] },
    },
  });
  return { baseUrl, requests, modelsJson };
}
