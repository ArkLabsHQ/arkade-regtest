import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Use the producer's own config parser, database schema and card signer.
export async function prepareTaxiMarket({ solverRoot, solverEnv, feedUrl, relayUrl, assetId }) {
  const fromSolver = (path) => import(pathToFileURL(resolve(solverRoot, 'packages', path)).href);
  const [{ loadConfig, readDocument, legacyEnvNames }, { AdminStore }, { resolveDbLayout }, { DEFAULT_SERVING }] =
    await Promise.all([
      fromSolver('solver-app/dist/config/load.js'),
      fromSolver('solver-app/dist/admin/db.js'),
      fromSolver('solver-corridors/dist/db/layout.js'),
      fromSolver('solver-core/dist/core/assetMarketConfig.js'),
    ]);
  const config = loadConfig({ env: solverEnv });
  assert.equal(config.network, 'regtest');
  assert.equal(solverEnv.TAXI_RECEIVER_ALLOW_PRIVATE, '1');
  assert.match(assetId, /^[0-9a-f]{68}$/);
  assert(config.assetRfqTokens.some((token) => token.symbol === 'ARFQ' && token.assetId === assetId));
  const adminPath = resolveDbLayout(config.swapDbPath).admin;
  await mkdir(dirname(adminPath), { recursive: true });
  const admin = await AdminStore.open(adminPath);
  try {
    await admin.putMarket({
      ...DEFAULT_SERVING,
      symbol: 'ARFQ',
      base: null,
      quote: assetId,
      baseDecimals: 8,
      quoteDecimals: 0,
      feedUrl,
      pricePath: '/price',
      toleranceBps: 0,
      feeBps: 0,
      sellBase: { min: 1n, max: 1_000_000_000n },
      buyBase: { min: 1n, max: 1_000_000_000n },
      enabled: true,
    });
  } finally {
    await admin.close();
  }

  const document = readDocument(solverEnv);
  const env = {
    ...process.env,
    ...solverEnv,
    SOLVER_CONFIG: undefined,
    SOLVER_CONFIG_JSON: JSON.stringify({ ...document, relay: { ...document.relay, url: relayUrl, cardRelays: [] } }),
  };
  for (const name of legacyEnvNames(env)) delete env[name];
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['packages/solver-app/dist/cli.js', 'card', config.solverName],
    {
      cwd: solverRoot,
      windowsHide: true,
      timeout: 60_000,
      env,
    },
  );
  return stdout;
}
