import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveProfiles } from '../lib/profiles.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('lnurl resolves its offline receive dependencies', () => {
  const profiles = resolveProfiles(['lnurl']);

  assert.equal(profiles.includes('ark'), true);
  assert.equal(profiles.includes('emulator'), true);
  assert.equal(profiles.includes('intent-solver'), true);
});

test('lnurl compose config uses 0.7.0 offline receive configuration', () => {
  const output = execFileSync(
    'docker',
    [
      'compose',
      '--env-file', join(root, '.env.defaults'),
      '-f', join(root, 'docker', 'compose.base.yml'),
      '-f', join(root, 'docker', 'compose.ark.yml'),
      '--profile', 'lnurl',
      'config',
      '--format', 'json',
    ],
    { encoding: 'utf8' },
  );
  const service = JSON.parse(output).services['lnurl-server'];

  assert.match(service.image, /lnurl-server:0\.7\.0$/);
  assert.equal(service.environment.ARK_SERVER_URL, 'http://arkd:7070');
  assert.equal(service.environment.SOLVER_CARDS_FILE, '/run/config/solver-cards.json');
});
