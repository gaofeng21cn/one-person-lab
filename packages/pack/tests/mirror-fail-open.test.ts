import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_OPL_CN_MIRROR_ORIGIN,
  DEFAULT_OPL_MIRROR_ORIGIN,
  effectiveCompliantMirrorOrigins,
  isPublicMirroredOciRepo,
  readOplChannelManifest,
  resolveOplChannelManifestUrls,
  resolveOplMirrorOrigin,
} from '../src/distribution/mirror.ts';
import {
  readOfficialPackageCatalog,
  readOfficialV2Source,
  type OfficialPackageCatalogEntry,
} from '../src/distribution/official-package-catalog.ts';
import { resolveOciArtifact } from '../src/distribution/registry-client.ts';
import { downloadOciSource } from '../src/distribution/source-files.ts';

const mirrorOrigin = 'https://mirror.example.test';
const pkgId = 'sample-pkg';
const sourceRepo = 'https://github.com/gaofeng21cn/sample-pkg.git';
const commit = 'a'.repeat(40);
const version = '1.2.3';

const archiveBytes = Buffer.from('OPL-MIRROR-TEST-ARCHIVE-BYTES\n');
const archiveDigest = 'sha256:' + createHash('sha256').update(archiveBytes).digest('hex');
const contentDigest = 'sha256:' + 'c'.repeat(64);
const payloadBytes = JSON.stringify({
  package_format: 'v2',
  package_id: pkgId,
  package_version: version,
  source_commit: commit,
  source_repo: sourceRepo,
  archive_sha256: archiveDigest,
  content_lock: { digest: contentDigest },
});
const payloadDigest = 'sha256:' + createHash('sha256').update(payloadBytes).digest('hex');

const sampleEntry: OfficialPackageCatalogEntry = {
  package_id: pkgId,
  visibility: 'public',
  version,
  manifest: {
    package_id: pkgId,
    source_repo: sourceRepo,
    version,
    codex_surface: {
      carrier_source_commit: commit,
      configured_codex_plugin_carrier: {
        publication_ref: `ghcr.io/gaofeng21cn/one-person-lab-packages/${pkgId}:latest-stable`,
      },
    },
    v2_release: {
      version,
      source_commit: commit,
      payload_manifest_ref: `payloads/${pkgId}-${version}.json`,
      payload_sha256: payloadDigest,
    },
  },
};

const sampleIndex = {
  schema_version: 'opl_software_catalog_index.v1',
  catalog_id: 'public-registry:opl',
  packages: [sampleEntry],
};

test('mirror helper defaults, opt-outs, and strict public repository scope', () => {
  assert.equal(resolveOplMirrorOrigin({}), DEFAULT_OPL_MIRROR_ORIGIN);
  assert.deepEqual(
    effectiveCompliantMirrorOrigins({ env: {}, hasCustomFetch: false }),
    [DEFAULT_OPL_CN_MIRROR_ORIGIN, DEFAULT_OPL_MIRROR_ORIGIN],
  );
  assert.deepEqual(
    effectiveCompliantMirrorOrigins({ env: { OPL_MIRROR_BASE_URL: 'off' }, hasCustomFetch: false }),
    [],
  );
  const defaultChannelUrls = resolveOplChannelManifestUrls('stable', { env: {}, hasCustomFetch: false });
  assert.equal(defaultChannelUrls.length, 3);
  assert.equal(defaultChannelUrls[0], `${DEFAULT_OPL_CN_MIRROR_ORIGIN}/channels/stable/manifest.json`);
  assert.equal(defaultChannelUrls[1], `${DEFAULT_OPL_MIRROR_ORIGIN}/channels/stable/manifest.json`);
  assert.equal(resolveOplMirrorOrigin({ OPL_MIRROR_BASE_URL: 'off' }), null);
  assert.equal(resolveOplMirrorOrigin({ OPL_MIRROR_BASE_URL: 'direct' }), null);
  assert.equal(resolveOplMirrorOrigin({ OPL_MIRROR_BASE_URL: 'https://dl2.medopl.com/' }), 'https://dl2.medopl.com');
  assert.equal(resolveOplMirrorOrigin({ OPL_MIRROR_BASE_URL: 'http://evil.example.com' }), null);
  assert.equal(isPublicMirroredOciRepo('ghcr.io', 'gaofeng21cn/one-person-lab-packages/mas', false), true);
  assert.equal(isPublicMirroredOciRepo('ghcr.io', 'gaofeng21cn/one-person-lab-framework', false), true);
  assert.equal(isPublicMirroredOciRepo('ghcr.io', 'gaofeng21cn/one-person-lab-private-packages/occ', false), false);
  assert.equal(isPublicMirroredOciRepo('ghcr.io', 'gaofeng21cn/one-person-lab-packages/mas', true), false);
});

