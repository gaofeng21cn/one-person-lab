import assert from 'node:assert/strict';
import nodeTest from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const test: typeof nodeTest = CAN_BIND_UNIX_SOCKET ? nodeTest : Object.assign(((...args: Parameters<typeof nodeTest>) => (nodeTest.skip as any)(...args)) as any, nodeTest);
import { connectTestRpc, createDaemonSandbox } from './helpers/sandbox.ts';

test('Trusted App socket can read and toggle Managed-First vs External CLI engine preferences', async (t) => {
  const sandbox = createDaemonSandbox({ OPL_RUNTIME_ROOT: '', XDG_STATE_HOME: '', LOCALAPPDATA: '' });
  t.after(() => sandbox.cleanup());
  await sandbox.spawnDaemonProcess();
  const app = await connectTestRpc(sandbox.sessionPath, 'opl_app', '2.0');
  t.after(() => app.close());

  const initial = await app.call('app.engines.get') as {
    schema: string;
    preferences: { engine_source: string; auto_update_engines: boolean };
  };
  assert.equal(initial.schema, 'opl_engines_status.v1');
  assert.equal(initial.preferences.engine_source, 'managed');
  assert.equal(initial.preferences.auto_update_engines, true);

  const execRes = await app.call('app.action.execute', {
    action_id: 'engine_preferences_set',
    dry_run: false,
    payload: { engine_source: 'external', auto_update_engines: false },
  }) as { status: string; app_action_execution: { result: { preferences: { engine_source: string; auto_update_engines: boolean } } } };
  assert.equal(execRes.status, 'executed');
  assert.equal(execRes.app_action_execution.result.preferences.engine_source, 'external');
  assert.equal(execRes.app_action_execution.result.preferences.auto_update_engines, false);

  const state = await app.call('app.state.get', { profile: 'fast' }) as {
    app_state: {
      core: { codex: { engine_source_preference: string; auto_update_engines: boolean } };
      actions: Array<{ action_id: string }>;
    };
  };
  assert.equal(state.app_state.core.codex.engine_source_preference, 'external');
  assert.equal(state.app_state.core.codex.auto_update_engines, false);
  assert.ok(state.app_state.actions.some((a) => a.action_id === 'engine_preferences_set'));
  assert.ok(state.app_state.actions.some((a) => a.action_id === 'engines_check_updates'));
});
