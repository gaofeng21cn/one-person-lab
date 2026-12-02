import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runV2ImportGuard } from '../../../scripts/check-v2-import-guard.mjs';

test('v2:guard rejects upward manifest and relative source edges and reports the cycle', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-guard-fixture-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  for (const [file, text] of Object.entries({
    'packages/core/package.json': JSON.stringify({
      name: '@opl/core', optionalDependencies: { upward: 'npm:@opl/ledger@2.0.0' },
    }),
    'packages/core/src/index.ts': "export * from '../../ledger/src/index.ts';",
    'packages/ledger/package.json': JSON.stringify({
      name: '@opl/ledger', dependencies: { '@opl/core': '2.0.0' },
    }),
    'packages/ledger/src/index.ts': "import type { Connection } from '@opl/core'; export type { Connection };",
  })) {
    const target = path.join(rootDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }

  const report = runV2ImportGuard({ rootDir });
  assert.equal(report.ok, false);
  assert.deepEqual(report.dagEdges, ['core -> ledger', 'ledger -> core']);
  assert.deepEqual(report.violations.map(({ rule, file }) => [rule, file]), [
    ['dag-violation-package-json', 'packages/core/package.json'],
    ['dag-violation-import', 'packages/core/src/index.ts'],
    ['package-dag-cycle', 'packages/core/package.json'],
  ]);
});
