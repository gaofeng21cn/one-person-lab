import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogPublication, publicationEnvironment } from '../scripts/package-publication-authority.mjs';

const frameworkRepository = 'gaofeng21cn/one-person-lab';
const inputs = {
  automation_source_run_id: '42', package_id: 'demo',
  expected_package_version: '1.2.3', expected_owner_source_commit: '4'.repeat(40),
  expected_framework_source_commit: '1'.repeat(40),
};
const manifest = {
  package_id: 'demo', source_repo: 'https://github.com/gaofeng21cn/demo.git',
  v2_release: {
    version: '1.2.3', source_commit: inputs.expected_owner_source_commit,
    payload_manifest_ref: 'payloads/demo-1.2.3.json', payload_sha256: `sha256:${'6'.repeat(64)}`,
  },
};

test('only the Package Release App can use the automatic public environment', () => {
  const run = {
    repository: { full_name: frameworkRepository }, path: '.github/workflows/daily-package-channel.yml',
    head_branch: 'main', head_sha: inputs.expected_framework_source_commit, event: 'schedule',
    status: 'completed', conclusion: 'success', id: 42,
  };
  const authority = { inputs, manifest, run, callerRepository: frameworkRepository, actorId: '356454848' };
  assert.equal(publicationEnvironment(authority), 'release-stable-automated');
  assert.throws(() => publicationEnvironment({ ...authority, actorId: '1' }), /Package Release GitHub App/);
  assert.throws(() => publicationEnvironment({ ...authority, run: { ...run, head_sha: '2'.repeat(40) } }),
    /selected Framework commit/);
  const privatePackage = { ...manifest, visibility: 'authorized_only' };
  assert.throws(() => publicationEnvironment({ ...authority, manifest: privatePackage }), /access policy/);
  assert.equal(publicationEnvironment({
    ...authority, manifest: privatePackage, callerRepository: 'gaofeng21cn/demo',
  }), 'release-stable');
  assert.equal(publicationEnvironment({ ...authority, inputs: { ...inputs, automation_source_run_id: '' } }),
    'release-stable');
});

test('inline daily-channel dispatch authorizes when detection succeeded and rejects premature or cancelled runs', () => {
  const detectName = 'Prepare owner versions and detect independent channels';
  const dispatchName = 'Dispatch independent Package owner publishers';
  const baseRun = {
    repository: { full_name: frameworkRepository }, path: '.github/workflows/daily-package-channel.yml',
    head_branch: 'main', head_sha: inputs.expected_framework_source_commit, event: 'schedule',
    status: 'in_progress', conclusion: null, id: 42,
  };
  const validInProgressJobs = [
    { name: detectName, status: 'completed', conclusion: 'success' },
    { name: dispatchName, status: 'in_progress', conclusion: null },
  ];
  const authority = { inputs, manifest, run: baseRun, jobs: validInProgressJobs, callerRepository: frameworkRepository, actorId: '356454848' };

  assert.equal(publicationEnvironment(authority), 'release-stable-automated');
  assert.equal(publicationEnvironment({
    ...authority,
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'success' },
      { name: dispatchName, status: 'completed', conclusion: 'success' },
    ],
  }), 'release-stable-automated');
  assert.equal(publicationEnvironment({
    ...authority,
    run: { ...baseRun, status: 'completed', conclusion: 'failure' },
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'success' },
      { name: dispatchName, status: 'completed', conclusion: 'failure' },
    ],
  }), 'release-stable-automated');

  assert.throws(() => publicationEnvironment({ ...authority, jobs: null }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({ ...authority, jobs: [] }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({
    ...authority,
    jobs: [
      { name: detectName, status: 'in_progress', conclusion: null },
      { name: dispatchName, status: 'in_progress', conclusion: null },
    ],
  }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({
    ...authority,
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'failure' },
      { name: dispatchName, status: 'in_progress', conclusion: null },
    ],
  }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({
    ...authority,
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'skipped' },
      { name: dispatchName, status: 'in_progress', conclusion: null },
    ],
  }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({
    ...authority,
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'success' },
      { name: dispatchName, status: 'queued', conclusion: null },
    ],
  }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({
    ...authority,
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'success' },
      { name: dispatchName, status: 'completed', conclusion: 'cancelled' },
    ],
  }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({
    ...authority,
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'success' },
      { name: dispatchName, status: 'completed', conclusion: 'skipped' },
    ],
  }), /successful main daily-channel run/);
  assert.throws(() => publicationEnvironment({
    ...authority,
    run: { ...baseRun, status: 'completed', conclusion: 'cancelled' },
    jobs: [
      { name: detectName, status: 'completed', conclusion: 'success' },
      { name: dispatchName, status: 'completed', conclusion: 'cancelled' },
    ],
  }), /successful main daily-channel run/);
});

test('the Catalog summary binds the selected release payload and publisher policy', () => {
  const select = entry => catalogPublication({ packages: [{ package_id: 'demo', manifest: entry }] }, inputs);
  const { binding } = select(manifest);
  assert.notDeepEqual(select({ ...manifest, visibility: 'authorized_only' }).binding, binding);
  assert.notDeepEqual(select({
    ...manifest, v2_release: { ...manifest.v2_release, payload_sha256: `sha256:${'7'.repeat(64)}` },
  }).binding, binding);
  assert.throws(() => select({ ...manifest, publication_channel_admission: 'retired' }), /official Catalog/);
  assert.throws(() => select({ ...manifest, v2_release: { ...manifest.v2_release, version: '1.2.4' } }), /official Catalog/);
});
