import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { registerFoundryCli } from '../src/cli.mjs';
import { evaluatePackage } from '../src/eval.mjs';
import {
  loadActivationPointer,
  loadRunRecord,
  loadVersionRecord,
  promotePackage,
  rollbackPackage,
} from '../src/registry.mjs';

const tempDirs = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('SM-056a: Foundry promote/rollback two-phase Run sealing & version demotion', () => {
  it('seals Run record before switching activation pointer and explicitly demotes superseded/rolled_back versions', () => {
    const root = mkTmp('sm056-foundry-');
    const stateDir = path.join(root, 'state');
    const ext = registerFoundryCli();

    const pkgV1 = path.join(root, 'pkg-v1');
    const pkgV2 = path.join(root, 'pkg-v2');
    assert.equal(ext.handlers.init([pkgV1], { id: 'agent-alpha', 'pkg-version': '1.0.0' }).ok, true);
    assert.equal(ext.handlers.init([pkgV2], { id: 'agent-alpha', 'pkg-version': '1.1.0' }).ok, true);

    const eval1 = evaluatePackage({ dir: pkgV1, runId: 'run-alpha-1', stateDir });
    assert.equal(eval1.ok, true);
    const prom1 = promotePackage({
      targetAgentId: 'agent-alpha',
      runId: 'run-alpha-1',
      expectedRevision: '0',
      authorityReceiptRef: 'owner-receipt-1',
      stateDir,
    });
    assert.equal(prom1.ok, true);

    const eval2 = evaluatePackage({ dir: pkgV2, runId: 'run-alpha-2', stateDir });
    assert.equal(eval2.ok, true);
    const prom2 = promotePackage({
      targetAgentId: 'agent-alpha',
      runId: 'run-alpha-2',
      expectedRevision: '1',
      authorityReceiptRef: 'owner-receipt-2',
      stateDir,
    });
    assert.equal(prom2.ok, true);

    const run1AfterProm2 = loadRunRecord('run-alpha-1', stateDir);
    const run2AfterProm2 = loadRunRecord('run-alpha-2', stateDir);
    assert.equal(run1AfterProm2.active_status, 'superseded');
    assert.equal(run1AfterProm2.superseded_by_run_id, 'run-alpha-2');
    assert.equal(run2AfterProm2.state, 'completed_active');
    assert.equal(run2AfterProm2.active_status, 'active');

    const ver1AfterProm2 = loadVersionRecord('agent-alpha', prom1.version_digest, stateDir);
    const ver2AfterProm2 = loadVersionRecord('agent-alpha', prom2.version_digest, stateDir);
    assert.equal(ver1AfterProm2.activation_status, 'superseded');
    assert.equal(ver2AfterProm2.activation_status, 'active');

    const rb = rollbackPackage({
      targetAgentId: 'agent-alpha',
      toVersion: '1.0.0',
      expectedRevision: '2',
      authorityReceiptRef: 'owner-rollback-1',
      stateDir,
    });
    assert.equal(rb.ok, true);

    const ptr = loadActivationPointer('agent-alpha', stateDir);
    assert.equal(ptr.revision, 3);
    assert.equal(ptr.active_version, '1.0.0');
    assert.equal(loadVersionRecord('agent-alpha', prom1.version_digest, stateDir).activation_status, 'active');
    assert.equal(loadVersionRecord('agent-alpha', prom2.version_digest, stateDir).activation_status, 'rolled_back');
    assert.equal(loadRunRecord('run-alpha-2', stateDir).active_status, 'rolled_back');
  });
});
