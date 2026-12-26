import http from 'node:http';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpsServer, type OpsServerAddress } from '../src/server/opsServer.js';
import type {
  DashboardSnapshot,
  IOpsControl,
  ManualActionRequest,
  ManualActionResult,
} from '../src/types/contracts.js';

const PUBLIC_INDEX_PATH = path.resolve(process.cwd(), 'public/index.html');
const PUBLIC_APP_JS_PATH = path.resolve(process.cwd(), 'public/app.js');

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    runId: 'run-ops-test-01',
    stateRevision: 1,
    connected: true,
    running: true,
    finished: false,
    autoMode: true,
    hotelTime: '09:30',
    hotelTimeMin: 9 * 60 + 30,
    hotelMinPerRealSec: 1.0,
    lastEventId: 10,
    effectiveMaxCleaners: 2,
    effectiveMaxRepairs: 1,
    blockedFloors: [],
    heldRooms: [],
    rooms: [],
    bookings: [],
    messages: [],
    cleaningQueue: [],
    repairQueue: [],
    activeCleanRooms: [],
    activeRepairRoom: null,
    notices: [],
    alerts: [],
    logs: [],
    rateLimiter: {
      maxPerSec: 3.5,
      availableTokens: 3.5,
      queuedCount: 0,
      totalExecuted: 5,
      totalRetries: 0,
      last429At: null,
      lastError: null,
    },
    llm: {
      enabled: true,
      model: 'deepseek-chat',
      circuitState: 'closed',
      callsTotal: 1,
      callsSucceeded: 1,
      callsFailed: 0,
      fallbackCount: 0,
      promptTokens: 100,
      completionTokens: 20,
      avgLatencyMs: 250,
      lastError: null,
    },
    updatedAt: '2026-12-26T10:00:00.000Z',
    ...overrides,
  };
}

class FakeOpsControl implements IOpsControl {
  snapshot: DashboardSnapshot;
  listeners = new Set<(snap: DashboardSnapshot) => void>();
  handleActionImpl: (req: ManualActionRequest) => Promise<ManualActionResult>;
  getSnapshotError: Error | null = null;
  unsubscribeCount = 0;

  constructor(initial: DashboardSnapshot = makeSnapshot()) {
    this.snapshot = initial;
    this.handleActionImpl = async (req) => ({
      ok: true,
      action: req.action,
      message: `${req.action} ok`,
    });
  }

  getSnapshot(): DashboardSnapshot {
    if (this.getSnapshotError) throw this.getSnapshotError;
    return this.snapshot;
  }

  subscribe(listener: (snapshot: DashboardSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.unsubscribeCount += 1;
    };
  }

  async handleManualAction(req: ManualActionRequest): Promise<ManualActionResult> {
    return this.handleActionImpl(req);
  }

  emitSnapshot(snap: DashboardSnapshot): void {
    this.snapshot = snap;
    for (const listener of Array.from(this.listeners)) {
      listener(snap);
    }
  }
}

interface RawResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawRequest(options: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string | string[]>;
  body?: string;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers,
        setHost: options.headers?.Host === undefined && options.headers?.host === undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function rawRequestWithDuplicateHeader(options: {
  port: number;
  method: string;
  path: string;
  rawHeaders: Array<[string, string]>;
  body?: string;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        setHost: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    for (const [k, v] of options.rawHeaders) {
      // Bypass header deduplication using raw socket headers via Node internal list
      (req as unknown as { _header?: string; setHeader: (k: string, v: string | string[]) => void });
      const existing = req.getHeader(k);
      if (existing === undefined) {
        req.setHeader(k, v);
      } else if (Array.isArray(existing)) {
        req.setHeader(k, [...existing, v]);
      } else {
        req.setHeader(k, [String(existing), v]);
      }
    }
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function openSseClient(port: number): Promise<{
  req: http.ClientRequest;
  res: http.IncomingMessage;
  events: string[];
  waitForEvents: (count: number, timeoutMs?: number) => Promise<string[]>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/stream',
        headers: { Host: `127.0.0.1:${port}` },
      },
      (res) => {
        let buffer = '';
        const events: string[] = [];
        const waiters: Array<{ count: number; done: (items: string[]) => void }> = [];

        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (frame.startsWith('data: ')) {
              events.push(frame.slice(6));
              for (let i = waiters.length - 1; i >= 0; i--) {
                const w = waiters[i]!;
                if (events.length >= w.count) {
                  waiters.splice(i, 1);
                  w.done(events.slice(0, w.count));
                }
              }
            }
          }
        });

        resolve({
          req,
          res,
          events,
          waitForEvents: (count: number, timeoutMs = 2000) => {
            if (events.length >= count) {
              return Promise.resolve(events.slice(0, count));
            }
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(new Error(`Timed out waiting for ${count} SSE events (got ${events.length})`));
              }, timeoutMs);
              waiters.push({
                count,
                done: (items) => {
                  clearTimeout(timer);
                  resWait(items);
                },
              });
            });
          },
          close: () => {
            res.destroy();
            req.destroy();
          },
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

