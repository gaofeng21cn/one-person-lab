import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SCRUBBED_AGY_ENV_VARS,
  bindGatewayKeyToAgy,
  buildAgyGatewayEnv,
  normalizeGeminiGatewayBaseUrl,
  readLocalAgyGatewayAccessState,
} from '../src/gateway/agy-binding.ts';
import { bindGatewayKeyToCodex, readLocalCodexAccessState, restoreCodexBinding } from '../src/gateway/codex-binding.ts';
import { disconnectOplGatewayAccount, loginOplGatewayAccount } from '../src/gateway/account.ts';
import { OPL_GATEWAY_GEMINI_BASE_URL, OPL_GATEWAY_INFERENCE_BASE_URL } from '../src/gateway/types.ts';

test('activating and disconnecting preserve custom routes, including edits made while connected', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-gateway-bind-'));
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = temp;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const file = path.join(temp, 'config.toml');
  const previous = [
    '# Keep the operator comment', 'model = "selected-model"', 'model_provider = "custom"',
    'description = """[a]', 'model_provider = "inside-a-string"', '"""',
    '[model_providers.custom]', 'base_url = "https://custom.example/v1"',
    '[[profiles.example.tools]]', 'id = "one"', '[[profiles.example.tools]]', 'id = "two"', '',
  ].join('\n');
  fs.writeFileSync(file, previous, { mode: 0o600 });
  const initial = bindGatewayKeyToCodex('first-token');
  assert.equal(readLocalCodexAccessState().model_access_source, 'opl_gateway');
  assert.equal(restoreCodexBinding(initial.binding, initial.previous_config, true), 'restored_owned_fields');
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  const next = bindGatewayKeyToCodex('second-token');
  fs.appendFileSync(file, 'request_max_retries = 8\n');
  restoreCodexBinding(next.binding, next.previous_config, true);
  const result = fs.readFileSync(file, 'utf8');
  assert.match(result, /request_max_retries = 8/);
  assert.match(result, /\bmodel_provider = "custom"/);
  assert.match(result, /model_provider = "inside-a-string"/);
  assert.equal(result.includes('second-token'), false);
  assert.equal((result.match(/\[\[profiles\.example\.tools\]\]/g) ?? []).length, 2);
});

test('legacy inline providers can be activated and restored without discarding manual key overrides', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-gateway-legacy-'));
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = temp;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
    fs.rmSync(temp, {recursive: true, force: true});
  });
  const file = path.join(temp, 'config.toml');
  const previous = "model_provider = 'gflabtoken'\nmodel_providers = { 'gflabtoken' = { base_url = 'https://gflabtoken.cn/v1', experimental_bearer_token = 'original' } }\n";
  fs.writeFileSync(file, previous, {mode: 0o600});
  const active = bindGatewayKeyToCodex('managed');
  assert.equal(active.binding.provider_id, 'gflabtoken');
  assert.equal(readLocalCodexAccessState().provider_base_url, OPL_GATEWAY_INFERENCE_BASE_URL);
  const managed = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, managed.replace('managed', 'replacement'));
  assert.equal(restoreCodexBinding(active.binding, previous, true), 'manual_override_preserved');
  assert.match(fs.readFileSync(file, 'utf8'), /replacement/);
  fs.writeFileSync(file, managed);
  restoreCodexBinding(active.binding, previous, true);
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
});

