import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, it, mock } from 'node:test';
import { fundingFailure, pollFunding } from '../lib/taxi-rfq-funding.mjs';
import { advanceTaxiClock, assertTaxiRfqOwnership } from '../lib/taxi-rfq-ownership.mjs';

const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    assert.equal(dirname(directory), tmpdir());
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixture() {
  const consumerRoot = await mkdtemp(join(tmpdir(), 'native-funding-scope-'));
  directories.push(consumerRoot);
  const namespace = 'taxi-native-a1b2c3d4';
  const root = resolve(consumerRoot, '.local-tests', namespace);
  await mkdir(root, { recursive: true });
  const infrastructureFile = join(root, 'infrastructure.env');
  const nativeEnvFile = join(root, 'wallet.env');
  const env = {
    TAXI_REGTEST_ENV_FILE: infrastructureFile,
    TAXI_REGTEST_ARKD_URL: 'http://127.0.0.1:32101',
    TAXI_REGTEST_ADMIN_URL: 'http://127.0.0.1:32102',
    TAXI_NATIVE_WALLET_URL: 'http://127.0.0.1:32103',
  };
  const state = { namespace, root, infrastructureEnv: infrastructureFile, taxiStarted: true };
  const saveEnv = () =>
    writeFile(
      nativeEnvFile,
      Object.entries(env)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n'),
    );
  const saveState = () => writeFile(join(consumerRoot, '.local-tests/native-ci-state.json'), JSON.stringify(state));
  await writeFile(
    infrastructureFile,
    `REGTEST_PROJECT=${namespace}\nREGTEST_CONTAINER_PREFIX=${namespace}-\nARKD_PORT=32101\nTAXI_ADMIN_PORT=32102\n`,
  );
  await saveEnv();
  await saveState();
  const command = mock.fn(async (name, args) => {
    assert.equal(name, 'docker');
    assert.equal(args[0], 'inspect');
    const port = args.at(-1) === `${namespace}-arkd` ? '32101' : '32102';
    return { stdout: `${namespace}\n${JSON.stringify([{ HostIp: '127.0.0.1', HostPort: port }])}\n` };
  });
  return { consumerRoot, root, namespace, nativeEnvFile, env, state, saveEnv, saveState, command };
}

it('checks both owned containers and exact loopback bindings without starting or writing a proof', async () => {
  const f = await fixture();
  const scope = await assertTaxiRfqOwnership(f.consumerRoot, f.nativeEnvFile, f.command);
  assert.equal(scope.namespace, f.namespace);
  assert.equal(scope.root, f.root);
  assert.deepEqual(
    f.command.mock.calls.map(({ arguments: [, args] }) => args.at(-1)),
    [`${f.namespace}-arkd`, `${f.namespace}-taxi`],
  );
  assert.deepEqual((await readdir(f.root)).sort(), ['infrastructure.env', 'wallet.env']);
});

it('refuses an infrastructure env outside the exact run before opening it or contacting Docker', async () => {
  const f = await fixture();
  f.env.TAXI_REGTEST_ENV_FILE = join(f.consumerRoot, 'outside.env');
  await f.saveEnv();
  await assert.rejects(assertTaxiRfqOwnership(f.consumerRoot, f.nativeEnvFile, f.command), {
    code: 'ERR_ASSERTION',
  });
  assert.equal(f.command.mock.calls.length, 0);
});

it('refuses stale namespace ownership before contacting Docker', async () => {
  const f = await fixture();
  f.state.namespace = 'taxi-native-ffffffff';
  await f.saveState();
  await assert.rejects(assertTaxiRfqOwnership(f.consumerRoot, f.nativeEnvFile, f.command), {
    code: 'ERR_ASSERTION',
  });
  assert.equal(f.command.mock.calls.length, 0);
});

for (const url of ['http://example.com:32101', 'http://operator:private@127.0.0.1:32101'])
  it(`refuses an unowned or credential-bearing operator endpoint ${url}`, async () => {
    const f = await fixture();
    f.env.TAXI_REGTEST_ARKD_URL = url;
    await f.saveEnv();
    await assert.rejects(assertTaxiRfqOwnership(f.consumerRoot, f.nativeEnvFile, f.command), {
      code: 'ERR_ASSERTION',
    });
    assert.equal(f.command.mock.calls.length, 0);
  });

for (const { project, ip, port } of [
  { project: 'unrelated', ip: '127.0.0.1', port: '32101' },
  { project: 'taxi-native-a1b2c3d4', ip: '0.0.0.0', port: '32101' },
  { project: 'taxi-native-a1b2c3d4', ip: '127.0.0.1', port: '32109' },
])
  it(`refuses mismatched live ownership or bindings ${project} ${ip}:${port}`, async () => {
    const f = await fixture();
    f.command.mock.mockImplementation(async () => ({
      stdout: `${project}\n${JSON.stringify([{ HostIp: ip, HostPort: port }])}\n`,
    }));
    await assert.rejects(assertTaxiRfqOwnership(f.consumerRoot, f.nativeEnvFile, f.command), {
      code: 'ERR_ASSERTION',
    });
    assert.equal(f.command.mock.calls.length, 1);
    assert.deepEqual((await readdir(f.root)).sort(), ['infrastructure.env', 'wallet.env']);
  });

it('reports only bounded public ownership fields, never failure prose or arbitrary properties', () => {
  const error = Object.assign(new Error('password=PRIVATE'), {
    fundingProofScope: {
      service: 'arkd',
      expectedProject: 'taxi-native-a1b2c3d4',
      observedProject: 'other',
      expectedHostPort: '32101',
      bindings: Array.from({ length: 20 }, () => ({ HostIp: '0.0.0.0', HostPort: '32101', privateKey: 'PRIVATE' })),
      mnemonic: 'PRIVATE',
    },
  });
  const summary = fundingFailure(error);
  assert.equal(summary.scope.bindings.length, 8);
  assert.equal(summary.scope.bindings[0].HostIp, '0.0.0.0');
  assert(!JSON.stringify(summary).includes('PRIVATE'));
  assert(!JSON.stringify(summary).includes('password'));
  assert.equal(fundingFailure(undefined).error, 'Error');
});

it('rejects invalid recovery times before checking ownership', async () => {
  const unsafe = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  for (const value of ['', 'soon', '1.5', 1.5, NaN, 0, -1n, unsafe, String(unsafe), Number(unsafe)]) {
    await assert.rejects(advanceTaxiClock(value), /advanceTaxiClock.*recoveryTime/);
  }
});

it('retries transient funding reads but surfaces invalid balances immediately', async () => {
  const transient = new Error('indexer unavailable');
  const retryable = (error) => error === transient;
  const read = mock.fn(async () => 50_000);
  read.mock.mockImplementationOnce(async () => { throw transient; });
  assert.equal(await pollFunding(read, (sats) => sats === 50_000, 'balance', retryable), 50_000);
  assert.equal(read.mock.calls.length, 2);
  await assert.rejects(pollFunding(async () => BigInt('invalid'), Boolean, 'ledger', retryable), SyntaxError);
});
