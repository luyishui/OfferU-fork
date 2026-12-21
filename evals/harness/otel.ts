// Phoenix OpenTelemetry setup. All spans stay on the local machine: PHOENIX_HOST defaults to
// http://localhost:6006 and there is no cloud endpoint configured anywhere in evals/.

import { register } from "@arizeai/phoenix-otel";

type TracerProvider = ReturnType<typeof register>;

let provider: TracerProvider | null = null;

export function phoenixHost(): string {
  return (process.env.PHOENIX_HOST || process.env.PHOENIX_ENDPOINT || "http://localhost:6006").replace(/\/+$/, "");
}

export function phoenixApiKey(): string | undefined {
  const value = process.env.PHOENIX_API_KEY;
  return value && value.trim() ? value.trim() : undefined;
}

export function initTracing(options: { projectName?: string; host?: string; apiKey?: string } = {}): TracerProvider {
  if (provider) return provider;
  provider = register({
    projectName: options.projectName ?? process.env.PHOENIX_PROJECT_NAME ?? "offeru-evals",
    url: options.host ?? phoenixHost(),
    apiKey: options.apiKey ?? phoenixApiKey(),
    // Batch by default: SimpleSpanProcessor exports 1 span/request and OTLP's 30-request concurrency
    // limit silently drops spans in fast (fake) runs. forceFlush/shutdown at CLI exit drains the batch.
    batch: true,
    global: true,
  });
  return provider;
}

/** Flush every buffered span before a short-lived CLI process exits. */
export async function flushTraces(): Promise<void> {
  if (!provider) return;
  await provider.forceFlush();
}

export async function shutdownTracing(): Promise<void> {
  const current = provider;
  provider = null;
  if (!current) return;
  try {
    await current.forceFlush();
  } finally {
    await current.shutdown();
  }
}
