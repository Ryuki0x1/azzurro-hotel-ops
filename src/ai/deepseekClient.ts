import type { z } from 'zod';
import { redactSecrets } from '../config.js';
import type { LlmHealthStats } from '../types/contracts.js';

export interface DeepSeekClientOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
  circuitFailureThreshold?: number;
  circuitResetMs?: number;
}

export interface DeepSeekJsonRequest<T> {
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export type DeepSeekFailureReason =
  | 'disabled'
  | 'circuit_open'
  | 'http_error'
  | 'timeout'
  | 'network_error'
  | 'empty_response'
  | 'invalid_json'
  | 'schema_error';

export type DeepSeekJsonResult<T> =
  | {
      ok: true;
      data: T;
      latencyMs: number;
      promptTokens: number;
      completionTokens: number;
    }
  | {
      ok: false;
      reason: DeepSeekFailureReason;
      error: string;
    };

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: unknown;
    };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
  };
}

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_TOKENS = 500;
const DEFAULT_CIRCUIT_THRESHOLD = 3;
const DEFAULT_CIRCUIT_RESET_MS = 30_000;
const MAX_ERROR_LENGTH = 300;

/**
 * Extracts a JSON object string from raw LLM output, unwrapping markdown fences
 * and locating the outermost balanced JSON object when extra prose is present.
 */
export function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return trimmed;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;

  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    return candidate;
  }

  let firstBalanced: string | null = null;
  let searchFrom = candidate.indexOf('{');

  while (searchFrom !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let matchedEnd = -1;

    for (let i = searchFrom; i < candidate.length; i += 1) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          matchedEnd = i;
          break;
        }
      }
    }

    if (matchedEnd !== -1) {
      const slice = candidate.slice(searchFrom, matchedEnd + 1);
      if (firstBalanced === null) firstBalanced = slice;
      try {
        const parsed: unknown = JSON.parse(slice);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return slice;
        }
      } catch {
        // Keep scanning for a valid JSON object later in the prose.
      }
    }

    searchFrom = candidate.indexOf('{', searchFrom + 1);
  }

  if (firstBalanced !== null) return firstBalanced;

  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  return start !== -1 && end > start ? candidate.slice(start, end + 1) : candidate;
}

export class DeepSeekClient {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly fetchImpl: typeof fetch;
  private readonly circuitFailureThreshold: number;
  private readonly circuitResetMs: number;

  private circuitState: LlmHealthStats['circuitState'] = 'closed';
  private circuitGeneration = 0;
  private halfOpenProbeInFlight = false;
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;

  private callsTotal = 0;
  private callsSucceeded = 0;
  private callsFailed = 0;
  private fallbackCount = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private totalLatencyMs = 0;
  private latencySamples = 0;
  private lastError: string | null = null;

  constructor(options: DeepSeekClientOptions = {}) {
    const trimmedKey = options.apiKey?.trim();
    this.apiKey = trimmedKey && trimmedKey.length > 0 ? trimmedKey : undefined;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    this.model = options.model?.trim() || DEFAULT_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.circuitFailureThreshold = Math.max(1, options.circuitFailureThreshold ?? DEFAULT_CIRCUIT_THRESHOLD);
    this.circuitResetMs = Math.max(1, options.circuitResetMs ?? DEFAULT_CIRCUIT_RESET_MS);
  }

  public isEnabled(): boolean {
    return this.apiKey !== undefined;
  }

  public recordFallback(): void {
    this.fallbackCount += 1;
  }

  public getStats(): LlmHealthStats {
    this.refreshCircuitState();
    const avgLatencyMs =
      this.latencySamples > 0
        ? Math.round((this.totalLatencyMs / this.latencySamples) * 100) / 100
        : 0;

    return {
      enabled: this.isEnabled(),
      model: this.model,
      circuitState: this.circuitState,
      callsTotal: this.callsTotal,
      callsSucceeded: this.callsSucceeded,
      callsFailed: this.callsFailed,
      fallbackCount: this.fallbackCount,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      avgLatencyMs,
      lastError: this.lastError,
    };
  }

