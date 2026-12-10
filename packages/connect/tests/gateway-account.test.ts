import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import nodeTest from 'node:test';
import { CAN_BIND_LOOPBACK } from '../../core/tests/helpers/socket-capability.ts';
const test: typeof nodeTest = CAN_BIND_LOOPBACK ? nodeTest : Object.assign(((...args: Parameters<typeof nodeTest>) => (nodeTest.skip as any)(...args)) as any, nodeTest);
import { ConnectError } from '../src/errors.ts';
import {
  SCRUBBED_AGY_ENV_VARS,
  buildAgyGatewayEnv,
  readLocalAgyGatewayAccessState,
} from '../src/gateway/agy-binding.ts';
import { readLocalCodexAccessState, withClientCodexHome } from '../src/gateway/codex-binding.ts';
import {
  disconnectOplGatewayAccount,
  loginOplGatewayAccount,
  readGatewayAccountUserId,
  readOplGatewayAccount,
  refreshOplGatewayAccount,
  repairOplGatewayAccount,
  selectOplGatewayGeminiGroup,
  selectOplGatewayManagedGroup,
  useOplGatewayForModelAccess,
  withGatewayStateDirectory,
  withOplGatewayAccessToken,
} from '../src/gateway/account.ts';
import { OPL_GATEWAY_GEMINI_BASE_URL, OPL_GATEWAY_INFERENCE_BASE_URL } from '../src/gateway/types.ts';

