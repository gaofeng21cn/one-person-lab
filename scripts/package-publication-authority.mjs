#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { oplFamilyOwner } from './opl-family-owner.mjs';

const familyOwner = oplFamilyOwner();
const frameworkRepository = `${familyOwner}/one-person-lab`;
const catalogRepository = `${familyOwner}/opl-catalog`;
const packagePublisherActorId = '356454848';
const dailyDetectJobName = 'Prepare owner versions and detect independent channels';
const dailyDispatchJobName = 'Dispatch independent Package owner publishers';
const commitPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;

function isAuthorizedDailyRun(run, jobs) {
  if (run.status === 'completed' && run.conclusion === 'success') return true;
  if (!Array.isArray(jobs)) return false;
  // Inline dispatch runs inside daily-package-channel.yml after detection succeeds;
  // while the dispatch job loops (or exits non-zero on unrelated blocked packages),
  // the workflow run itself is not yet completed/success even though detection succeeded.
  if (run.status !== 'in_progress' && !(run.status === 'completed' && run.conclusion === 'failure')) {
    return false;
  }
  const detectJobs = jobs.filter(job => job?.name === dailyDetectJobName);
  const dispatchJobs = jobs.filter(job => job?.name === dailyDispatchJobName);
  if (detectJobs.length !== 1 || dispatchJobs.length !== 1) return false;
  const [detectJob] = detectJobs;
  const [dispatchJob] = dispatchJobs;
  if (detectJob.status !== 'completed' || detectJob.conclusion !== 'success') return false;
  return dispatchJob.status === 'in_progress'
    || (dispatchJob.status === 'completed' && dispatchJob.conclusion !== 'cancelled' && dispatchJob.conclusion !== 'skipped');
}

export function publicationEnvironment({ inputs, manifest, callerRepository, actorId, run, jobs }) {
  const privatePackage = manifest.visibility === 'authorized_only';
  const publisher = privatePackage
    ? manifest.source_repo.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')
    : frameworkRepository;
  if (callerRepository !== publisher) throw new Error('Publisher repository does not match the Catalog access policy.');
  if (!inputs.automation_source_run_id) return 'release-stable';

  if (String(run?.id) !== String(inputs.automation_source_run_id)
    || run.repository?.full_name !== frameworkRepository
    || run.path !== '.github/workflows/daily-package-channel.yml'
    || run.head_branch !== 'main' || run.head_sha !== inputs.expected_framework_source_commit
    || !['schedule', 'workflow_dispatch'].includes(run.event)
    || !isAuthorizedDailyRun(run, jobs)) {
    throw new Error('Automation requires a successful main daily-channel run at the selected Framework commit.');
  }
  if (privatePackage) return 'release-stable';
  // The automated environment admits main without manual review. A run ID alone is public.
  if (String(actorId) !== packagePublisherActorId) {
    throw new Error('Automated publication must be dispatched by the Package Release GitHub App.');
  }
  return 'release-stable-automated';
}

const publicationFields = ['access_policy_ref', 'credential_provider', 'source_repo',
  'publication_channel_admission', 'management_scope'];

export function catalogPublication(index, inputs) {
  const matches = index.packages.filter(entry => entry.package_id === inputs.package_id);
  const manifest = matches.length === 1 ? matches[0].manifest : null;
  const release = manifest?.v2_release;
  if (!release || manifest.package_id !== inputs.package_id
    || release.version !== inputs.expected_package_version
    || release.source_commit !== inputs.expected_owner_source_commit
    || !digestPattern.test(release.payload_sha256 ?? '')
    || release.payload_manifest_ref !== `payloads/${inputs.package_id}-${release.version}.json`
    || ['retired', 'development_only'].includes(manifest.publication_channel_admission)) {
    throw new Error('Requested Package release differs from the official Catalog.');
  }
  return {
    manifest,
    binding: [
      release.payload_sha256,
      manifest.visibility ?? 'public',
      ...publicationFields.map(key => manifest[key] ?? null),
      manifest.codex_surface?.configured_codex_plugin_carrier?.publication_ref ?? null,
    ],
  };
}

function ghJson(endpoint, ...args) {
  return JSON.parse(execFileSync('gh', ['api', endpoint, ...args], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 10 * 1024 * 1024,
  }));
}

function catalogIndex(ref) {
  return ghJson(`repos/${catalogRepository}/contents/catalog-index.json?ref=${ref}`,
    '-H', 'Accept: application/vnd.github.raw+json');
}

function main() {
  const inputs = JSON.parse(process.env.PUBLICATION_INPUTS ?? '{}');
  const catalogCommit = inputs.expected_catalog_source_commit;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(inputs.package_id ?? '')) throw new Error('Invalid Package id.');
  if (!commitPattern.test(catalogCommit ?? '')) throw new Error('Catalog source commit must be an exact Git commit.');
  if (!commitPattern.test(inputs.expected_framework_source_commit ?? '')) throw new Error('Framework source commit must be an exact Git commit.');
  const { sha: head } = ghJson(`repos/${catalogRepository}/commits/main`);
  const current = catalogPublication(catalogIndex(head), inputs);
  if (head !== catalogCommit) {
    const comparison = ghJson(`repos/${catalogRepository}/compare/${catalogCommit}...${head}?per_page=1`);
    if (comparison.status !== 'ahead') throw new Error('Catalog source commit must be on official Catalog main.');
    const selected = catalogPublication(catalogIndex(catalogCommit), inputs);
    if (JSON.stringify(selected.binding) !== JSON.stringify(current.binding)) {
      throw new Error('Selected Catalog release payload or publisher policy changed.');
    }
  }

  const runId = inputs.automation_source_run_id;
  if (runId && !/^[1-9][0-9]*$/.test(String(runId))) throw new Error('Invalid daily source run ID.');
  const run = runId ? ghJson(`repos/${frameworkRepository}/actions/runs/${runId}`) : null;
  const jobs = run && !(run.status === 'completed' && run.conclusion === 'success')
    ? ghJson(`repos/${frameworkRepository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`).jobs
    : null;
  const environment = publicationEnvironment({
    inputs, manifest: current.manifest, callerRepository: process.env.GITHUB_REPOSITORY,
    actorId: process.env.GITHUB_ACTOR_ID,
    run,
    jobs,
  });
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `environment=${environment}\n`);
  console.log(environment);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