test('catalog index & v2 payload use mirror when healthy and Fail-Open on error or tampered bytes', async () => {
  const seen: string[] = [];
  const entries = await readOfficialPackageCatalog({
    runtimeRoot: null,
    mirrorOrigin,
    fetchImpl: async url => {
      seen.push(String(url));
      assert.equal(String(url), `${mirrorOrigin}/catalog/catalog-index.json`);
      return Response.json(sampleIndex);
    },
  });
  assert.equal(entries.get(pkgId)?.version, version);
  assert.deepEqual(seen, [`${mirrorOrigin}/catalog/catalog-index.json`]);

  // Mirror 502 -> silent Fail-Open to raw.githubusercontent.com
  const fallbackSeen: string[] = [];
  const entriesFallback = await readOfficialPackageCatalog({
    runtimeRoot: null,
    mirrorOrigin,
    fetchImpl: async url => {
      fallbackSeen.push(String(url));
      if (String(url).startsWith(mirrorOrigin)) {
        return new Response('bad gateway', { status: 502 });
      }
      return Response.json(sampleIndex);
    },
  });
  assert.equal(entriesFallback.get(pkgId)?.version, version);
  assert.deepEqual(fallbackSeen, [
    `${mirrorOrigin}/catalog/catalog-index.json`,
    'https://raw.githubusercontent.com/gaofeng21cn/opl-catalog/main/catalog-index.json',
  ]);

  // v2 payload corrupted bytes on mirror -> digest mismatch -> Fail-Open to GitHub
  const payloadSeen: string[] = [];
  const verified = await readOfficialV2Source(
    sampleEntry,
    async url => {
      payloadSeen.push(String(url));
      if (String(url).startsWith(mirrorOrigin)) {
        return new Response(JSON.stringify({ tampered: true }), { status: 200 });
      }
      return new Response(payloadBytes, { status: 200 });
    },
    undefined,
    { mirrorOrigin },
  );
  assert.equal(verified?.archiveDigest, archiveDigest);
  assert.deepEqual(payloadSeen, [
    `${mirrorOrigin}/catalog/packages/payloads/${pkgId}-${version}.json`,
    `https://raw.githubusercontent.com/gaofeng21cn/opl-catalog/main/packages/payloads/${pkgId}-${version}.json`,
  ]);
});

