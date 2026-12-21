import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROFILES, resolveProfiles } from '../lib/profiles.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('Taxi is opt-in and resolves its dependencies', () => {
  assert.equal(DEFAULT_PROFILES.includes('taxi'), false);
  assert.deepEqual(resolveProfiles(['taxi']), ['taxi', 'ark', 'base']);
});

function render(overrides) {
  const output = execFileSync('docker', [
    'compose', '--env-file', join(root, '.env.defaults'), '--env-file', join(root, '.env.taxi'),
    '-f', join(root, 'docker', 'compose.base.yml'), '-f', join(root, 'docker', 'compose.ark.yml'),
    ...resolveProfiles(['taxi']).flatMap((profile) => ['--profile', profile]),
    'config', '--format', 'json',
  ], { encoding: 'utf8', env: { ...process.env, ...overrides } });
  return JSON.parse(output).services;
}

test('rendered Taxi stack runs pinned arkd without an emulator, isolates listeners and covers renewal headroom', () => {
  const services = render({ TAXI_HTTP_PORT: '28080', TAXI_ADMIN_PORT: '28081' });
  assert.equal(services.mempool_api.environment.DATABASE_ENABLED, 'true');
  assert.equal(services.taxi.environment.TAXI_PUBLIC_ARKD_URL, 'http://localhost:7070');
  const taxi = services.taxi;
  assert.equal(services.emulator, undefined);
  assert.deepEqual(Object.keys(taxi.environment).filter((key) => key.includes('EMULATOR')), []);
  for (const service of ['arkd', 'arkd-signer', 'arkd-wallet']) {
    assert.match(services[service].image, new RegExp(`^ghcr\\.io/arkade-os/${service}:v0\\.9\\.27@sha256:[0-9a-f]{64}$`));
  }
  assert.deepEqual(taxi.ports.map(({ host_ip, published }) => [host_ip, published]), [['127.0.0.1', '28080'], ['127.0.0.1', '28081']]);
  assert.ok(Number(services.arkd.environment.ARKD_VTXO_TREE_EXPIRY) >= Number(taxi.environment.TAXI_VTXO_RENEWAL_THRESHOLD_SECONDS) + 43200);
});

test('isolated RFQ runs bind arkd locally and keep the real Esplora backend', () => {
  const services = render({
    ARKD_BIND_HOST: '127.0.0.1', ARKD_PORT: '27070', TAXI_COVENANT_DEADLINE_SECONDS: '14400',
    TAXI_PUBLIC_ARKD_URL: 'http://127.0.0.1:27070', MEMPOOL_DATABASE_ENABLED: 'false',
  });
  const port = services.arkd.ports.find(({ target }) => target === 7070);
  assert.equal(port.host_ip, '127.0.0.1');
  assert.equal(port.published, '27070');
  assert.equal(services.taxi.environment.TAXI_PUBLIC_ARKD_URL, 'http://127.0.0.1:27070');
  assert.equal(services.taxi.environment.TAXI_ARKD_URL, 'http://arkd:7070');
  const deadline = services.taxi.environment.TAXI_COVENANT_DEADLINE_SECONDS;
  assert.equal(deadline, '14400');
  assert.ok(Number(deadline) < Number(services.arkd.environment.ARKD_VTXO_TREE_EXPIRY));
  const api = services.mempool_api.environment;
  assert.equal(api.DATABASE_ENABLED, 'false');
  assert.equal(api.MEMPOOL_BACKEND, 'electrum');
  assert.equal(api.ELECTRUM_HOST, 'fulcrum');
  assert.equal(api.CORE_RPC_HOST, 'bitcoin');
});
