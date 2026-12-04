import assert from 'node:assert/strict';
import nodeTest from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const test: typeof nodeTest = CAN_BIND_UNIX_SOCKET ? nodeTest : Object.assign(((...args: Parameters<typeof nodeTest>) => (nodeTest.skip as any)(...args)) as any, nodeTest);
import path from 'node:path';
import { connectTestRpc, createDaemonSandbox, E2E_CODEX_STUB } from './helpers/sandbox.ts';

test('Studio can discover and preview local Codex installation through the trusted App socket', async (t) => {
  const sandbox = createDaemonSandbox({ OPL_RUNTIME_ROOT: '', XDG_STATE_HOME: '', LOCALAPPDATA: '' });
  t.after(() => sandbox.cleanup());
  await sandbox.spawnDaemonProcess();
  const app = await connectTestRpc(sandbox.sessionPath, 'opl_app', '2.0');
  t.after(() => app.close());
  const state = await app.call('app.state.get', { profile: 'fast' }) as {
    app_state: { actions: Array<{ action_id: string; confirmation_required: boolean }> };
  };
  const action = state.app_state.actions.find(({ action_id }) => action_id === 'codex_install');
  assert.equal(action?.confirmation_required, true);
  const request = { action_id: 'codex_install', payload: {} };
  const preview = await app.call('app.action.execute', { ...request, dry_run: true }) as { status: string };
  assert.equal(preview.status, 'preview');
  await assert.rejects(() => app.call('app.action.execute', request), /CONFIRMATION_REQUIRED/);
  await assert.rejects(() => app.call('app.action.execute', {
    action_id: 'codex_install', payload: { confirmed: true, full_runtime_root: 'relative/path' },
  }), /INVALID_INPUT/);

  const current = await app.call('app.codexRuntime.get') as {
    runtime_activation: { codex: { runtime_binary_path: string; managed_binary_path: string } };
  };
  assert.equal(current.runtime_activation.codex.runtime_binary_path, E2E_CODEX_STUB);
  const expectedRuntimeRoot = process.platform === 'darwin'
    ? path.join(sandbox.homeDir, 'Library', 'Application Support', 'OPL', 'runtime')
    : process.platform === 'win32'
      ? path.join(sandbox.homeDir, 'AppData', 'Local', 'OPL', 'runtime')
      : path.join(sandbox.homeDir, '.local', 'state', 'opl', 'runtime');
  assert.equal(current.runtime_activation.codex.managed_binary_path, path.join(
    expectedRuntimeRoot, 'current', 'bin',
    process.platform === 'win32' ? 'codex.exe' : 'codex',
  ));
  const sdk = await connectTestRpc(sandbox.sessionPath, 'sdk_python', '2.0');
  t.after(() => sdk.close());
  await assert.rejects(() => sdk.call('app.action.execute', { ...request, dry_run: true }), /TRUSTED_HOST_REQUIRED/);
  await assert.rejects(() => sdk.call('app.codexRuntime.activate'), /TRUSTED_HOST_REQUIRED/);
});
