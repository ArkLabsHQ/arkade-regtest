import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseEnvFile } from './env.mjs';
import { prepareTaxiMarket } from './setup/taxi-market.mjs';

const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const execute = promisify(execFile);
const allocatedPorts = new Set(['60413', '60423', '60432', '60433']);
const secretKeyPattern = /SECRET|PASSWORD|PRIVKEY|MNEMONIC|SIGNER_KEY/;
let activeRun;

export function redact(text, secrets = []) {
  let output = String(text ?? '');
  const values = typeof secrets === 'string' ? [secrets] : [...secrets];
  for (const secret of values.filter(Boolean).sort((a, b) => String(b).length - String(a).length)) {
    output = output.split(String(secret)).join('[redacted]');
  }
  return output.replace(
    /("?(?:private_key|mnemonic|seed|password|secret_key)"?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,}]+)/gi,
    '$1"[redacted]"',
  );
}

export async function appendEvidence(file, text, secrets = []) {
  await appendFile(file, `${redact(text, secrets)}\n`);
}

export async function port(preferred = 0) {
  if (preferred && allocatedPorts.has(String(preferred))) {
    throw new Error(`Required native port ${preferred} is unavailable`);
  }
  const server = createServer();
  try {
    await new Promise((done, reject) => {
      server.once('error', reject);
      server.listen(preferred, '127.0.0.1', done);
    });
  } catch (error) {
    if (preferred) throw new Error(`Required native port ${preferred} is unavailable`, { cause: error });
    throw error;
  }
  const value = server.address().port;
  await new Promise((done) => server.close(() => done()));
  if (allocatedPorts.has(String(value))) return port();
  allocatedPorts.add(String(value));
  return String(value);
}

export async function cleanupOwnedStages({
  before = [],
  context,
  closeFeed,
  saveLogs,
  relayStarted = false,
  captureLogs,
  cleanRelay,
  cleanInfra,
  cleanImages,
  secrets = [],
} = {}) {
  const failures = [];
  const stages = [
    ...before,
    ...(context ? [() => context.wallet.dispose(), () => context.close()] : []),
    closeFeed,
    saveLogs,
    captureLogs,
    ...(relayStarted ? [cleanRelay] : []),
    cleanInfra,
    cleanImages,
  ];
  for (const stage of stages.filter(Boolean)) {
    try {
      await stage();
    } catch (error) {
      failures.push(redact(error?.message ?? String(error), secrets));
    }
  }
  return failures;
}

