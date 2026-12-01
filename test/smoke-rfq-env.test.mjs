import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveProfiles } from '../lib/profiles.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseEnvFile(path) {
  const out = {};
  for (let line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const DELAY_VARS = [
  'ARKD_VTXO_TREE_EXPIRY',
  'ARKD_UNILATERAL_EXIT_DELAY',
  'ARKD_PUBLIC_UNILATERAL_EXIT_DELAY',
  'ARKD_BOARDING_EXIT_DELAY',
  'ARKD_CHECKPOINT_EXIT_DELAY',
];

test('.env.smoke-rfq keeps every arkd delay in seconds mode (>= 512)', () => {
  const env = parseEnvFile(join(root, '.env.smoke-rfq'));
  for (const key of DELAY_VARS) {
    const value = Number(env[key]);
    assert.ok(
      Number.isFinite(value) && value >= 512,
      `${key} must be >= 512 (seconds mode); got ${env[key]}`,
    );
  }
});

test('.env.smoke-rfq clears the intent-solver checkpoint floor', () => {
  const env = parseEnvFile(join(root, '.env.smoke-rfq'));
  const checkpoint = Number(env.ARKD_CHECKPOINT_EXIT_DELAY);
  assert.ok(
    checkpoint >= 1200,
    `ARKD_CHECKPOINT_EXIT_DELAY must be >= 1200s for intent-solver; got ${checkpoint}`,
  );
});

test('.env.smoke-rfq disables the auto-miner for deterministic expiry', () => {
  const env = parseEnvFile(join(root, '.env.smoke-rfq'));
  assert.equal(env.AUTOMINE_INTERVAL, '0');
});

test('.env.smoke-rfq resolves to the ark + emulator profiles', () => {
  const env = parseEnvFile(join(root, '.env.smoke-rfq'));
  const resolved = resolveProfiles(env.REGTEST_PROFILES.split(',').map((s) => s.trim()));
  for (const profile of ['base', 'ark', 'emulator']) {
    assert.ok(resolved.includes(profile), `expected ${profile} in ${resolved}`);
  }
});
