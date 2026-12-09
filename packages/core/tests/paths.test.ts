import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  KernelError,
  adoptOplLegacyDirectory,
  ensureOplAppDir,
  ensureStateDir,
  pruneOplAppLogs,
  resolveOplAppPaths,
  resolveStatePaths,
} from '../src/index.ts';

test('resolveStatePaths fails closed under test context without explicit state dir', () => {
  const prevStateDir = process.env.OPL_STATE_DIR;
  const prevDataDir = process.env.OPL_DATA_DIR;
  const prevTempEnv = process.env.OPL_REPO_TEMP_ENV_ACTIVE;
  try {
    delete process.env.OPL_STATE_DIR;
    delete process.env.OPL_DATA_DIR;
    delete process.env.OPL_REPO_TEMP_ENV_ACTIVE;

    assert.throws(
      () => resolveStatePaths(),
      (err: unknown) => err instanceof KernelError && err.code === 'STATE_DIR_FORBIDDEN',
    );
  } finally {
    if (prevStateDir !== undefined) process.env.OPL_STATE_DIR = prevStateDir;
    if (prevDataDir !== undefined) process.env.OPL_DATA_DIR = prevDataDir;
    if (prevTempEnv !== undefined) process.env.OPL_REPO_TEMP_ENV_ACTIVE = prevTempEnv;
  }
});

test('resolveStatePaths honors explicit stateDir and OPL_STATE_DIR and ensureStateDir creates dirs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-paths-'));
  const prevStateDir = process.env.OPL_STATE_DIR;
  try {
    process.env.OPL_STATE_DIR = path.join(tmpDir, 'env-state');
    const fromEnv = resolveStatePaths();
    assert.equal(fromEnv.state_dir, path.resolve(tmpDir, 'env-state'));
    assert.equal(fromEnv.db_file, path.join(fromEnv.state_dir, 'opl.db'));
    assert.equal(fromEnv.lock_file, path.join(fromEnv.state_dir, 'run', 'opld.lock'));
    assert.equal(fromEnv.session_file, path.join(fromEnv.state_dir, 'run', 'opld.session.json'));

    const explicit = resolveStatePaths({ stateDir: path.join(tmpDir, 'arg-state') });
    assert.equal(explicit.state_dir, path.resolve(tmpDir, 'arg-state'));

    ensureStateDir(explicit);
    assert.equal(fs.existsSync(explicit.state_dir), true);
    assert.equal(fs.existsSync(explicit.run_dir), true);
  } finally {
    if (prevStateDir !== undefined) process.env.OPL_STATE_DIR = prevStateDir;
    else delete process.env.OPL_STATE_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveOplAppPaths, adoptOplLegacyDirectory, and pruneOplAppLogs enforce unified 4-way contract', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-app-paths-'));
  try {
    const macPaths = resolveOplAppPaths('Photo Steward', { homeDir, env: {}, platform: 'darwin' });
    assert.equal(macPaths.config_dir, path.join(homeDir, 'Library', 'Application Support', 'OPL', 'config', 'photo-steward'));
    assert.equal(macPaths.data_dir, path.join(homeDir, 'Library', 'Application Support', 'OPL', 'data', 'photo-steward'));
    assert.equal(macPaths.state_dir, path.join(homeDir, 'Library', 'Application Support', 'OPL', 'state', 'photo-steward'));
    assert.equal(macPaths.cache_dir, path.join(homeDir, 'Library', 'Caches', 'com.onepersonlab.photo-steward'));
    assert.equal(macPaths.logs_dir, path.join(homeDir, 'Library', 'Logs', 'OPL', 'photo-steward'));

    const linuxPaths = resolveOplAppPaths('opl-photo-restore', { homeDir, env: {}, platform: 'linux' });
    assert.equal(linuxPaths.config_dir, path.join(homeDir, '.config', 'opl', 'opl-photo-restore'));
    assert.equal(linuxPaths.data_dir, path.join(homeDir, '.local', 'share', 'opl', 'opl-photo-restore'));
    assert.equal(linuxPaths.cache_dir, path.join(homeDir, '.cache', 'opl', 'opl-photo-restore'));

    const legacyDir = path.join(homeDir, 'Library', 'Application Support', 'iPhone App Steward', 'snapshots');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'snap.json'), '{"ok":true}\n', 'utf8');

    const receipt = adoptOplLegacyDirectory('iphone-steward', { homeDir, env: {}, platform: 'darwin' });
    assert.ok(receipt);
    assert.equal(receipt.slug, 'iphone-steward');
    assert.equal(receipt.migrated_bytes, Buffer.byteLength('{"ok":true}\n'));
    assert.equal(fs.existsSync(path.join(homeDir, 'Library', 'Application Support', 'iPhone App Steward')), false);
    assert.equal(
      fs.existsSync(path.join(homeDir, 'Library', 'Application Support', 'OPL', 'data', 'iphone-steward', 'snapshots', 'snap.json')),
      true,
    );
    assert.deepEqual(adoptOplLegacyDirectory('iphone-steward', { homeDir, env: {}, platform: 'darwin' }), receipt);

    const logsDir = ensureOplAppDir('photo-steward', 'logs', { homeDir, env: {}, platform: 'darwin' });
    const nowMs = Date.now();
    const expired = path.join(logsDir, 'expired.log');
    const oversized = path.join(logsDir, 'oversized.log');
    const fresh = path.join(logsDir, 'fresh.log');
    fs.writeFileSync(expired, 'a'.repeat(32));
    fs.writeFileSync(oversized, 'b'.repeat(512));
    fs.writeFileSync(fresh, 'c'.repeat(128));
    const nineDaysAgo = new Date(nowMs - 9 * 86_400_000);
    const oneHourAgo = new Date(nowMs - 3_600_000);
    fs.utimesSync(expired, nineDaysAgo, nineDaysAgo);
    fs.utimesSync(oversized, oneHourAgo, oneHourAgo);

    const pruned = pruneOplAppLogs('photo-steward', {
      homeDir,
      env: {},
      platform: 'darwin',
      maxAgeDays: 7,
      maxTotalBytes: 256,
      nowMs,
    });
    assert.equal(pruned, 2);
    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.existsSync(oversized), false);
    assert.equal(fs.existsSync(fresh), true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
