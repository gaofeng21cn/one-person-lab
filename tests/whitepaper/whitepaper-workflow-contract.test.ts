import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('reusable whitepaper build remains available to domain owners', () => {
  const reusable = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'reusable-whitepaper.yml'), 'utf8');
  assert.match(reusable, /Reusable Whitepaper Build/);
  assert.doesNotMatch(reusable, /\n  publish:\n/);
  assert.doesNotMatch(reusable, /environment: whitepaper-production/);
});

test('local publish entry refuses non-canonical source before domain dispatch', () => {
  const publish = fs.readFileSync(path.join(repoRoot, 'scripts', 'publish-docs-latest.sh'), 'utf8');
  assert.match(publish, /HEAD == origin\/main/);
  assert.doesNotMatch(publish, /worktree add|checkout --orphan|push .*--force/);
});
