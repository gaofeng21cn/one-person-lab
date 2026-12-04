import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import nodeTest from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const test: typeof nodeTest = CAN_BIND_UNIX_SOCKET ? nodeTest : Object.assign(((...args: Parameters<typeof nodeTest>) => (nodeTest.skip as any)(...args)) as any, nodeTest);
import { ROOT_OPL_BIN, connectTestRpc, createDaemonSandbox } from './helpers/sandbox.ts';

test('a trusted host applies a reviewed Profile to the daemon Codex home with backup and compare-and-swap', async () => {
  const sb = createDaemonSandbox();
  try {
    await sb.spawnDaemonProcess();
    const client = await connectTestRpc(sb.sessionPath, 'opl_cli');
    const external = await connectTestRpc(sb.sessionPath, 'sdk_python');
    const target = path.join(sb.codexHome, 'AGENTS.md');
    const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
    const request = (content: string, expected: string | null) => ({
      action_id: 'codex_user_instructions_set',
      payload: { content, expected_sha256: expected, expected_path: target },
    });
    try {
      await assert.rejects(external.call('app.action.execute', request('host only', null)), /TRUSTED_HOST_REQUIRED/);
      await client.call('app.action.execute', { ...request('template', null), dry_run: true });
      assert.equal(fs.existsSync(target), false);
      const first = await client.call('app.action.execute', request('template', null));
      assert.equal(first.app_action_execution.result.codex_user_instructions_write.readback.sha256, hash('template\n'));
      const updated = await client.call('app.action.execute', request('reviewed', hash('template\n')));
      const write = updated.app_action_execution.result.codex_user_instructions_write;
      assert.equal(write.readback.sha256, hash('reviewed\n'));
      assert.equal(fs.readFileSync(write.backup_path, 'utf8'), 'template\n');
      await assert.rejects(client.call('app.action.execute', request('stale', hash('template\n'))), /REVISION_CONFLICT/);
      const wrongHome = request('wrong', hash('reviewed\n'));
      wrongHome.payload.expected_path = path.join(sb.homeDir, 'AGENTS.md');
      await assert.rejects(client.call('app.action.execute', wrongHome), /REVISION_CONFLICT/);
      assert.equal(fs.readFileSync(target, 'utf8'), 'reviewed\n');
    } finally {
      await external.close();
      await client.close();
    }
  } finally {
    await sb.cleanup();
  }
});

test('opl daemon apply-codex-profile reads >16KB piped JSON stdin without EAGAIN truncation', async () => {
  const sb = createDaemonSandbox();
  try {
    await sb.spawnDaemonProcess();
    const target = path.join(sb.codexHome, 'AGENTS.md');
    const largeContent = '# Large Profile\n' + '中文规则行与多字节内容校验。\n'.repeat(1000);
    assert.ok(Buffer.byteLength(largeContent, 'utf8') > 24 * 1024);
    const payload = JSON.stringify({
      content: largeContent,
      expected_path: target,
      expected_sha256: null,
    });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(ROOT_OPL_BIN, ['daemon', 'apply-codex-profile', '--json'], {
        env: sb.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(payload);
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const expectedHash = crypto.createHash('sha256').update(largeContent).digest('hex');
    const parsed = JSON.parse(result.stdout) as { result: { codex_user_instructions_write: { readback: { sha256: string } } } };
    assert.equal(parsed.result.codex_user_instructions_write.readback.sha256, expectedHash);
    assert.equal(fs.readFileSync(target, 'utf8'), largeContent);
  } finally {
    await sb.cleanup();
  }
});