test('OCI manifest & blob use mirror for public packages, Fail-Open to ghcr.io, and bypass private repos', async (t) => {
  const manifestBody = {
    layers: [{
      mediaType: 'application/vnd.onepersonlab.package.source.v2+gzip',
      digest: archiveDigest,
      size: archiveBytes.length,
    }],
  };

  // 1. Public package hits mirror without /token request
  const publicSeen: string[] = [];
  const art = await resolveOciArtifact({
    ociRef: `ghcr.io/gaofeng21cn/one-person-lab-packages/${pkgId}:latest-stable`,
    version,
    mirrorOrigin,
    fetchImpl: async url => {
      publicSeen.push(String(url));
      return Response.json(manifestBody);
    },
  });
  assert.equal(art.from_mirror, true);
  assert.equal(art.blob_url, `${mirrorOrigin}/ghcr/v2/gaofeng21cn/one-person-lab-packages/${pkgId}/blobs/${archiveDigest}`);
  assert.deepEqual(publicSeen, [
    `${mirrorOrigin}/ghcr/v2/gaofeng21cn/one-person-lab-packages/${pkgId}/manifests/${version}`,
  ]);

  // 2. Private package or authHeader NEVER touches mirror
  const privSeen: string[] = [];
  const privArt = await resolveOciArtifact({
    ociRef: 'ghcr.io/gaofeng21cn/one-person-lab-private-packages/occ:latest-stable',
    version: '0.2.7',
    authHeader: 'Basic c2VjcmV0',
    mirrorOrigin,
    fetchImpl: async url => {
      const s = String(url);
      privSeen.push(s);
      assert.ok(!s.startsWith(mirrorOrigin), `private repo leaked to mirror: ${s}`);
      if (s.includes('/token?')) return Response.json({ token: 'ghcr-tok' });
      return Response.json(manifestBody);
    },
  });
  assert.equal(privArt.from_mirror, undefined);
  assert.ok(privSeen.some(u => u.startsWith('https://ghcr.io/v2/')));

  // 3. Mirror blob download failure (corrupted or HTTP 502) in downloadOciSource Fail-Opens to direct ghcr.io
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-mirror-dl-test-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const dlCalls: string[] = [];
  const cachedFile = await downloadOciSource(
    {
      kind: 'oci',
      package_id: pkgId,
      ref: `ghcr.io/gaofeng21cn/one-person-lab-packages/${pkgId}:latest-stable`,
      version,
      expected_digest: archiveDigest,
    },
    {
      cacheRoot: tmpRoot,
      mirrorOrigin,
      fetchImpl: async url => {
        const s = String(url);
        if (s.startsWith(mirrorOrigin) && s.includes('/manifests/')) return Response.json(manifestBody);
        if (s.includes('ghcr.io/token?')) return Response.json({ token: 'direct-tok' });
        return Response.json(manifestBody);
      },
      transport: {
        async fetchRange({ url }) {
          dlCalls.push(url);
          if (url.startsWith(mirrorOrigin)) {
            throw new Error('mirror transient failure');
          }
          return {
            status: 206,
            contentRange: `bytes 0-${archiveBytes.length - 1}/${archiveBytes.length}`,
            bytes: archiveBytes,
          };
        },
        async fetchFull({ url }) {
          dlCalls.push(url);
          if (url.startsWith(mirrorOrigin)) {
            throw new Error('mirror transient failure');
          }
          return { status: 200, bytes: archiveBytes };
        },
      },
    },
  );
  assert.deepEqual(fs.readFileSync(cachedFile), archiveBytes);
  assert.equal(dlCalls[0], `${mirrorOrigin}/ghcr/v2/gaofeng21cn/one-person-lab-packages/${pkgId}/blobs/${archiveDigest}`);
  assert.equal(dlCalls[1], `https://ghcr.io/v2/gaofeng21cn/one-person-lab-packages/${pkgId}/blobs/${archiveDigest}`);
});

test('channel manifest reader prefers edge mirror and Fail-Opens to GitHub raw on failure', async () => {
  const sampleChannel = {
    schema: 'opl_channel_manifest.v1' as const,
    channel: 'stable' as const,
    snapshot_id: '2026-12-06T09-00-00Z-v1.0.0',
    published_at: '2026-12-06T09:00:00Z',
    min_shell_abi: 1,
    desktop_carrier: { display_version: '1.0.0' },
    opl_base: { version: '0.3.38', min_shell_abi: 1 },
    dsh_plugins: { composition_id: 'opl-studio-client-0.1.33+opl-agy-native-0.1.7' },
    runtime_engines: { codex_cli: { version: '0.174.0' }, agy_cli: { version: '1.5.24' } },
    catalog_snapshot: { index_path: '/catalog/catalog-index.json' },
  };
  const urls = resolveOplChannelManifestUrls('stable', { mirrorOrigin });
  assert.equal(urls.length, 2);
  assert.equal(urls[0], `${mirrorOrigin}/channels/stable/manifest.json`);

  const seen: string[] = [];
  const doc = await readOplChannelManifest('stable', {
    mirrorOrigin,
    fetchImpl: async url => {
      seen.push(String(url));
      if (String(url).startsWith(mirrorOrigin)) return new Response('unavailable', { status: 503 });
      return Response.json(sampleChannel);
    },
  });
  assert.equal(doc.opl_base.version, '0.3.38');
  assert.equal(seen.length, 2);
});
