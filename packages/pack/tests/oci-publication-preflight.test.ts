import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const here = path.dirname(new URL(import.meta.url).pathname);
const repoRoot = path.resolve(here, '../../..');
const preflight = path.join(repoRoot, 'scripts/oci-publication-preflight.mjs');

test('preflight reads a large OCI manifest within the ORAS buffer limit', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(here, '.tmp-oci-preflight-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const manifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: 'application/vnd.example.test',
    annotations: { 'org.opencontainers.image.source': 'https://example.test/source' },
    config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: 'sha256:' + '0'.repeat(64), size: 2 },
    layers: Array.from({ length: 6000 }, (_, index) => ({
      mediaType: 'application/vnd.example.layer',
      digest: `sha256:${String(index).padStart(64, '0')}`,
      size: index + 1,
      annotations: { 'org.example.padding': 'x'.repeat(300) },
    })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  assert.ok(manifestBytes.length > 1.5 * 1024 * 1024);
  const manifestPath = path.join(tempRoot, 'manifest.json');
  const descriptorPath = path.join(tempRoot, 'descriptor.json');
  fs.writeFileSync(manifestPath, manifestBytes);
  fs.writeFileSync(descriptorPath, JSON.stringify({
    mediaType: manifest.mediaType,
    digest: `sha256:${crypto.createHash('sha256').update(manifestBytes).digest('hex')}`,
    size: manifestBytes.length,
  }));

  const binDir = path.join(tempRoot, 'bin');
  fs.mkdirSync(binDir);
  const orasStub = path.join(binDir, 'oras');
  fs.writeFileSync(orasStub, `#!/bin/sh
if [ "$1" = "manifest" ] && [ "$2" = "fetch" ]; then
  for arg in "$@"; do
    if [ "$arg" = "--descriptor" ]; then cat "$ORAS_DESCRIPTOR"; exit 0; fi
  done
  cat "$ORAS_MANIFEST"
  exit 0
fi
exit 1
`);
  fs.chmodSync(orasStub, 0o755);

  const output = execFileSync(process.execPath, [
    preflight,
    '--ref', 'example.test/repo:latest',
    '--artifact-type', manifest.artifactType,
    '--source-url', 'https://example.test/source',
    '--verify-only', '--digest-only',
    '--expected-digest', JSON.parse(fs.readFileSync(descriptorPath, 'utf8')).digest,
    '--anonymous',
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ORAS_MANIFEST: manifestPath,
      ORAS_DESCRIPTOR: descriptorPath,
    },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  const result = JSON.parse(output);
  assert.equal(result.status, 'verified');
  assert.equal(result.layers.length, 6000);
  assert.equal(result.anonymous_pull_verified, true);
});

function createSwitchingOrasStub(tempRoot: string, switchAfterCalls: number) {
  const staleManifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: 'application/vnd.example.test',
    annotations: { 'org.opencontainers.image.source': 'https://example.test/source' },
    config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: 'sha256:' + '1'.repeat(64), size: 2 },
    layers: [{ mediaType: 'application/vnd.example.layer', digest: 'sha256:' + 'a'.repeat(64), size: 10 }],
  };
  const freshManifest = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: 'application/vnd.example.test',
    annotations: { 'org.opencontainers.image.source': 'https://example.test/source' },
    config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: 'sha256:' + '2'.repeat(64), size: 2 },
    layers: [{ mediaType: 'application/vnd.example.layer', digest: 'sha256:' + 'b'.repeat(64), size: 20 }],
  };
  const staleBytes = Buffer.from(JSON.stringify(staleManifest));
  const freshBytes = Buffer.from(JSON.stringify(freshManifest));
  const staleDigest = `sha256:${crypto.createHash('sha256').update(staleBytes).digest('hex')}`;
  const freshDigest = `sha256:${crypto.createHash('sha256').update(freshBytes).digest('hex')}`;
  fs.writeFileSync(path.join(tempRoot, 'stale-manifest.json'), staleBytes);
  fs.writeFileSync(path.join(tempRoot, 'stale-descriptor.json'), JSON.stringify({ mediaType: staleManifest.mediaType, digest: staleDigest, size: staleBytes.length }));
  fs.writeFileSync(path.join(tempRoot, 'fresh-manifest.json'), freshBytes);
  fs.writeFileSync(path.join(tempRoot, 'fresh-descriptor.json'), JSON.stringify({ mediaType: freshManifest.mediaType, digest: freshDigest, size: freshBytes.length }));
  const countFile = path.join(tempRoot, 'call-count.txt');
  fs.writeFileSync(countFile, '0');
  const binDir = path.join(tempRoot, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const orasStub = path.join(binDir, 'oras');
  fs.writeFileSync(orasStub, `#!/bin/sh
if [ "$1" = "manifest" ] && [ "$2" = "fetch" ]; then
  is_desc=0
  for arg in "$@"; do
    if [ "$arg" = "--descriptor" ]; then is_desc=1; fi
  done
  count="$(cat "$ORAS_COUNT_FILE")"
  if [ "$is_desc" = "0" ]; then
    count=$((count + 1))
    echo "$count" > "$ORAS_COUNT_FILE"
  fi
  if [ "$count" -le "$ORAS_SWITCH_AFTER" ]; then
    if [ "$is_desc" = "1" ]; then cat "$ORAS_STALE_DESCRIPTOR"; else cat "$ORAS_STALE_MANIFEST"; fi
    exit 0
  fi
  if [ "$is_desc" = "1" ]; then cat "$ORAS_FRESH_DESCRIPTOR"; else cat "$ORAS_FRESH_MANIFEST"; fi
  exit 0
fi
exit 1
`);
  fs.chmodSync(orasStub, 0o755);
  return {
    binDir,
    countFile,
    freshDigest,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      ORAS_COUNT_FILE: countFile,
      ORAS_SWITCH_AFTER: String(switchAfterCalls),
      ORAS_STALE_MANIFEST: path.join(tempRoot, 'stale-manifest.json'),
      ORAS_STALE_DESCRIPTOR: path.join(tempRoot, 'stale-descriptor.json'),
      ORAS_FRESH_MANIFEST: path.join(tempRoot, 'fresh-manifest.json'),
      ORAS_FRESH_DESCRIPTOR: path.join(tempRoot, 'fresh-descriptor.json'),
    },
  };
}

