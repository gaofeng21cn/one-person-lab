import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  clearPrivatePackageCredentialCache,
  resolvePrivatePackageAuthHeaderAsync,
} from '../src/distribution/private-package-source-provider.ts';

test('SE-010: resolvePrivatePackageAuthHeaderAsync resolves gh-cli credentials without blocking event loop and caches single-flight', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-se010-'));
  const origPath = process.env.PATH;
  clearPrivatePackageCredentialCache();
  try {
    const countFile = path.join(tmpDir, 'gh-count.log');
    const stubGh = path.join(tmpDir, 'gh');
    fs.writeFileSync(
      stubGh,
      `#!/bin/sh
echo "call" >> "${countFile}"
sleep 0.18
echo "gho_test_async_token_123"
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${tmpDir}${path.delimiter}${origPath ?? ''}`;

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 25);

    const [h1, h2] = await Promise.all([
      resolvePrivatePackageAuthHeaderAsync('provider:github_packages:gh-cli'),
      resolvePrivatePackageAuthHeaderAsync('provider:github_packages:gh-cli'),
    ]);
    clearInterval(timer);

    const expected = `Basic ${Buffer.from('x-access-token:gho_test_async_token_123', 'utf8').toString('base64')}`;
    assert.equal(h1, expected);
    assert.equal(h2, expected);
    assert.ok(ticks >= 3, `Event loop must remain responsive during gh auth token probe; ticks=${ticks}`);

    const h3 = await resolvePrivatePackageAuthHeaderAsync('provider:github_packages:gh-cli');
    assert.equal(h3, expected);

    const calls = fs.readFileSync(countFile, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1, `Expected single-flight + 30s TTL cache to run gh once, got ${calls.length}`);
  } finally {
    process.env.PATH = origPath;
    clearPrivatePackageCredentialCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