async function privateEnv(file, values) {
  const text = Object.entries(values)
    .map(([key, value]) => {
      assert.equal(typeof value, 'string', `Unsupported private env value for ${key}`);
      assert(!/['\r\n]/.test(value), `Unsupported private env value for ${key}`);
      return `${key}='${value}'`;
    })
    .join('\n');
  await writeFile(file, text, { mode: 0o600 });
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise((done) => setTimeout(done, 10_000).unref())]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await exited;
}

function composeArgs(namespace, args) {
  return [
    'compose',
    '-p',
    namespace,
    '-f',
    resolve(moduleRoot, 'docker/compose.base.yml'),
    '-f',
    resolve(moduleRoot, 'docker/compose.ark.yml'),
    '-f',
    resolve(moduleRoot, 'docker/compose.evm.yml'),
    '--profile',
    '*',
    ...args,
  ];
}

function createRun({ workspaceRoot, solverRoot, taxiRoot, executeCommand = execute }) {
  const namespace = `taxi-native-${randomUUID().slice(0, 8)}`;
  const root = resolve(workspaceRoot, '.local-tests', namespace);
  const run = {
    workspaceRoot,
    executeCommand,
    solverRoot,
    taxiRoot,
    namespace,
    root,
    evidence: resolve(workspaceRoot, '.local-tests/native-evidence', namespace),
    stateFile: resolve(workspaceRoot, '.local-tests/native-ci-state.json'),
    secrets: new Set(),
    env: { ...process.env },
    relayFile: null,
    relayStarted: false,
    started: false,
    taxiStarted: false,
    imagesAttempted: false,
    ownsRoot: false,
    daemon: null,
    daemonOutput: '',
    daemonError: null,
    feed: null,
    context: null,
    contextCleanup: null,
    cleanupHooks: [],
    cleanupPromise: null,
    abortController: new AbortController(),
    detachSignals() {},
  };
  run.runCommand = (name, command, args, options = {}) => runCommand(run, name, command, args, options);
  run.disposeContext = () => disposeContext(run);
  run.cleanup = () => (run.cleanupPromise ??= cleanRun(run));
  return run;
}

async function disposeContext(run) {
  if (!run.context) return [];
  run.contextCleanup ??= cleanupOwnedStages({ context: run.context, secrets: run.secrets }).then((failures) => {
    run.context = null;
    return failures;
  });
  return run.contextCleanup;
}

async function runCommand(run, name, command, args, options = {}) {
  const windowsPnpm = process.platform === 'win32' && command === 'pnpm';
  if (windowsPnpm) {
    assert(
      args.every((arg) => /^[A-Za-z0-9 _:.=/-]+$/.test(arg)),
      'Unsafe pnpm shell argument',
    );
    args = args.map((arg) => `"${arg}"`);
  }
  try {
    const result = await run.executeCommand(command, args, {
      cwd: run.workspaceRoot,
      env: run.env,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      shell: windowsPnpm,
      signal: run.cleanupStarted ? undefined : run.abortController.signal,
      ...options,
    });
    await appendEvidence(resolve(run.evidence, `${name}.log`), `${result.stdout}\n${result.stderr}`, run.secrets);
    return result.stdout;
  } catch (error) {
    await appendEvidence(resolve(run.evidence, `${name}.log`), `${error.stdout ?? ''}\n${error.stderr ?? ''}`, run.secrets);
    throw new Error(`${name} failed (exit ${error.code ?? 'unknown'}); see sanitized evidence`);
  }
}

async function waitFor(run, name, check, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (run.daemonError || (run.daemon && (run.daemon.exitCode !== null || run.daemon.signalCode !== null))) {
      throw new Error('Native solver exited');
    }
    if (run.abortController.signal.aborted) throw new Error(`Interrupted while waiting for ${name}`);
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error(`Timed out waiting for ${name}`);
}

async function saveState(run, infrastructureEnv) {
  await writeFile(
    run.stateFile,
    JSON.stringify({
      namespace: run.namespace,
      root: run.root,
      relayFile: run.relayFile,
      infrastructureEnv,
      relayStarted: run.relayStarted,
      taxiStarted: run.taxiStarted,
      started: run.started,
    }),
    { mode: 0o600 },
  );
}

function attachSignals(run) {
  const handlers = new Map();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      if (run.abortController.signal.aborted) return;
      run.abortController.abort(signal);
      void run
        .cleanup()
        .catch((error) => console.error(redact(error?.message ?? String(error), run.secrets)))
        .finally(() => process.exit(1));
    };
    handlers.set(signal, handler);
    process.once(signal, handler);
  }
  run.detachSignals = () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
}

