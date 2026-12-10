import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareDependencyVersions, readDependencyReleasePolicy, resolveDependencyRelease, resolveDependencyReleases, fetchDependencyArchive, dependencyArchiveCachePath } from '../scripts/dependency-release-resolution.ts';

test('public CLI writes the frozen dependency receipt once', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-dependency-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const policy = path.join(root, 'policy.json');
  const output = path.join(root, 'resolution.json');
  fs.writeFileSync(policy, JSON.stringify({ schema_version: 'test', sources: {} }));
  const script = fileURLToPath(new URL('../scripts/resolve-dependency-releases.mjs', import.meta.url));
  const args = [script, '--policy', policy, '--platform', 'linux', '--arch', 'x64', '--output', output];
  const first = spawnSync(process.execPath, ['--experimental-strip-types', ...args], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const saved = fs.readFileSync(output, 'utf8');
  assert.equal(first.stdout, saved);
  const { schema_version, platform, architecture, dependencies } = JSON.parse(saved);
  assert.deepEqual({ schema_version, platform, architecture, dependencies }, {
    schema_version: 'opl.resolved-dependency-releases.v1', platform: 'linux', architecture: 'x64', dependencies: [],
  });
  const retry = spawnSync(process.execPath, ['--experimental-strip-types', ...args], { encoding: 'utf8' });
  assert.equal(retry.status, 1);
  assert.equal(JSON.parse(retry.stderr).schema_version, 'opl.dependency-release-resolution-error.v1');
  assert.equal(fs.readFileSync(output, 'utf8'), saved);
});

