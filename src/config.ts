import { z } from 'zod';

const optionalApiKey = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().min(6, 'API keys must be at least 6 characters for safe redaction').optional(),
);

const ConfigSchema = z.object({
  hotelApiKey: optionalApiKey,
  deepseekApiKey: optionalApiKey,
  hotelApiBaseUrl: z
    .string()
    .url()
    .default('https://ai-interview.azzurrohotels.com/api/hotel/v1'),
  deepseekBaseUrl: z.string().url().default('https://api.deepseek.com'),
  deepseekModel: z.string().trim().min(1).default('deepseek-chat'),
  opsPort: z.coerce.number().int().min(1).max(65535).default(4310),
  noticeAutoExecuteDelayMs: z.coerce.number().int().min(0).max(300_000).default(0),
  autoMoveOnSafetyMessage: z.boolean().default(false),
  preAssignLeadMinutes: z.coerce.number().int().min(0).max(180).default(15),
  rateLimitMaxPerSec: z.coerce.number().positive().max(3.5).default(3.5),
  llmTimeoutMs: z.coerce.number().int().min(500).max(30_000).default(8_000),
  llmMaxConcurrency: z.coerce.number().int().min(1).max(10).default(3),
  pollEventsIntervalMs: z.coerce.number().int().min(250).max(10_000).default(1_000),
  pollRoomsIntervalMs: z.coerce.number().int().min(1_000).max(30_000).default(5_000),
  dataDir: z.string().trim().min(1).default('data'),
  runsDir: z.string().trim().min(1).default('runs'),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export interface SafeConfigSummary {
  hotelApiBaseUrl: string;
  deepseekBaseUrl: string;
  deepseekModel: string;
  opsPort: number;
  noticeAutoExecuteDelayMs: number;
  preAssignLeadMinutes: number;
  rateLimitMaxPerSec: number;
  llmTimeoutMs: number;
  llmMaxConcurrency: number;
  pollEventsIntervalMs: number;
  pollRoomsIntervalMs: number;
  hasHotelApiKey: boolean;
  hasDeepSeekApiKey: boolean;
}

export function sanitizeUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return ConfigSchema.parse({
    hotelApiKey: env.AZZURO_HOTEL_API_KEY ?? env.HOTEL_API_KEY,
    deepseekApiKey: env.DEEPSEEK_API_KEY,
    hotelApiBaseUrl: env.HOTEL_API_BASE_URL || undefined,
    deepseekBaseUrl: env.DEEPSEEK_BASE_URL || undefined,
    deepseekModel: env.DEEPSEEK_MODEL || undefined,
    opsPort: env.OPS_PORT || undefined,
    noticeAutoExecuteDelayMs: env.NOTICE_AUTO_EXECUTE_DELAY_MS ?? undefined,
    autoMoveOnSafetyMessage: env.AUTO_MOVE_ON_SAFETY_MESSAGE === 'true',
    preAssignLeadMinutes: env.PRE_ASSIGN_LEAD_MINUTES ?? undefined,
    rateLimitMaxPerSec: env.RATE_LIMIT_MAX_PER_SEC || undefined,
    llmTimeoutMs: env.LLM_TIMEOUT_MS || undefined,
    llmMaxConcurrency: env.LLM_MAX_CONCURRENCY || undefined,
    pollEventsIntervalMs: env.POLL_EVENTS_INTERVAL_MS || undefined,
    pollRoomsIntervalMs: env.POLL_ROOMS_INTERVAL_MS || undefined,
    dataDir: env.DATA_DIR || undefined,
    runsDir: env.RUNS_DIR || undefined,
  });
}

export function toSafeConfig(config: AppConfig): SafeConfigSummary {
  const secrets = [config.hotelApiKey, config.deepseekApiKey];
  return {
    hotelApiBaseUrl: redactSecrets(sanitizeUrlForDisplay(config.hotelApiBaseUrl), secrets),
    deepseekBaseUrl: redactSecrets(sanitizeUrlForDisplay(config.deepseekBaseUrl), secrets),
    deepseekModel: redactSecrets(config.deepseekModel, secrets),
    opsPort: config.opsPort,
    noticeAutoExecuteDelayMs: config.noticeAutoExecuteDelayMs,
    preAssignLeadMinutes: config.preAssignLeadMinutes,
    rateLimitMaxPerSec: config.rateLimitMaxPerSec,
    llmTimeoutMs: config.llmTimeoutMs,
    llmMaxConcurrency: config.llmMaxConcurrency,
    pollEventsIntervalMs: config.pollEventsIntervalMs,
    pollRoomsIntervalMs: config.pollRoomsIntervalMs,
    hasHotelApiKey: Boolean(config.hotelApiKey),
    hasDeepSeekApiKey: Boolean(config.deepseekApiKey),
  };
}

export function redactSecrets(input: string, secrets: Array<string | undefined>): string {
  let out = input;
  for (const s of secrets) {
    if (s && s.length >= 3) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/hotel_(?!time\b)[A-Za-z0-9._\-]{8,}/gi, '[REDACTED_HOTEL_KEY]');
  out = out.replace(/sk-[A-Za-z0-9._\-]{8,}/g, '[REDACTED_API_KEY]');
  return out;
}

const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|x-api-key|api[-_]?key|hotel[-_]?api[-_]?key|deepseek[-_]?api[-_]?key|x-ops-token|password|secret|token|cookie|set-cookie)$/i;