async function cleanRun(run) {
  run.cleanupStarted = true;
  const hooks = [...run.cleanupHooks].reverse();
  const failures = await cleanupOwnedStages({
    before: [
      () => mkdir(run.evidence, { recursive: true }),
      ...hooks,
      () => stopChild(run.daemon),
      async () => {
        const contextFailures = await disposeContext(run);
        if (contextFailures.length) throw new Error(contextFailures.join('; '));
      },
    ],
    closeFeed: run.feed
      ? () =>
          new Promise((done, reject) => {
            run.feed.closeAllConnections?.();
            run.feed.close((error) => (error ? reject(error) : done()));
          })
      : undefined,
    saveLogs: run.daemon
      ? async () => {
          await mkdir(run.evidence, { recursive: true });
          await writeFile(resolve(run.evidence, 'solver.log'), redact(run.daemonOutput, run.secrets));
        }
      : undefined,
    ...(run.started
      ? {
          relayStarted: run.relayStarted,
          captureLogs: () => run.runCommand('service-logs', 'docker', composeArgs(run.namespace, ['logs', '--no-color'])),
          cleanRelay:
            run.relayStarted && run.relayFile
              ? () =>
                  run.runCommand('relay-cleanup', 'docker', [
                    'compose',
                    '-p',
                    `${run.namespace}-relay`,
                    '-f',
                    run.relayFile,
                    'down',
                    '-v',
                    '--remove-orphans',
                  ])
              : undefined,
          cleanInfra: () => run.runCommand('infra-cleanup', 'docker', composeArgs(run.namespace, ['down', '-v', '--remove-orphans'])),
        }
      : {}),
    ...(run.imagesAttempted
      ? {
          cleanImages: async () => {
            const owned = [`${run.namespace}-taxi`, `${run.namespace}-nak`];
            const inventory = await run.runCommand('image-inventory', 'docker', [
              'image',
              'ls',
              '--format',
              '{{.Repository}}',
              '--filter',
              `reference=${run.namespace}-*`,
            ]);
            const remaining = owned.filter((image) => inventory.split(/\r?\n/).map((line) => line.trim()).includes(image));
            if (remaining.length) await run.runCommand('image-cleanup', 'docker', ['image', 'rm', ...remaining]);
          },
        }
      : {}),
    secrets: run.secrets,
  });
  if (failures.length) throw new Error(failures.join('; '));
  if (run.ownsRoot) {
    assert.match(run.namespace, /^taxi-native-[0-9a-f]{8}$/);
    assert.equal(run.root, resolve(run.workspaceRoot, '.local-tests', run.namespace));
    await rm(run.root, { recursive: true, force: true });
    run.ownsRoot = false;
  }
  if (run.started) await writeFile(run.stateFile, JSON.stringify({ complete: true }), { mode: 0o600 });
}

function validateState(state, workspaceRoot) {
  assert.equal(typeof state.namespace, 'string');
  assert.match(state.namespace, /^taxi-native-[0-9a-f]{8}$/);
  const root = resolve(workspaceRoot, '.local-tests', state.namespace);
  assert.equal(state.root, root);
  assert.equal(state.infrastructureEnv, resolve(root, 'infrastructure.env'));
  if (state.relayFile != null) assert.equal(state.relayFile, resolve(root, 'relay.json'));
  assert.equal(typeof state.relayStarted, 'boolean');
  assert.equal(typeof state.taxiStarted, 'boolean');
  if (state.started !== undefined) assert.equal(typeof state.started, 'boolean');
  return {
    namespace: state.namespace,
    root,
    relayFile: state.relayFile ?? null,
    infrastructureEnv: state.infrastructureEnv,
    relayStarted: state.relayStarted,
    taxiStarted: state.taxiStarted,
    started: state.started ?? true,
  };
}