test('verified archive cache reuses bytes across discovery and installation while metadata stays fresh', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-dependency-cache-'));
  const url = 'https://example.test/sample-tool.tgz';
  let bytes = Buffer.from('official sample archive');
  let metadataRequests = 0, archiveRequests = 0;
  const sha = () => createHash('sha256').update(bytes).digest('hex');
  const options = {
    archiveCacheDir: path.join(root, 'cache'), platform: 'darwin', architecture: 'arm64',
    source: { kind: 'json-manifest' as const, url: 'https://example.test/latest.json', platforms: { 'darwin-arm64': 'archive' } },
    fetch: async (input: any) => {
      if (String(input).endsWith('.json')) {
        metadataRequests += 1;
        return new Response(JSON.stringify({ version: '1.0.0', archive: { url, sha256: sha() } }));
      }
      archiveRequests += 1;
      return new Response(bytes);
    },
  };
  try {
    assert.equal(readDependencyReleasePolicy().sources['temporal-cli'], undefined);
    const first = await resolveDependencyRelease('sample-tool', options);
    assert.equal(archiveRequests, 1);
    assert.equal((await resolveDependencyRelease('sample-tool', options)).archive_sha256, first.archive_sha256);
    assert.equal(metadataRequests, 2);
    assert.equal(archiveRequests, 1);
    const output = path.join(root, 'install/sample-tool.tgz');
    await fetchDependencyArchive(url, sha(), output, options);
    assert.deepEqual(fs.readFileSync(output), bytes);
    assert.equal(archiveRequests, 1, 'installer consumes the resolver download');
    fs.writeFileSync(dependencyArchiveCachePath(url, options.archiveCacheDir), 'damaged');
    await fetchDependencyArchive(url, sha(), output, options);
    assert.equal(archiveRequests, 2);
    bytes = Buffer.from('changed official bytes at the same URL');
    assert.equal((await resolveDependencyRelease('sample-tool', options)).archive_sha256, sha());
    assert.equal(archiveRequests, 3, 'fresh official identity invalidates old bytes');
    await assert.rejects(() => resolveDependencyRelease('sample-tool', { ...options, fetch: async () => new Response('', { status: 503 }) }), /503/);
    const previousOutput = fs.readFileSync(output);
    await assert.rejects(() => fetchDependencyArchive(url, 'a'.repeat(64), output, options), /SHA-256/);
    assert.deepEqual(fs.readFileSync(output), previousOutput, 'failed download leaves the previous output intact');
    const unavailableCache = path.join(root, 'not-a-directory');
    fs.writeFileSync(unavailableCache, 'block cache creation');
    await fetchDependencyArchive(url, sha(), output, { ...options, archiveCacheDir: unavailableCache });
    assert.deepEqual(fs.readFileSync(output), bytes, 'unavailable cache still permits a verified install');
    assert.ok(!fs.readdirSync(options.archiveCacheDir).some((name) => name.endsWith('.partial')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Codex npm archives reuse only after fresh SRI validation and a bad download is not cached', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-codex-cache-'));
  const bytes = Buffer.from('codex platform fixture');
  let downloads = 0;
  const url = 'https://registry.npmjs.org/@openai/codex/-/codex-1.0.0.tgz';
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const options = { archiveCacheDir: root, source: { kind: 'npm' as const, package: '@openai/codex' },
    fetch: async (input: any) => {
      if (String(input).endsWith('/latest')) return new Response(JSON.stringify({ version: '1.0.0', dist: { tarball: url, integrity } }));
      downloads += 1; return new Response(bytes);
    } };
  try {
    await resolveDependencyRelease('codex-cli', options);
    await resolveDependencyRelease('codex-cli', options);
    assert.equal(downloads, 1);
    fs.rmSync(dependencyArchiveCachePath(url, root));
    await assert.rejects(() => resolveDependencyRelease('codex-cli', { ...options,
      fetch: async (input: any) => String(input).endsWith('/latest') ? options.fetch(input) : new Response('bad bytes'),
    }), /integrity/);
    assert.equal(fs.existsSync(dependencyArchiveCachePath(url, root)), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('dependency version comparison preserves a newer installed release', () => {
  assert.equal(compareDependencyVersions('0.6.6', '0.5.4'), 1);
  assert.equal(compareDependencyVersions('v1.9.1', '1.9.1'), 0);
});

test('manifest resolution uses the official platform archive and digest', async () => {
  const manifest = { version: '0.6.6', app: { url: 'https://example.invalid/companion/0.6.6/Companion.app.zip', sha256: '42cb1b1dcf591df766111e7cb6d075451f0caf0b94f0cad923505fd0d4bf3886', team_id: '2J9472RW75' } };
  const policy = { schema_version: 'test', sources: { 'sample-manifest-app': { kind: 'json-manifest' as const, url: 'https://example.invalid/companion/latest/version.json', platforms: { 'darwin-arm64': 'app' } } } };
  const fetch: typeof globalThis.fetch = async () => new Response(JSON.stringify(manifest), { headers: { 'content-type': 'application/json' } });
  const resolved = await resolveDependencyRelease('sample-manifest-app', { policy, platform: 'darwin', architecture: 'arm64', fetch, verifyArchive: false });
  assert.equal(resolved.version, '0.6.6');
  assert.equal(resolved.archive_sha256, manifest.app.sha256);
  assert.equal(resolved.archive_url, manifest.app.url);
});

test('batch resolution rejects duplicate identities and freezes each result', async () => {
  await assert.rejects(() => resolveDependencyReleases(['x', 'x'], { policy: { schema_version: 'test', sources: {} } }), /only once/);
  const policy = { schema_version: 'test', sources: { x: { kind: 'json-manifest' as const, url: 'https://example.test/version.json', platforms: { 'darwin-arm64': 'app' } } } };
  const fetch = async () => new Response(JSON.stringify({ version: '1.0.0', app: { url: 'https://example.test/1.0.0/a.zip', sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }));
  const [result] = await resolveDependencyReleases(['x'], { policy, platform: 'darwin', architecture: 'arm64', fetch, verifyArchive: false });
  assert.equal(Object.isFrozen(result), true);
});

test('Full source identity follows the exact release tag rather than target_commitish', async () => {
  const policy = { schema_version: 'test', sources: { officecli: { kind: 'github-release' as const, repository: 'iOfficeAI/OfficeCLI', source_commit_required: true, asset: 'officecli-mac-arm64' } } };
  const endpoints: string[] = [];
  const githubApi = async (endpoint: string) => {
    endpoints.push(endpoint);
    return endpoint.endsWith('releases/latest')
      ? { tag_name: 'v1.0.155', target_commitish: 'main', assets: [{ name: 'officecli-mac-arm64', browser_download_url: 'https://github.com/iOfficeAI/OfficeCLI/releases/download/v1.0.155/officecli-mac-arm64', digest: 'sha256:' + 'a'.repeat(64), size: 1 }] }
      : { sha: 'b'.repeat(40) };
  };
  const result = await resolveDependencyRelease('officecli', { policy, platform: 'darwin', architecture: 'arm64', githubApi, verifyArchive: false });
  assert.equal(result.resolved_commit, 'b'.repeat(40));
  assert.deepEqual(endpoints, ['repos/iOfficeAI/OfficeCLI/releases/latest', 'repos/iOfficeAI/OfficeCLI/commits/v1.0.155']);
});

test('mineru-open-api accepts the registry-verified mirror archive and validates its gitHead', async () => {
  const bytes = new TextEncoder().encode('verified npm fixture');
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const tarball = 'https://registry.npmjs.org/mineru-open-api/-/mineru-open-api-0.5.9.tgz';
  const mirror = 'https://mirror.example/runtime-deps/mineru-open-api/mineru-open-api-0.5.9.tgz';
  const commit = 'c'.repeat(40);
  const downloads: string[] = [];
  const options = {
    env: { OPL_DL_MIRROR_BASE_URL: 'https://mirror.example' },
    githubApi: async () => ({ sha: commit }),
    fetch: async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/manifest.json')) {
        return Response.json({
          schema: 'opl_runtime_deps_mirror_manifest.v1',
          tools: { 'mineru-open-api': { version: '0.5.9', kind: 'npm', package: {
            version: '0.5.9', url: mirror, upstream_url: tarball, integrity,
          } } },
        });
      }
      if (url.endsWith('/latest')) return Response.json({ version: '0.5.9', gitHead: commit, dist: { tarball, integrity } });
      downloads.push(url);
      return new Response(bytes);
    },
  };
  const resolved = await resolveDependencyRelease('mineru-open-api', options);
  assert.equal(resolved.resolved_commit, commit);
  assert.equal(resolved.archive_sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(downloads, [mirror]);
  await assert.rejects(() => resolveDependencyRelease('mineru-open-api', { ...options, githubApi: async () => ({ sha: 'd'.repeat(40) }) }), /configured repository/);
});

test('xberg freezes the official SHA-256 and uses matching mirror bytes before falling back', async () => {
  const url = 'https://github.com/xberg-io/xberg/releases/download/v1.5.5/xberg-cli-x86_64-unknown-linux-musl.tar.gz';
  const mirror = 'https://mirror.example/runtime-deps/xberg/linux-x64/tool.tar.gz';
  const bytes = 'official xberg archive';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const options = {
    env: { OPL_DL_MIRROR_BASE_URL: 'https://mirror.example' },
    platform: 'linux',
    architecture: 'x64',
    githubApi: async (endpoint: string) => {
      assert.equal(endpoint, 'repos/xberg-io/xberg/releases/latest');
      return { tag_name: 'v1.5.5', assets: [{
        name: new URL(url).pathname.split('/').at(-1),
        browser_download_url: url, digest: 'sha256:' + sha256,
      }] };
    },
  };

  for (const failure of ['none', 'bad-digest', 'unreachable', 'stale', 'manifest-timeout', 'bad-upstream']) {
    const downloads: string[] = [];
    const run = () => resolveDependencyRelease('xberg', {
      ...options,
      fetch: async (input) => {
        const request = String(input);
        if (request.endsWith('/manifest.json')) {
          if (failure === 'manifest-timeout') throw new DOMException('mirror timed out', 'TimeoutError');
          return Response.json({
            schema: 'opl_runtime_deps_mirror_manifest.v1',
            tools: { xberg: { version: failure === 'stale' ? '1.5.4' : '1.5.5', platforms: {
              'linux-x64': { url: mirror, upstream_url: url, sha256 },
            } } },
          });
        }
        downloads.push(request);
        if (request === mirror && failure === 'unreachable') throw new Error('mirror unreachable');
        return new Response((request === mirror && failure === 'bad-digest') || failure === 'bad-upstream'
          ? 'corrupt archive' : bytes);
      },
    });
    if (failure === 'bad-upstream') {
      await assert.rejects(run(), /archive SHA-256/);
    } else {
      const result = await run();
      assert.equal(result.archive_sha256, sha256);
      assert.equal(result.archive_url, url);
      assert.equal(result.install_metadata.format, 'tar.gz');
    }
    assert.deepEqual(downloads,
      failure === 'none' ? [mirror] : ['stale', 'manifest-timeout'].includes(failure) ? [url] : [mirror, url]);
  }
});

test('xberg linux-arm64 selects musl over gnu and ignores gnu mirror entries', async () => {
  const url = 'https://github.com/xberg-io/xberg/releases/download/v1.5.5/xberg-cli-aarch64-unknown-linux-musl.tar.gz';
  const gnuUrl = 'https://github.com/xberg-io/xberg/releases/download/v1.5.5/xberg-cli-aarch64-unknown-linux-gnu.tar.gz';
  const gnuMirror = 'https://mirror.example/runtime-deps/tools/xberg/linux-arm64/gnu/xberg-cli-aarch64-unknown-linux-gnu.tar.gz';
  const bytes = 'official xberg arm64 musl archive';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const gnuSha256 = createHash('sha256').update('gnu glibc 2.38 archive').digest('hex');
  const downloads: string[] = [];

  const result = await resolveDependencyRelease('xberg', {
    env: { OPL_DL_MIRROR_BASE_URL: 'https://mirror.example' },
    platform: 'linux',
    architecture: 'arm64',
    githubApi: async (endpoint: string) => {
      assert.equal(endpoint, 'repos/xberg-io/xberg/releases/latest');
      return {
        tag_name: 'v1.5.5',
        assets: [
          {
            name: 'xberg-cli-aarch64-unknown-linux-gnu.tar.gz',
            browser_download_url: gnuUrl,
            digest: `sha256:${gnuSha256}`,
          },
          {
            name: 'xberg-cli-aarch64-unknown-linux-musl.tar.gz',
            browser_download_url: url,
            digest: `sha256:${sha256}`,
          },
        ],
      };
    },
    fetch: async (input) => {
      const request = String(input);
      if (request.endsWith('/manifest.json')) {
        return Response.json({
          schema: 'opl_runtime_deps_mirror_manifest.v1',
          tools: {
            xberg: {
              version: '1.5.5',
              platforms: {
                'linux-arm64': { url: gnuMirror, upstream_url: gnuUrl, sha256: gnuSha256 },
              },
            },
          },
        });
      }
      downloads.push(request);
      assert.equal(request, url);
      return new Response(bytes);
    },
  });

  assert.equal(result.archive_url, url);
  assert.equal(result.archive_sha256, sha256);
  assert.equal(result.install_metadata.asset_name, 'xberg-cli-aarch64-unknown-linux-musl.tar.gz');
  assert.deepEqual(downloads, [url]);
});

test('xberg Darwin uses the matching first-party tag and verifies both mirror archives', async () => {
  const bytes = 'signed Darwin archive fixture';
  const digest = createHash('sha256').update(bytes).digest('hex');
  const tag = 'runtime-deps-xberg-v1.5.5';
  const assetRepo = 'gaofeng21cn/opl-release';
  for (const [architecture, rustArch] of [['arm64', 'aarch64'], ['x64', 'x86_64']]) {
    const name = `xberg-cli-${rustArch}-apple-darwin.tar.gz`;
    const url = `https://github.com/${assetRepo}/releases/download/${tag}/${name}`;
    const mirrorUrl = `https://mirror.example/runtime-deps/tools/xberg/darwin-${architecture}/${digest}/${name}`;
    const requests: string[] = [];
    const options = {
      platform: 'darwin', architecture,
      env: { OPL_DL_MIRROR_BASE_URL: 'https://mirror.example' },
      githubApi: async (endpoint: string) => {
        if (endpoint === 'repos/xberg-io/xberg/releases/latest') return { tag_name: 'v1.5.5' };
        assert.equal(endpoint, `repos/${assetRepo}/releases/tags/${tag}`);
        return { tag_name: tag, assets: [{ name, browser_download_url: url, digest: `sha256:${digest}` }] };
      },
      fetch: (async (input) => {
        const request = String(input);
        if (request.endsWith('/manifest.json')) return Response.json({
          schema: 'opl_runtime_deps_mirror_manifest.v1',
          tools: { xberg: { version: '1.5.5', platforms: {
            [`darwin-${architecture}`]: { url: mirrorUrl, upstream_url: url, sha256: digest },
          } } },
        });
        requests.push(request);
        return new Response(bytes);
      }) as typeof fetch,
    };
    const result = await resolveDependencyRelease('xberg', options);
    assert.equal(result.version, '1.5.5');
    assert.equal(result.source_ref, `https://github.com/${assetRepo}/releases/tag/${tag}`);
    assert.equal(result.archive_url, url);
    assert.equal(result.archive_sha256, digest);
    assert.equal(result.install_metadata.release_tag, tag);
    assert.deepEqual(requests, [mirrorUrl]);

    await assert.rejects(resolveDependencyRelease('xberg', {
      ...options,
      githubApi: async (endpoint) => endpoint.endsWith('/latest')
        ? { tag_name: 'v1.5.5' }
        : { tag_name: 'runtime-deps-xberg-v1.5.4' },
    }), /did not publish a stable release/);
  }
});

test('agy-cli resolves mirror metadata without bytes and verifies the mirror download', async (t) => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-agy-cache-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const base = 'https://mirror.example';
  const manifestUrl = base + '/runtime-deps/manifest.json';
  const mirrorPath = '/runtime-deps/agy/cli_mac_arm64.tar.gz';
  const upstream = 'https://example.test/agy/cli_mac_arm64.tar.gz';
  const bytes = 'official agy archive';
  const digest = createHash('sha256').update(bytes).digest('hex');
  const requests: string[] = [];
  let archiveBytes = bytes;
  const options = {
    platform: 'darwin',
    architecture: 'arm64',
    archiveCacheDir: cache,
    env: { OPL_DL_MIRROR_BASE_URL: base },
    fetch: (async (input) => {
      const url = String(input);
      requests.push(url);
      if (url === manifestUrl) return Response.json({
        schema: 'opl_runtime_deps_mirror_manifest.v1',
        agy_cli: { version: '1.0.0', platforms: { 'darwin-arm64': {
          url: mirrorPath, upstream_url: upstream, sha256: digest, size_bytes: Buffer.byteLength(bytes),
        } } },
      });
      assert.ok([base + mirrorPath, upstream].includes(url), url);
      return new Response(archiveBytes);
    }) as typeof fetch,
  };

  const metadata = await resolveDependencyRelease('agy-cli', { ...options, verifyArchive: false });
  assert.equal(metadata.version, '1.0.0');
  assert.equal(metadata.archive_url, upstream);
  assert.equal(metadata.archive_sha256, digest);
  assert.equal(metadata.archive_size_bytes, Buffer.byteLength(bytes));
  assert.deepEqual(metadata.install_metadata, { format: 'tar.gz', binary: 'agy' });
  assert.deepEqual(requests.splice(0), [manifestUrl]);

  assert.deepEqual(await resolveDependencyRelease('agy-cli', options), metadata);
  assert.deepEqual(requests.splice(0), [manifestUrl, base + mirrorPath]);

  fs.unlinkSync(dependencyArchiveCachePath(upstream, cache));
  archiveBytes = 'corrupt archive';
  await assert.rejects(resolveDependencyRelease('agy-cli', options), /archive SHA-256/);
  assert.deepEqual(requests, [manifestUrl, base + mirrorPath, upstream]);
});

test('agy-cli falls back to the official Cask for each macOS architecture', async () => {
  const caskUrl = 'https://formulae.brew.sh/api/cask/antigravity-cli.json';
  const armArchive = { url: 'https://example.test/agy-arm.tar.gz', sha256: 'a'.repeat(64) };
  const intelArchive = { url: 'https://example.test/agy-x64.tar.gz', sha256: 'b'.repeat(64) };
  const options = {
    platform: 'darwin',
    verifyArchive: false,
    env: { OPL_DL_MIRROR_DISABLED: '1' },
    fetch: (async (input) => {
      assert.equal(String(input), caskUrl);
      return Response.json({
        version: '1.0.0,12345',
        ...armArchive,
        variations: { tahoe: intelArchive, x86_64_linux: { url: 'https://example.test/linux.tar.gz' } },
      });
    }) as typeof fetch,
  };
  for (const [architecture, expected] of [['arm64', armArchive], ['x64', intelArchive]] as const) {
    const result = await resolveDependencyRelease('agy-cli', { ...options, architecture });
    assert.equal(result.version, '1.0.0');
    assert.equal(result.archive_url, expected.url);
    assert.equal(result.archive_sha256, expected.sha256);
    assert.equal(result.source_ref, caskUrl);
  }
  await assert.rejects(resolveDependencyRelease('agy-cli', { ...options, platform: 'win32', architecture: 'arm64' }),
    { message: 'No authenticated mirror or cask archive for win32/arm64.' });
});

test('CLI metadata-only resolves every configured default source including agy-cli', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-default-dependency-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const policyPath = path.join(root, 'policy.json');
  const preload = path.join(root, 'fetch.mjs');
  // Keep the shipped agy source and exercise the CLI's default enumeration with offline fixtures.
  const policy = readDependencyReleasePolicy();
  const fixtureUrl = 'https://example.test/latest.json';
  const sources = Object.fromEntries(Object.keys(policy.sources).map((id) => [id, id === 'agy-cli' ? policy.sources[id] : {
    kind: 'json-manifest', url: fixtureUrl, platforms: { 'darwin-arm64': 'archive' },
  }]));
  fs.writeFileSync(policyPath, JSON.stringify({ ...policy, sources }));
  const archiveUrl = 'https://example.test/archive.tar.gz';
  const digest = 'a'.repeat(64);
  fs.writeFileSync(preload, `
    globalThis.fetch = async (input) => {
      if (String(input) === 'https://mirror.example/runtime-deps/manifest.json') return Response.json({
        schema: 'opl_runtime_deps_mirror_manifest.v1',
        agy_cli: { version: '1.0.0', platforms: { 'darwin-arm64': {
          url: '/runtime-deps/agy/archive.tar.gz', upstream_url: '${archiveUrl}', sha256: '${digest}',
        } } },
      });
      if (String(input) === '${fixtureUrl}') return Response.json({
        version: '1.0.0', archive: { url: '${archiveUrl}', sha256: '${digest}' },
      });
      throw new Error('Unexpected request: ' + input);
    };
  `);
  const script = fileURLToPath(new URL('../scripts/resolve-dependency-releases.mjs', import.meta.url));
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--import', preload, script,
    '--policy', policyPath, '--platform', 'darwin', '--arch', 'arm64', '--metadata-only'], {
    encoding: 'utf8', env: { ...process.env, OPL_DL_MIRROR_BASE_URL: 'https://mirror.example', OPL_DL_MIRROR_DISABLED: '' },
  });
  assert.equal(run.status, 0, run.stderr);
  const dependencies = JSON.parse(run.stdout).dependencies;
  assert.deepEqual(dependencies.map((entry: { dependency_id: string }) => entry.dependency_id), Object.keys(policy.sources));
  assert.equal(dependencies.find((entry: { dependency_id: string }) => entry.dependency_id === 'agy-cli').archive_sha256, digest);
});

