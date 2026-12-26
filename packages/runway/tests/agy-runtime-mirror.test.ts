import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { buildAgyGatewayEnv } from '@opl/connect';
import {
  buildAgyEphemeralSettingsPayload,
  ensureAgyRuntime,
  importAgyRuntime,
  managedAgyBinary,
  resolveRuntimeMirrorBaseUrl,
  resolveRuntimeMirrorBaseUrls,
  resolveMirrorToolArtifact,
  fetchRuntimeMirrorManifest,
} from '../src/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB_AGY_PATH = path.join(HERE, 'helpers', 'stub-agy.mjs');

function stageStubDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'agy');
  fs.copyFileSync(STUB_AGY_PATH, target);
  fs.chmodSync(target, 0o755);
}

function packTarZst(sourceDir: string, outFile: string): { sha256: string; sizeBytes: number } {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tarFile = `${outFile}.tar`;
  const res = spawnSync('tar', ['-cf', tarFile, '-C', sourceDir, '.'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const compressed = zlib.zstdCompressSync(fs.readFileSync(tarFile));
  fs.rmSync(tarFile, { force: true });
  fs.writeFileSync(outFile, compressed);
  const sha256 = crypto.createHash('sha256').update(compressed).digest('hex');
  return { sha256, sizeBytes: compressed.byteLength };
}

test('buildAgyGatewayEnv and buildAgyEphemeralSettingsPayload enforce deterministic startup settings', () => {
  const built = buildAgyGatewayEnv({
    GEMINI_API_KEY: 'test-gemini-key',
    GOOGLE_API_KEY: 'conflict-key',
  });
  assert.equal(built.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(built.env.NO_UPDATE_NOTIFIER, '1');
  assert.equal(built.env.DO_NOT_TRACK, '1');
  assert.equal(built.env.ANTIGRAVITY_SENTRY_SAMPLE_RATE, '0');
  assert.equal('GOOGLE_API_KEY' in built.env, false);

  const defaultSettings = buildAgyEphemeralSettingsPayload({
    task_id: 't1',
    stage_run_id: 'sr1',
    attempt_id: 'att1',
    stage_id: 's1',
    role: 'producer',
    workspace_root: '/tmp',
    sandbox_mode: 'workspace-write',
    prompt: 'hi',
    knowledge_snapshot_refs: [],
    mcp_servers: [],
    skill_dirs: [],
  });
  assert.equal(defaultSettings, null);

  const apiKeySettings = buildAgyEphemeralSettingsPayload(
    {
      task_id: 't1',
      stage_run_id: 'sr1',
      attempt_id: 'att1',
      stage_id: 's1',
      role: 'producer',
      workspace_root: '/tmp',
      sandbox_mode: 'workspace-write',
      prompt: 'hi',
      knowledge_snapshot_refs: [],
      mcp_servers: [],
      skill_dirs: [],
    },
    { useGeminiApiKey: true },
  );
  assert.deepEqual(apiKeySettings, { modelProvider: 'gemini' });

  assert.equal(resolveRuntimeMirrorBaseUrl({ OPL_DL_MIRROR_DISABLED: '1' }), null);
  assert.deepEqual(resolveRuntimeMirrorBaseUrls({ OPL_DL_MIRROR_DISABLED: '1' }), []);
  assert.deepEqual(resolveRuntimeMirrorBaseUrls({}), ['https://dl.medopl.cn', 'https://dl.medopl.com']);
  assert.deepEqual(resolveRuntimeMirrorBaseUrls({ OPL_DL_MIRROR_BASE_URL: 'https://mirror.example/' }), ['https://mirror.example']);
  const defaultMirror = resolveRuntimeMirrorBaseUrl({});
  assert.equal(defaultMirror, 'https://dl.medopl.cn');
});

test('resolveMirrorToolArtifact resolves optional per-platform tools and fails open', async () => {
  const sha256 = 'a'.repeat(64);
  const fetchImpl: typeof fetch = async (input) => {
    assert.equal(String(input), 'https://mirror.example/runtime-deps/manifest.json');
    return new Response(JSON.stringify({
      schema: 'opl_runtime_deps_mirror_manifest.v1',
      tools: { rg: { platforms: { 'linux-x64': {
        url: '/runtime-deps/tools/rg/linux-x64/rg.tar.gz', sha256, upstream_url: 'https://github.com/BurntSushi/ripgrep/releases/latest',
      } } } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  assert.deepEqual(await resolveMirrorToolArtifact('rg', 'linux-x64', {
    OPL_DL_MIRROR_BASE_URL: 'https://mirror.example',
  }, fetchImpl), {
    url: 'https://mirror.example/runtime-deps/tools/rg/linux-x64/rg.tar.gz',
    sha256,
    upstream_url: 'https://github.com/BurntSushi/ripgrep/releases/latest',
  });
  assert.equal(await resolveMirrorToolArtifact('fd', 'linux-x64', {
    OPL_DL_MIRROR_BASE_URL: 'https://mirror.example',
  }, async () => { throw new Error('offline'); }), null);
});

test('resolveMirrorToolArtifact selects top-level Codex platform and package entries', async () => {
  const integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
  const fetchImpl = async () => Response.json({
    schema: 'opl_runtime_deps_mirror_manifest.v1',
    codex_cli: {
      version: '1.0.0',
      package: { url: '/package.tgz', integrity },
      platforms: { 'darwin-arm64': { url: '/darwin-arm64.tgz', integrity } },
    },
  });
  const env = { OPL_DL_MIRROR_BASE_URL: 'https://mirror.example' };
  assert.deepEqual(await resolveMirrorToolArtifact('codex-cli', 'darwin-arm64', env, fetchImpl), {
    url: 'https://mirror.example/darwin-arm64.tgz', version: '1.0.0', integrity,
  });
  assert.deepEqual(await resolveMirrorToolArtifact('codex-cli', 'linux-x64', env, fetchImpl), {
    url: 'https://mirror.example/package.tgz', version: '1.0.0', integrity,
  });
});

test('ensureAgyRuntime installs from Full agy_offline_seed without network calls', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-agy-full-seed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const platform = `${process.platform}-${process.arch}`;
  const stubSrc = path.join(root, 'stub-src');
  stageStubDirectory(stubSrc);

  const seedRel = `runtime-payloads/agy-cli/1.5.17/agy-${platform}.tar.zst`;
  const seedAbs = path.join(root, 'full', seedRel);
  const { sha256, sizeBytes } = packTarZst(stubSrc, seedAbs);

  const manifestPath = path.join(root, 'full', 'manifest', 'full-package-manifest.json');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({
    agy_offline_seed: {
      schema: 'opl_full_agy_offline_seed.v1',
      version: '1.5.17',
      installation_owner: 'one-person-lab',
      archive: {
        path: seedRel,
        sha256,
        size_bytes: sizeBytes,
        platform,
      },
    },
  }));

  const runtimeRoot = path.join(root, 'runtime');
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: '/usr/bin:/bin',
    OPL_RUNTIME_ROOT: runtimeRoot,
    OPL_FULL_RUNTIME_HOME: path.join(root, 'full'),
    OPL_DL_MIRROR_DISABLED: '1',
  };

  const result = await ensureAgyRuntime(env, {
    fetchImpl: async () => {
      throw new Error('Network must not be called when Full agy_offline_seed is present');
    },
  });

  assert.equal(result.status, 'installed');
  assert.equal(result.source, 'bundled_seed');
  assert.equal(result.version, '1.5.17');
  assert.equal(result.runtime_binary_path, managedAgyBinary(env));
  assert.equal(fs.existsSync(managedAgyBinary(env)), true);
});

test('ensureAgyRuntime verifies SHA-256 on mirror stream and importAgyRuntime imports local archive', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-agy-mirror-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const platform = `${process.platform}-${process.arch}`;
  const stubSrc = path.join(root, 'mirror-src');
  stageStubDirectory(stubSrc);
  const archiveFile = path.join(root, 'agy-1.5.17.tar.zst');
  const { sha256 } = packTarZst(stubSrc, archiveFile);
  const archiveBytes = fs.readFileSync(archiveFile);

  let corruptStream = true;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/runtime-deps/manifest.json')) {
      return new Response(JSON.stringify({
        schema: 'opl_runtime_deps_mirror_manifest.v1',
        agy_cli: {
          version: '1.5.17',
          platforms: {
            [platform]: {
              url: `/runtime-deps/agy/${platform}/${sha256}/agy.tar.zst`,
              sha256,
            },
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith(`/runtime-deps/agy/${platform}/${sha256}/agy.tar.zst`)) {
      return new Response(corruptStream ? Buffer.from('bad-bytes') : archiveBytes, { status: 200 });
    }
    throw new Error(`Unreachable upstream: ${url}`);
  };

  const runtimeRoot = path.join(root, 'runtime');
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: '/usr/bin:/bin',
    OPL_RUNTIME_ROOT: runtimeRoot,
  };

  await assert.rejects(ensureAgyRuntime(env, { fetchImpl: mockFetch }));

  corruptStream = false;
  const installed = await ensureAgyRuntime(env, { fetchImpl: mockFetch });
  assert.equal(installed.status, 'installed');
  assert.equal(installed.source, 'mirror');
  assert.equal(installed.version, '1.5.17');

  const oplpackPath = path.join(root, 'OPL-Agy-1.5.17.oplpack');
  const importedMeta = packTarZst(stubSrc, oplpackPath);

  const imported = await importAgyRuntime(
    { sourcePath: oplpackPath, expectedSha256: importedMeta.sha256 },
    env,
  );
  assert.equal(imported.status, 'installed');
  assert.equal(imported.source, 'local_import');
  assert.equal(imported.version, '1.5.17');

  // Verify upstream Linux tarballs naming the executable `antigravity` instead of `agy` also install cleanly
  const upstreamDir = path.join(root, 'upstream-src');
  fs.mkdirSync(upstreamDir, { recursive: true });
  fs.copyFileSync(STUB_AGY_PATH, path.join(upstreamDir, 'antigravity'));
  fs.chmodSync(path.join(upstreamDir, 'antigravity'), 0o755);
  const upstreamTgz = path.join(root, 'cli_linux_x64.tar.gz');
  const tarRes = spawnSync('tar', ['-czf', upstreamTgz, '-C', upstreamDir, 'antigravity'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    encoding: 'utf8',
  });
  assert.equal(tarRes.status, 0, tarRes.stderr);
  const tgzSha = crypto.createHash('sha256').update(fs.readFileSync(upstreamTgz)).digest('hex');
  const upstreamImported = await importAgyRuntime(
    { sourcePath: upstreamTgz, expectedSha256: tgzSha },
    env,
  );
  assert.equal(upstreamImported.status, 'installed');
  assert.equal(upstreamImported.version, '1.5.17');
  assert.equal(fs.existsSync(managedAgyBinary(env)), true);
});

test('fetchRuntimeMirrorManifest falls back from dl.medopl.cn to dl.medopl.com', async () => {
  const seen: string[] = [];
  const res = await fetchRuntimeMirrorManifest({}, async (input) => {
    const url = String(input);
    seen.push(url);
    if (url.startsWith('https://dl.medopl.cn/')) {
      return new Response('unavailable', { status: 503 });
    }
    return Response.json({ schema: 'opl_runtime_deps_mirror_manifest.v1' });
  });
  assert.equal(res?.mirrorBase, 'https://dl.medopl.com');
  assert.deepEqual(seen, [
    'https://dl.medopl.cn/runtime-deps/manifest.json',
    'https://dl.medopl.com/runtime-deps/manifest.json',
  ]);
});