export async function cleanupTaxiRfq() {
  if (activeRun) {
    await activeRun.cleanup();
    return true;
  }
  const workspaceRoot = process.cwd();
  const stateFile = resolve(workspaceRoot, '.local-tests/native-ci-state.json');
  let raw;
  try {
    raw = JSON.parse(await readFile(stateFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (raw?.complete === true) return false;
  const state = validateState(raw, workspaceRoot);
  const run = createRun({
    workspaceRoot,
    solverRoot: resolve(workspaceRoot, '.local-tests/native-solver'),
    taxiRoot: resolve(workspaceRoot, '.local-tests/native-taxi'),
  });
  Object.assign(run, state, {
    stateFile,
    evidence: resolve(workspaceRoot, '.local-tests/native-evidence', state.namespace),
    ownsRoot: true,
    started: state.started,
    taxiStarted: state.taxiStarted,
    imagesAttempted: true,
  });
  const infrastructure = parseEnvFile(state.infrastructureEnv);
  assert.equal(infrastructure.REGTEST_PROJECT, state.namespace);
  assert.equal(infrastructure.REGTEST_CONTAINER_PREFIX, `${state.namespace}-`);
  for (const [key, value] of Object.entries(infrastructure)) {
    if (value && secretKeyPattern.test(key)) run.secrets.add(value);
  }
  run.env = { ...run.env, ...infrastructure, TAXI_REGTEST_ENV_FILE: state.infrastructureEnv };
  await run.cleanup();
  return true;
}

async function setupRun(run, { prepare, run: executeRun }) {
  await mkdir(resolve(run.workspaceRoot, '.local-tests'), { recursive: true });
  await mkdir(run.root, { mode: 0o700 });
  run.ownsRoot = true;
  await mkdir(run.evidence, { recursive: true });

  const defaults = parseEnvFile(resolve(moduleRoot, '.env.defaults'));
  const taxi = parseEnvFile(resolve(moduleRoot, '.env.taxi'));
  const infra = {
    ...defaults,
    ...taxi,
    REGTEST_PROJECT: run.namespace,
    REGTEST_CONTAINER_PREFIX: `${run.namespace}-`,
  };
  for (const key of ['ARKD_IMAGE', 'ARKD_WALLET_IMAGE', 'ARKD_SIGNER_IMAGE', 'EMULATOR_IMAGE']) {
    assert.match(infra[key] ?? '', /\S/, `Missing pinned ${key}`);
  }
  infra.MEMPOOL_WEB_PORT = await port();
  for (const key of Object.keys(infra)) {
    if (key.endsWith('_PORT') && key !== 'MEMPOOL_WEB_PORT') infra[key] = await port();
  }
  infra.TAXI_OPERATOR_PRIVKEY = randomBytes(32).toString('hex');
  infra.ARKD_SIGNER_SECRET_KEY = randomBytes(32).toString('hex');
  infra.ARKD_PASSWORD = randomBytes(16).toString('hex');
  Object.assign(infra, {
    TAXI_IMAGE: `${run.namespace}-taxi`,
    REGTEST_PROFILES: 'taxi,emulator',
    ARKD_BIND_HOST: '127.0.0.1',
    MEMPOOL_DATABASE_ENABLED: 'false',
    TAXI_PUBLIC_ARKD_URL: `http://127.0.0.1:${infra.ARKD_PORT}`,
    TAXI_FLOAT_SATS: '3000000',
    TAXI_RECONCILE_INTERVAL_MS: '5000',
    // Advancing the regtest clock past a reclaim must leave the sender's change spendable.
    TAXI_COVENANT_DEADLINE_SECONDS: '14400',
    TAXI_OPERATOR_MIN_RESERVE_SATS: '10000',
    ARKD_SCHEDULER_TYPE: 'gocron',
    ARKD_SESSION_DURATION: '10',
    ARKD_ROUND_INTERVAL: '3',
    AUTOMINE_INTERVAL: '0',
  });
  for (const [key, value] of Object.entries(infra)) {
    if (value && secretKeyPattern.test(key)) run.secrets.add(value);
  }

  const infrastructureEnv = resolve(run.root, 'infrastructure.env');
  await privateEnv(infrastructureEnv, infra);
  run.env = { ...run.env, ...infra, TAXI_REGTEST_ENV_FILE: infrastructureEnv };

  run.imagesAttempted = true;
  await run.runCommand('taxi-build', 'docker', ['build', '-t', infra.TAXI_IMAGE, run.taxiRoot]);
  await run.runCommand('nak-build', 'docker', [
    'build',
    '-t',
    `${run.namespace}-nak`,
    '-f',
    resolve(moduleRoot, 'docker/nak.Dockerfile'),
    moduleRoot,
  ]);

  run.relayFile = resolve(run.root, 'relay.json');
  run.started = true;
  run.taxiStarted = true;
  await saveState(run, infrastructureEnv);
  await run.runCommand('infra-start', process.execPath, [
    resolve(moduleRoot, 'regtest.mjs'),
    'start',
    '--profile',
    'taxi,emulator',
    '--env',
    infrastructureEnv,
  ]);

  await run.runCommand('provider-images', 'docker', [
    'inspect',
    '--format',
    '{{.Name}} {{.Config.Image}} {{.Image}}',
    `${run.namespace}-arkd`,
    `${run.namespace}-arkd-wallet`,
    `${run.namespace}-emulator`,
    `${run.namespace}-taxi`,
  ]);

  const wsPort = await port();
  const wssPort = await port();
  await run.runCommand('relay-cert', 'openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    resolve(run.root, 'key.pem'),
    '-out',
    resolve(run.root, 'cert.pem'),
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ]);
  const nginx = resolve(run.root, 'nginx.conf');
  await writeFile(
    nginx,
    'events {}\nhttp { server { listen 10548 ssl; ssl_certificate /certs/cert.pem; ssl_certificate_key /certs/key.pem; location / { proxy_pass http://nak:10547; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; proxy_read_timeout 3600s; } } }',
  );
  await writeFile(
    run.relayFile,
    JSON.stringify({
      services: {
        nak: {
          image: `${run.namespace}-nak`,
          command: ['nak', 'serve', '--hostname', '0.0.0.0', '--port', '10547'],
          ports: [`127.0.0.1:${wsPort}:10547`],
        },
        tls: {
          image: 'nginx:alpine',
          depends_on: ['nak'],
          ports: [`127.0.0.1:${wssPort}:10548`],
          volumes: [
            `${nginx}:/etc/nginx/nginx.conf:ro`,
            `${resolve(run.root, 'cert.pem')}:/certs/cert.pem:ro`,
            `${resolve(run.root, 'key.pem')}:/certs/key.pem:ro`,
          ],
        },
      },
    }),
  );
  run.relayStarted = true;
  await saveState(run, infrastructureEnv);
  await run.runCommand('relay-start', 'docker', [
    'compose',
    '-p',
    `${run.namespace}-relay`,
    '-f',
    run.relayFile,
    'up',
    '-d',
  ]);

  const feed = createServer((request, response) => {
    response.writeHead(request.url === '/price' ? 200 : 404, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
    });
    response.end(JSON.stringify(request.url === '/price' ? { price: '100000000' } : { error: 'not found' }));
  });
  await new Promise((done, reject) => {
    feed.once('error', reject);
    feed.listen(0, '127.0.0.1', done);
  });
  run.feed = feed;
  const feedUrl = `http://127.0.0.1:${feed.address().port}/price`;

  const require = createRequire(resolve(run.solverRoot, 'packages/solver-app/package.json'));
  const fromSolver = (path) => import(pathToFileURL(resolve(run.solverRoot, path)).href);
  const [{ entropyToMnemonic }, { wordlist }] = await Promise.all([
    import(pathToFileURL(require.resolve('@scure/bip39')).href),
    import(pathToFileURL(require.resolve('@scure/bip39/wordlists/english.js')).href),
  ]);
  const mnemonic = entropyToMnemonic(randomBytes(16), wordlist);
  run.secrets.add(mnemonic);

  const solverConfigFile = resolve(run.root, 'solver.json');
  const solverDocument = {
    network: 'regtest',
    name: 'wallet-native',
    rails: {
      arkade: {
        mnemonic,
        operatorUrl: `http://127.0.0.1:${infra.ARKD_PORT}`,
        esploraUrl: `http://127.0.0.1:${infra.MEMPOOL_WEB_PORT}/api`,
        emulatorUrl: `http://127.0.0.1:${infra.EMULATOR_PORT}`,
        taxiUrl: `http://127.0.0.1:${infra.TAXI_HTTP_PORT}`,
      },
    },
    corridors: Object.fromEntries(
      ['arkade:BTC->lightning:BTC', 'lightning:BTC->arkade:BTC', 'arkade:BTC->onchain:BTC'].map((pair) => [
        pair,
        { enabled: false },
      ]),
    ),
    storage: { dir: resolve(run.root, 'solver-db') },
    offers: { quoteValiditySeconds: 120 },
    relay: {
      url: `ws://localhost:${wsPort}`,
      protocol: 'nostr',
      adPublish: 'off',
      cardRelays: [],
      healthPath: resolve(run.root, 'relay-health'),
    },
    assets: {},
  };
  const solverEnv = { SOLVER_CONFIG: solverConfigFile, TAXI_RECEIVER_ALLOW_PRIVATE: '1' };
  const [{ loadConfig, legacyEnvNames }, { createArkadeContext }] = await Promise.all([
    fromSolver('packages/solver-app/dist/config/load.js'),
    fromSolver('packages/solver-arkade/dist/arkade/wallet.js'),
  ]);
  for (const name of legacyEnvNames(run.env)) delete run.env[name];
  await writeFile(solverConfigFile, JSON.stringify(solverDocument, null, 2), { mode: 0o600 });
  const config = loadConfig({ env: solverEnv });
  assert.equal(config.lnBackend, null);
  assert(Object.values(config.corridorEnabled).every((enabled) => !enabled));

  let assetId;
  let discoveryPubkey;
  let solverAddress;
  let contextFailure;
  try {
    run.context = await createArkadeContext(config.arkade);
    const address = await run.context.wallet.getAddress();
    await run.runCommand('solver-fund', process.execPath, [
      resolve(moduleRoot, 'regtest.mjs'),
      'ark',
      '--env',
      infrastructureEnv,
      'send',
      '--to',
      address,
      '--amount',
      '3000000',
      '--password',
      infra.ARKD_PASSWORD,
    ]);
    await waitFor(run, 'solver spendable sats', async () =>
      (await run.context.wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })).some(
        (coin) => coin.value > 0,
      ),
    );
    const issued = await run.context.wallet.assetManager.issue({
      amount: 1_000_000n,
      metadata: { ticker: 'ARFQ', name: 'Native Taxi RFQ', decimals: 0 },
    });
    assetId = issued.assetId;
    await waitFor(run, 'spendable issued solver ARFQ', async () =>
      (
        await run.context.wallet.getSpendableVtxos({
          withRecoverable: true,
          genericallySpendableOnly: true,
          maxSyncAgeMs: 0,
          requireSynced: true,
        })
      ).some((coin) => coin.assets?.some((entry) => entry.assetId === assetId && BigInt(entry.amount) > 0n)),
    );
    await run.context.wallet.settle();
    await waitFor(
      run,
      'minted solver ARFQ',
      async () =>
        (await run.context.wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true }))
          .flatMap((coin) => coin.assets ?? [])
          .filter((entry) => entry.assetId === assetId)
          .reduce((sum, entry) => sum + BigInt(entry.amount), 0n) >= 2000n,
    );
    const details = await run.context.wallet.indexerProvider.getAssetDetails(assetId);
    assert.equal(details.metadata?.decimals, 0, 'Minted ARFQ metadata must declare 0 decimals');
    discoveryPubkey = Buffer.from(await run.context.identity.xOnlyPublicKey()).toString('hex');
    solverAddress = await run.context.wallet.getAddress();
  } catch (error) {
    contextFailure = error;
  }
  const contextFailures = await run.disposeContext();
  if (contextFailure) {
    if (contextFailures.length) contextFailure.message += `; context cleanup failed: ${contextFailures.join('; ')}`;
    throw contextFailure;
  }
  if (contextFailures.length) throw new Error(contextFailures.join('; '));

  solverDocument.assets.ARFQ = { kind: 'arkade', assetId };
  await writeFile(solverConfigFile, JSON.stringify(solverDocument, null, 2), { mode: 0o600 });
  const solverEnvFile = resolve(run.root, 'solver.env');
  await privateEnv(solverEnvFile, solverEnv);
  const operator = await (await fetch(`${solverDocument.rails.arkade.operatorUrl}/v1/info`)).json();
  assert.match(operator.signerPubkey, /^0[23][0-9a-f]{64}$/);

  const walletEnv = {
    TAXI_NATIVE_SOLVER_ROOT: run.solverRoot,
    TAXI_NATIVE_SOLVER_ENV_FILE: solverEnvFile,
    TAXI_NATIVE_RFQ_SOLVER_ADDRESS: solverAddress,
    TAXI_REGTEST_ENV_FILE: infrastructureEnv,
    TAXI_REGTEST_ARKD_URL: solverDocument.rails.arkade.operatorUrl,
    TAXI_REGTEST_URL: solverDocument.rails.arkade.taxiUrl,
    TAXI_REGTEST_ADMIN_URL: `http://127.0.0.1:${infra.TAXI_ADMIN_PORT}`,
    TAXI_NATIVE_WALLET_URL: `http://127.0.0.1:${await port()}`,
    VITE_ELECTRUM_URL: `ws://127.0.0.1:${infra.FULCRUM_WS_PORT}`,
    TAXI_NATIVE_ADVERTISED_RELAY_URL: `wss://localhost:${wssPort}`,
    TAXI_NATIVE_PRICE_FEED_URL: feedUrl,
    TAXI_NATIVE_PRICE_PATH: '/price',
    TAXI_NATIVE_RFQ_ASSET_ID: assetId,
    TAXI_NATIVE_RFQ_ATOMIC_UNITS: '1000',
    TAXI_NATIVE_RFQ_FARE_SATS: '7',
    ARKD_PASSWORD: infra.ARKD_PASSWORD,
    VITE_EMULATOR_PUBKEY: operator.signerPubkey,
  };
  const walletEnvFile = resolve(run.root, 'wallet.env');
  await privateEnv(walletEnvFile, walletEnv);
  run.env = { ...run.env, ...walletEnv, TAXI_NATIVE_REGTEST_ENV_FILE: walletEnvFile };

  const rawCard = await prepareTaxiMarket({
    solverRoot: run.solverRoot,
    solverEnv,
    feedUrl,
    relayUrl: walletEnv.TAXI_NATIVE_ADVERTISED_RELAY_URL,
    assetId,
  });
  const callbackContext = {
    env: run.env,
    runCommand: run.runCommand,
    async proveFunding({ source, cohort } = {}) {
      await writeFile(resolve(run.root, 'funding.json'), JSON.stringify({ card: JSON.parse(rawCard), source, cohort }), {
        mode: 0o600,
        flag: 'wx',
      });
      return run.runCommand(
        'native-funding-proof',
        process.execPath,
        ['--experimental-eventsource', resolve(moduleRoot, 'lib/taxi-rfq-funding.mjs')],
        {
          timeout: 480_000,
          env: { ...run.env, NODE_EXTRA_CA_CERTS: resolve(run.root, 'cert.pem'), NODE_TLS_REJECT_UNAUTHORIZED: '1' },
        },
      );
    },
    root: run.root,
    namespace: run.namespace,
    rawCard,
    discoveryPubkey,
    solverAddress,
    signal: run.abortController.signal,
    onCleanup: (callback) => {
      assert.equal(typeof callback, 'function', 'onCleanup requires a function');
      run.cleanupHooks.push(callback);
    },
    redact: (text) => redact(text, run.secrets),
  };
  await prepare(callbackContext);

  run.daemon = spawn(
    process.execPath,
    [
      '--enable-source-maps',
      '--experimental-eventsource',
      `--env-file=${solverEnvFile}`,
      'packages/solver-app/dist/cli.js',
      'relay',
    ],
    { cwd: run.solverRoot, env: { ...run.env, ...solverEnv }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  run.daemon.on('error', (error) => {
    run.daemonError = error;
    run.daemonOutput += error.message;
  });
  run.daemon.stdout.on('data', (chunk) => {
    run.daemonOutput += chunk.toString();
  });
  run.daemon.stderr.on('data', (chunk) => {
    run.daemonOutput += chunk.toString();
  });
  const boot = Date.now();
  await waitFor(
    run,
    'connected native RFQ relay',
    async () => (await stat(solverDocument.relay.healthPath).catch(() => null))?.mtimeMs > boot + 1000,
  );
  return executeRun(callbackContext);
}

export async function withTaxiRfq({
  solverRoot = process.env.TAXI_NATIVE_SOLVER_ROOT ?? '.local-tests/native-solver',
  taxiRoot = process.env.TAXI_NATIVE_TAXI_ROOT ?? '.local-tests/native-taxi',
  prepare,
  run,
  workspaceRoot = process.cwd(),
  executeCommand,
} = {}) {
  assert.equal(typeof prepare, 'function', 'withTaxiRfq requires prepare()');
  assert.equal(typeof run, 'function', 'withTaxiRfq requires run()');
  assert.equal(activeRun, undefined, 'Native Taxi RFQ environment is already active');
  const rfq = createRun({
    workspaceRoot: resolve(workspaceRoot),
    executeCommand,
    solverRoot: resolve(workspaceRoot, solverRoot),
    taxiRoot: resolve(workspaceRoot, taxiRoot),
  });
  activeRun = rfq;
  attachSignals(rfq);
  let result;
  let primaryError;
  try {
    result = await setupRun(rfq, { prepare, run });
  } catch (error) {
    primaryError = error;
  }
  let cleanupError;
  try {
    await rfq.cleanup();
  } catch (error) {
    cleanupError = error;
  }
  rfq.detachSignals();
  if (activeRun === rfq) activeRun = undefined;
  if (primaryError) {
    const message = redact(primaryError.message ?? String(primaryError), rfq.secrets);
    throw new Error(cleanupError ? `${message}; cleanup failed: ${cleanupError.message}` : message);
  }
  if (cleanupError) throw cleanupError;
  return result;
}
