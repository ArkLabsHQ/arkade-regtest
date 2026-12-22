import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendEvidence, cleanupOwnedStages, port, redact, withTaxiRfq } from '../lib/taxi-rfq.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('redacts generated secrets and credential fields in evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'taxi-rfq-evidence-'));
  try {
    const file = join(directory, 'service.log');
    const token = 'private-fixture-token';
    await appendEvidence(
      file,
      `Taxi crashed: provider rejected startup ${token}\n{"private_key":"never-upload","password":"secret-value"}`,
      [token],
    );
    const saved = await readFile(file, 'utf8');
    assert(saved.includes('Taxi crashed: provider rejected startup [redacted]'));
    assert(saved.includes('"private_key":"[redacted]"'));
    assert(saved.includes('"password":"[redacted]"'));
    assert(!saved.includes(token));
    assert(!saved.includes('never-upload'));
    assert(!saved.includes('secret-value'));
    assert.equal(redact('token=hidden', [token, 'hidden']), 'token=[redacted]');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('refuses an occupied required port and leaves its existing owner running', async () => {
  const server = createServer((_request, response) => response.end('existing owner'));
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const occupied = server.address().port;
  try {
    await assert.rejects(port(occupied), /Required native port .* is unavailable/);
    assert.equal(await (await fetch(`http://127.0.0.1:${occupied}`)).text(), 'existing owner');
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('uses an available required port while retaining distinct dynamic allocations', async () => {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const requested = server.address().port;
  await new Promise((done) => server.close(done));

  assert.equal(await port(requested), String(requested));
  const first = await port();
  const second = await port();
  assert.notEqual(first, second);
  for (const value of [first, second]) assert(!['60413', '60423', '60432', '60433'].includes(value));
});

test('cleans actual infrastructure after failure before any relay was created', async () => {
  const calls = [];
  const failures = await cleanupOwnedStages({
    relayStarted: false,
    captureLogs: async () => calls.push('logs'),
    cleanRelay: async () => {
      throw new Error('Missing relay.json');
    },
    cleanInfra: async () => calls.push('infra'),
    cleanImages: async () => calls.push('images'),
  });
  assert.deepEqual(calls, ['logs', 'infra', 'images']);
  assert.deepEqual(failures, []);
});

test('retains cleanup failures while still cleaning every attempted resource', async () => {
  const calls = [];
  const failures = await cleanupOwnedStages({
    relayStarted: true,
    captureLogs: async () => calls.push('logs'),
    cleanRelay: async () => {
      calls.push('relay');
      throw new Error('Relay down failed');
    },
    cleanInfra: async () => {
      calls.push('infra');
      throw new Error('Infra down failed');
    },
    cleanImages: async () => calls.push('images'),
  });
  assert.deepEqual(calls, ['logs', 'relay', 'infra', 'images']);
  assert.deepEqual(failures, ['Relay down failed', 'Infra down failed']);
});

test('closes setup context and redacts disposal failures while cleaning later stages', async () => {
  const calls = [];
  const token = 'setup-private-fixture-token';
  const failures = await cleanupOwnedStages({
    before: [
      async () => {
        calls.push('before');
      },
    ],
    context: {
      wallet: {
        dispose: async () => {
          calls.push('dispose');
          throw new Error(`disposal failed: ${token}`);
        },
      },
      close: async () => {
        calls.push('close');
        throw new Error(`close failed: ${token} {"private_key":"never-upload"}`);
      },
    },
    closeFeed: async () => calls.push('feed'),
    saveLogs: async () => {
      calls.push('save');
      throw null;
    },
    relayStarted: true,
    captureLogs: async () => calls.push('logs'),
    cleanRelay: async () => calls.push('relay'),
    cleanInfra: async () => calls.push('infra'),
    cleanImages: async () => calls.push('images'),
    secrets: [token],
  });
  assert.deepEqual(calls, ['before', 'dispose', 'close', 'feed', 'save', 'logs', 'relay', 'infra', 'images']);
  assert.deepEqual(failures, [
    `disposal failed: [redacted]`,
    `close failed: [redacted] {"private_key":"[redacted]"}`,
    'null',
  ]);
});

for (const stage of ['nak-build', 'provider-images']) {
  test(`cleans only owned resources after ${stage} fails`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'taxi-rfq-cleanup-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const calls = [];
    const images = [];
    const executeCommand = async (command, args, { cwd, env }) => {
      calls.push({ command, args, cwd, env });
      if (command === 'docker' && args[0] === 'build') {
        if (images.length === 0 || stage !== 'nak-build') images.push(args[2]);
        else throw Object.assign(new Error(), { code: 1, stderr: 'NAK build failed' });
      } else if (command === 'docker' && args[0] === 'inspect') {
        throw Object.assign(new Error(), { code: 1, stderr: 'provider inspection failed' });
      } else if (command === 'docker' && args[0] === 'image' && args[1] === 'ls') {
        return { stdout: [...images, 'unrelated'].join('\n'), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    await assert.rejects(
      withTaxiRfq({
        workspaceRoot: directory,
        executeCommand,
        prepare: () => assert.fail('unexpected setup'),
        run: () => assert.fail('unexpected consumer'),
      }),
      new RegExp(stage + ' failed .*see sanitized evidence'),
    );

    const { env, cwd } = calls[0];
    const namespace = env.REGTEST_PROJECT;
    assert.equal(cwd, directory);
    assert.match(namespace, /^taxi-native-[0-9a-f]{8}$/);
    assert.equal(env.TAXI_IMAGE, `${namespace}-taxi`);
    assert.equal(env.REGTEST_PROFILES, 'taxi,emulator');
    assert.equal(env.ARKD_BIND_HOST, '127.0.0.1');
    assert.equal(env.MEMPOOL_DATABASE_ENABLED, 'false');
    assert.equal(env.TAXI_PUBLIC_ARKD_URL, `http://127.0.0.1:${env.ARKD_PORT}`);
    assert.equal(env.TAXI_FLOAT_SATS, '3000000');
    assert.equal(env.TAXI_COVENANT_DEADLINE_SECONDS, '14400');
    assert.equal(env.TAXI_RECONCILE_INTERVAL_MS, '5000');
    assert.equal(env.TAXI_OPERATOR_MIN_RESERVE_SATS, '10000');
    assert.equal(env.EMULATOR_IMAGE, 'ghcr.io/arkade-os/emulator:v0.0.10');
    for (const key of ['ARKD_IMAGE', 'ARKD_WALLET_IMAGE', 'ARKD_SIGNER_IMAGE'])
      assert.match(env[key], /:v0\.9\.27@sha256:[0-9a-f]{64}$/);

    const data = join(directory, '.local-tests');
    const infra = join(data, namespace, 'infrastructure.env');
    assert.equal(env.TAXI_REGTEST_ENV_FILE, infra);
    assert.deepEqual(calls[1].args, [
      'build',
      '-t',
      `${namespace}-nak`,
      '-f',
      join(root, 'docker', 'nak.Dockerfile'),
      root,
    ]);
    const commands = calls.map(({ args }) => args);
    assert.deepEqual(commands.slice(-2), [
      ['image', 'ls', '--format', '{{.Repository}}', '--filter', `reference=${namespace}-*`],
      ['image', 'rm', ...images],
    ]);
    if (stage === 'provider-images') {
      const prefix = [
        'compose',
        '-p',
        namespace,
        ...['base', 'ark', 'evm'].flatMap((name) => ['-f', join(root, 'docker', `compose.${name}.yml`)]),
        '--profile',
        '*',
      ];
      assert.deepEqual(commands[2], [
        join(root, 'regtest.mjs'),
        'start',
        '--profile',
        'taxi,emulator',
        '--env',
        infra,
      ]);
      assert.deepEqual(commands.slice(4, -2), [
        [...prefix, 'logs', '--no-color'],
        [...prefix, 'down', '-v', '--remove-orphans'],
      ]);
      assert.deepEqual(JSON.parse(await readFile(join(data, 'native-ci-state.json'), 'utf8')), {
        complete: true,
      });
    } else assert.equal(commands.length, 4);
    assert(!(await readdir(data)).includes(namespace));
    const log = await readFile(join(data, 'native-evidence', namespace, `${stage}.log`), 'utf8');
    assert.match(log, stage === 'nak-build' ? /NAK build failed/ : /provider inspection failed/);
  });
}
