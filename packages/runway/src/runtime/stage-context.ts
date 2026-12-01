import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PackError, readAgentStageManifest, resolveSafePackagePath, type AgentStageDescriptor } from '@opl/pack';

// Antigravity passes prompts as one argv entry. Reserve space for the other
// arguments and platform quoting within Linux and Windows process limits.
const ANTIGRAVITY_MAX_PROMPT_BYTES = process.platform === 'win32' ? 12 * 1024 : 96 * 1024;
const MAX_STAGE_BODY_BYTES = 256 * 1024;
const MAX_STAGE_BUNDLE_BYTES = 1024 * 1024;

export type StageContextPurpose = 'stage_prompt' | 'stage_policy';
export type StageContextIntegrity = 'digest_verified' | 'unbound';

export interface StageContextEntry {
  readonly purpose: StageContextPurpose;
  readonly ref: string;
  readonly package_path: string;
  readonly sha256: string;
  readonly size_bytes: number;
  readonly content: string;
  readonly integrity: StageContextIntegrity;
  readonly expected_sha256?: string;
}

export interface StageContextBundle {
  readonly stage_id: string;
  readonly source_manifest_ref: string;
  readonly prompt: StageContextEntry | null;
  readonly policies: readonly StageContextEntry[];
}

export type StageContextFailureCode =
  | 'stage_manifest_unreadable'
  | 'stage_manifest_unsafe'
  | 'stage_manifest_malformed'
  | 'stage_manifest_empty'
  | 'stage_context_ref_invalid'
  | 'stage_context_ref_unsafe'
  | 'stage_context_ref_missing'
  | 'stage_context_ref_not_regular_file'
  | 'stage_context_ref_unreadable'
  | 'stage_context_ref_empty'
  | 'stage_context_ref_not_utf8'
  | 'stage_context_ref_too_large'
  | 'stage_context_bundle_too_large'
  | 'stage_context_prompt_too_large'
  | 'stage_context_prompt_not_supported'
  | 'stage_context_digest_mismatch';

export class StageContextError extends Error {
  readonly failure_code: StageContextFailureCode;
  readonly details: Record<string, unknown>;

  constructor(failure_code: StageContextFailureCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'StageContextError';
    this.failure_code = failure_code;
    this.details = details;
  }
}

