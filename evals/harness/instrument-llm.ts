// LlmClient decorator that emits OpenInference LLM spans without touching packages/core.
// Covers completeStream (Agent turns), complete / chat (tools that call the model internally,
// e.g. Role Intelligence, tailored resume, inbox classification) and chatStream.

import {
  MimeType,
  OpenInferenceSpanKind,
  SemanticConventions,
  SpanStatusCode,
  context,
  getLLMAttributes,
  trace,
  type Message as OpenInferenceMessage,
  type Tracer,
  type Tool as OpenInferenceTool,
} from "@arizeai/phoenix-otel";
import type {
  ChatMessage,
  ChatRequest,
  ChatResult,
  LlmChatOptions,
  LlmClient,
  LlmMessage,
  LlmStreamEvent,
  LlmUsage,
  ParsedToolCall,
} from "@offeru/core";

const MAX_ATTR_TEXT = 24_000;
const TRACER_NAME = "offeru-evals";

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Real wall-clock Date for OTel span timestamps, independent of the sandbox frozen Date. */
function realNowDate(): Date {
  const base = typeof performance !== "undefined" ? performance.timeOrigin + performance.now() : Date.now();
  return new Date(base);
}

function clip(text: string, limit = MAX_ATTR_TEXT): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…[truncated ${text.length - limit} chars]` : text;
}

function contentText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return clip(content);
  if (!Array.isArray(content)) return "";
  return clip(content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n"));
}

function toOpenInferenceMessages(messages: readonly ChatMessage[]): OpenInferenceMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: contentText(message.content),
    ...(message.tool_call_id ? { toolCallId: message.tool_call_id } : {}),
    ...(message.tool_calls?.length
      ? {
          toolCalls: message.tool_calls.map((call) => ({
            id: call.id,
            function: {
              name: call.function.name,
              arguments: call.function.arguments,
            },
          })),
        }
      : {}),
  }));
}

function outputMessageOf(result: ChatResult): OpenInferenceMessage {
  return {
    role: "assistant",
    content: clip(result.content || ""),
    ...(result.toolCalls.length
      ? {
          toolCalls: result.toolCalls.map((call) => ({
            id: call.id,
            function: { name: call.name, arguments: call.arguments },
          })),
        }
      : {}),
  };
}

function toolsOf(request: ChatRequest): OpenInferenceTool[] | undefined {
  if (!request.tools?.length) return undefined;
  return request.tools.map((tool) => ({
    jsonSchema: JSON.stringify({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }),
  }));
}

function tokenCountOf(usage: LlmUsage | undefined) {
  if (!usage) return undefined;
  const read = usage.cached_input_tokens;
  const write = usage.cache_creation_input_tokens ?? usage.cache_creation_tokens;
  return {
    prompt: usage.input_tokens,
    completion: usage.output_tokens,
    total: usage.total_tokens || usage.input_tokens + usage.output_tokens,
    ...(read !== undefined || write !== undefined
      ? {
          promptDetails: {
            ...(read !== undefined ? { cacheRead: read } : {}),
            ...(write !== undefined ? { cacheWrite: write } : {}),
          },
        }
      : {}),
  };
}

function invocationParametersOf(request: ChatRequest): Record<string, unknown> {
  return {
    ...(request.model ? { model: request.model } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
    ...(request.json !== undefined ? { response_format: request.json ? "json_object" : "text" } : {}),
    ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
  };
}

function callAttributes(options: {
  provider: string;
  model: string;
  request: ChatRequest;
  result?: ChatResult;
  ttftMs?: number;
  totalMs?: number;
  streaming: boolean;
}): Record<string, string | number | boolean | string[]> {
  const { provider, model, request, result, ttftMs, totalMs, streaming } = options;
  const usage = result?.usage;
  const tokenCount = tokenCountOf(usage);
  const llmAttrs = getLLMAttributes({
    provider: provider || "unknown",
    modelName: model || "unknown",
    invocationParameters: invocationParametersOf(request),
    inputMessages: toOpenInferenceMessages(request.messages),
    ...(result ? { outputMessages: [outputMessageOf(result)] } : {}),
    ...(tokenCount ? { tokenCount } : {}),
    ...(toolsOf(request) ? { tools: toolsOf(request) } : {}),
  });
  const attrs: Record<string, string | number | boolean | string[]> = {
    [SemanticConventions.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.LLM,
    ...llmAttrs,
    [SemanticConventions.INPUT_MIME_TYPE]: MimeType.JSON,
    "offeru.llm.provider": provider || "unknown",
    "offeru.llm.streaming": streaming,
    "offeru.llm.has_tools": Boolean(request.tools?.length),
    "offeru.llm.cached_tokens": usage?.cached_input_tokens ?? 0,
  };
  if (result) {
    attrs[SemanticConventions.OUTPUT_VALUE] = clip(
      JSON.stringify({ content: result.content || "", tool_calls: result.toolCalls.map((call) => ({ id: call.id, name: call.name, args: call.args })) }),
    );
    attrs[SemanticConventions.OUTPUT_MIME_TYPE] = MimeType.JSON;
    attrs["offeru.llm.finish_reason"] = result.finishReason;
    if (result.error) attrs["offeru.llm.error"] = clip(result.error, 1000);
    if (usage?.estimated !== undefined) attrs["offeru.llm.tokens_estimated"] = usage.estimated;
  }
  if (ttftMs !== undefined) attrs["offeru.llm.ttft_ms"] = Math.round(ttftMs * 100) / 100;
  if (totalMs !== undefined) attrs["offeru.llm.total_ms"] = Math.round(totalMs * 100) / 100;
  return attrs;
}

export interface LlmTelemetry {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  ttftMs: number[];
  totalMs: number;
}

export function createLlmTelemetry(): LlmTelemetry {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, ttftMs: [], totalMs: 0 };
}

function recordTelemetry(telemetry: LlmTelemetry | undefined, usage: LlmUsage | undefined, ttftMs: number | undefined, totalMs: number): void {
  if (!telemetry) return;
  telemetry.calls += 1;
  const input = usage?.input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  telemetry.inputTokens += input;
  telemetry.outputTokens += output;
  telemetry.cachedTokens += usage?.cached_input_tokens ?? 0;
  telemetry.totalTokens += usage?.total_tokens || input + output;
  telemetry.totalMs += totalMs;
  if (ttftMs !== undefined) telemetry.ttftMs.push(ttftMs);
}

function isForbidden(cause: unknown): boolean {
  return Boolean(cause && typeof cause === "object" && (cause as { code?: unknown }).code === "forbidden");
}

function errorStatusOf(result: ChatResult | undefined, thrown: unknown): string | null {
  if (thrown) return thrown instanceof Error ? thrown.message : String(thrown);
  if (!result) return null;
  if (result.error) return result.error;
  if (result.finishReason === "error" || result.finishReason === "aborted") return String(result.finishReason);
  return null;
}

/**
 * Wrap a ToolLlmClient (real createLlmClient or deterministic fake) with OpenInference LLM spans.
 * Spans attach to the currently active OTel context, so inside runExperiment they nest under the
 * AGENT span and share the experiment run's trace id.
 */
export function wrapLlmWithOtel(
  client: LlmClient,
  telemetry?: LlmTelemetry,
  tracer: Tracer = trace.getTracer(TRACER_NAME),
  defaultTemperature?: number,
): LlmClient {
  const provider = client.provider || "unknown";
  const defaultModel = client.model || "unknown";
  const applyTemperature = (request: ChatRequest): ChatRequest => (
    defaultTemperature === undefined ? request : { ...request, temperature: request.temperature ?? defaultTemperature }
  );

  async function wrappedComplete(rawRequest: ChatRequest): Promise<ChatResult> {
    const request = applyTemperature(rawRequest);
    const started = nowMs();
    const parent = context.active();
    const span = tracer.startSpan(
      `offeru.llm.complete`,
      { startTime: realNowDate(), attributes: callAttributes({ provider, model: request.model || defaultModel, request, streaming: false }) },
      parent,
    );
    let result: ChatResult | undefined;
    let thrown: unknown;
    try {
      if (!client.complete) throw new Error("underlying LlmClient does not implement complete()");
      result = await client.complete(request);
      return result;
    } catch (cause) {
      thrown = cause;
      throw cause;
    } finally {
      const totalMs = nowMs() - started;
      const status = errorStatusOf(result, thrown);
      span.setAttributes(
        callAttributes({
          provider: result?.provider || provider,
          model: result?.model || request.model || defaultModel,
          request,
          result,
          totalMs,
          streaming: false,
        }),
      );
      if (status) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: clip(status, 500) });
        if (thrown) span.recordException(thrown instanceof Error ? thrown : new Error(String(thrown)));
      } else {
        span.setStatus({ code: SpanStatusCode.OK });
      }
      span.end(realNowDate());
      recordTelemetry(telemetry, result?.usage, undefined, totalMs);
    }
  }

  async function* wrappedCompleteStream(rawRequest: ChatRequest): AsyncIterable<LlmStreamEvent> {
    const request = applyTemperature(rawRequest);
    const started = nowMs();
    const parent = context.active();
    const span = tracer.startSpan(
      `offeru.llm.stream`,
      { startTime: realNowDate(), attributes: callAttributes({ provider, model: request.model || defaultModel, request, streaming: true }) },
      parent,
    );
    let result: ChatResult | undefined;
    let thrown: unknown;
    let firstTokenMs: number | undefined;
    try {
      if (!client.completeStream) throw new Error("underlying LlmClient does not implement completeStream()");
      for await (const event of client.completeStream(request)) {
        if (firstTokenMs === undefined && (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "tool_call_delta")) {
          firstTokenMs = nowMs() - started;
        }
        if (event.type === "done") result = event.result;
        yield event;
      }
    } catch (cause) {
      thrown = cause;
      throw cause;
    } finally {
      const totalMs = nowMs() - started;
      const status = errorStatusOf(result, thrown);
      span.setAttributes(
        callAttributes({
          provider: result?.provider || provider,
          model: result?.model || request.model || defaultModel,
          request,
          result,
          ttftMs: firstTokenMs,
          totalMs,
          streaming: true,
        }),
      );
      if (status) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: clip(status, 500) });
        if (thrown) span.recordException(thrown instanceof Error ? thrown : new Error(String(thrown)));
      } else {
        span.setStatus({ code: SpanStatusCode.OK });
      }
      span.end(realNowDate());
      recordTelemetry(telemetry, result?.usage, firstTokenMs, totalMs);
    }
  }

  const wrapped: LlmClient = {
    local: client.local,
    provider: client.provider,
    model: client.model,
    complete: client.complete ? wrappedComplete : undefined,
    completeStream: client.completeStream ? wrappedCompleteStream : undefined,
    async chat(messages: LlmMessage[], options: LlmChatOptions = {}): Promise<string | null> {
      if (!client.complete) return client.chat(messages, options);
      try {
        const request: ChatRequest = {
          messages,
          model: undefined,
          temperature: options.temperature ?? defaultTemperature,
          maxTokens: options.maxTokens,
          json: options.json,
          signal: options.signal,
        };
        const result = await wrappedComplete(request);
        return result.content || null;
      } catch (cause) {
        if (isForbidden(cause)) throw cause;
        return null;
      }
    },
  };

  if (client.chatStream) {
    wrapped.chatStream = async function* (messages: LlmMessage[], options: LlmChatOptions = {}): AsyncIterable<string> {
      if (!client.chatStream) return;
      const started = nowMs();
      const parent = context.active();
      const chatOptions: LlmChatOptions = defaultTemperature === undefined ? options : { ...options, temperature: options.temperature ?? defaultTemperature };
      const request: ChatRequest = { messages, temperature: chatOptions.temperature, maxTokens: options.maxTokens, json: options.json, signal: options.signal };
      const span = tracer.startSpan(
        `offeru.llm.chat_stream`,
        { startTime: realNowDate(), attributes: callAttributes({ provider, model: request.model || defaultModel, request, streaming: true }) },
        parent,
      );
      let thrown: unknown;
      let firstTokenMs: number | undefined;
      let text = "";
      try {
        for await (const chunk of client.chatStream(messages, chatOptions)) {
          if (firstTokenMs === undefined && chunk) firstTokenMs = nowMs() - started;
          text += chunk;
          yield chunk;
        }
      } catch (cause) {
        thrown = cause;
        throw cause;
      } finally {
        const totalMs = nowMs() - started;
        span.setAttributes({
          ...callAttributes({ provider, model: request.model || defaultModel, request, ttftMs: firstTokenMs, totalMs, streaming: true }),
          [SemanticConventions.OUTPUT_VALUE]: clip(text),
          [SemanticConventions.OUTPUT_MIME_TYPE]: MimeType.TEXT,
        });
        if (thrown) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: clip(thrown instanceof Error ? thrown.message : String(thrown), 500) });
          span.recordException(thrown instanceof Error ? thrown : new Error(String(thrown)));
        } else {
          span.setStatus({ code: SpanStatusCode.OK });
        }
        span.end(realNowDate());
        recordTelemetry(telemetry, undefined, firstTokenMs, totalMs);
      }
    };
  }

  return wrapped;
}

// Re-exported for tests / callers that want to construct spans on the same tracer name.
export const evalTracer = (): Tracer => trace.getTracer(TRACER_NAME);
export type { ParsedToolCall };