/**
 * Recursively sanitizes values and object keys before truncation or JSON serialization.
 * Handles Error instances, Sets, Maps, arrays, and circular references safely.
 */
export function sanitizeValueForEgress(
  value: unknown,
  secrets: Array<string | undefined>,
  maxStringLen = 8_192,
  maxDepth = 12,
): unknown {
  const seen = new WeakSet<object>();

  const truncateAfterRedact = (raw: string): string => {
    const redacted = redactSecrets(raw, secrets);
    return redacted.length > maxStringLen
      ? `${redacted.slice(0, maxStringLen)}...[truncated]`
      : redacted;
  };

  const walk = (node: unknown, depth: number): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') return truncateAfterRedact(node);
    if (typeof node === 'number' || typeof node === 'boolean') return node;
    if (typeof node === 'bigint') return truncateAfterRedact(node.toString());
    if (typeof node === 'symbol' || typeof node === 'function') return '[non-serializable]';

    if (depth >= maxDepth) return '[max-depth]';

    if (node instanceof Date) {
      return Number.isNaN(node.getTime()) ? null : node.toISOString();
    }

    if (typeof node !== 'object') return String(node);

    if (seen.has(node)) return '[circular]';
    seen.add(node);

    try {
      if (node instanceof Error) {
        return {
          name: truncateAfterRedact(node.name || 'Error'),
          message: truncateAfterRedact(node.message || ''),
        };
      }

      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1));
      }

      if (node instanceof Set) {
        return Array.from(node, (item) => walk(item, depth + 1));
      }

      if (node instanceof Map) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of node.entries()) {
          const safeKey = truncateAfterRedact(String(k));
          out[safeKey] = SENSITIVE_KEY_PATTERN.test(safeKey) ? '[REDACTED]' : walk(v, depth + 1);
        }
        return out;
      }

      const out: Record<string, unknown> = {};
      for (const [rawKey, rawVal] of Object.entries(node as Record<string, unknown>)) {
        const safeKey = truncateAfterRedact(rawKey);
        if (SENSITIVE_KEY_PATTERN.test(rawKey) || SENSITIVE_KEY_PATTERN.test(safeKey)) {
          out[safeKey] = '[REDACTED]';
        } else {
          out[safeKey] = walk(rawVal, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };

  return walk(value, 0);
}
