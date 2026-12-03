import Anthropic from "@anthropic-ai/sdk";
import type { ContentBlock, Message, MessageParam, Tool } from "@anthropic-ai/sdk/resources/messages";
import type { Connection } from "./auth.js";

export type Preference = "quality" | "balanced" | "fast";
export interface RoutedMessage {
  message: Message;
  model: string;
}

export interface Inference {
  messages: MessageParam[];
  tools: Tool[];
  system: string;
  thread: string;
  preference: Preference;
  worker: boolean;
  forcedModel?: string;
  signal: AbortSignal;
  onModel: (model: string) => void;
  onText: (text: string) => void;
}

const ROUTING = {
  // Match the role presets in Weave's public client for quality and fast workers.
  quality: ["0.8", "0.05", "0.5", "3000"],
  balanced: ["0.55", "0.2", "1", "2200"],
  fast: ["0.25", "0.45", "2", "1500"],
} as const;

// Weave's existing Messages client uses this wire baseline with normal auto routing.
const WIRE_MODEL = "claude-sonnet-4-6";

export interface CatalogModel { id: string; provider: string }
class ModelSelectionError extends Error {}

function inferenceError(error: unknown, signal: AbortSignal, forcedModel?: string): Error {
  if (signal.aborted) return new Error("Turn cancelled.");
  if (error instanceof ModelSelectionError) return error;
  if (error instanceof Anthropic.APIError && error.status) {
    if (error.status === 401 || error.status === 403) return new Error("Weave Router denied this request. Run weave-cli status or weave-cli login.");
    if (error.status === 429) return new Error("Weave Router is rate limited. Wait briefly and retry the turn.");
    if (error.status >= 500) return new Error(`Weave Router is temporarily unavailable (HTTP ${error.status}).`);
    if (error.status === 400 && forcedModel) {
      return new Error(`Router rejected this request for ${forcedModel}. Use /model to change the selection.`);
    }
    return new Error(`Weave Router could not serve this request (HTTP ${error.status}).`);
  }
  return new Error("The model stream ended before a complete response. Try the turn again.");
}

export class Router {
  private readonly client: Anthropic;
  private readonly key: string;
  private readonly baseUrl: string;

  constructor(connection: Connection) {
    this.key = connection.key;
    this.baseUrl = connection.baseUrl;
    this.client = new Anthropic({
      baseURL: connection.baseUrl,
      apiKey: null,
      authToken: connection.key,
      maxRetries: 0,
      logLevel: "off",
      timeout: 120_000,
      fetchOptions: { redirect: "error" },
    });
  }

  async models(signal: AbortSignal): Promise<CatalogModel[]> {
    const response = await fetch(this.baseUrl + "/v1/router/models", {
      headers: { Authorization: `Bearer ${this.key}`, "X-Weave-Router-Key": this.key },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) throw new Error(`Model catalog unavailable (HTTP ${response.status}).`);
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || !("models" in data) || !Array.isArray(data.models)) {
      throw new Error("The Router returned an invalid model catalog.");
    }
    const models = new Map<string, CatalogModel>();
    for (const item of data.models.slice(0, 2000)) {
      if (!item || typeof item.model !== "string" || !/^[\w][\w./:+@-]{0,159}$/.test(item.model)) continue;
      models.set(item.model, {
        id: item.model, provider: typeof item.provider === "string" ? item.provider.slice(0, 80) : "",
      });
    }
    return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async complete(input: Inference): Promise<RoutedMessage> {
    const [alpha, speed, outputRatio, tokens] = ROUTING[input.preference];
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(180_000)]);
    try {
      const stream = this.client.messages.stream({
        model: WIRE_MODEL,
        max_tokens: input.worker ? 4096 : 8192,
        system: input.system,
        metadata: { user_id: `weave-cli:${input.thread}` },
        messages: input.messages,
        tools: input.tools,
      }, {
        signal,
        headers: {
          "X-Weave-Router-Key": this.key,
          "X-App": input.worker ? "weave-cli-worker" : "weave-cli",
          "Session-Id": input.thread,
          "X-Weave-Routing-Marker": "off",
          "X-Weave-Routing-Alpha": alpha,
          "X-Weave-Routing-Speed-Weight": speed,
          "X-Weave-Routing-Output-Cost-Ratio": outputRatio,
          "X-Weave-Routing-Expected-Output-Tokens": tokens,
          ...(input.forcedModel ? { "X-Weave-Force-Model": input.forcedModel } : {}),
        },
      });
      const { response } = await stream.withResponse();
      const model = response.headers.get("x-router-model");
      if (input.forcedModel && model && model !== input.forcedModel) {
        stream.abort();
        throw new ModelSelectionError(`Router served ${model} instead of the selected model ${input.forcedModel}.`);
      }
      if (model) input.onModel(model);
      let stopped = false;
      for await (const event of stream) {
        if (event.type === "message_stop") stopped = true;
        if (!model && event.type === "message_start" && event.message.model) input.onModel(event.message.model);
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          input.onText(event.delta.text);
        }
      }
      if (!stopped) throw new Error("Missing message_stop.");
      const message = await stream.finalMessage();
      if (!message.stop_reason) throw new Error("Missing stop reason.");
      const servedModel = model ?? message.model;
      if (input.forcedModel && servedModel !== input.forcedModel) {
        throw new ModelSelectionError(`Router served ${servedModel} instead of the selected model ${input.forcedModel}.`);
      }
      return { message, model: servedModel };
    } catch (error) {
      throw inferenceError(error, signal, input.forcedModel);
    }
  }
}

export function textContent(blocks: ContentBlock[]): string {
  return blocks.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}
