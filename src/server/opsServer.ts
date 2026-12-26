import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { sanitizeValueForEgress } from '../config.js';
import {
  type DashboardSnapshot,
  type IOpsControl,
  ManualActionRequestSchema,
} from '../types/contracts.js';

const MAX_BODY_BYTES = 64 * 1024; // 64 KB
const SSE_KEEPALIVE_MS = 15_000;
const DEFAULT_MAX_SSE_CLIENTS = 16;
const DEFAULT_SSE_DRAIN_TIMEOUT_MS = 5_000;
const MIN_AUTH_TOKEN_LENGTH = 16;
const LOOPBACK_IPV4 = '127.0.0.1';

const DEFAULT_PUBLIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public',
);

interface StaticAsset {
  filename: string;
  contentType: string;
}

const STATIC_ROUTES: Readonly<Record<string, StaticAsset>> = {
  '/': { filename: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { filename: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { filename: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { filename: 'app.js', contentType: 'application/javascript; charset=utf-8' },
};

const API_CSP =
  "default-src 'none'; frame-ancestors 'none'";
const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export interface OpsServerOptions {
  ops: IOpsControl;
  port?: number;
  host?: string;
  publicDir?: string;
  authToken?: string;
  secretsToRedact?: Array<string | undefined>;
  maxSseClients?: number;
  sseDrainTimeoutMs?: number;
}

export interface OpsServerAddress {
  host: string;
  port: number;
  url: string;
}

interface SseClient {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  waitingForDrain: boolean;
  pendingFrame: string | null;
  drainTimer: ReturnType<typeof setTimeout> | null;
  cleaned: boolean;
  onClose: () => void;
  onError: () => void;
  onDrain: () => void;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class OpsServer {
  private readonly ops: IOpsControl;
  private readonly host: string;
  private readonly port: number;
  private readonly publicDir: string;
  private readonly authToken: string;
  private readonly secretsToRedact: Array<string | undefined>;
  private readonly maxSseClients: number;
  private readonly sseDrainTimeoutMs: number;

  private server: http.Server | null = null;
  private actualAddress: OpsServerAddress | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly sseClients = new Set<SseClient>();
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private stopping = false;

  constructor(options: OpsServerOptions) {
    const host = options.host ?? LOOPBACK_IPV4;
    if (host !== LOOPBACK_IPV4) {
      throw new Error(
        `OpsServer must bind strictly to ${LOOPBACK_IPV4}; received "${host}"`,
      );
    }

    const port = options.port ?? 4310;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid OpsServer port: ${port}`);
    }

    let authToken: string;
    if (options.authToken !== undefined) {
      if (typeof options.authToken !== 'string' || options.authToken.length < MIN_AUTH_TOKEN_LENGTH) {
        throw new Error(
          `OpsServer authToken must be a string with length >= ${MIN_AUTH_TOKEN_LENGTH}`,
        );
      }
      authToken = options.authToken;
    } else {
      authToken = randomBytes(24).toString('hex');
    }

    const maxSseClients = options.maxSseClients ?? DEFAULT_MAX_SSE_CLIENTS;
    if (!Number.isInteger(maxSseClients) || maxSseClients < 1) {
      throw new Error(`Invalid maxSseClients: ${maxSseClients}`);
    }

    const sseDrainTimeoutMs = options.sseDrainTimeoutMs ?? DEFAULT_SSE_DRAIN_TIMEOUT_MS;
    if (!Number.isInteger(sseDrainTimeoutMs) || sseDrainTimeoutMs < 1) {
      throw new Error(`Invalid sseDrainTimeoutMs: ${sseDrainTimeoutMs}`);
    }

    this.ops = options.ops;
    this.host = host;
    this.port = port;
    this.publicDir = path.resolve(options.publicDir ?? DEFAULT_PUBLIC_DIR);
    this.authToken = authToken;
    this.secretsToRedact = [...(options.secretsToRedact ?? []), this.authToken];
    this.maxSseClients = maxSseClients;
    this.sseDrainTimeoutMs = sseDrainTimeoutMs;
  }

  getAuthToken(): string {
    return this.authToken;
  }

  async start(): Promise<OpsServerAddress> {
    if (this.host !== LOOPBACK_IPV4) {
      throw new Error(
        `OpsServer must bind strictly to ${LOOPBACK_IPV4}; received "${this.host}"`,
      );
    }

    if (this.actualAddress) {
      return this.actualAddress;
    }
    this.stopping = false;

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            ok: false,
            error: 'Internal server error',
          });
        } else if (!res.destroyed) {
          res.end();
        }
      });
    });

    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => {
        this.sockets.delete(socket);
      });
    });

    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.removeListener('listening', onListening);
        this.server = null;
        reject(err);
      };
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, LOOPBACK_IPV4);
    });

    const addr = server.address();
    if (typeof addr !== 'object' || addr === null || addr.address !== LOOPBACK_IPV4) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      this.server = null;
      throw new Error(
        `OpsServer refused non-${LOOPBACK_IPV4} bound address: ${typeof addr === 'object' && addr ? addr.address : String(addr)}`,
      );
    }

    const boundPort = addr.port;
    this.actualAddress = {
      host: LOOPBACK_IPV4,
      port: boundPort,
      url: `http://${LOOPBACK_IPV4}:${boundPort}`,
    };

    return this.actualAddress;
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    this.stopSseInfrastructure();

    for (const client of Array.from(this.sseClients)) {
      this.cleanupSseClient(client, true);
    }
    this.sseClients.clear();

    const server = this.server;
    this.server = null;
    this.actualAddress = null;

    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections?.();
      for (const socket of this.sockets) {
        socket.destroy();
      }
      this.sockets.clear();
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.applyBaseHeaders(res);

    if (!this.isValidHostHeader(req)) {
      this.sendJson(res, 403, { ok: false, error: 'Forbidden' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';

    let pathname: string;
    try {
      const parsed = new URL(rawUrl, `http://${LOOPBACK_IPV4}`);
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      this.sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      return;
    }

    if (this.hasUnsafePath(pathname)) {
      this.sendJson(res, 400, { ok: false, error: 'Invalid path' });
      return;
    }

    const staticAsset = STATIC_ROUTES[pathname];
    if (staticAsset) {
      if (method !== 'GET' && method !== 'HEAD') {
        this.sendMethodNotAllowed(res, 'GET, HEAD');
        return;
      }
      await this.serveStaticAsset(res, staticAsset, method === 'HEAD');
      return;
    }

    switch (pathname) {
      case '/api/health': {
        if (method !== 'GET' && method !== 'HEAD') {
          this.sendMethodNotAllowed(res, 'GET, HEAD');
          return;
        }
        const snap = this.ops.getSnapshot();
        this.sendJson(
          res,
          200,
          {
            ok: true,
            hotelTime: snap.hotelTime,
            running: snap.running,
            finished: snap.finished,
            autoMode: snap.autoMode,
            llm: {
              enabled: snap.llm.enabled,
              circuitState: snap.llm.circuitState,
            },
          },
          method === 'HEAD',
        );
        return;
      }

      case '/api/state': {
        if (method !== 'GET' && method !== 'HEAD') {
          this.sendMethodNotAllowed(res, 'GET, HEAD');
          return;
        }
        const snapshot = this.ops.getSnapshot();
        this.sendJson(res, 200, this.sanitizeSnapshot(snapshot), method === 'HEAD');
        return;
      }

      case '/api/stream': {
        if (method !== 'GET') {
          this.sendMethodNotAllowed(res, 'GET');
          return;
        }
        this.handleSseStream(req, res);
        return;
      }

      case '/api/override': {
        if (method !== 'POST') {
          this.sendMethodNotAllowed(res, 'POST');
          return;
        }
        await this.handleOverride(req, res);
        return;
      }

      default: {
        this.sendJson(res, 404, { ok: false, error: 'Not found' });
        return;
      }
    }
  }

  private countHeader(req: http.IncomingMessage, lowerName: string): number {
    let count = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === lowerName) {
        count += 1;
      }
    }
    return count;
  }

  private isValidHostHeader(req: http.IncomingMessage): boolean {
    if (!this.actualAddress) return false;
    if (this.countHeader(req, 'host') !== 1) return false;
    return req.headers.host === `${LOOPBACK_IPV4}:${this.actualAddress.port}`;
  }

  private hasJsonContentType(req: http.IncomingMessage): boolean {
    const raw = req.headers['content-type'];
    if (typeof raw !== 'string') return false;
    const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase();
    return mediaType === 'application/json';
  }

  private isValidOriginHeader(req: http.IncomingMessage): boolean {
    const originCount = this.countHeader(req, 'origin');
    if (originCount === 0) return true;
    if (originCount > 1) return false;
    if (!this.actualAddress) return false;
    return req.headers.origin === this.actualAddress.url;
  }

  private hasValidOpsToken(req: http.IncomingMessage): boolean {
    if (this.countHeader(req, 'x-ops-token') !== 1) return false;
    const headerVal = req.headers['x-ops-token'];
    if (typeof headerVal !== 'string' || headerVal.length === 0) return false;
    const provided = Buffer.from(headerVal, 'utf8');
    const expected = Buffer.from(this.authToken, 'utf8');
    if (provided.byteLength !== expected.byteLength) return false;
    return timingSafeEqual(provided, expected);
  }

  private sanitizeSnapshot(snapshot: DashboardSnapshot): unknown {
    return sanitizeValueForEgress(snapshot, this.secretsToRedact);
  }

  private formatSseSnapshot(snapshot: DashboardSnapshot): string {
    return `data: ${JSON.stringify(this.sanitizeSnapshot(snapshot))}\n\n`;
  }

  private hasUnsafePath(pathname: string): boolean {
    if (pathname.includes('\0') || pathname.includes('\\')) return true;
    const segments = pathname.split('/');
    return segments.some((seg) => seg === '..');
  }

  private async serveStaticAsset(
    res: http.ServerResponse,
    asset: StaticAsset,
    headOnly: boolean,
  ): Promise<void> {
    let realPublicRoot: string;
    let realTarget: string;
    try {
      realPublicRoot = await realpath(this.publicDir);
      const candidate = path.resolve(realPublicRoot, asset.filename);
      const prefix = realPublicRoot.endsWith(path.sep)
        ? realPublicRoot
        : `${realPublicRoot}${path.sep}`;
      if (!candidate.startsWith(prefix)) {
        this.sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return;
      }
      realTarget = await realpath(candidate);
      if (!realTarget.startsWith(prefix)) {
        this.sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return;
      }
    } catch {
      this.sendJson(res, 404, { ok: false, error: 'Static asset not found' });
      return;
    }

    let content: Buffer;
    try {
      content = await readFile(realTarget);
    } catch {
      this.sendJson(res, 404, { ok: false, error: 'Static asset not found' });
      return;
    }

    const isHtml = asset.filename.endsWith('.html');
    if (isHtml) {
      const html = content.toString('utf8');
      const metaTag = `<meta name="ops-token" content="${escapeHtmlAttr(this.authToken)}" />`;
      const injected = /<\/head>/i.test(html)
        ? html.replace(/<\/head>/i, (match) => `${metaTag}\n  ${match}`)
        : `${metaTag}\n${html}`;
      content = Buffer.from(injected, 'utf8');
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', asset.contentType);
    res.setHeader('Content-Length', String(content.byteLength));
    res.setHeader('Cache-Control', isHtml ? 'no-store' : 'no-cache');
    if (isHtml) {
      res.setHeader('Content-Security-Policy', HTML_CSP);
    }
    if (headOnly) {
      res.end();
      return;
    }
    res.end(content);
  }

  private handleSseStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.stopping) {
      this.sendJson(res, 503, { ok: false, error: 'Server shutting down' });
      return;
    }

    if (this.sseClients.size >= this.maxSseClients) {
      this.sendJson(res, 503, { ok: false, error: 'Too many SSE clients' });
      return;
    }

    // Prepare and redact initial snapshot before flushing 200 event-stream headers,
    // so exceptions return a generic 500 JSON response without leaking details.
    const initialFrame = this.formatSseSnapshot(this.ops.getSnapshot());

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Content-Security-Policy', API_CSP);
    res.flushHeaders();

    const client: SseClient = {
      req,
      res,
      waitingForDrain: false,
      pendingFrame: null,
      drainTimer: null,
      cleaned: false,
      onClose: () => {
        this.cleanupSseClient(client);
      },
      onError: () => {
        this.cleanupSseClient(client, true);
      },
      onDrain: () => {
        this.handleSseDrain(client);
      },
    };

    this.sseClients.add(client);
    req.once('close', client.onClose);
    res.once('close', client.onClose);
    res.once('error', client.onError);
    this.ensureSseInfrastructure();

    this.writeSseFrame(client, initialFrame, 'snapshot');
  }

  private clearDrainTimer(client: SseClient): void {
    if (client.drainTimer) {
      clearTimeout(client.drainTimer);
      client.drainTimer = null;
    }
  }

  private cleanupSseClient(client: SseClient, destroy = false): void {
    if (client.cleaned) return;
    client.cleaned = true;

    this.clearDrainTimer(client);
    client.waitingForDrain = false;
    client.pendingFrame = null;

    client.req.removeListener('close', client.onClose);
    client.res.removeListener('close', client.onClose);
    client.res.removeListener('error', client.onError);
    client.res.removeListener('drain', client.onDrain);

    this.sseClients.delete(client);

    try {
      if (destroy) {
        if (!client.res.destroyed) {
          client.res.destroy();
        }
      } else if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.end();
      }
    } catch {
      // Ignore teardown errors on disconnected streams.
    }

    if (this.sseClients.size === 0) {
      this.stopSseInfrastructure();
    }
  }

  private handleSseDrain(client: SseClient): void {
    client.waitingForDrain = false;
    this.clearDrainTimer(client);

    if (client.cleaned || client.res.destroyed || client.res.writableEnded) {
      this.cleanupSseClient(client);
      return;
    }

    if (client.pendingFrame !== null) {
      const nextFrame = client.pendingFrame;
      client.pendingFrame = null;
      this.writeSseFrame(client, nextFrame, 'snapshot');
    }
  }

  private writeSseFrame(
    client: SseClient,
    frame: string,
    kind: 'snapshot' | 'keepalive',
  ): void {
    if (client.cleaned || client.res.destroyed || client.res.writableEnded) {
      this.cleanupSseClient(client);
      return;
    }

    if (client.waitingForDrain) {
      if (kind === 'snapshot') {
        // Coalesce older queued snapshots; keep only the latest snapshot frame.
        client.pendingFrame = frame;
      }
      return;
    }

    let ok: boolean;
    try {
      ok = client.res.write(frame);
    } catch {
      this.cleanupSseClient(client, true);
      return;
    }

    if (client.cleaned) return;

    if (!ok) {
      client.waitingForDrain = true;
      client.res.once('drain', client.onDrain);
      this.clearDrainTimer(client);
      client.drainTimer = setTimeout(() => {
        if (client.waitingForDrain) {
          this.cleanupSseClient(client, true);
        }
      }, this.sseDrainTimeoutMs);
      client.drainTimer.unref?.();
    }
  }

  private ensureSseInfrastructure(): void {
    if (!this.unsubscribe) {
      this.unsubscribe = this.ops.subscribe((snapshot) => {
        this.broadcastSnapshot(snapshot);
      });
    }
    if (!this.keepaliveTimer) {
      this.keepaliveTimer = setInterval(() => {
        for (const client of Array.from(this.sseClients)) {
          this.writeSseFrame(client, ': keepalive\n\n', 'keepalive');
        }
      }, SSE_KEEPALIVE_MS);
      this.keepaliveTimer.unref?.();
    }
  }

  private stopSseInfrastructure(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  private broadcastSnapshot(snapshot: DashboardSnapshot): void {
    if (this.sseClients.size === 0) return;
    const payload = this.formatSseSnapshot(snapshot);
    for (const client of Array.from(this.sseClients)) {
      this.writeSseFrame(client, payload, 'snapshot');
    }
  }

  private async handleOverride(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.hasJsonContentType(req)) {
      this.sendJson(res, 415, { ok: false, error: 'Unsupported Media Type' });
      return;
    }

    if (!this.isValidOriginHeader(req)) {
      this.sendJson(res, 403, { ok: false, error: 'Forbidden' });
      return;
    }

    if (!this.hasValidOpsToken(req)) {
      this.sendJson(res, 403, { ok: false, error: 'Forbidden' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await this.readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.setHeader('Connection', 'close');
        this.sendJson(res, 413, { ok: false, error: 'Request body exceeds limit' });
        return;
      }
      this.sendJson(res, 400, { ok: false, error: 'Failed to read request body' });
      return;
    }

    if (rawBody.trim().length === 0) {
      this.sendJson(res, 400, { ok: false, error: 'Request body must not be empty' });
      return;
    }

    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      this.sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }

    const parsed = ManualActionRequestSchema.safeParse(json);
    if (!parsed.success) {
      this.sendJson(res, 400, {
        ok: false,
        error: 'Invalid manual action request',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          code: issue.code,
        })),
      });
      return;
    }

    try {
      const result = await this.ops.handleManualAction(parsed.data);
      this.sendJson(
        res,
        result.ok ? 200 : 422,
        sanitizeValueForEgress(result, this.secretsToRedact),
      );
    } catch {
      this.sendJson(res, 500, {
        ok: false,
        error: 'Internal server error',
      });
    }
  }

  private readJsonBody(req: http.IncomingMessage, limitBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
        reject(err);
      };

      const onData = (chunk: Buffer | string): void => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        totalBytes += buf.byteLength;
        if (totalBytes > limitBytes) {
          req.pause();
          fail(new PayloadTooLargeError(`Request body exceeds ${limitBytes} byte limit`));
          return;
        }
        chunks.push(buf);
      };

      const onEnd = (): void => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      };

      const onError = (err: Error): void => {
        fail(err);
      };

      req.on('data', onData);
      req.once('end', onEnd);
      req.once('error', onError);
    });
  }

  private applyBaseHeaders(res: http.ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }

  private sendMethodNotAllowed(res: http.ServerResponse, allow: string): void {
    res.setHeader('Allow', allow);
    this.sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  }

  private sendJson(
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    headOnly = false,
  ): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(body.byteLength));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', API_CSP);
    if (headOnly) {
      res.end();
      return;
    }
    res.end(body);
  }
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}