function json(response: http.ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

test('gateway account login, refresh and disconnect keep secrets private and provision both Codex and Gemini group keys', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-gateway-account-'));
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  let refreshCount = 0;
  let keyStatus = 'active';
  let geminiKeyStatus = 'active';
  let createCodexIdempotency = '';
  let createGeminiIdempotency = '';
  let createdCodexKeyName = '';
  let createdGeminiKeyName = '';
  let refreshUnauthorized = false;
  let refreshFailureStatus: number | null = null;
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
    requests.push({ method: request.method ?? 'GET', url: request.url ?? '', body });
    const route = request.url ?? '';
    if (route === '/api/v1/settings/public') return json(response, { code: 0, data: { server_timezone: 'Asia/Shanghai' } });
    if (route === '/api/v1/auth/login') {
      assert.deepEqual(body, { email: 'user@example.test', password: 'login-secret' });
      return json(response, { code: 0, data: { access_token: 'access-login', refresh_token: 'refresh-login' } });
    }
    if (route === '/api/v1/auth/refresh') {
      if (refreshUnauthorized) return json(response, { code: 401, message: 'expired' }, 401);
      if (refreshFailureStatus !== null) {
        return json(response, { code: refreshFailureStatus, message: 'temporary failure' }, refreshFailureStatus);
      }
      refreshCount += 1;
      return json(response, { code: 0, data: {
        access_token: `access-${refreshCount}`,
        refresh_token: `refresh-${refreshCount}`,
      } });
    }
    if (route === '/api/v1/user/profile') return json(response, { code: 0, data: {
      id: 42,
      username: 'OPL User',
      email: 'user@example.test',
      status: 'active',
      balance: 12.5,
      currency: 'USD',
    } });
    if (route === '/api/v1/usage/dashboard/stats') return json(response, { code: 0, data: {
      today_tokens: 100,
      total_tokens: 1000,
      today_actual_cost: 0.12,
      total_actual_cost: 1.2,
      currency: 'USD',
    } });
    if (route === '/api/v1/groups/available') return json(response, { code: 0, data: [
      { id: 1, name: 'AGI' },
      { id: 3, name: '企业 coDEX（专用）' },
      { id: 4, name: 'Gemini' },
    ] });
    if (route.startsWith('/api/v1/keys?')) return json(response, { code: 0, data: { items: [] } });
    if (route === '/api/v1/keys' && request.method === 'POST') {
      assert.equal(typeof body.group_id, 'number');
      if (body.group_id === 4) {
        createGeminiIdempotency = String(request.headers['idempotency-key'] ?? '');
        createdGeminiKeyName = String(body.name ?? '');
        return json(response, { code: 0, data: {
          id: 100,
          name: createdGeminiKeyName,
          key: 'managed-gemini-secret',
          status: geminiKeyStatus,
          group_id: 4,
          ip_whitelist: ['127.0.0.1'],
          ip_blacklist: [],
        } });
      }
      assert.equal(body.group_id, 3);
      createCodexIdempotency = String(request.headers['idempotency-key'] ?? '');
      createdCodexKeyName = String(body.name ?? '');
      return json(response, { code: 0, data: {
        id: 99,
        name: createdCodexKeyName,
        key: 'managed-api-secret',
        status: keyStatus,
        group_id: 3,
        ip_whitelist: ['127.0.0.1'],
        ip_blacklist: [],
      } });
    }
    if (route === '/api/v1/keys/99' && request.method === 'GET') return json(response, { code: 0, data: {
      id: 99,
      name: createdCodexKeyName,
      key: 'managed-api-secret',
      status: keyStatus,
      group_id: 3,
      ip_whitelist: ['127.0.0.1'],
      ip_blacklist: [],
    } });
    if (route === '/api/v1/keys/100' && request.method === 'GET') return json(response, { code: 0, data: {
      id: 100,
      name: createdGeminiKeyName,
      key: 'managed-gemini-secret',
      status: geminiKeyStatus,
      group_id: 4,
      ip_whitelist: ['127.0.0.1'],
      ip_blacklist: [],
    } });
    if (route === '/api/v1/keys/99' && request.method === 'PUT') {
      keyStatus = String(body.status);
      assert.deepEqual(body.ip_whitelist, ['127.0.0.1']);
      assert.equal('key' in body, false);
      assert.equal(typeof body.group_id, 'number');
      assert.equal(body.group_id, 3);
      return json(response, { code: 0, data: {
        id: 99, name: body.name, key: 'managed-api-secret', status: keyStatus, group_id: 3,
        ip_whitelist: body.ip_whitelist, ip_blacklist: body.ip_blacklist,
      } });
    }
    if (route === '/api/v1/keys/100' && request.method === 'PUT') {
      geminiKeyStatus = String(body.status);
      assert.deepEqual(body.ip_whitelist, ['127.0.0.1']);
      assert.equal('key' in body, false);
      assert.equal(typeof body.group_id, 'number');
      assert.equal(body.group_id, 4);
      return json(response, { code: 0, data: {
        id: 100, name: body.name, key: 'managed-gemini-secret', status: geminiKeyStatus, group_id: 4,
        ip_whitelist: body.ip_whitelist, ip_blacklist: body.ip_blacklist,
      } });
    }
    if (route === '/api/v1/auth/logout') return json(response, { code: 0, data: {} });
    return json(response, { code: 404, message: 'not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');

  const previous = {
    state: process.env.OPL_STATE_DIR,
    codex: process.env.CODEX_HOME,
    home: process.env.HOME,
    control: process.env.OPL_GATEWAY_CONTROL_BASE_URL,
    nodeEnv: process.env.NODE_ENV,
    geminiKey: process.env.GEMINI_API_KEY,
  };
  process.env.OPL_STATE_DIR = stateDir;
  process.env.CODEX_HOME = codexHome;
  process.env.HOME = root;
  process.env.NODE_ENV = 'test';
  delete process.env.GEMINI_API_KEY;
  process.env.OPL_GATEWAY_CONTROL_BASE_URL = `http://127.0.0.1:${address.port}/api/v1`;
  try {
    const login = await loginOplGatewayAccount({
      email: 'user@example.test',
      password: 'login-secret',
      device_label: 'Test Device',
    });
    assert.equal(login.gateway_account.status, 'connected');
    assert.equal(login.gateway_account.resolved_group_id, '3');
    assert.equal(login.gateway_account.account?.email, 'user@example.test');
    assert.equal(login.gateway_account.usage?.today_actual_cost, 0.12);
    assert.equal(login.gateway_account.managed_key?.ownership, 'opl_app_managed');

    const postKeyGroupIds = requests
      .filter((entry) => entry.url === '/api/v1/keys' && entry.method === 'POST')
      .map((entry) => entry.body.group_id);
    assert.deepEqual(postKeyGroupIds, [3, 4]);
    assert.match(createCodexIdempotency, /^opl-app-key-create:42:/);
    assert.match(createGeminiIdempotency, /^opl-app-gemini-key-create:42:/);
    assert.equal(createdGeminiKeyName, `${createdCodexKeyName}-gemini`);

    assert.equal(
      fs.existsSync(path.join(codexHome, 'config.toml')),
      false,
      'account login must not bind Codex config.toml before explicit use action',
    );

    const agyAccess = readLocalAgyGatewayAccessState({});
    assert.equal(agyAccess.model_access_ready, true);
    assert.equal(agyAccess.model_access_source, 'opl_gateway');
    assert.equal(agyAccess.provider_base_url, OPL_GATEWAY_GEMINI_BASE_URL);
    assert.equal(JSON.stringify(agyAccess).includes('managed-gemini-secret'), false);

    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      GOOGLE_API_KEY: 'stale-google-key',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/adc.json',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GOOGLE_CLOUD_PROJECT: 'proj-1',
      GOOGLE_CLOUD_LOCATION: 'us-central1',
      GOOGLE_CLOUD_QUOTA_PROJECT: 'quota-1',
      CLOUDSDK_CORE_PROJECT: 'sdk-1',
      GCLOUD_PROJECT: 'gcloud-1',
      VERTEX_PROJECT: 'vtx-1',
      VERTEXAI_PROJECT: 'vtxai-1',
      VERTEXAI_LOCATION: 'asia-east1',
    };
    const agyEnv = buildAgyGatewayEnv(dirtyEnv);
    assert.equal(agyEnv.source, 'opl_gateway');
    assert.equal(agyEnv.env.GOOGLE_GEMINI_BASE_URL, OPL_GATEWAY_GEMINI_BASE_URL);
    assert.equal(agyEnv.env.GEMINI_API_KEY, 'managed-gemini-secret');
    assert.equal(agyEnv.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    for (const scrubbed of SCRUBBED_AGY_ENV_VARS) {
      assert.equal(scrubbed in agyEnv.env, false, `${scrubbed} must be scrubbed`);
    }

    const publicJson = JSON.stringify(login);
    for (const secret of ['login-secret', 'refresh-login', 'managed-api-secret', 'managed-gemini-secret', 'access-login']) {
      assert.equal(publicJson.includes(secret), false);
    }
    const gatewayDir = path.join(stateDir, 'gateway');
    const otherState = path.join(root, 'other-state');
    const other = withGatewayStateDirectory(otherState, readOplGatewayAccount);
    assert.equal(other.status, 'not_connected');
    assert.equal(fs.statSync(gatewayDir).mode & 0o777, 0o700);
    for (const file of ['installation.json', 'account.json', 'credentials.json', 'gemini-credentials.json']) {
      assert.equal(fs.statSync(path.join(gatewayDir, file)).mode & 0o777, 0o600);
    }
    const accountDisk = fs.readFileSync(path.join(gatewayDir, 'account.json'), 'utf8');
    assert.equal(accountDisk.includes('managed-api-secret'), false);
    assert.equal(accountDisk.includes('managed-gemini-secret'), false);
    assert.equal(accountDisk.includes('refresh-login'), false);

    const firstUse = await useOplGatewayForModelAccess();
    assert.equal(firstUse.gateway_account.status, 'connected');
    assert.equal(readLocalCodexAccessState().model_access_source, 'opl_gateway');
    const configPath = path.join(codexHome, 'config.toml');
    const firstConfig = fs.readFileSync(configPath, 'utf8');

    const otherCodex = path.join(root, 'other-codex');
    const requestsBeforeOtherProfile = requests.length;
    await assert.rejects(withClientCodexHome(otherCodex, useOplGatewayForModelAccess),
      (error: unknown) => error instanceof ConnectError && error.reason_code === 'account_switch_requires_disconnect');
    assert.equal(requests.length, requestsBeforeOtherProfile);
    assert.equal(fs.existsSync(path.join(otherCodex, 'config.toml')), false);
    const secondUse = await useOplGatewayForModelAccess();
    assert.equal(secondUse.gateway_account.status, 'connected');
    assert.equal(fs.readFileSync(configPath, 'utf8'), firstConfig);

    fs.writeFileSync(configPath, firstConfig.replace('managed-api-secret', 'other-gateway-key'), { mode: 0o600 });
    assert.equal(readLocalCodexAccessState().model_access_source, 'opl_gateway');
    const repairedUse = await useOplGatewayForModelAccess();
    assert.equal(repairedUse.gateway_account.status, 'connected');
    assert.match(fs.readFileSync(configPath, 'utf8'), /managed-api-secret/);
    assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /other-gateway-key/);

    const legacyBaseConfig = firstConfig.replace(OPL_GATEWAY_INFERENCE_BASE_URL, 'https://gflabtoken.cn/v1');
    fs.writeFileSync(configPath, legacyBaseConfig, { mode: 0o600 });
    assert.equal(readLocalCodexAccessState().model_access_source, 'opl_gateway');
    const repairedAccount = await repairOplGatewayAccount();
    assert.equal(repairedAccount.gateway_account.status, 'connected');
    assert.equal(readLocalCodexAccessState().provider_base_url, OPL_GATEWAY_INFERENCE_BASE_URL);
    assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /gflabtoken\.cn/);

    fs.writeFileSync(configPath, legacyBaseConfig, { mode: 0o600 });
    const migratedUse = await useOplGatewayForModelAccess();
    assert.equal(migratedUse.gateway_account.status, 'connected');
    assert.equal(readLocalCodexAccessState().provider_base_url, OPL_GATEWAY_INFERENCE_BASE_URL);
    assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /gflabtoken\.cn/);

    assert.equal(readGatewayAccountUserId(), '42');
    const yielded = await withOplGatewayAccessToken(async (accessToken, acct) => {
      assert.match(accessToken, /^access-/);
      assert.equal(acct.account_user_id, '42');
      return 'token-yielded';
    });
    assert.equal(yielded, 'token-yielded');
    assert.equal(fs.readFileSync(path.join(gatewayDir, 'account.json'), 'utf8').includes('access-'), false);

    const refreshCountBeforeConcurrentRead = refreshCount;
    const refreshed = await Promise.all([refreshOplGatewayAccount(), refreshOplGatewayAccount()]);
    assert.equal(refreshed[0].gateway_account.status, 'connected');
    assert.equal(JSON.stringify(refreshed).includes('refresh-1'), false);
    assert.equal(refreshCount, refreshCountBeforeConcurrentRead + 1);

    refreshFailureStatus = 503;
    await assert.rejects(
      refreshOplGatewayAccount(),
      (error: unknown) => error instanceof ConnectError
        && error.reason_code === 'gateway_unavailable',
    );
    const staleAfterFailure = readOplGatewayAccount();
    assert.equal(staleAfterFailure.status, 'connected');
    assert.equal(staleAfterFailure.freshness.stale, true);
    assert.equal(staleAfterFailure.freshness.last_error_code, 'gateway_unavailable');
    refreshFailureStatus = null;

    refreshUnauthorized = true;
    await assert.rejects(refreshOplGatewayAccount(), (error: unknown) =>
      error instanceof ConnectError && error.reason_code === 'reauth_required');
    assert.equal(readOplGatewayAccount().status, 'reauth_required');
    refreshUnauthorized = false;

    const disconnected = await disconnectOplGatewayAccount();
    assert.equal(disconnected.gateway_account.status, 'not_connected');
    assert.equal(keyStatus, 'inactive');
    assert.equal(geminiKeyStatus, 'inactive');
    assert.equal(fs.existsSync(path.join(gatewayDir, 'credentials.json')), false);
    assert.equal(fs.existsSync(path.join(gatewayDir, 'gemini-credentials.json')), false);
    assert.equal(fs.existsSync(configPath), false);
    assert.equal(readOplGatewayAccount().status, 'not_connected');
    assert.equal(readLocalAgyGatewayAccessState({}).model_access_ready, false);
    assert.equal(readGatewayAccountUserId(), null);
    await assert.rejects(withOplGatewayAccessToken(async () => 'never'), (error: unknown) =>
      error instanceof ConnectError && error.reason_code === 'reauth_required');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      const envKey = key === 'state' ? 'OPL_STATE_DIR'
        : key === 'codex' ? 'CODEX_HOME'
          : key === 'home' ? 'HOME'
            : key === 'control' ? 'OPL_GATEWAY_CONTROL_BASE_URL'
              : key === 'geminiKey' ? 'GEMINI_API_KEY'
                : 'NODE_ENV';
      if (value === undefined) delete process.env[envKey];
      else process.env[envKey] = value;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('repair migrates pre-existing legacy gflabtoken config and preserves restore baseline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-gateway-legacy-repair-'));
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const configPath = path.join(codexHome, 'config.toml');
  const legacyConfig = [
    'model = "gpt-5.4"',
    'model_provider = "gflabtoken"',
    '',
    '[model_providers.gflabtoken]',
    'name = "OPL Gateway"',
    'base_url = "https://gflabtoken.cn/v1"',
    'experimental_bearer_token = "legacy-manual-key"',
    '',
  ].join('\n');
  fs.writeFileSync(configPath, legacyConfig, { mode: 0o600 });

  let keyStatus = 'active';
  let createdKeyName = '';
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
    const route = request.url ?? '';
    if (route === '/api/v1/settings/public') return json(response, { code: 0, data: { server_timezone: 'Asia/Shanghai' } });
    if (route === '/api/v1/auth/login') return json(response, { code: 0, data: { access_token: 'access-1', refresh_token: 'refresh-1' } });
    if (route === '/api/v1/auth/refresh') return json(response, { code: 0, data: { access_token: 'access-2', refresh_token: 'refresh-2' } });
    if (route === '/api/v1/user/profile') {
      return json(response, { code: 0, data: { id: 42, username: 'OPL User', email: 'user@example.test', status: 'active', balance: 10, currency: 'USD' } });
    }
    if (route === '/api/v1/usage/dashboard/stats') {
      return json(response, { code: 0, data: { today_tokens: 0, total_tokens: 0, today_actual_cost: 0, total_actual_cost: 0, currency: 'USD' } });
    }
    if (route === '/api/v1/groups/available') return json(response, { code: 0, data: [{ id: 3, name: 'Codex' }] });
    if (route.startsWith('/api/v1/keys?')) return json(response, { code: 0, data: { items: [] } });
    if (route === '/api/v1/keys' && request.method === 'POST') {
      createdKeyName = String(body.name ?? '');
      return json(response, { code: 0, data: { id: 99, name: createdKeyName, key: 'managed-api-secret', status: keyStatus, group_id: 3, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (route === '/api/v1/keys/99' && request.method === 'GET') {
      return json(response, { code: 0, data: { id: 99, name: createdKeyName, key: 'managed-api-secret', status: keyStatus, group_id: 3, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (route === '/api/v1/keys/99' && request.method === 'PUT') {
      keyStatus = String(body.status);
      return json(response, { code: 0, data: { id: 99, name: body.name, key: 'managed-api-secret', status: keyStatus, group_id: 3, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (route === '/api/v1/auth/logout') return json(response, { code: 0, data: {} });
    return json(response, { code: 404, message: 'not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');

  const previous = {
    state: process.env.OPL_STATE_DIR,
    codex: process.env.CODEX_HOME,
    home: process.env.HOME,
    control: process.env.OPL_GATEWAY_CONTROL_BASE_URL,
    nodeEnv: process.env.NODE_ENV,
  };
  process.env.OPL_STATE_DIR = stateDir;
  process.env.CODEX_HOME = codexHome;
  process.env.HOME = root;
  process.env.NODE_ENV = 'test';
  process.env.OPL_GATEWAY_CONTROL_BASE_URL = `http://127.0.0.1:${address.port}/api/v1`;
  try {
    await loginOplGatewayAccount({ email: 'user@example.test', password: 'secret' });
    assert.equal(fs.readFileSync(configPath, 'utf8'), legacyConfig);

    const repaired = await repairOplGatewayAccount();
    assert.equal(repaired.gateway_account.status, 'connected');
    assert.equal(readLocalCodexAccessState().provider_base_url, OPL_GATEWAY_INFERENCE_BASE_URL);
    assert.match(fs.readFileSync(configPath, 'utf8'), /managed-api-secret/);
    assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /gflabtoken\.cn/);

    const disconnected = await disconnectOplGatewayAccount();
    assert.equal(disconnected.codex_restore, 'restored_owned_fields');
    assert.equal(fs.readFileSync(configPath, 'utf8'), legacyConfig);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      const envKey = key === 'state' ? 'OPL_STATE_DIR'
        : key === 'codex' ? 'CODEX_HOME'
          : key === 'home' ? 'HOME'
            : key === 'control' ? 'OPL_GATEWAY_CONTROL_BASE_URL'
              : 'NODE_ENV';
      if (value === undefined) delete process.env[envKey];
      else process.env[envKey] = value;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('group resolution leaves ambiguous Gateway choices with the user and resolves unique Gemini group', () => {
  assert.equal(selectOplGatewayManagedGroup([]), null);
  assert.equal(selectOplGatewayManagedGroup([{ group_id: 'a', label: 'research' }]), 'a');
  const group = (label: string) => ({ group_id: label, label });
  assert.equal(selectOplGatewayManagedGroup(['research', 'science'].map(group)), null);
  assert.equal(selectOplGatewayManagedGroup(['my CODEX', 'Team Codex A'].map(group)), null);
  assert.equal(selectOplGatewayGeminiGroup([
    { group_id: '3', label: 'Codex' },
    { group_id: '4', label: 'Gemini' },
  ]), '4');
  assert.equal(selectOplGatewayGeminiGroup([
    { group_id: '3', label: 'Codex' },
  ]), null);
  assert.equal(selectOplGatewayManagedGroup([{ group_id: '4', label: 'Gemini' }]), null);
  assert.equal(selectOplGatewayManagedGroup([
    { group_id: '2', label: 'Claude' },
    { group_id: '4', label: 'Gemini' },
  ]), null);
});

test('Gemini-only Gateway account logs in, activates Gemini without touching Codex, refreshes, and disconnects cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-gateway-gemini-only-'));
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  let refreshCount = 0;
  let geminiStatus = 'active';
  let createdGeminiKeyName = '';
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
    const route = request.url ?? '';
    if (route === '/api/v1/settings/public') return json(response, { code: 0, data: { server_timezone: 'Asia/Shanghai' } });
    if (route === '/api/v1/auth/login') {
      return json(response, { code: 0, data: { access_token: 'access-gem', refresh_token: 'refresh-gem' } });
    }
    if (route === '/api/v1/auth/refresh') {
      refreshCount += 1;
      return json(response, { code: 0, data: { access_token: `access-gem-${refreshCount}`, refresh_token: `refresh-gem-${refreshCount}` } });
    }
    if (route === '/api/v1/user/profile') {
      return json(response, { code: 0, data: { id: 88, username: 'Gemini Only', email: 'gemini@example.test', status: 'active', balance: 8, currency: 'USD' } });
    }
    if (route === '/api/v1/usage/dashboard/stats') {
      return json(response, { code: 0, data: { today_tokens: 10, total_tokens: 100, today_actual_cost: 0.01, total_actual_cost: 0.1, currency: 'USD' } });
    }
    if (route === '/api/v1/groups/available') {
      return json(response, { code: 0, data: [{ id: 4, name: 'Gemini' }] });
    }
    if (route.startsWith('/api/v1/keys?')) return json(response, { code: 0, data: { items: [] } });
    if (route === '/api/v1/keys' && request.method === 'POST') {
      assert.equal(body.group_id, 4);
      createdGeminiKeyName = String(body.name ?? '');
      return json(response, { code: 0, data: {
        id: 200,
        name: createdGeminiKeyName,
        key: 'managed-gemini-only-secret',
        status: geminiStatus,
        group_id: 4,
      } });
    }
    if (route === '/api/v1/keys/200' && request.method === 'GET') {
      return json(response, { code: 0, data: { id: 200, name: createdGeminiKeyName, key: 'managed-gemini-only-secret', status: geminiStatus, group_id: 4 } });
    }
    if (route === '/api/v1/keys/200' && request.method === 'PUT') {
      geminiStatus = String(body.status);
      return json(response, { code: 0, data: { id: 200, name: body.name, key: 'managed-gemini-only-secret', status: geminiStatus, group_id: 4 } });
    }
    if (route === '/api/v1/auth/logout') return json(response, { code: 0, data: {} });
    return json(response, { code: 404, message: 'not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');

  const previous = {
    state: process.env.OPL_STATE_DIR,
    codex: process.env.CODEX_HOME,
    home: process.env.HOME,
    control: process.env.OPL_GATEWAY_CONTROL_BASE_URL,
    nodeEnv: process.env.NODE_ENV,
    geminiKey: process.env.GEMINI_API_KEY,
  };
  process.env.OPL_STATE_DIR = stateDir;
  process.env.CODEX_HOME = codexHome;
  process.env.HOME = root;
  process.env.NODE_ENV = 'test';
  delete process.env.GEMINI_API_KEY;
  process.env.OPL_GATEWAY_CONTROL_BASE_URL = `http://127.0.0.1:${address.port}/api/v1`;

  try {
    const loginResult = await loginOplGatewayAccount({ email: 'gemini@example.test', password: 'secret' });
    assert.equal(loginResult.gateway_account.status, 'connected');
    assert.equal(loginResult.gateway_account.managed_key, null);
    assert.equal(fs.existsSync(path.join(codexHome, 'config.toml')), false);
    assert.equal(readLocalCodexAccessState().model_access_ready, false);

    const agyAccess = readLocalAgyGatewayAccessState();
    assert.equal(agyAccess.model_access_ready, true);
    assert.equal(agyAccess.model_access_source, 'opl_gateway');
    assert.equal(buildAgyGatewayEnv().env.GEMINI_API_KEY, 'managed-gemini-only-secret');

    const activated = await useOplGatewayForModelAccess();
    assert.equal(activated.gateway_account.status, 'connected');
    assert.equal(activated.gateway_account.managed_key, null);
    assert.equal(fs.existsSync(path.join(codexHome, 'config.toml')), false);

    const refreshed = await refreshOplGatewayAccount();
    assert.equal(refreshed.gateway_account.status, 'connected');
    assert.equal(readLocalAgyGatewayAccessState().model_access_ready, true);

    const disconnected = await disconnectOplGatewayAccount();
    assert.equal(disconnected.gateway_account.status, 'not_connected');
    assert.equal(geminiStatus, 'inactive');
    assert.equal(fs.existsSync(path.join(stateDir, 'gateway', 'gemini-credentials.json')), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      const envKey = key === 'state' ? 'OPL_STATE_DIR'
        : key === 'codex' ? 'CODEX_HOME'
          : key === 'home' ? 'HOME'
            : key === 'control' ? 'OPL_GATEWAY_CONTROL_BASE_URL'
              : key === 'geminiKey' ? 'GEMINI_API_KEY'
                : 'NODE_ENV';
      if (value === undefined) delete process.env[envKey];
      else process.env[envKey] = value;
    }
  }
});

test('login, repair, and disconnect detach safely when stored managed key was renamed in OPL Gateway', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-gateway-key-rename-'));
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  let key117Status = 'active';
  let key117Name = '';
  let key201Status = 'active';
  let key201Name = '';
  let key202Status = 'active';
  let key202Name = '';
  let createdCount = 0;
  const createRequests: Array<{ name: unknown; idempotencyKey: string | undefined }> = [];

  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) as Record<string, unknown> : {};
    const route = request.url ?? '';
    if (route === '/api/v1/settings/public') return json(response, { code: 0, data: { server_timezone: 'Asia/Shanghai' } });
    if (route === '/api/v1/auth/login') {
      return json(response, { code: 0, data: { access_token: 'access-rename', refresh_token: 'refresh-rename' } });
    }
    if (route === '/api/v1/auth/refresh') {
      return json(response, { code: 0, data: { access_token: 'access-rename-2', refresh_token: 'refresh-rename-2' } });
    }
    if (route === '/api/v1/user/profile') {
      return json(response, { code: 0, data: { id: 9, username: 'Renamer', email: 'rename@example.test', status: 'active', balance: 12, currency: 'USD' } });
    }
    if (route === '/api/v1/usage/dashboard/stats') {
      return json(response, { code: 0, data: { today_tokens: 1, total_tokens: 2, today_actual_cost: 0, total_actual_cost: 0, currency: 'USD' } });
    }
    if (route === '/api/v1/groups/available') {
      return json(response, { code: 0, data: [{ id: 9, name: 'Codex' }] });
    }
    if (route.startsWith('/api/v1/keys?')) {
      const q = new URL(`http://localhost${route}`).searchParams.get('search') ?? '';
      const items = [
        ...(key117Name ? [{ id: 117, name: key117Name, key: 'sk-repurposed-117', status: key117Status, group_id: 9 }] : []),
        ...(key201Name ? [{ id: 201, name: key201Name, key: 'sk-canonical-201', status: key201Status, group_id: 9 }] : []),
        ...(key202Name ? [{ id: 202, name: key202Name, key: 'sk-canonical-202', status: key202Status, group_id: 9 }] : []),
      ].filter((item) => item.name === q);
      return json(response, { code: 0, data: { items } });
    }
    if (route === '/api/v1/keys' && request.method === 'POST') {
      const idempotencyKey = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      createRequests.push({ name: body.name, idempotencyKey });
      createdCount += 1;
      if (createdCount === 1) {
        key117Name = String(body.name ?? '');
        return json(response, {
          code: 0,
          data: { id: 117, name: key117Name, key: 'sk-repurposed-117', status: key117Status, group_id: 9 },
        });
      }
      if (createdCount === 2) {
        key201Name = String(body.name ?? '');
        return json(response, {
          code: 0,
          data: { id: 201, name: key201Name, key: 'sk-canonical-201', status: key201Status, group_id: 9 },
        });
      }
      key202Name = String(body.name ?? '');
      return json(response, {
        code: 0,
        data: { id: 202, name: key202Name, key: 'sk-canonical-202', status: key202Status, group_id: 9 },
      });
    }
    if (route === '/api/v1/keys/117' && request.method === 'GET') {
      return json(response, { code: 0, data: { id: 117, name: key117Name, key: 'sk-repurposed-117', status: key117Status, group_id: 9 } });
    }
    if (route === '/api/v1/keys/117' && request.method === 'PUT') {
      key117Status = String(body.status);
      return json(response, { code: 0, data: { id: 117, name: key117Name, key: 'sk-repurposed-117', status: key117Status, group_id: 9 } });
    }
    if (route === '/api/v1/keys/201' && request.method === 'GET') {
      return json(response, { code: 0, data: { id: 201, name: key201Name, key: 'sk-canonical-201', status: key201Status, group_id: 9 } });
    }
    if (route === '/api/v1/keys/201' && request.method === 'PUT') {
      key201Status = String(body.status);
      return json(response, { code: 0, data: { id: 201, name: key201Name, key: 'sk-canonical-201', status: key201Status, group_id: 9 } });
    }
    if (route === '/api/v1/keys/202' && request.method === 'GET') {
      return json(response, { code: 0, data: { id: 202, name: key202Name, key: 'sk-canonical-202', status: key202Status, group_id: 9 } });
    }
    if (route === '/api/v1/keys/202' && request.method === 'PUT') {
      key202Status = String(body.status);
      return json(response, { code: 0, data: { id: 202, name: key202Name, key: 'sk-canonical-202', status: key202Status, group_id: 9 } });
    }
    if (route === '/api/v1/auth/logout') return json(response, { code: 0, data: {} });
    return json(response, { code: 404, message: 'not found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');

  const previous = {
    state: process.env.OPL_STATE_DIR,
    codex: process.env.CODEX_HOME,
    home: process.env.HOME,
    control: process.env.OPL_GATEWAY_CONTROL_BASE_URL,
    nodeEnv: process.env.NODE_ENV,
  };
  process.env.OPL_STATE_DIR = stateDir;
  process.env.CODEX_HOME = codexHome;
  process.env.HOME = root;
  process.env.NODE_ENV = 'test';
  process.env.OPL_GATEWAY_CONTROL_BASE_URL = `http://127.0.0.1:${address.port}/api/v1`;

  try {
    // 1. Initial login + Codex activation provisions canonical key 117.
    const initial = await loginOplGatewayAccount({ email: 'rename@example.test', password: 'secret' });
    assert.equal(initial.gateway_account.status, 'connected');
    await useOplGatewayForModelAccess();
    const canonicalName = initial.gateway_account.managed_key?.name ?? '';
    assert.ok(canonicalName);

    // 2. Simulate user renaming key 117 in OPL Gateway; read-only refresh detects identity drift.
    key117Name = 'AGI · Primary Codex (repurposed)';
    await assert.rejects(() => refreshOplGatewayAccount(), /managed_key_identity_drift|renamed/i);
    assert.equal(key117Status, 'active');

    // 3. Repair recovers by creating canonical key 201 with a detached idempotency key without touching key 117.
    const repaired = await repairOplGatewayAccount();
    assert.equal(repaired.gateway_account.status, 'connected');
    assert.equal(key117Status, 'active');
    assert.equal(createRequests.length, 2);
    assert.match(createRequests[1]!.idempotencyKey ?? '', /:after-117$/);
    assert.equal(repaired.gateway_account.managed_key?.name, canonicalName);
    assert.equal(readLocalCodexAccessState().model_access_source, 'opl_gateway');

    // 4. Re-login when remote key 201 is also renamed detaches safely and provisions key 202.
    key201Name = 'Custom · Key 201';
    const relogin = await loginOplGatewayAccount({ email: 'rename@example.test', password: 'secret' });
    assert.equal(relogin.gateway_account.status, 'connected');
    assert.equal(createRequests.length, 3);
    assert.match(createRequests[2]!.idempotencyKey ?? '', /:after-201$/);
    assert.equal(key117Status, 'active');
    assert.equal(key201Status, 'active');

    // 5. Disconnect when active key 202 was renamed detaches locally without disabling any renamed key.
    key202Name = 'Custom · Key 202';
    const disconnected = await disconnectOplGatewayAccount();
    assert.equal(disconnected.gateway_account.status, 'not_connected');
    assert.equal(key117Status, 'active');
    assert.equal(key201Status, 'active');
    assert.equal(key202Status, 'active');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      const envKey = key === 'state' ? 'OPL_STATE_DIR'
        : key === 'codex' ? 'CODEX_HOME'
          : key === 'home' ? 'HOME'
            : key === 'control' ? 'OPL_GATEWAY_CONTROL_BASE_URL'
              : 'NODE_ENV';
      if (value === undefined) delete process.env[envKey];
      else process.env[envKey] = value;
    }
  }
});
