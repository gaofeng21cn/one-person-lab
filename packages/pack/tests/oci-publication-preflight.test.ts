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