test('AGY Gateway binding stores 0600 Gemini credentials, scrubs conflicting env vars, and provisions dual groups on login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-gateway-agy-'));
  const stateDir = path.join(root, 'state');
  const codexHome = path.join(root, 'codex');
  const prevState = process.env.OPL_STATE_DIR;
  const prevCodex = process.env.CODEX_HOME;
  const prevHome = process.env.HOME;
  const prevEnv = process.env.NODE_ENV;
  const prevUrl = process.env.OPL_GATEWAY_CONTROL_BASE_URL;
  const origFetch = globalThis.fetch;

  process.env.OPL_STATE_DIR = stateDir;
  process.env.CODEX_HOME = codexHome;
  process.env.HOME = root;
  process.env.NODE_ENV = 'test';
  process.env.OPL_GATEWAY_CONTROL_BASE_URL = 'https://gateway.example.test/api/v1';

  t.after(() => {
    globalThis.fetch = origFetch;
    if (prevState === undefined) delete process.env.OPL_STATE_DIR; else process.env.OPL_STATE_DIR = prevState;
    if (prevCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodex;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    if (prevUrl === undefined) delete process.env.OPL_GATEWAY_CONTROL_BASE_URL; else process.env.OPL_GATEWAY_CONTROL_BASE_URL = prevUrl;
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal(normalizeGeminiGatewayBaseUrl('https://gateway.medopl.com/v1'), OPL_GATEWAY_GEMINI_BASE_URL);
  const direct = bindGatewayKeyToAgy({
    apiKey: 'first-token',
    keyId: '10',
    keyName: 'opl-app-dev-gemini',
    groupId: 'gemini',
    activated: true,
    baseUrl: 'https://gateway.medopl.com/v1',
  });
  assert.equal(fs.statSync(direct.credential_file).mode & 0o777, 0o600);
  fs.rmSync(stateDir, { recursive: true, force: true });

  let cdxStatus = 'active';
  let gemStatus = 'active';
  let cdxName = '';
  let gemName = '';
  const createdGroupIds: number[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : {};
    const respond = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

    if (url.endsWith('/settings/public')) return respond({ code: 0, data: { server_timezone: 'Asia/Shanghai' } });
    if (url.endsWith('/auth/login')) return respond({ code: 0, data: { access_token: 'access-1', refresh_token: 'refresh-1' } });
    if (url.endsWith('/auth/refresh')) return respond({ code: 0, data: { access_token: 'access-2', refresh_token: 'refresh-2' } });
    if (url.endsWith('/user/profile')) {
      return respond({ code: 0, data: { id: 7, username: 'Dual User', email: 'user@example.test', status: 'active', balance: 50, currency: 'USD' } });
    }
    if (url.endsWith('/usage/dashboard/stats')) {
      return respond({ code: 0, data: { today_tokens: 1, total_tokens: 2, today_actual_cost: 0.01, total_actual_cost: 0.02, currency: 'USD' } });
    }
    if (url.endsWith('/groups/available')) {
      return respond({ code: 0, data: [{ id: 11, name: 'Codex' }, { id: 12, name: 'Gemini' }] });
    }
    if (url.includes('/keys?')) return respond({ code: 0, data: { items: [] } });
    if (url.endsWith('/keys') && method === 'POST') {
      createdGroupIds.push(Number(body.group_id));
      if (body.group_id === 12) {
        gemName = String(body.name);
        return respond({ code: 0, data: { id: 202, name: gemName, key: 'second-token', status: gemStatus, group_id: 12, ip_whitelist: [], ip_blacklist: [] } });
      }
      cdxName = String(body.name);
      return respond({ code: 0, data: { id: 201, name: cdxName, key: 'first-token', status: cdxStatus, group_id: 11, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (url.endsWith('/keys/201') && method === 'GET') {
      return respond({ code: 0, data: { id: 201, name: cdxName, key: 'first-token', status: cdxStatus, group_id: 11, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (url.endsWith('/keys/202') && method === 'GET') {
      return respond({ code: 0, data: { id: 202, name: gemName, key: 'second-token', status: gemStatus, group_id: 12, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (url.endsWith('/keys/201') && method === 'PUT') {
      cdxStatus = String(body.status);
      return respond({ code: 0, data: { id: 201, name: cdxName, key: 'first-token', status: cdxStatus, group_id: 11, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (url.endsWith('/keys/202') && method === 'PUT') {
      gemStatus = String(body.status);
      return respond({ code: 0, data: { id: 202, name: gemName, key: 'second-token', status: gemStatus, group_id: 12, ip_whitelist: [], ip_blacklist: [] } });
    }
    if (url.endsWith('/auth/logout')) return respond({ code: 0, data: {} });
    return respond({ code: 404, message: 'not found' }, 404);
  }) as typeof globalThis.fetch;

  const login = await loginOplGatewayAccount({ email: 'user@example.test', password: 'login-token' });
  assert.equal(login.gateway_account.status, 'connected');
  assert.deepEqual(createdGroupIds, [11, 12]);
  assert.equal(gemName, `${cdxName}-gemini`);

  const dirty: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
  for (const name of SCRUBBED_AGY_ENV_VARS) dirty[name] = 'legacy';
  const agyEnv = buildAgyGatewayEnv(dirty);
  assert.equal(agyEnv.source, 'opl_gateway');
  assert.equal(agyEnv.env.GOOGLE_GEMINI_BASE_URL, OPL_GATEWAY_GEMINI_BASE_URL);
  assert.equal(agyEnv.env.GEMINI_API_KEY, 'second-token');
  for (const name of SCRUBBED_AGY_ENV_VARS) assert.equal(name in agyEnv.env, false);

  await disconnectOplGatewayAccount();
  assert.equal(cdxStatus, 'inactive');
  assert.equal(gemStatus, 'inactive');
  assert.equal(readLocalAgyGatewayAccessState({}).model_access_ready, false);
});