function fail(code: StageContextFailureCode, message: string, details: Record<string, unknown> = {}): never {
  throw new StageContextError(code, message, details);
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function declaredRefs(stage: AgentStageDescriptor): ReadonlyArray<{ purpose: StageContextPurpose; ref: string }> {
  const refs: Array<{ purpose: StageContextPurpose; ref: string }> = [];
  if (stage.prompt_ref) refs.push({ purpose: 'stage_prompt', ref: stage.prompt_ref });
  for (const ref of [stage.policy_ref, ...(stage.policy_refs ?? [])]) {
    if (ref) refs.push({ purpose: 'stage_policy', ref });
  }
  const seen = new Set<string>();
  return refs.filter(({ purpose, ref }) => {
    const key = `${purpose}\u0000${ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readStageBody(
  packageRoot: string,
  ref: string,
  purpose: StageContextPurpose,
  allowSymlinks: boolean,
): StageContextEntry {
  const digestMatch = /@sha256:([a-f0-9]{64})$/i.exec(ref);
  const expected = digestMatch?.[1]?.toLowerCase();
  const relativePath = digestMatch ? ref.slice(0, digestMatch.index) : ref;
  let resolvedPath: string;
  try {
    resolvedPath = resolveSafePackagePath(packageRoot, relativePath, { allowSymlinks });
  } catch (error) {
    const code = error instanceof PackError ? error.code : '';
    fail(code === 'PACK_MISSING_PATH' ? 'stage_context_ref_missing' : 'stage_context_ref_unsafe',
      'Declared Stage content ref does not resolve inside the installed Package.', { ref, package_path: ref });
  }
  let bytes: Buffer;
  try {
    const stats = fs.statSync(resolvedPath);
    if (!stats.isFile()) {
      fail('stage_context_ref_not_regular_file', 'Declared Stage content ref is not a regular file.', { ref });
    }
    if (stats.size > MAX_STAGE_BODY_BYTES) {
      fail('stage_context_ref_too_large', 'Declared Stage body exceeds the reader limit.', { ref });
    }
    bytes = fs.readFileSync(resolvedPath);
  } catch (error) {
    if (error instanceof StageContextError) throw error;
    fail('stage_context_ref_unreadable', 'Declared Stage content ref could not be read.', { ref });
  }
  if (bytes.length > MAX_STAGE_BODY_BYTES) {
    fail('stage_context_ref_too_large', 'Declared Stage body exceeds the reader limit.', { ref });
  }
  if (bytes.length === 0) fail('stage_context_ref_empty', 'Declared Stage content ref is empty.', { ref });
  const content = bytes.toString('utf8');
  if (!Buffer.from(content, 'utf8').equals(bytes)) {
    fail('stage_context_ref_not_utf8', 'Declared Stage content ref is not valid UTF-8.', { ref });
  }
  const sha256 = sha256Hex(bytes);
  if (expected && expected !== sha256) {
    fail('stage_context_digest_mismatch', 'Declared Stage content ref does not match its expected SHA-256.', {
      ref, expected_sha256: expected, actual_sha256: sha256,
    });
  }
  return {
    purpose,
    ref,
    package_path: path.relative(packageRoot, resolvedPath).split(path.sep).join('/'),
    sha256,
    size_bytes: bytes.length,
    content,
    integrity: expected ? 'digest_verified' : 'unbound',
    ...(expected ? { expected_sha256: expected } : {}),
  };
}

export function resolveStageContext(input: {
  readonly installPath: string;
  readonly stagesRef: string;
  readonly stageId: string;
  readonly allowSymlinks: boolean;
}): StageContextBundle | null {
  let packageRoot: string;
  try {
    packageRoot = fs.realpathSync(input.installPath);
  } catch {
    fail('stage_manifest_unreadable', 'Installed Agent Package root cannot be read.', { stage_id: input.stageId });
  }
  const manifest = readAgentStageManifest(packageRoot, input.stagesRef, { allowSymlinks: input.allowSymlinks });
  if (!manifest.ok) {
    const code: StageContextFailureCode = manifest.reason === 'agent_stages_path_unsafe'
      ? 'stage_manifest_unsafe'
      : manifest.reason === 'agent_stages_malformed' ? 'stage_manifest_malformed'
        : manifest.reason === 'agent_stages_empty' ? 'stage_manifest_empty' : 'stage_manifest_unreadable';
    fail(code, `Installed Agent stage manifest is unusable (${manifest.reason}).`, {
      stages_ref: input.stagesRef, stage_id: input.stageId,
    });
  }
  const stage = manifest.stages.find((candidate) => candidate.stage_id === input.stageId);
  if (!stage) return null;
  if (stage.invalid_ref_fields?.length) {
    fail('stage_context_ref_invalid', 'Declared Stage prompt/policy refs are not package-relative strings.', {
      stage_id: input.stageId, fields: stage.invalid_ref_fields,
    });
  }
  const refs = declaredRefs(stage);
  if (!refs.length) return null;
  let bundleBytes = 0;
  const entries = refs.map(({ purpose, ref }) => {
    const body = readStageBody(packageRoot, ref, purpose, input.allowSymlinks);
    bundleBytes += body.size_bytes;
    if (bundleBytes > MAX_STAGE_BUNDLE_BYTES) {
      fail('stage_context_bundle_too_large', 'Declared Stage bodies exceed the combined reader limit.', {
        stage_id: input.stageId, bytes: bundleBytes, max_bytes: MAX_STAGE_BUNDLE_BYTES,
      });
    }
    return body;
  });
  return {
    stage_id: input.stageId,
    source_manifest_ref: path.posix.normalize(input.stagesRef),
    prompt: entries.find((entry) => entry.purpose === 'stage_prompt') ?? null,
    policies: entries.filter((entry) => entry.purpose === 'stage_policy'),
  };
}

function renderEntry(entry: StageContextEntry, label: string, tag: string): string {
  const heading = `${label} (ref=${entry.ref}, sha256=${entry.sha256}, bytes=${entry.size_bytes}, integrity=${entry.integrity})`;
  return `${heading}\n<${tag}>\n${entry.content}\n</${tag}>`;
}

export function renderStageContextSections(bundle: StageContextBundle, includePrompt = true): string[] {
  const sections: string[] = [];
  if (includePrompt && bundle.prompt) {
    sections.push(renderEntry(bundle.prompt, 'Stage instructions', 'opl_stage_prompt'));
  }
  for (const policy of bundle.policies) {
    sections.push(renderEntry(policy, 'Stage policy', 'opl_stage_policy'));
  }
  return sections;
}

export function validateStagePromptTransport(executorId: string, prompt: string): void {
  if (executorId !== 'antigravity') return;
  if (prompt.includes('\0')) {
    fail('stage_context_prompt_not_supported', 'The Antigravity command line cannot carry a NUL character.');
  }
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes > ANTIGRAVITY_MAX_PROMPT_BYTES) {
    fail('stage_context_prompt_too_large', 'Stage prompt exceeds the Antigravity command-line limit.', {
      bytes, max_bytes: ANTIGRAVITY_MAX_PROMPT_BYTES,
    });
  }
}