  public async requestJson<T>(request: DeepSeekJsonRequest<T>): Promise<DeepSeekJsonResult<T>> {
    if (!this.apiKey) {
      return {
        ok: false,
        reason: 'disabled',
        error: 'DeepSeek API key is not configured',
      };
    }

    this.refreshCircuitState();
    if (this.circuitState === 'open') {
      return {
        ok: false,
        reason: 'circuit_open',
        error: 'DeepSeek circuit breaker is open',
      };
    }

    if (this.circuitState === 'half_open' && this.halfOpenProbeInFlight) {
      return {
        ok: false,
        reason: 'circuit_open',
        error: 'DeepSeek circuit breaker half-open recovery probe is already in flight',
      };
    }

    const endpoint = `${this.baseUrl}/chat/completions`;
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    const bodyJson = JSON.stringify({
      model: this.model,
      messages: [
        { role: 'system', content: request.systemPrompt },
        { role: 'user', content: request.userPrompt },
      ],
      response_format: { type: 'json_object' as const },
      temperature: request.temperature ?? 0.1,
      max_tokens: request.maxTokens ?? this.maxTokens,
    });

    const capturedGeneration = this.circuitGeneration;
    const isHalfOpenProbe = this.circuitState === 'half_open';
    if (isHalfOpenProbe) {
      this.halfOpenProbeInFlight = true;
    }

    const startedAt = Date.now();
    this.callsTotal += 1;
    let latencyRecorded = false;
    const recordLatencyOnce = (): number => {
      const elapsed = Math.max(0, Date.now() - startedAt);
      if (!latencyRecorded) {
        this.recordLatency(elapsed);
        latencyRecorded = true;
      }
      return elapsed;
    };

    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: bodyJson,
        signal,
      });

      if (!response.ok) {
        const bodyText = await this.readResponseText(response, signal);
        recordLatencyOnce();
        const detail = bodyText ? `: ${bodyText}` : '';
        const error = this.recordFailure(`HTTP ${response.status}${detail}`, capturedGeneration);
        return { ok: false, reason: 'http_error', error };
      }

      const rawBody = await this.readResponseText(response, signal);
      const latencyMs = recordLatencyOnce();
      let envelope: ChatCompletionResponse;
      try {
        envelope = JSON.parse(rawBody) as ChatCompletionResponse;
      } catch (err) {
        const error = this.recordFailure(
          `Invalid response envelope JSON: ${this.errorMessage(err)}`,
          capturedGeneration,
        );
        return { ok: false, reason: 'invalid_json', error };
      }

      const promptTokens = this.readTokenCount(envelope.usage?.prompt_tokens);
      const completionTokens = this.readTokenCount(envelope.usage?.completion_tokens);
      this.promptTokens += promptTokens;
      this.completionTokens += completionTokens;

      const content = envelope.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim().length === 0) {
        const error = this.recordFailure('DeepSeek returned empty message content', capturedGeneration);
        return { ok: false, reason: 'empty_response', error };
      }

      const jsonText = extractJsonObject(content);
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch (err) {
        const error = this.recordFailure(
          `DeepSeek content is not valid JSON: ${this.errorMessage(err)}`,
          capturedGeneration,
        );
        return { ok: false, reason: 'invalid_json', error };
      }

      const validated = request.schema.safeParse(parsed);
      if (!validated.success) {
        const issueSummary = validated.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
          .join('; ');
        const error = this.recordFailure(
          `DeepSeek JSON failed schema validation: ${issueSummary}`,
          capturedGeneration,
        );
        return { ok: false, reason: 'schema_error', error };
      }

      this.recordSuccess(capturedGeneration);
      return {
        ok: true,
        data: validated.data,
        latencyMs,
        promptTokens,
        completionTokens,
      };
    } catch (err) {
      recordLatencyOnce();

      const isTimeout = this.isTimeoutError(err);
      const prefix = isTimeout ? `Request timed out after ${timeoutMs}ms` : 'Network error';
      const error = this.recordFailure(`${prefix}: ${this.errorMessage(err)}`, capturedGeneration);
      return {
        ok: false,
        reason: isTimeout ? 'timeout' : 'network_error',
        error,
      };
    } finally {
      if (isHalfOpenProbe && capturedGeneration === this.circuitGeneration) {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  private refreshCircuitState(): void {
    if (this.circuitState === 'open' && this.openedAtMs !== null) {
      if (Date.now() - this.openedAtMs >= this.circuitResetMs) {
        this.circuitState = 'half_open';
        this.halfOpenProbeInFlight = false;
        this.circuitGeneration += 1;
      }
    }
  }

  private recordLatency(latencyMs: number): void {
    this.totalLatencyMs += latencyMs;
    this.latencySamples += 1;
  }

  private recordSuccess(capturedGeneration: number): void {
    this.callsSucceeded += 1;

    if (capturedGeneration !== this.circuitGeneration) {
      return;
    }

    const wasHalfOpen = this.circuitState === 'half_open';
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.halfOpenProbeInFlight = false;
    this.circuitState = 'closed';
    if (wasHalfOpen) {
      this.circuitGeneration += 1;
    }
  }

  private recordFailure(rawError: string, capturedGeneration: number): string {
    const redacted = this.sanitizeError(rawError);
    this.callsFailed += 1;

    if (capturedGeneration !== this.circuitGeneration) {
      return redacted;
    }

    this.consecutiveFailures += 1;
    this.lastError = redacted;

    if (
      this.circuitState === 'half_open' ||
      this.consecutiveFailures >= this.circuitFailureThreshold
    ) {
      this.circuitState = 'open';
      this.openedAtMs = Date.now();
      this.halfOpenProbeInFlight = false;
      this.circuitGeneration += 1;
    }

    return redacted;
  }

  private sanitizeError(raw: string): string {
    const redacted = redactSecrets(raw, [this.apiKey]);
    if (redacted.length <= MAX_ERROR_LENGTH) return redacted;
    return `${redacted.slice(0, MAX_ERROR_LENGTH)}...`;
  }

  private readTokenCount(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : 0;
  }

  private async readResponseText(response: Response, signal: AbortSignal): Promise<string> {
    if (signal.aborted) {
      throw signal.reason ?? new DOMException('Request timed out', 'TimeoutError');
    }
    return await new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new DOMException('Request timed out', 'TimeoutError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      response.text().then(
        (text) => {
          signal.removeEventListener('abort', onAbort);
          resolve(text);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private isTimeoutError(err: unknown): boolean {
    if (typeof err === 'object' && err !== null && 'name' in err) {
      const name = (err as { name?: unknown }).name;
      return name === 'TimeoutError' || name === 'AbortError';
    }
    return false;
  }

  private errorMessage(err: unknown): string {
    if (err instanceof Error) return err.message || err.name;
    return String(err);
  }
}
