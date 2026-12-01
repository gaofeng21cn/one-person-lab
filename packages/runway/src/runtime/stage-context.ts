import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PackError,
  isSafeRelativePosixPath,
  readAgentStageManifest,
  resolveSafePackagePath,
  type AgentStageDescriptor,
} from '@opl/pack';

/**
 * Stage prompt and policy hydration for the Framework Stage prompt assembly.
 *
 * V2 installed Agent packages declare Stage instructions by package-relative
 * refs in `agent/stages/manifest.json` (`prompt_ref`, `policy_ref`/`policy_refs`).
 * Reading only the refs is not enough: the Attempt prompt must carry the
 * declared bodies, exactly like the V1 runner did. This module resolves those
 * refs inside the installed package root and returns the bytes the Attempt
 * prompt embeds.
 *
 * Professional Skills and knowledge are deliberately outside this module:
 * Skill delivery belongs to the Skill carrier (see #543), and knowledge must go
 * through the durable catalog and an immutable StageRun snapshot instead of
 * direct file embedding.
 *
 * Integrity model (kept honest, not aspirational):
 * - hard failures: ref escapes the package root through a path or symlink, is
 *   not a regular file, is missing, is empty, is not valid UTF-8, or exceeds the
 *   size bound;
 * - digest-checked: a ref that binds its own expected digest
 *   (`opl-content://sha256/<hex>` or a `@sha256:<hex>` suffix) is compared
 *   against the bytes that were read, and a mismatch is fatal;
 * - otherwise the installed v2 package ships no per-file expected digest for
 *   the ref (only a whole-tree release digest), so the entry is reported as
 *   `unbound` together with the computed sha256. The computed hash is an
 *   identity for the prompt, never claimed as a match against an expected
 *   digest that does not exist.
 */

/** Per-file bound, matching the V1 managed-content bound. */
export const STAGE_CONTEXT_MAX_FILE_BYTES = 256 * 1024;
/** Whole-bundle bound so a package cannot flood a single Attempt prompt. */
export const STAGE_CONTEXT_MAX_BUNDLE_BYTES = 1024 * 1024;

export type StageContextPurpose = 'stage_prompt' | 'stage_policy';

export type StageContextIntegrity = 'digest_verified' | 'unbound';

export interface StageContextEntry {
  readonly purpose: StageContextPurpose;
  /** Ref as declared by the Stage manifest. */
  readonly ref: string;
  /** Package-relative path of the bytes that were read. */
  readonly package_path: string;
  readonly sha256: string;
  readonly size_bytes: number;
  readonly content: string;
  readonly integrity: StageContextIntegrity;
  readonly expected_sha256?: string;
  readonly expected_byte_size?: number;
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
  | 'stage_context_digest_mismatch'
  | 'stage_context_binding_missing'
  | 'stage_context_binding_malformed';

export class StageContextError extends Error {
  readonly failure_code: StageContextFailureCode;
  readonly details: Record<string, unknown>;