class MockSseResponse extends EventEmitter {
  statusCode = 0;
  headers = new Map<string, string>();
  headersFlushed = false;
  writes: string[] = [];
  destroyed = false;
  writableEnded = false;
  writeReturnValues: boolean[] = [];
  defaultWriteReturn = true;

  setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }

  flushHeaders(): void {
    this.headersFlushed = true;
  }

  write(chunk: string): boolean {
    if (this.destroyed || this.writableEnded) {
      throw new Error('Cannot write after close');
    }
    this.writes.push(chunk);
    if (this.writeReturnValues.length > 0) {
      return this.writeReturnValues.shift()!;
    }
    return this.defaultWriteReturn;
  }

  end(): void {
    this.writableEnded = true;
    this.emit('close');
  }

  destroy(): void {
    this.destroyed = true;
    this.emit('close');
  }
}

describe('OpsServer security, redaction, backpressure, and client guards (F-04 / R-01)', () => {
  const servers: OpsServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop();
    }
  });

  async function startServer(
    options: Partial<ConstructorParameters<typeof OpsServer>[0]> = {},
  ): Promise<{ server: OpsServer; addr: OpsServerAddress; ops: FakeOpsControl }> {
    const ops = (options.ops as FakeOpsControl | undefined) ?? new FakeOpsControl();
    const server = new OpsServer({
      ops,
      port: 0,
      host: '127.0.0.1',
      ...options,
    });
    servers.push(server);
    const addr = await server.start();
    return { server, addr, ops };
  }

  describe('BLOCKER 6: loopback bind, Host validation, auth token injection, and override protections', () => {
    it('rejects any host other than literal 127.0.0.1 in constructor and start()', async () => {
      const ops = new FakeOpsControl();
      for (const badHost of ['localhost', '::1', '0.0.0.0', '127.0.0.2', 'example.com', '']) {
        expect(() => new OpsServer({ ops, port: 0, host: badHost })).toThrow(/127\.0\.0\.1/);
      }

      const server = new OpsServer({ ops, port: 0 });
      (server as unknown as { host: string }).host = 'localhost';
      await expect(server.start()).rejects.toThrow(/127\.0\.0\.1/);
    });

    it('rejects authToken shorter than 16 chars and generates unique random tokens by default', () => {
      const ops = new FakeOpsControl();
      expect(() => new OpsServer({ ops, port: 0, authToken: 'short-token' })).toThrow(/16/);

      const s1 = new OpsServer({ ops, port: 0 });
      const s2 = new OpsServer({ ops, port: 0 });
      expect(s1.getAuthToken()).toMatch(/^[a-f0-9]{48}$/);
      expect(s2.getAuthToken()).toMatch(/^[a-f0-9]{48}$/);
      expect(s1.getAuthToken()).not.toBe(s2.getAuthToken());
    });

    it('validates invalid maxSseClients and sseDrainTimeoutMs', () => {
      const ops = new FakeOpsControl();
      expect(() => new OpsServer({ ops, port: 0, maxSseClients: 0 })).toThrow(/maxSseClients/);
      expect(() => new OpsServer({ ops, port: 0, sseDrainTimeoutMs: 0 })).toThrow(/sseDrainTimeoutMs/);
    });

    it('rejects invalid Host headers with 403 Forbidden', async () => {
      const { addr } = await startServer();

      for (const badHost of ['evil.local', `localhost:${addr.port}`, '127.0.0.1', `127.0.0.1:${addr.port + 1}`]) {
        const res = await rawRequest({
          port: addr.port,
          path: '/api/health',
          headers: { Host: badHost },
        });
        expect(res.statusCode).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'Forbidden' });
      }

      const okRes = await rawRequest({
        port: addr.port,
        path: '/api/health',
        headers: { Host: `127.0.0.1:${addr.port}` },
      });
      expect(okRes.statusCode).toBe(200);
    });

    it('injects dynamic <meta name="ops-token"> on / and /index.html without mutating disk', async () => {
      const diskBefore = await readFile(PUBLIC_INDEX_PATH, 'utf8');
      expect(diskBefore).not.toContain('name="ops-token"');

      const { server, addr } = await startServer();
      const token = server.getAuthToken();

      for (const htmlPath of ['/', '/index.html']) {
        const res = await rawRequest({
          port: addr.port,
          path: htmlPath,
          headers: { Host: `127.0.0.1:${addr.port}` },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['content-length']).toBe(String(Buffer.byteLength(res.body, 'utf8')));
        expect(res.body).toContain(`<meta name="ops-token" content="${token}" />`);
        expect(res.body.indexOf('name="ops-token"')).toBeLessThan(res.body.indexOf('</head>'));
      }

      const headRes = await rawRequest({
        port: addr.port,
        method: 'HEAD',
        path: '/',
        headers: { Host: `127.0.0.1:${addr.port}` },
      });
      expect(headRes.statusCode).toBe(200);
      expect(headRes.headers['cache-control']).toBe('no-store');
      expect(headRes.body).toBe('');

      const diskAfter = await readFile(PUBLIC_INDEX_PATH, 'utf8');
      expect(diskAfter).toBe(diskBefore);
    });

    it('escapes special HTML and regex replacement characters in injected authToken', async () => {
      const trickyToken = 'tok-"$&<>\'-0123456789';
      const { addr } = await startServer({ authToken: trickyToken });

      const res = await rawRequest({
        port: addr.port,
        path: '/',
        headers: { Host: `127.0.0.1:${addr.port}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(
        '<meta name="ops-token" content="tok-&quot;$&amp;&lt;&gt;&#39;-0123456789" />',
      );
    });

    it('enforces Content-Type, Origin, and timing-safe X-Ops-Token on POST /api/override', async () => {
      const token = 'deterministic-ops-token-1234567890';
      const { addr, ops } = await startServer({ authToken: token });
      const validBody = JSON.stringify({ action: 'pause_auto' });

      // Missing Content-Type -> 415
      const missingCt = await rawRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/override',
        headers: {
          Host: `127.0.0.1:${addr.port}`,
          Origin: `http://127.0.0.1:${addr.port}`,
          'X-Ops-Token': token,
        },
        body: validBody,
      });
      expect(missingCt.statusCode).toBe(415);

      // Wrong Content-Type -> 415
      for (const badCt of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp']) {
        const res = await rawRequest({
          port: addr.port,
          method: 'POST',
          path: '/api/override',
          headers: {
            Host: `127.0.0.1:${addr.port}`,
            Origin: `http://127.0.0.1:${addr.port}`,
            'X-Ops-Token': token,
            'Content-Type': badCt,
          },
          body: validBody,
        });
        expect(res.statusCode).toBe(415);
      }

      // Wrong Origin -> 403
      for (const badOrigin of [
        'http://evil.local',
        `http://localhost:${addr.port}`,
        `https://127.0.0.1:${addr.port}`,
      ]) {
        const res = await rawRequest({
          port: addr.port,
          method: 'POST',
          path: '/api/override',
          headers: {
            Host: `127.0.0.1:${addr.port}`,
            Origin: badOrigin,
            'X-Ops-Token': token,
            'Content-Type': 'application/json',
          },
          body: validBody,
        });
        expect(res.statusCode).toBe(403);
      }

      // Missing X-Ops-Token -> 403
      const missingTok = await rawRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/override',
        headers: {
          Host: `127.0.0.1:${addr.port}`,
          Origin: `http://127.0.0.1:${addr.port}`,
          'Content-Type': 'application/json',
        },
        body: validBody,
      });
      expect(missingTok.statusCode).toBe(403);

      // Wrong X-Ops-Token (same length and different length) -> 403
      for (const badTok of ['x'.repeat(token.length), 'short', `${token}-extra`]) {
        const res = await rawRequest({
          port: addr.port,
          method: 'POST',
          path: '/api/override',
          headers: {
            Host: `127.0.0.1:${addr.port}`,
            Origin: `http://127.0.0.1:${addr.port}`,
            'X-Ops-Token': badTok,
            'Content-Type': 'application/json',
          },
          body: validBody,
        });
        expect(res.statusCode).toBe(403);
      }

      // Duplicate X-Ops-Token header -> 403
      const dupTok = await rawRequestWithDuplicateHeader({
        port: addr.port,
        method: 'POST',
        path: '/api/override',
        rawHeaders: [
          ['Host', `127.0.0.1:${addr.port}`],
          ['Content-Type', 'application/json'],
          ['X-Ops-Token', token],
          ['X-Ops-Token', 'evil'],
        ],
        body: validBody,
      });
      expect(dupTok.statusCode).toBe(403);

      // Valid request with charset parameter -> 200
      const okRes = await rawRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/override',
        headers: {
          Host: `127.0.0.1:${addr.port}`,
          Origin: `http://127.0.0.1:${addr.port}`,
          'X-Ops-Token': token,
          'Content-Type': 'Application/JSON; charset=utf-8',
        },
        body: validBody,
      });
      expect(okRes.statusCode).toBe(200);
      expect(JSON.parse(okRes.body)).toMatchObject({ ok: true, action: 'pause_auto' });

      // Valid request when handler rejects action -> 422
      ops.handleActionImpl = async (req) => ({
        ok: false,
        action: req.action,
        message: 'Blocked by safety guard',
      });
      const rejectedRes = await rawRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/override',
        headers: {
          Host: `127.0.0.1:${addr.port}`,
          'X-Ops-Token': token,
          'Content-Type': 'application/json',
        },
        body: validBody,
      });
      expect(rejectedRes.statusCode).toBe(422);
      expect(JSON.parse(rejectedRes.body)).toMatchObject({ ok: false, action: 'pause_auto' });
    });
  });

  describe('BLOCKER 7: egress redaction and generic 500 responses', () => {
    it('redacts sensitive keys, configured secrets, token patterns, and secrets spanning truncation boundary on /api/state and /api/stream', async () => {
      const configuredSecret = 'CONFIGURED_TOP_SECRET_VALUE_987654';
      const opsToken = 'ops-secret-token-value-1234567890';
      const boundarySecret = `hotel_${'Z'.repeat(80)}`;
      const longMessage = `${'a'.repeat(8170)}${boundarySecret} ${'b'.repeat(200)}`;

      const poisonedSnapshot = makeSnapshot({
        logs: [
          {
            ts: '2026-12-26T10:00:00.000Z',
            hotelTime: '09:30',
            level: 'error',
            category: 'api',
            message: `Leak test: ${configuredSecret} | Bearer my.jwt.token_abc | hotel_live_999999 | sk-1234567890abcdef1234 | ops=${opsToken}`,
            meta: {
              authorization: 'Basic dXNlcjpwYXNz',
              api_key: 'plain-api-key',
              secret: 'plain-secret',
              cookie: 'session=abc',
              'x-ops-token': 'header-tok',
              password: 'hunter2password',
              longBoundary: longMessage,
            },
          },
        ],
      });

      const ops = new FakeOpsControl(poisonedSnapshot);
      const { addr } = await startServer({
        ops,
        authToken: opsToken,
        secretsToRedact: [configuredSecret],
      });

      const assertRedacted = (payloadText: string): void => {
        expect(payloadText).not.toContain(configuredSecret);
        expect(payloadText).not.toContain(opsToken);
        expect(payloadText).not.toContain('my.jwt.token_abc');
        expect(payloadText).not.toContain('hotel_live_999999');
        expect(payloadText).not.toContain('sk-1234567890abcdef1234');
        expect(payloadText).not.toContain('Basic dXNlcjpwYXNz');
        expect(payloadText).not.toContain('plain-api-key');
        expect(payloadText).not.toContain('plain-secret');
        expect(payloadText).not.toContain('session=abc');
        expect(payloadText).not.toContain('header-tok');
        expect(payloadText).not.toContain('hunter2password');
        expect(payloadText).not.toContain('hotel_ZZZZZZ');
        expect(payloadText).toContain('[REDACTED]');
        expect(payloadText).toContain('Bearer [REDACTED]');
        expect(payloadText).toContain('[REDACTED_HOTEL_KEY]');
        expect(payloadText).toContain('[REDACTED_API_KEY]');
        expect(payloadText).toContain('...[truncated]');
      };

      const stateRes = await rawRequest({
        port: addr.port,
        path: '/api/state',
        headers: { Host: `127.0.0.1:${addr.port}` },
      });
      expect(stateRes.statusCode).toBe(200);
      assertRedacted(stateRes.body);

      const sse = await openSseClient(addr.port);
      try {
        const [initial] = await sse.waitForEvents(1);
        assertRedacted(initial!);

        ops.emitSnapshot(
          makeSnapshot({
            ...poisonedSnapshot,
            lastEventId: 11,
            updatedAt: '2026-12-26T10:00:05.000Z',
          }),
        );
        const [, broadcast] = await sse.waitForEvents(2);
        assertRedacted(broadcast!);
      } finally {
        sse.close();
      }
    });

    it('returns generic 500 JSON hiding raw secret messages from handleManualAction and getSnapshot', async () => {
      const token = 'generic-500-ops-token-1234567890';
      const secretLeak = 'FATAL: hotel_SUPERSECRET sk-ABCDEFGHIJKLMNOP password=topsecret';
      const { addr, ops } = await startServer({ authToken: token });

      ops.handleActionImpl = async () => {
        throw new Error(secretLeak);
      };

      const overrideRes = await rawRequest({
        port: addr.port,
        method: 'POST',
        path: '/api/override',
        headers: {
          Host: `127.0.0.1:${addr.port}`,
          'Content-Type': 'application/json',
          'X-Ops-Token': token,
        },
        body: JSON.stringify({ action: 'pause_auto' }),
      });
      expect(overrideRes.statusCode).toBe(500);
      expect(JSON.parse(overrideRes.body)).toEqual({ ok: false, error: 'Internal server error' });
      expect(overrideRes.body).not.toContain('SUPERSECRET');
      expect(overrideRes.body).not.toContain('sk-');

      ops.getSnapshotError = new Error(secretLeak);
      for (const ep of ['/api/state', '/api/health', '/api/stream']) {
        const res = await rawRequest({
          port: addr.port,
          path: ep,
          headers: { Host: `127.0.0.1:${addr.port}` },
        });
        expect(res.statusCode).toBe(500);
        expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'Internal server error' });
        expect(res.body).not.toContain('SUPERSECRET');
        expect(res.body).not.toContain('topsecret');
      }
    });
  });

  describe('MAJOR 10: SSE client limits, backpressure coalescing, drain timeout, and prompt stop()', () => {
    it('enforces maxSseClients limit returning 503 when full and frees slot on disconnect', async () => {
      const { addr } = await startServer({ maxSseClients: 2 });
      const c1 = await openSseClient(addr.port);
      const c2 = await openSseClient(addr.port);
      try {
        await c1.waitForEvents(1);
        await c2.waitForEvents(1);

        const rejected = await rawRequest({
          port: addr.port,
          path: '/api/stream',
          headers: { Host: `127.0.0.1:${addr.port}` },
        });
        expect(rejected.statusCode).toBe(503);

        c1.close();
        await new Promise((r) => setTimeout(r, 50));

        const c3 = await openSseClient(addr.port);
        try {
          const [evt] = await c3.waitForEvents(1);
          expect(JSON.parse(evt!).runId).toBe('run-ops-test-01');
        } finally {
          c3.close();
        }
      } finally {
        c1.close();
        c2.close();
      }
    });

    it('delivers initial and broadcast snapshots reliably to healthy SSE clients', async () => {
      const { addr, ops } = await startServer();
      const client = await openSseClient(addr.port);
      try {
        ops.emitSnapshot(makeSnapshot({ lastEventId: 11 }));
        ops.emitSnapshot(makeSnapshot({ lastEventId: 12 }));
        const events = await client.waitForEvents(3);
        expect(events.map((raw) => JSON.parse(raw).lastEventId)).toEqual([10, 11, 12]);
      } finally {
        client.close();
      }
    });

    it('coalesces older snapshots during backpressure, drops keepalives while draining, and flushes latest on drain', () => {
      vi.useFakeTimers();
      const ops = new FakeOpsControl(makeSnapshot({ lastEventId: 1 }));
      const server = new OpsServer({ ops, port: 0, sseDrainTimeoutMs: 60_000 });
      servers.push(server);

      const req = new EventEmitter() as unknown as http.IncomingMessage;
      const res = new MockSseResponse();
      res.writeReturnValues = [false]; // Backpressure on initial write

      (server as unknown as {
        handleSseStream: (req: http.IncomingMessage, res: http.ServerResponse) => void;
      }).handleSseStream(req, res as unknown as http.ServerResponse);

      expect(res.writes).toHaveLength(1);
      expect(JSON.parse(res.writes[0]!.slice(6)).lastEventId).toBe(1);

      // Emit 3 snapshots while waiting for drain -> only event 4 should be kept
      ops.emitSnapshot(makeSnapshot({ lastEventId: 2 }));
      ops.emitSnapshot(makeSnapshot({ lastEventId: 3 }));
      ops.emitSnapshot(makeSnapshot({ lastEventId: 4 }));

      // Keepalive firing while draining must be dropped and not overwrite pending snapshot
      vi.advanceTimersByTime(15_000);
      expect(res.writes).toHaveLength(1);

      // Trigger drain -> flushes only latest coalesced snapshot (event 4)
      res.emit('drain');
      expect(res.writes).toHaveLength(2);
      expect(JSON.parse(res.writes[1]!.slice(6)).lastEventId).toBe(4);
      expect(res.listenerCount('drain')).toBe(0);
    });

    it('destroys and cleans up a backpressured SSE client after sseDrainTimeoutMs with zero leaks', () => {
      vi.useFakeTimers();
      const ops = new FakeOpsControl(makeSnapshot({ lastEventId: 1 }));
      const server = new OpsServer({ ops, port: 0, sseDrainTimeoutMs: 250 });
      servers.push(server);

      const req = new EventEmitter() as unknown as http.IncomingMessage;
      const res = new MockSseResponse();
      res.defaultWriteReturn = false;

      (server as unknown as {
        handleSseStream: (req: http.IncomingMessage, res: http.ServerResponse) => void;
      }).handleSseStream(req, res as unknown as http.ServerResponse);

      expect(ops.listeners.size).toBe(1);
      expect(res.destroyed).toBe(false);

      vi.advanceTimersByTime(250);

      expect(res.destroyed).toBe(true);
      expect(ops.listeners.size).toBe(0);
      expect(ops.unsubscribeCount).toBe(1);
      expect(res.listenerCount('drain')).toBe(0);
      expect(res.listenerCount('close')).toBe(0);
      expect(res.listenerCount('error')).toBe(0);
      expect(req.listenerCount('close')).toBe(0);
    });

    it('exits stop() promptly even with active SSE connections', async () => {
      const { server, addr } = await startServer();
      const c1 = await openSseClient(addr.port);
      const c2 = await openSseClient(addr.port);
      await c1.waitForEvents(1);
      await c2.waitForEvents(1);

      const startMs = Date.now();
      await server.stop();
      const elapsedMs = Date.now() - startMs;
      servers.pop();

      expect(elapsedMs).toBeLessThan(1_000);
      c1.close();
      c2.close();
    });
  });

  describe('MINOR 2 & BLOCKER 6 client: public/app.js X-Ops-Token header and stale-fetch discard', () => {
    it('sends X-Ops-Token from meta tag and discards stale /api/state responses within the same runId', async () => {
      const appJs = await readFile(PUBLIC_APP_JS_PATH, 'utf8');
      const elements = new Map<string, Record<string, unknown>>();
      const getEl = (id: string) => {
        let node = elements.get(id);
        if (!node) {
          node = {
            id,
            textContent: '',
            className: '',
            hidden: false,
            disabled: false,
            value: '',
            style: {},
            dataset: {},
            children: [],
            classList: { toggle: () => {}, add: () => {}, remove: () => {} },
            setAttribute: () => {},
            getAttribute: () => null,
            addEventListener: () => {},
            appendChild: () => {},
            replaceChildren: () => {},
            querySelector: () => null,
            focus: () => {},
          };
          elements.set(id, node);
        }
        return node;
      };

      let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
      let queuedStateResponse: DashboardSnapshot | null = null;
      let esInstances: Array<{
        onopen?: () => void;
        onmessage?: (evt: { data: string }) => void;
        onerror?: () => void;
        close: () => void;
      }> = [];
      let deferNextStateFetch = false;
      let deferredStateResolvers: Array<(snap: DashboardSnapshot) => void> = [];

      class FakeEventSource {
        onmessage?: (evt: { data: string }) => void;
        onopen?: () => void;
        onerror?: () => void;
        constructor(_url: string) {
          esInstances.push(this);
        }
        close(): void {}
      }

      const sandbox = {
        document: {
          getElementById: getEl,
          querySelector: (selector: string) =>
            selector === 'meta[name="ops-token"]'
              ? { getAttribute: (name: string) => (name === 'content' ? 'client-meta-token-123456' : null) }
              : null,
          querySelectorAll: () => [],
          createElement: (tag: string) => getEl(`created-${tag}-${Math.random()}`),
          createTextNode: (t: string) => ({ textContent: t }),
        },
        fetch: async (url: string, init?: RequestInit) => {
          fetchCalls.push({ url, init });
          if (url === '/api/override') {
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, action: 'pause_auto', message: 'Paused' }),
            };
          }
          if (url === '/api/state') {
            if (deferNextStateFetch) {
              deferNextStateFetch = false;
              const snap = await new Promise<DashboardSnapshot>((resolve) => {
                deferredStateResolvers.push(resolve);
              });
              return {
                ok: true,
                status: 200,
                json: async () => snap,
              };
            }
            return {
              ok: true,
              status: 200,
              json: async () => queuedStateResponse,
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        },
        EventSource: FakeEventSource,
        setTimeout: () => 1,
        clearTimeout: () => {},
        console,
        Date,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Set,
        Map,
        JSON,
      };

      // Trigger manual override via auto-mode-toggle click handler
      let clickHandler: (() => void) | undefined;
      const toggleBtn = {
        ...getEl('auto-mode-toggle'),
        addEventListener: (evt: string, fn: () => void) => {
          if (evt === 'click') clickHandler = fn;
        },
      };
      elements.set('auto-mode-toggle', toggleBtn);

      let retryHandler: (() => void) | undefined;
      const retryBtn = {
        ...getEl('retry-connect-btn'),
        addEventListener: (evt: string, fn: () => void) => {
          if (evt === 'click') retryHandler = fn;
        },
      };
      elements.set('retry-connect-btn', retryBtn);

      vm.runInNewContext(appJs, sandbox, { filename: 'public/app.js' });
      expect(esInstances.length).toBe(1);
      const es1 = esInstances[0]!;
      es1.onopen?.();

      // Deliver SSE snapshot at run-1, rev 10, event 10, T2
      es1.onmessage!({
        data: JSON.stringify(
          makeSnapshot({
            runId: 'run-1',
            stateRevision: 10,
            hotelTime: '10:00',
            lastEventId: 10,
            updatedAt: '2026-12-26T10:00:10.000Z',
          }),
        ),
      });
      expect(getEl('hotel-clock').textContent).toBe('10:00');

      // Stale /api/state response (lower stateRevision) must be discarded even with newer updatedAt
      queuedStateResponse = makeSnapshot({
        runId: 'run-1',
        stateRevision: 9,
        hotelTime: '09:00',
        lastEventId: 12,
        updatedAt: '2026-12-26T10:00:20.000Z',
      });
      clickHandler!();
      await new Promise((r) => setTimeout(r, 20));

      const overrideCall = fetchCalls.find((c) => c.url === '/api/override');
      expect(overrideCall).toBeDefined();
      expect((overrideCall!.init?.headers as Record<string, string>)['X-Ops-Token']).toBe(
        'client-meta-token-123456',
      );
      expect(getEl('hotel-clock').textContent).toBe('10:00');

      // Equal stateRevision /api/state response must also be discarded
      queuedStateResponse = makeSnapshot({
        runId: 'run-1',
        stateRevision: 10,
        hotelTime: '09:30',
        lastEventId: 10,
        updatedAt: '2026-12-26T10:00:10.000Z',
      });
      clickHandler!();
      await new Promise((r) => setTimeout(r, 20));
      expect(getEl('hotel-clock').textContent).toBe('10:00');

      // Higher stateRevision at the EXACT same updatedAt and lastEventId must render
      queuedStateResponse = makeSnapshot({
        runId: 'run-1',
        stateRevision: 11,
        hotelTime: '10:01',
        lastEventId: 10,
        updatedAt: '2026-12-26T10:00:10.000Z',
      });
      clickHandler!();
      await new Promise((r) => setTimeout(r, 20));
      expect(getEl('hotel-clock').textContent).toBe('10:01');

      // Same-generation SSE message with higher stateRevision at equal timestamp must render
      es1.onmessage!({
        data: JSON.stringify(
          makeSnapshot({
            runId: 'run-1',
            stateRevision: 12,
            hotelTime: '10:02',
            lastEventId: 10,
            updatedAt: '2026-12-26T10:00:10.000Z',
          }),
        ),
      });
      expect(getEl('hotel-clock').textContent).toBe('10:02');

      // Same-generation lower stateRevision SSE message must be ignored
      es1.onmessage!({
        data: JSON.stringify(
          makeSnapshot({
            runId: 'run-1',
            stateRevision: 11,
            hotelTime: '09:59',
            lastEventId: 10,
            updatedAt: '2026-12-26T10:00:10.000Z',
          }),
        ),
      });
      expect(getEl('hotel-clock').textContent).toBe('10:02');

      // Start a deferred /api/state fetch under streamGeneration 1
      deferNextStateFetch = true;
      clickHandler!();
      await new Promise((r) => setTimeout(r, 10));
      expect(deferredStateResolvers).toHaveLength(1);

      // Reconnect SSE (new streamGeneration 2) and deliver run-2
      retryHandler!();
      expect(esInstances.length).toBe(2);
      const es2 = esInstances[1]!;
      es2.onopen?.();
      es2.onmessage!({
        data: JSON.stringify(
          makeSnapshot({
            runId: 'run-2',
            stateRevision: 1,
            hotelTime: '06:00',
            lastEventId: 0,
            updatedAt: '2026-12-26T06:00:00.000Z',
          }),
        ),
      });
      expect(getEl('hotel-clock').textContent).toBe('06:00');
      expect(getEl('run-id-badge').textContent).toBe('RUN run-2');

      // Old closed stream message must be ignored
      es1.onmessage!({
        data: JSON.stringify(
          makeSnapshot({
            runId: 'run-1',
            stateRevision: 99,
            hotelTime: '21:00',
            lastEventId: 99,
            updatedAt: '2026-12-26T21:00:00.000Z',
          }),
        ),
      });
      expect(getEl('hotel-clock').textContent).toBe('06:00');
      expect(getEl('run-id-badge').textContent).toBe('RUN run-2');

      // Now resolve the deferred prior-run /api/state response from streamGeneration 1 -> MUST be discarded!
      deferredStateResolvers.shift()!(
        makeSnapshot({
          runId: 'run-prior',
          stateRevision: 99,
          hotelTime: '20:30',
          lastEventId: 99,
          updatedAt: '2026-12-26T20:30:00.000Z',
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(getEl('hotel-clock').textContent).toBe('06:00');
      expect(getEl('run-id-badge').textContent).toBe('RUN run-2');

      // Different runId fetched within the CURRENT streamGeneration 2 must replace cleanly
      queuedStateResponse = makeSnapshot({
        runId: 'run-3',
        stateRevision: 1,
        hotelTime: '06:15',
        lastEventId: 1,
        updatedAt: '2026-12-26T06:15:00.000Z',
      });
      clickHandler!();
      await new Promise((r) => setTimeout(r, 20));
      expect(getEl('hotel-clock').textContent).toBe('06:15');
      expect(getEl('run-id-badge').textContent).toBe('RUN run-3');
    });
  });
});
