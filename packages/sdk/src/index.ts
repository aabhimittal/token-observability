/**
 * @tokenlens/sdk — zero-dependency instrumentation client for TokenLens.
 *
 * ```ts
 * const lens = new TokenLens({ baseUrl: "http://localhost:8787", project: "chat-app" });
 *
 * const { result } = await lens.track(
 *   { model: "claude-opus-4-8", operation: "chat", promptHash: hashPrompt(systemPrompt) },
 *   () => client.messages.create({ ... }),
 *   (message) => usageFromAnthropic(message.usage),
 * );
 *
 * await lens.flush(); // before process exit
 * ```
 */
import { createHash } from "node:crypto";

export interface TokenLensOptions {
  /** TokenLens server base URL, e.g. http://localhost:8787 */
  baseUrl: string;
  /** default project attached to every event */
  project: string;
  /** API key if the server has TOKENLENS_API_KEY set */
  apiKey?: string;
  /** events buffered before an automatic flush (default 20) */
  batchSize?: number;
  /** max ms an event may sit in the buffer (default 5000; 0 disables the timer) */
  flushIntervalMs?: number;
  /** called when a flush fails after retry; defaults to console.error */
  onError?: (err: unknown) => void;
}

export interface UsageEvent {
  ts?: string;
  project?: string;
  provider?: string;
  model: string;
  operation?: string;
  userId?: string;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  latencyMs?: number;
  costUsd?: number;
  promptHash?: string;
  metadata?: Record<string, unknown>;
}

/** Token usage fields, provider-agnostic. */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Shape of `message.usage` on Anthropic Messages API responses. */
export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Map an Anthropic `message.usage` object to TokenLens usage fields. */
export function usageFromAnthropic(usage: AnthropicUsage): Usage {
  return {
    promptTokens: usage.input_tokens,
    completionTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/** Stable SHA-256 hash for prompt-reuse detection (cache-opportunity analysis). */
export function hashPrompt(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex").slice(0, 32);
}

export class TokenLens {
  private buffer: UsageEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly onError: (err: unknown) => void;

  constructor(private readonly opts: TokenLensOptions) {
    this.batchSize = opts.batchSize ?? 20;
    this.flushIntervalMs = opts.flushIntervalMs ?? 5000;
    this.onError = opts.onError ?? ((err) => console.error("[tokenlens] flush failed:", err));
  }

  /** Queue a usage event. Flushes automatically by batch size / interval. */
  record(event: UsageEvent): void {
    this.buffer.push({ ts: new Date().toISOString(), project: this.opts.project, ...event });
    if (this.buffer.length >= this.batchSize) {
      void this.flush();
    } else if (this.flushIntervalMs > 0 && !this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.flushIntervalMs);
      // Don't keep the process alive just for telemetry.
      this.timer.unref?.();
    }
  }

  /**
   * Time an LLM call and record its usage. `extract` maps the call's result
   * to token counts (see {@link usageFromAnthropic}).
   */
  async track<T>(
    event: Omit<UsageEvent, "promptTokens" | "completionTokens" | "latencyMs">,
    fn: () => Promise<T>,
    extract: (result: T) => Usage,
  ): Promise<{ result: T; latencyMs: number }> {
    const start = Date.now();
    const result = await fn();
    const latencyMs = Date.now() - start;
    this.record({ ...event, ...extract(result), latencyMs });
    return { result, latencyMs };
  }

  /** Send all buffered events now. Safe to call concurrently. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return;
    const events = this.buffer;
    this.buffer = [];
    try {
      const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/api/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.opts.apiKey ? { "x-api-key": this.opts.apiKey } : {}),
        },
        body: JSON.stringify({ events }),
      });
      if (!res.ok) {
        throw new Error(`TokenLens ingest failed: HTTP ${res.status} ${await res.text()}`);
      }
    } catch (err) {
      // Return events to the buffer so a later flush can retry.
      this.buffer = events.concat(this.buffer);
      this.onError(err);
    }
  }

  /** Number of events currently buffered. */
  get pending(): number {
    return this.buffer.length;
  }
}
