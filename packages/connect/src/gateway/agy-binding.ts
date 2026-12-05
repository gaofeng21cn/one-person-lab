import { gatewayKeyFingerprint } from './codex-binding.ts';
import {
  ensureGatewayPrivateDir,
  readGatewayAccountState,
  readGatewayGeminiCredentials,
  writeGatewayGeminiCredentials,
} from './private-store.ts';
import { OPL_GATEWAY_GEMINI_BASE_URL, type GatewayAgyBinding } from './types.ts';

export const SCRUBBED_AGY_ENV_VARS = [
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'GCLOUD_PROJECT',
  'VERTEX_PROJECT',
  'VERTEXAI_PROJECT',
  'VERTEXAI_LOCATION',
] as const;

export function normalizeGeminiGatewayBaseUrl(rawBaseUrl?: string | null): string {
  const trimmed = rawBaseUrl?.trim();
  if (!trimmed) return OPL_GATEWAY_GEMINI_BASE_URL;
  const withoutTrailing = trimmed.replace(/\/+$/, '');
  return withoutTrailing.replace(/\/(v1beta|v1)$/i, '') || OPL_GATEWAY_GEMINI_BASE_URL;
}

export function bindGatewayKeyToAgy(input: {
  apiKey: string;
  keyId: string;
  keyName: string;
  groupId: string | null;
  activated: boolean;
  baseUrl?: string | null;
}): GatewayAgyBinding {
  const baseUrl = normalizeGeminiGatewayBaseUrl(input.baseUrl);
  const fingerprint = gatewayKeyFingerprint(input.apiKey);
  const paths = ensureGatewayPrivateDir();
  writeGatewayGeminiCredentials({
    surface_kind: 'opl_gateway_gemini_credentials.v1',
    api_key: input.apiKey,
    key_id: input.keyId,
    key_name: input.keyName,
    group_id: input.groupId,
    base_url: baseUrl,
    managed_key_fingerprint: fingerprint,
    activated: input.activated,
  });
  return {
    credential_file: paths.gateway_gemini_credentials_file,
    managed_key_fingerprint: fingerprint,
    base_url: baseUrl,
    activated: input.activated,
  };
}

export function readLocalAgyGatewayAccessState(env: NodeJS.ProcessEnv = process.env) {
  let stored: ReturnType<typeof readGatewayGeminiCredentials> = null;
  let account: ReturnType<typeof readGatewayAccountState> = null;
  try {
    stored = readGatewayGeminiCredentials();
    account = readGatewayAccountState();
  } catch {
    stored = null;
    account = null;
  }

  const manualKey = env.GEMINI_API_KEY?.trim() || null;
  const manualBaseUrl = env.GOOGLE_GEMINI_BASE_URL?.trim()
    ? normalizeGeminiGatewayBaseUrl(env.GOOGLE_GEMINI_BASE_URL)
    : null;

  const hasManagedKey = Boolean(stored?.api_key?.trim());
  const useManagedGateway = hasManagedKey && (stored!.activated || !manualKey);

  if (useManagedGateway && stored) {
    return {
      api_key_present: true,
      model_access_source: 'opl_gateway' as const,
      model_access_ready: true,
      opl_gateway_configured: true,
      provider_base_url: stored.base_url,
      managed_key_name: stored.key_name,
      managed_key_status: account?.gemini_key_status ?? 'active',
      group_id: stored.group_id,
    };
  }

  if (manualKey) {
    const isOplGateway = manualBaseUrl === OPL_GATEWAY_GEMINI_BASE_URL;
    return {
      api_key_present: true,
      model_access_source: isOplGateway ? 'opl_gateway' as const : 'manual_env' as const,
      model_access_ready: true,
      opl_gateway_configured: isOplGateway,
      provider_base_url: manualBaseUrl,
      managed_key_name: null,
      managed_key_status: null,
      group_id: null,
    };
  }

  return {
    api_key_present: false,
    model_access_source: 'none' as const,
    model_access_ready: false,
    opl_gateway_configured: false,
    provider_base_url: null,
    managed_key_name: account?.gemini_key_name ?? null,
    managed_key_status: account?.gemini_key_status ?? null,
    group_id: account?.gemini_key_group_id ?? null,
  };
}

function applyDeterministicAgyStartupFlags(targetEnv: NodeJS.ProcessEnv): void {
  targetEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  targetEnv.NO_UPDATE_NOTIFIER = '1';
  targetEnv.DO_NOT_TRACK = '1';
  targetEnv.ANTIGRAVITY_SENTRY_SAMPLE_RATE = '0';
}

export function buildAgyGatewayEnv(baseEnv: NodeJS.ProcessEnv = process.env): {
  env: NodeJS.ProcessEnv;
  source: 'opl_gateway' | 'manual_env' | 'none';
  baseUrl: string | null;
} {
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  let stored: ReturnType<typeof readGatewayGeminiCredentials> = null;
  try {
    stored = readGatewayGeminiCredentials();
  } catch {
    stored = null;
  }

  const manualKey = baseEnv.GEMINI_API_KEY?.trim() || null;
  const hasManagedKey = Boolean(stored?.api_key?.trim());
  const useManagedGateway = hasManagedKey && (stored!.activated || !manualKey);

  if (useManagedGateway && stored) {
    for (const key of SCRUBBED_AGY_ENV_VARS) {
      delete nextEnv[key];
    }
    const baseUrl = normalizeGeminiGatewayBaseUrl(stored.base_url);
    nextEnv.GOOGLE_GEMINI_BASE_URL = baseUrl;
    nextEnv.GEMINI_API_KEY = stored.api_key;
    applyDeterministicAgyStartupFlags(nextEnv);
    return { env: nextEnv, source: 'opl_gateway', baseUrl };
  }

  if (manualKey) {
    for (const key of SCRUBBED_AGY_ENV_VARS) {
      delete nextEnv[key];
    }
    nextEnv.GEMINI_API_KEY = manualKey;
    const baseUrl = baseEnv.GOOGLE_GEMINI_BASE_URL?.trim()
      ? normalizeGeminiGatewayBaseUrl(baseEnv.GOOGLE_GEMINI_BASE_URL)
      : null;
    if (baseUrl) {
      nextEnv.GOOGLE_GEMINI_BASE_URL = baseUrl;
    }
    applyDeterministicAgyStartupFlags(nextEnv);
    return {
      env: nextEnv,
      source: baseUrl === OPL_GATEWAY_GEMINI_BASE_URL ? 'opl_gateway' : 'manual_env',
      baseUrl,
    };
  }

  applyDeterministicAgyStartupFlags(nextEnv);
  return { env: nextEnv, source: 'none', baseUrl: null };
}