  constructor(
    failure_code: StageContextFailureCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'StageContextError';
    this.failure_code = failure_code;
    this.details = details;
  }
}

interface ContentBinding {
  readonly sha256: string;
  readonly byte_size: number;
  readonly pack_path: string;
}

const CONTENT_REF_PREFIX = 'opl-content://sha256/';
const EMBEDDED_DIGEST_SUFFIX = /@sha256:([a-f0-9]{64})$/i;

function fail(
  failure_code: StageContextFailureCode,
  message: string,
  details: Record<string, unknown> = {},
): never {
  throw new StageContextError(failure_code, message, details);
}

function sha256Hex(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * Read the declared per-file content bindings of an installed package.
 *
 * Only consulted when a Stage ref actually is content-addressed, so packages
 * without a binding table (or with a legacy/path-only table) are unaffected.
 */
function readContentBindings(packageRoot: string): Map<string, ContentBinding> | null {
  const candidates = [
    'contracts/resource-lock.json',
    'agent/agent-pack.json',
  ] as const;
  for (const candidate of candidates) {
    let resolved: string;
    try {
      resolved = resolveSafePackagePath(packageRoot, candidate);
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = readJsonFile(resolved);
    } catch {
      continue;
    }
    if (!isObject(parsed)) continue;
    const raw = Array.isArray(parsed.resources)
      ? parsed.resources
      : Array.isArray(parsed.content_bindings)
        ? parsed.content_bindings
        : null;
    if (!raw) continue;
    const bindings = new Map<string, ContentBinding>();
    let malformed = false;
    for (const item of raw) {
      if (!isObject(item)) {
        malformed = true;
        continue;
      }
      const sha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
      const byteSize = typeof item.byte_size === 'number' ? item.byte_size : NaN;
      const packPath = typeof item.pack_path === 'string' ? item.pack_path.trim() : '';
      if (!/^sha256:[a-f0-9]{64}$/.test(sha) || !Number.isInteger(byteSize) || byteSize < 0
        || !packPath || !isSafeRelativePosixPath(packPath)) {
        malformed = true;
        continue;
      }
      bindings.set(sha, { sha256: sha.slice('sha256:'.length), byte_size: byteSize, pack_path: packPath });
    }
    if (malformed) {
      fail('stage_context_binding_malformed', 'Installed Agent package content binding table is malformed.', {
        package_root: packageRoot,
        binding_source: candidate,
      });
    }
    return bindings;
  }
  return null;
}

interface ResolvedRef {
  readonly package_path: string;
  readonly bytes: Buffer;
  readonly expected_sha256?: string;
  readonly expected_byte_size?: number;
}

function resolveStageRefBytes(packageRoot: string, ref: string): ResolvedRef {
  const trimmed = ref.trim();
  if (!trimmed) {
    fail('stage_context_ref_invalid', 'Stage content ref must be a non-empty package-relative ref.', { ref });
  }
  // Fragment refs (`path.md#section`) are not part of the V2 Stage content
  // contract: the whole declared file is the bound body.
  if (trimmed.includes('#')) {
    fail('stage_context_ref_invalid', 'Stage content ref must not carry a fragment selector.', { ref });
  }

  if (trimmed.toLowerCase().startsWith(CONTENT_REF_PREFIX)) {
    const expected = trimmed.slice(CONTENT_REF_PREFIX.length).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected)) {
      fail('stage_context_ref_invalid', 'Content-addressed Stage ref must carry a SHA-256 hex digest.', { ref });
    }
    const bindings = readContentBindings(packageRoot);
    const binding = bindings?.get(`sha256:${expected}`);
    if (!binding) {
      fail('stage_context_binding_missing', 'Stage content ref is not present in the installed package content bindings.', {
        ref,
        expected_sha256: expected,
      });
    }
    let blobPath: string;
    try {
      blobPath = resolveSafePackagePath(packageRoot, binding.pack_path);
    } catch (error) {
      fail('stage_context_ref_unsafe', 'Bound content blob escapes the installed package root.', {
        ref,
        package_path: binding.pack_path,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    const bytes = readRefBytes(blobPath, ref, binding.pack_path);
    return {
      package_path: binding.pack_path,
      bytes,
      expected_sha256: expected,
      expected_byte_size: binding.byte_size,
    };
  }

  const digestMatch = EMBEDDED_DIGEST_SUFFIX.exec(trimmed);
  const declaredPath = digestMatch ? trimmed.slice(0, digestMatch.index) : trimmed;
  let resolvedPath: string;
  try {
    resolvedPath = resolveSafePackagePath(packageRoot, declaredPath);
  } catch (error) {
    const code = error instanceof PackError ? error.code : 'INVALID_INPUT';
    if (code === 'PACK_MISSING_PATH') {
      fail('stage_context_ref_missing', 'Declared Stage content ref does not exist inside the installed package.', {
        ref,
        package_path: declaredPath,
      });
    }
    fail('stage_context_ref_unsafe', 'Declared Stage content ref does not resolve inside the installed package.', {
      ref,
      package_path: declaredPath,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    package_path: declaredPath,
    bytes: readRefBytes(resolvedPath, ref, declaredPath),
    ...(digestMatch ? { expected_sha256: digestMatch[1]!.toLowerCase() } : {}),
  };
}

function readRefBytes(resolvedPath: string, ref: string, packagePath: string): Buffer {
  let stats: fs.BigIntStats;
  try {
    stats = fs.statSync(resolvedPath, { bigint: true });
  } catch {
    fail('stage_context_ref_unreadable', 'Declared Stage content ref could not be read.', {
      ref,
      package_path: packagePath,
    });
  }
  if (!stats.isFile()) {
    fail('stage_context_ref_not_regular_file', 'Declared Stage content ref is not a regular file.', {
      ref,
      package_path: packagePath,
    });
  }
  if (stats.size === 0n) {
    fail('stage_context_ref_empty', 'Declared Stage content ref is empty.', { ref, package_path: packagePath });
  }
  if (stats.size > BigInt(STAGE_CONTEXT_MAX_FILE_BYTES)) {
    fail('stage_context_ref_too_large', 'Declared Stage content ref exceeds the Framework Stage content bound.', {
      ref,
      package_path: packagePath,
      size_bytes: Number(stats.size),
      max_size_bytes: STAGE_CONTEXT_MAX_FILE_BYTES,
    });
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(resolvedPath);
  } catch {
    fail('stage_context_ref_unreadable', 'Declared Stage content ref could not be read.', {
      ref,
      package_path: packagePath,
    });
  }
  return bytes;
}

function buildEntry(
  purpose: StageContextPurpose,
  ref: string,
  resolved: ResolvedRef,
): StageContextEntry {
  const text = resolved.bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(resolved.bytes)) {
    fail('stage_context_ref_not_utf8', 'Declared Stage content ref is not valid UTF-8 text.', {
      ref,
      package_path: resolved.package_path,
    });
  }
  const sha256 = sha256Hex(resolved.bytes);
  if (resolved.expected_sha256 && resolved.expected_sha256 !== sha256) {
    fail('stage_context_digest_mismatch', 'Declared Stage content ref does not match its expected SHA-256.', {
      ref,
      package_path: resolved.package_path,
      expected_sha256: resolved.expected_sha256,
      actual_sha256: sha256,
    });
  }
  if (resolved.expected_byte_size !== undefined && resolved.expected_byte_size !== resolved.bytes.length) {
    fail('stage_context_digest_mismatch', 'Declared Stage content ref does not match its expected byte size.', {
      ref,
      package_path: resolved.package_path,
      expected_byte_size: resolved.expected_byte_size,
      actual_byte_size: resolved.bytes.length,
    });
  }
  return {
    purpose,
    ref,
    package_path: resolved.package_path,
    sha256,
    size_bytes: resolved.bytes.length,
    content: text,
    integrity: resolved.expected_sha256 ? 'digest_verified' : 'unbound',
    ...(resolved.expected_sha256 ? { expected_sha256: resolved.expected_sha256 } : {}),
    ...(resolved.expected_byte_size !== undefined ? { expected_byte_size: resolved.expected_byte_size } : {}),
  };
}

function declaredRefs(stage: AgentStageDescriptor): ReadonlyArray<{ purpose: StageContextPurpose; ref: string }> {
  const refs: Array<{ purpose: StageContextPurpose; ref: string }> = [];
  if (stage.prompt_ref) refs.push({ purpose: 'stage_prompt', ref: stage.prompt_ref });
  for (const ref of [stage.policy_ref, ...(stage.policy_refs ?? [])]) {
    if (ref) refs.push({ purpose: 'stage_policy', ref });
  }
  const seen = new Set<string>();
  return refs.filter((entry) => {
    const key = `${entry.purpose}\u0000${entry.ref}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Resolve the declared prompt and policy bodies of `stageId` inside an
 * installed Agent package.
 *
 * Returns `null` when the installed package does not declare the Stage or the
 * Stage declares no prompt/policy refs: those Stages keep running with the base
 * handoff prompt. Any declared-but-unusable body throws, so a Stage never runs
 * with silently missing instructions.
 */
export function resolveStageContext(input: {
  readonly installPath: string;
  readonly stagesRef: string;
  readonly stageId: string;
}): StageContextBundle | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(input.installPath);
  } catch {
    fail('stage_manifest_unreadable', 'Installed Agent package root is not readable.', {
      install_path: input.installPath,
      stage_id: input.stageId,
    });
  }
  const manifest = readAgentStageManifest(realRoot, input.stagesRef);
  if (!manifest.ok) {
    const code: StageContextFailureCode =
      manifest.reason === 'agent_stages_path_unsafe'
        ? 'stage_manifest_unsafe'
        : manifest.reason === 'agent_stages_malformed'
          ? 'stage_manifest_malformed'
          : manifest.reason === 'agent_stages_empty'
            ? 'stage_manifest_empty'
            : 'stage_manifest_unreadable';
    fail(code, `Installed Agent stage manifest is unusable (${manifest.reason}).`, {
      package_root: realRoot,
      stages_ref: input.stagesRef,
      stage_id: input.stageId,
    });
  }
  const stage = manifest.stages.find((candidate) => candidate.stage_id === input.stageId);
  if (!stage) return null;
  if (stage.invalid_ref_fields?.length) {
    fail('stage_context_ref_invalid', 'Declared Stage prompt/policy refs are not usable package-relative strings.', {
      package_root: realRoot,
      stage_id: input.stageId,
      fields: stage.invalid_ref_fields,
    });
  }
  const refs = declaredRefs(stage);
  if (!refs.length) return null;

  const entries: StageContextEntry[] = [];
  let bundleBytes = 0;
  for (const entry of refs) {
    let resolved: ResolvedRef;
    try {
      resolved = resolveStageRefBytes(realRoot, entry.ref);
    } catch (error) {
      if (error instanceof StageContextError) {
        throw new StageContextError(error.failure_code, error.message, {
          ...error.details,
          package_root: realRoot,
          stage_id: input.stageId,
        });
      }
      throw error;
    }
    const built = buildEntry(entry.purpose, entry.ref, resolved);
    bundleBytes += built.size_bytes;
    if (bundleBytes > STAGE_CONTEXT_MAX_BUNDLE_BYTES) {
      fail('stage_context_bundle_too_large', 'Declared Stage content exceeds the Framework Stage bundle bound.', {
        package_root: realRoot,
        stage_id: input.stageId,
        total_size_bytes: bundleBytes,
        max_total_size_bytes: STAGE_CONTEXT_MAX_BUNDLE_BYTES,
      });
    }
    entries.push(built);
  }

  return {
    stage_id: input.stageId,
    source_manifest_ref: path.posix.normalize(input.stagesRef),
    prompt: entries.find((entry) => entry.purpose === 'stage_prompt') ?? null,
    policies: entries.filter((entry) => entry.purpose === 'stage_policy'),
  };
}

/**
 * Render the hydrated Stage prompt and policy as prompt sections. Only bodies
 * are rendered: a path or directory listing is never a substitute for the
 * declared bytes.
 */
export function renderStageContextSections(bundle: StageContextBundle): string[] {
  const sections: string[] = [];
  const label: Record<StageContextPurpose, string> = {
    stage_prompt: 'Stage instructions',
    stage_policy: 'Stage policy',
  };
  const tag: Record<StageContextPurpose, string> = {
    stage_prompt: 'opl_stage_prompt',
    stage_policy: 'opl_stage_policy',
  };
  const entries: readonly StageContextEntry[] = [
    ...(bundle.prompt ? [bundle.prompt] : []),
    ...bundle.policies,
  ];
  if (!entries.length) return sections;

  sections.push(
    `Stage content (exact bytes declared by the installed Agent package manifest ${bundle.source_manifest_ref}):`,
    'OPL Framework read these bodies from the installed Agent package and bound them to this Attempt. Use these exact bytes; the package files remain the source of truth.',
  );
  for (const entry of entries) {
    const integrity = entry.integrity === 'digest_verified'
      ? 'digest_verified (expected SHA-256 matched the bound bytes)'
      : 'unbound (installed package declares no per-file expected digest; SHA-256 below is the identity of the bytes read)';
    sections.push(
      '',
      `${label[entry.purpose]} (ref=${entry.ref}, sha256=${entry.sha256}, bytes=${entry.size_bytes}, integrity=${integrity})`,
      `<${tag[entry.purpose]}>`,
      entry.content.replace(/\s+$/, ''),
      `</${tag[entry.purpose]}>`,
    );
  }
  return sections;
}
