import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseEnvFile } from './env.mjs';

export async function assertTaxiRfqOwnership(
  consumerRoot = process.cwd(),
  nativeEnvFile = process.env.TAXI_NATIVE_REGTEST_ENV_FILE,
  runCommand = promisify(execFile),
) {
  consumerRoot = resolve(consumerRoot);
  assert(nativeEnvFile, 'Provide the private RFQ env file');
  nativeEnvFile = resolve(nativeEnvFile);
  const namespace = basename(dirname(nativeEnvFile));
  assert.match(namespace, /^taxi-native-[0-9a-f]{8}$/);
  const root = resolve(consumerRoot, '.local-tests', namespace);
  assert.equal(nativeEnvFile, resolve(root, 'wallet.env'));
  const env = parseEnvFile(nativeEnvFile);
  const infrastructureFile = resolve(env.TAXI_REGTEST_ENV_FILE);
  assert.equal(infrastructureFile, resolve(root, 'infrastructure.env'));
  const infrastructure = parseEnvFile(infrastructureFile);
  assert.equal(infrastructure.REGTEST_PROJECT, namespace);
  assert.equal(infrastructure.REGTEST_CONTAINER_PREFIX, `${namespace}-`);
  const state = JSON.parse(await readFile(resolve(consumerRoot, '.local-tests/native-ci-state.json'), 'utf8'));
  assert.equal(state.namespace, namespace);
  assert.equal(state.root, root);
  assert.equal(state.infrastructureEnv, infrastructureFile);
  assert.equal(state.taxiStarted, true);
  for (const port of [infrastructure.ARKD_PORT, infrastructure.TAXI_ADMIN_PORT]) {
    assert(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535, 'Invalid RFQ host port');
  }
  const operatorUrl = env.TAXI_REGTEST_ARKD_URL;
  assert.equal(operatorUrl, `http://127.0.0.1:${infrastructure.ARKD_PORT}`);
  const adminUrl = env.TAXI_REGTEST_ADMIN_URL;
  assert.equal(adminUrl, `http://127.0.0.1:${infrastructure.TAXI_ADMIN_PORT}`);
  for (const [service, internalPort, hostPort] of [
    ['arkd', 7070, infrastructure.ARKD_PORT],
    ['taxi', 8081, infrastructure.TAXI_ADMIN_PORT],
  ]) {
    const { stdout } = await runCommand(
      'docker',
      [
        'inspect',
        '--format',
        `{{index .Config.Labels "com.docker.compose.project"}}\n{{json (index .NetworkSettings.Ports "${internalPort}/tcp")}}`,
        `${namespace}-${service}`,
      ],
      { windowsHide: true, timeout: 10_000 },
    );
    const [project, ports] = stdout.trim().split(/\r?\n/);
    let bindings;
    try {
      bindings = JSON.parse(ports);
      assert.equal(project, namespace);
      assert.deepEqual(bindings, [{ HostIp: '127.0.0.1', HostPort: hostPort }]);
    } catch (error) {
      error.fundingProofScope = {
        service,
        expectedProject: namespace,
        observedProject: project,
        expectedHostPort: hostPort,
        bindings,
      };
      throw error;
    }
  }
  return { env, infrastructureFile, infrastructure, namespace, root, operatorUrl, adminUrl };
}

export async function advanceTaxiClock(recoveryTime) {
  let seconds;
  if (typeof recoveryTime === 'bigint') seconds = recoveryTime;
  else if (typeof recoveryTime === 'number' && Number.isSafeInteger(recoveryTime)) seconds = BigInt(recoveryTime);
  else if (typeof recoveryTime === 'string' && /^\d+$/.test(recoveryTime)) seconds = BigInt(recoveryTime);
  assert(
    seconds !== undefined && seconds > 0n && seconds <= BigInt(Number.MAX_SAFE_INTEGER),
    'advanceTaxiClock requires recoveryTime as positive safe integer Unix seconds',
  );
  const { env, infrastructure, infrastructureFile } = await assertTaxiRfqOwnership();
  assert.equal(process.env.TAXI_REGTEST_ENV_FILE, infrastructureFile);
  assert.equal(process.env.TAXI_REGTEST_URL, 'http://127.0.0.1:' + infrastructure.TAXI_HTTP_PORT);
  assert.equal(process.env.TAXI_REGTEST_ARKD_URL, env.TAXI_REGTEST_ARKD_URL);
  const runner = fileURLToPath(new URL('../regtest.mjs', import.meta.url));
  const invoke = (...args) =>
    promisify(execFile)(process.execPath, [runner, ...args, '--env', infrastructureFile], {
      timeout: 60_000,
      windowsHide: true,
      env: { ...process.env, ...infrastructure },
    });
  await invoke('rpc', 'setmocktime', String(seconds + 1n));
  await invoke('mine', '11');
}
