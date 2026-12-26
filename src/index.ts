import { DeepSeekClient } from './ai/deepseekClient.js';
import { createHybridAiService } from './ai/noticePlanner.js';
import { HotelApiClient } from './api/hotelClient.js';
import { loadConfig, redactSecrets, toSafeConfig } from './config.js';
import { HotelEngine } from './engine/hotelEngine.js';
import { ResourceScheduler } from './planner/resourceScheduler.js';
import { RoomSolver } from './planner/roomSolver.js';
import { OpsServer } from './server/opsServer.js';
import { HotelStateStore } from './state/hotelState.js';
import { PersistenceManager } from './state/persistence.js';

let activeSecrets: Array<string | undefined> = [
  process.env.AZZURO_HOTEL_API_KEY,
  process.env.HOTEL_API_KEY,
  process.env.DEEPSEEK_API_KEY,
];

async function main(): Promise<void> {
  const config = loadConfig();

  if (!config.hotelApiKey) {
    process.stderr.write(
      'Missing required environment variable AZZURO_HOTEL_API_KEY (or HOTEL_API_KEY). Set it in your environment or .env before starting.\n',
    );
    process.exit(1);
  }

  const secretsToRedact = [
    config.hotelApiKey,
    config.deepseekApiKey,
    process.env.AZZURO_HOTEL_API_KEY,
    process.env.HOTEL_API_KEY,
    process.env.DEEPSEEK_API_KEY,
  ];
  activeSecrets = secretsToRedact;
  const persistence = new PersistenceManager({
    dataDir: config.dataDir,
    runsDir: config.runsDir,
    secretsToRedact,
  });

  const client = new HotelApiClient({
    baseUrl: config.hotelApiBaseUrl,
    apiKey: config.hotelApiKey,
    maxPerSec: config.rateLimitMaxPerSec,
    secretsToRedact,
  });

  const deepseek = new DeepSeekClient({
    apiKey: config.deepseekApiKey,
    baseUrl: config.deepseekBaseUrl,
    model: config.deepseekModel,
    timeoutMs: config.llmTimeoutMs,
  });

  const ai = createHybridAiService(deepseek);
  const state = new HotelStateStore();
  const solver = new RoomSolver();
  const scheduler = new ResourceScheduler();

  const engine = new HotelEngine({
    config,
    client,
    state,
    persistence,
    ai,
    solver,
    scheduler,
  });

  const opsServer = new OpsServer({
    ops: engine,
    host: '127.0.0.1',
    port: config.opsPort,
    secretsToRedact,
  });

  const address = await opsServer.start();
  const safeConfig = toSafeConfig(config);

  process.stdout.write(
    [
      '=== Azzurro Hotel Operations Engine ===',
      `Dashboard URL : ${redactSecrets(address.url, secretsToRedact)}`,
      `Run ID        : ${redactSecrets(engine.runId, secretsToRedact)}`,
      `Config        : ${redactSecrets(JSON.stringify(safeConfig), secretsToRedact)}`,
      ...(config.deepseekApiKey
        ? []
        : [
            'Notice        : DEEPSEEK_API_KEY is not set; running with deterministic AI fallbacks.',
          ]),
      '=======================================\n',
    ].join('\n'),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`\nReceived ${signal}; shutting down cleanly...\n`);
    try {
      await engine.stop();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error stopping engine: ${redactSecrets(msg, secretsToRedact)}\n`);
    }
    try {
      await opsServer.stop();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error stopping OpsServer: ${redactSecrets(msg, secretsToRedact)}\n`);
    }
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await engine.start();
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message || err.name : String(err);
  process.stderr.write(`Fatal error: ${redactSecrets(msg, activeSecrets)}\n`);
  process.exit(1);
});