test('verify-only readback retries transient stale digest and succeeds once CDN converges', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-oci-retry-ok-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const stub = createSwitchingOrasStub(tempRoot, 2);

  const output = execFileSync(process.execPath, [
    preflight,
    '--ref', 'example.test/repo:latest-stable',
    '--artifact-type', 'application/vnd.example.test',
    '--source-url', 'https://example.test/source',
    '--verify-only', '--digest-only',
    '--expected-digest', stub.freshDigest,
    '--retry-attempts', '4',
    '--retry-delay-ms', '10',
  ], { cwd: repoRoot, env: stub.env, encoding: 'utf8' });

  const result = JSON.parse(output);
  assert.equal(result.status, 'verified');
  assert.equal(result.digest, stub.freshDigest);
  assert.equal(fs.readFileSync(stub.countFile, 'utf8').trim(), '3');
});

test('verify-only readback fails closed after exhausting retries on persistent digest mismatch', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-oci-retry-fail-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const stub = createSwitchingOrasStub(tempRoot, 99);

  assert.throws(() => execFileSync(process.execPath, [
    preflight,
    '--ref', 'example.test/repo:latest-stable',
    '--artifact-type', 'application/vnd.example.test',
    '--source-url', 'https://example.test/source',
    '--verify-only', '--digest-only',
    '--expected-digest', stub.freshDigest,
    '--retry-attempts', '3',
    '--retry-delay-ms', '5',
  ], { cwd: repoRoot, env: stub.env, encoding: 'utf8', stdio: 'pipe' }), /OCI digest readback mismatch/);
  assert.equal(fs.readFileSync(stub.countFile, 'utf8').trim(), '3');
});
