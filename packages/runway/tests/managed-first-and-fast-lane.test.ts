import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acquireEngineLease,
  compareLooseSemver,
  gcEngineSlots,
  inspectEngineSlots,
  managedAgyBinary,
  managedCodexBinary,
  markEngineSlotHealthy,
  pruneVerifiedPreviousSlot,
  readEnginePreferences,
  resolveAgyArchiveNewestWins,
  resolveAgyBinary,
  resolveCodexBinary,
  resolveCodexTarballNewestWins,
  stageAndActivateEngineSlot,
  writeEnginePreferences,
} from '../src/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB_AGY_PATH = path.join(HERE, 'helpers', 'stub-agy.mjs');
const STUB_CODEX_PATH = path.join(HERE, 'helpers', 'stub-codex.mjs');

function copyExecutableStub(srcStub: string, filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.copyFileSync(srcStub, filePath);
  fs.chmodSync(filePath, 0o755);
}

test('Managed-First vs External CLI binary resolution prevents PATH self-loop and persists preferences', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-managed-first-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const stateDir = path.join(root, 'state');
  const runtimeRoot = path.join(root, 'runtime');
  const extBinDir = path.join(root, 'ext-bin');

  const extCodex = path.join(extBinDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const extAgy = path.join(extBinDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  copyExecutableStub(STUB_CODEX_PATH, extCodex);
  copyExecutableStub(STUB_AGY_PATH, extAgy);

  const env: NodeJS.ProcessEnv = {
    HOME: root,
    OPL_STATE_DIR: stateDir,
    OPL_RUNTIME_ROOT: runtimeRoot,
    PATH: [path.join(runtimeRoot, 'current', 'bin'), extBinDir].join(path.delimiter),
  };

  const defaultPrefs = readEnginePreferences(env);
  assert.equal(defaultPrefs.engine_source, 'managed');
  assert.equal(defaultPrefs.auto_update_engines, true);
  assert.equal(resolveCodexBinary(undefined, env)?.path, extCodex);
  assert.equal(resolveCodexBinary(undefined, env)?.source, 'path');
  assert.equal(resolveAgyBinary(undefined, env)?.path, extAgy);
  assert.equal(resolveAgyBinary(undefined, env)?.source, 'path');

  const managedCodex = managedCodexBinary(env);
  const managedAgy = managedAgyBinary(env);
  copyExecutableStub(STUB_CODEX_PATH, managedCodex);
  copyExecutableStub(STUB_AGY_PATH, managedAgy);

  assert.equal(resolveCodexBinary(undefined, env)?.path, managedCodex);
  assert.equal(resolveCodexBinary(undefined, env)?.source, 'runtime');
  assert.equal(resolveAgyBinary(undefined, env)?.path, managedAgy);
  assert.equal(resolveAgyBinary(undefined, env)?.source, 'runtime');

  const updated = writeEnginePreferences({ engine_source: 'external', auto_update_engines: false }, env);
  assert.equal(updated.engine_source, 'external');
  assert.equal(updated.auto_update_engines, false);

  const resolvedExtCodex = resolveCodexBinary(undefined, env);
  const resolvedExtAgy = resolveAgyBinary(undefined, env);
  assert.equal(resolvedExtCodex?.path, extCodex);
  assert.equal(resolvedExtCodex?.source, 'path');
  assert.equal(resolvedExtAgy?.path, extAgy);
  assert.equal(resolvedExtAgy?.source, 'path');
});

test('Dual-source Newest-Wins selects upstream immediately when newer than mirror, and prefers mirror when equal', async () => {
  assert.ok(compareLooseSemver('0.175.0', '0.174.0') > 0);
  assert.ok(compareLooseSemver('1.5.25,20261206', '1.5.24') > 0);
  assert.equal(compareLooseSemver('1.5.24', '1.5.24'), 0);

  const dummySha512 = `sha512-${crypto.createHash('sha512').update('x').digest('base64')}`;
  const dummySha256 = crypto.createHash('sha256').update('y').digest('hex');

  const codexUpstreamNewer = await resolveCodexTarballNewestWins(
    undefined,
    { OPL_DL_MIRROR_BASE_URL: 'https://dl.medopl.com' },
    async (input) => {
      const url = String(input);
      if (url.startsWith('https://dl.medopl.com/')) {
        return new Response(JSON.stringify({
          version: '0.174.0',
          dist: { tarball: 'https://registry.npmjs.org/@openai/codex/-/codex-0.174.0.tgz', integrity: dummySha512 },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        version: '0.175.0',
        dist: { tarball: 'https://registry.npmjs.org/@openai/codex/-/codex-0.175.0.tgz', integrity: dummySha512 },
      }), { status: 200 });
    },
  );
  assert.equal(codexUpstreamNewer.version, '0.175.0');
  assert.equal(codexUpstreamNewer.preferredSource, 'upstream');
  assert.equal(codexUpstreamNewer.mirrorTarballUrl, null);

  const codexEqual = await resolveCodexTarballNewestWins(
    undefined,
    { OPL_DL_MIRROR_BASE_URL: 'https://dl.medopl.com' },
    async () => new Response(JSON.stringify({
      version: '0.175.0',
      dist: { tarball: 'https://registry.npmjs.org/@openai/codex/-/codex-0.175.0.tgz', integrity: dummySha512 },
    }), { status: 200 }),
  );
  assert.equal(codexEqual.version, '0.175.0');
  assert.equal(codexEqual.preferredSource, 'mirror');

  const mirrorOrigin = ['https:', '', 'dl.medopl.com'].join('/');
  const npmOrigin = ['https:', '', 'registry.npmjs.org'].join('/');
  const codexPlatformExact = await resolveCodexTarballNewestWins(
    '0.175.0-darwin-arm64',
    { OPL_DL_MIRROR_BASE_URL: mirrorOrigin },
    async (input) => {
      const url = String(input);
      assert.equal(url, `${mirrorOrigin}/runtime-deps/npm/@openai/codex/0.175.0-darwin-arm64`);
      return new Response(JSON.stringify({
        version: '0.175.0-darwin-arm64',
        dist: {
          tarball: `${npmOrigin}/@openai/codex/-/codex-0.175.0-darwin-arm64.tgz`,
          integrity: dummySha512,
        },
      }), { status: 200 });
    },
  );
  assert.equal(codexPlatformExact.version, '0.175.0-darwin-arm64');
  assert.equal(codexPlatformExact.preferredSource, 'mirror');
  assert.equal(
    codexPlatformExact.mirrorTarballUrl,
    `${mirrorOrigin}/runtime-deps/codex/codex-0.175.0-darwin-arm64.tgz`,
  );
  assert.equal(codexEqual.mirrorTarballUrl, 'https://dl.medopl.com/runtime-deps/codex/codex-0.175.0.tgz');

  const agyUpstreamNewer = await resolveAgyArchiveNewestWins(
    'darwin-arm64',
    { OPL_DL_MIRROR_BASE_URL: 'https://dl.medopl.com' },
    async (input) => {
      const url = String(input);
      if (url.includes('manifest.json')) {
        return new Response(JSON.stringify({
          schema: 'opl_runtime_deps_mirror_manifest.v1',
          agy_cli: {
            version: '1.5.24',
            platforms: {
              'darwin-arm64': {
                url: `/runtime-deps/agy/darwin-arm64/${dummySha256}/agy.tar.zst`,
                sha256: dummySha256,
              },
            },
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        version: '1.5.25,build99',
        url: 'https://dl.google.com/antigravity/1.5.25/agy-darwin-arm64.tar.gz',
        sha256: dummySha256,
      }), { status: 200 });
    },
  );
  assert.equal(agyUpstreamNewer.version, '1.5.25');
  assert.equal(agyUpstreamNewer.source, 'upstream');
});

test('Two-stage slot hygiene cleans legacy Codex generations and prunes previous slot after health verification', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-two-stage-prune-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, 'runtime');

  const legacyCodexDir = path.join(runtimeRoot, 'generations', 'codex-legacy-1234');
  copyExecutableStub(STUB_CODEX_PATH, path.join(legacyCodexDir, 'bin', 'codex'));

  const makeCodexStage = (ver: string) => {
    const dir = path.join(root, `src-${ver}`);
    copyExecutableStub(STUB_CODEX_PATH, path.join(dir, 'bin', 'codex'));
    return dir;
  };

  await stageAndActivateEngineSlot({
    runtimeRoot,
    engineId: 'codex',
    version: '0.174.0',
    sourceDir: makeCodexStage('0.174.0'),
    binaryRelPath: 'bin/codex',
    source: 'mirror',
  });
  assert.equal(fs.existsSync(legacyCodexDir), false, 'legacy generations/codex-* must be removed on slot activation');

  const leaseOld = await acquireEngineLease({ runtimeRoot, engineId: 'codex', version: '0.174.0', pid: process.pid });
  await stageAndActivateEngineSlot({
    runtimeRoot,
    engineId: 'codex',
    version: '0.175.0',
    sourceDir: makeCodexStage('0.175.0'),
    binaryRelPath: 'bin/codex',
    source: 'upstream',
  });

  const earlyPrune = await pruneVerifiedPreviousSlot({ runtimeRoot, engineId: 'codex' });
  assert.equal(earlyPrune.prunedVersion, null);
  assert.equal(earlyPrune.skippedReason, 'current_not_yet_verified_healthy');

  const healthyWithLease = await markEngineSlotHealthy({ runtimeRoot, engineId: 'codex', version: '0.175.0' });
  assert.equal(healthyWithLease.verifiedVersion, '0.175.0');
  assert.equal(healthyWithLease.prunedPreviousVersion, null);

  await leaseOld.release();
  const finalPrune = await pruneVerifiedPreviousSlot({ runtimeRoot, engineId: 'codex' });
  assert.equal(finalPrune.prunedVersion, '0.174.0');

  const finalInspect = await inspectEngineSlots({ runtimeRoot, engineId: 'codex' });
  assert.equal(finalInspect.current_version, '0.175.0');
  assert.equal(finalInspect.previous_version, null);
  assert.equal(finalInspect.current_verified_healthy, true);
  assert.deepEqual(finalInspect.installed_versions, ['0.175.0']);

  const gc = await gcEngineSlots(runtimeRoot, 'codex');
  assert.deepEqual(gc.retained, ['0.175.0']);
});