test('bun dependency source resolves cross-platform oven-sh/bun asset names', async () => {
  const policy = readDependencyReleasePolicy();
  const expectedAssets = [
    ['darwin', 'arm64', 'bun-darwin-aarch64.zip'],
    ['darwin', 'x64', 'bun-darwin-x64.zip'],
    ['linux', 'arm64', 'bun-linux-aarch64.zip'],
    ['linux', 'x64', 'bun-linux-x64.zip'],
    ['win32', 'x64', 'bun-windows-x64.zip'],
  ] as const;
  const mockDigest = 'a'.repeat(64);
  const assets = expectedAssets.map(([, , name]) => ({
    name,
    browser_download_url: `https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/${name}`,
    digest: `sha256:${mockDigest}`,
    size: 1,
  }));
  const githubApi = async (endpoint: string) => {
    assert.equal(endpoint, 'repos/oven-sh/bun/releases/latest');
    return { tag_name: 'bun-v1.4.5', assets };
  };
  for (const [platform, architecture, assetName] of expectedAssets) {
    const resolved = await resolveDependencyRelease('bun', {
      policy,
      platform,
      architecture,
      githubApi,
      verifyArchive: false,
    });
    assert.equal(resolved.version, '1.4.5');
    assert.equal(resolved.install_metadata.asset_name, assetName);
    assert.equal(
      resolved.archive_url,
      `https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/${assetName}`,
    );
    assert.equal(resolved.archive_sha256, mockDigest);
  }
});

