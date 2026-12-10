import { ConnectError } from '../errors.ts';
import {
  createGatewayKey,
  getGatewayKey,
  listGatewayKeys,
  updateGatewayKeyStatus,
} from './client.ts';
import type { GatewayAccountState, GatewayInstallationState, GatewayManagedKey } from './types.ts';

function keyError(code: string, message: string) {
  return new ConnectError('PROVIDER_INVOCATION_FAILED', message, { reason_code: code });
}

export async function reconcileGatewayManagedKey(input: {
  accessToken: string;
  accountUserId: string;
  installation: GatewayInstallationState;
  accountState: GatewayAccountState | null;
  groupId?: string | null;
  keyNameOverride?: string;
  existingKeyIdOverride?: string | null;
  idempotencyNamespace?: string;
}) {
  const { accessToken, accountUserId, installation, accountState } = input;
  const expectedName = input.keyNameOverride ?? installation.canonical_key_name;
  const existingKeyId = input.existingKeyIdOverride !== undefined
    ? input.existingKeyIdOverride
    : accountState?.key_id;
  const idempotencyNamespace = input.idempotencyNamespace ?? 'opl-app-key-create';

  let detachedFromKeyId: string | null = null;
  if (existingKeyId) {
    const byId = await getGatewayKey(accessToken, existingKeyId);
    if (byId) {
      if (byId.name === expectedName) {
        if (byId.status === 'active' || byId.status === 'enabled') return { key: byId, mutation: 'none' as const };
        const updated = await updateGatewayKeyStatus(accessToken, byId, 'active')
          ?? await getGatewayKey(accessToken, byId.id)
          ?? byId;
        return { key: updated, mutation: 'reactivated' as const };
      }
      // Never mutate or disable a repurposed key whose remote name was changed.
      detachedFromKeyId = byId.id;
    }
  }

  const exactMatches = (await listGatewayKeys(accessToken, expectedName))
    .filter((key) => key.name === expectedName);
  if (exactMatches.length > 1) {
    throw keyError('managed_key_conflict', 'More than one exact OPL App managed key exists for this installation.');
  }
  if (exactMatches.length === 1) {
    const key = exactMatches[0];
    if (key.status === 'active' || key.status === 'enabled') return { key, mutation: 'none' as const };
    const updated = await updateGatewayKeyStatus(accessToken, key, 'active')
      ?? await getGatewayKey(accessToken, key.id)
      ?? key;
    return { key: updated, mutation: 'reactivated' as const };
  }

  const idempotencyKey = detachedFromKeyId
    ? `${idempotencyNamespace}:${accountUserId}:${installation.installation_id}:after-${detachedFromKeyId}`
    : `${idempotencyNamespace}:${accountUserId}:${installation.installation_id}`;
  const key = await createGatewayKey(accessToken, {
    name: expectedName,
    group_id: input.groupId,
    idempotency_key: idempotencyKey,
  });
  if (!key) throw keyError('managed_key_missing', 'OPL Gateway did not return the newly created managed key.');
  return { key, mutation: 'created' as const };
}

export function buildGeminiCanonicalKeyName(installation: Pick<GatewayInstallationState, 'canonical_key_name'>): string {
  return `${installation.canonical_key_name}-gemini`;
}

export async function reconcileGatewayGeminiManagedKey(input: {
  accessToken: string;
  accountUserId: string;
  installation: GatewayInstallationState;
  accountState: GatewayAccountState | null;
  groupId: string;
}) {
  return reconcileGatewayManagedKey({
    accessToken: input.accessToken,
    accountUserId: input.accountUserId,
    installation: input.installation,
    accountState: input.accountState,
    groupId: input.groupId,
    keyNameOverride: buildGeminiCanonicalKeyName(input.installation),
    existingKeyIdOverride: input.accountState?.gemini_key_id ?? null,
    idempotencyNamespace: 'opl-app-gemini-key-create',
  });
}

export async function disableGatewayManagedKey(input: {
  accessToken: string;
  expectedName: string;
  keyId: string;
}) {
  const key = await getGatewayKey(input.accessToken, input.keyId);
  if (!key) return { terminal: 'missing' as const };
  if (key.name !== input.expectedName) {
    // Do not disable a key the user repurposed in OPL Gateway; detach locally instead.
    return { terminal: 'detached' as const };
  }
  await updateGatewayKeyStatus(input.accessToken, key, 'inactive');
  const readback = await getGatewayKey(input.accessToken, input.keyId);
  if (readback && !['inactive', 'disabled'].includes(readback.status)) {
    throw keyError('disconnect_pending', 'The OPL App managed key could not be disabled.');
  }
  return { terminal: 'disabled' as const };
}

export type { GatewayManagedKey };