test('agy-cli falls back to official Cask Linux variations and fails closed when missing', async () => {
  const caskUrl = 'https://formulae.brew.sh/api/cask/antigravity-cli.json';
  const linuxX64 = { url: 'https://example.test/agy-linux-x64.tar.gz', sha256: 'c'.repeat(64) };
  const linuxArm64 = { url: 'https://example.test/agy-linux-arm64.tar.gz', sha256: 'd'.repeat(64) };
  const options = {
    platform: 'linux',
    verifyArchive: false,
    env: { OPL_DL_MIRROR_DISABLED: '1' },
    fetch: (async (input) => {
      assert.equal(String(input), caskUrl);
      return Response.json({
        version: '1.5.27,6126849739325440',
        url: 'https://example.test/agy-darwin-arm64.tar.gz',
        sha256: 'a'.repeat(64),
        variations: {
          tahoe: { url: 'https://example.test/agy-darwin-x64.tar.gz', sha256: 'b'.repeat(64) },
          x86_64_linux: linuxX64,
          arm64_linux: linuxArm64,
        },
      });
    }) as typeof fetch,
  };
  for (const [architecture, expected] of [['x64', linuxX64], ['arm64', linuxArm64]] as const) {
    const result = await resolveDependencyRelease('agy-cli', { ...options, architecture });
    assert.equal(result.version, '1.5.27');
    assert.equal(result.archive_url, expected.url);
    assert.equal(result.archive_sha256, expected.sha256);
    assert.equal(result.source_ref, caskUrl);
  }
  await assert.rejects(resolveDependencyRelease('agy-cli', {
    ...options,
    architecture: 'x64',
    fetch: (async () => Response.json({
      version: '1.5.27,6126849739325440',
      url: 'https://example.test/agy-darwin-arm64.tar.gz',
      sha256: 'a'.repeat(64),
      variations: { x86_64_linux: { depends_on: {} } },
    })) as typeof fetch,
  }), { message: 'No authenticated mirror or cask archive for linux/x64.' });
});
