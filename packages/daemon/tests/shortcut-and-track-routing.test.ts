import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import nodeTest from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
import { connectTestRpc, createDaemonSandbox } from './helpers/sandbox.ts';

const test: typeof nodeTest = CAN_BIND_UNIX_SOCKET
  ? nodeTest
  : Object.assign(((...args: Parameters<typeof nodeTest>) => (nodeTest.skip as any)(...args)) as any, nodeTest);

function writeSyntheticOmaPackage(pkgDir: string): void {
  fs.mkdirSync(path.join(pkgDir, 'agent', 'primary_skill'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'agent', 'stages'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'README.md'), '# oma\n', 'utf8');
  fs.writeFileSync(path.join(pkgDir, 'agent', 'primary_skill', 'SKILL.md'), '# OMA\n', 'utf8');
  const stages = [
    { stage_id: 'mission-intake', role: 'producer' },
    { stage_id: 'design-basis-admission', role: 'producer' },
    { stage_id: 'target-agent-assessment', role: 'reviewer' },
    { stage_id: 'stage-architecture', role: 'producer' },
    { stage_id: 'agent-blueprint-authoring', role: 'producer' },
    { stage_id: 'evaluation-design', role: 'producer' },
    { stage_id: 'evidence-diagnosis', role: 'reviewer' },
    { stage_id: 'evolution-proposal', role: 'producer' },
  ];
  fs.writeFileSync(
    path.join(pkgDir, 'agent', 'stages', 'manifest.json'),
    JSON.stringify(
      {
        stages,
        execution_tracks: {
          express_create: ['mission-intake', 'agent-blueprint-authoring', 'evaluation-design'],
          express_takeover: ['mission-intake', 'target-agent-assessment', 'evaluation-design'],
          express_improve: ['target-agent-assessment', 'evidence-diagnosis', 'evolution-proposal'],
          express_fix: ['evidence-diagnosis', 'evolution-proposal'],
          full_meta_lifecycle: stages.map((s) => s.stage_id),
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(pkgDir, 'opl-package.json'),
    JSON.stringify(
      {
        schema_version: 'opl.package.v2',
        identity: {
          id: 'oma',
          version: '0.4.26',
          intent: 'agent',
          name: { 'zh-CN': '智能体工程专家', 'en-US': 'OPL Meta Agent' },
          summary: { 'zh-CN': 'OMA 摘要', 'en-US': 'OMA summary' },
          publisher: 'One Person Lab',
          home_shortcuts: [
            {
              id: 'engineer-agent',
              label: { 'zh-CN': '构建或改进智能体', 'en-US': 'Engineer an Agent' },
              target: { kind: 'agent', ref: 'oma' },
            },
          ],
        },
        provides: {
          agent: {
            primary_skill: './agent/primary_skill',
            stages_ref: './agent/stages/manifest.json',
          },
          skills: [{ id: 'oma', path: './agent/primary_skill', exposure: 'default' }],
        },
        host_hints: {
          codex: { sync_enabled: false, plugin_name: 'oma' },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
}

test('runway.task.create auto-binds OMA from engineer-agent shortcut and routes create/takeover/improve/fix tracks', async () => {
  const sandbox = createDaemonSandbox();
  try {
    const srv = await sandbox.startInProcess();
    const pkgDir = path.join(sandbox.root, 'oma-pkg');
    writeSyntheticOmaPackage(pkgDir);
    await srv.runtime.linkPackage({ dir: pkgDir, syncCodex: false });

    const rpc = await connectTestRpc(sandbox.sessionPath);
    try {
      const ws = (await rpc.call('workspace.init', {
        root_path: sandbox.workspaceDir,
        name: 'OMA Routing Test',
      })) as { workspace_id: string };

      const readmeDefault = (await rpc.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        title: 'Engineer agent',
        goal_prompt: 'engineer-agent',
      })) as {
        task: { agent_id: string | null };
        stage_runs: Array<{ stage_id: string }>;
        execution_track?: { track_id: string | null; selection_source: string };
      };
      assert.equal(readmeDefault.task.agent_id, 'oma');
      assert.equal(readmeDefault.stage_runs.length, 8);
      assert.equal(readmeDefault.execution_track?.track_id, 'full_meta_lifecycle');

      const shortcutCreate = (await rpc.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        title: '新建论文资料管理智能体',
        goal_prompt: 'engineer-agent: 帮我做一个管理论文资料的智能体',
      })) as {
        task: { agent_id: string | null };
        stage_runs: Array<{ stage_id: string }>;
        execution_track?: { track_id: string | null; selection_source: string };
      };
      assert.equal(shortcutCreate.task.agent_id, 'oma');
      assert.equal(shortcutCreate.execution_track?.track_id, 'express_create');
      assert.deepEqual(
        shortcutCreate.stage_runs.map((s) => s.stage_id),
        ['mission-intake', 'agent-blueprint-authoring', 'evaluation-design'],
      );

      const takeover = (await rpc.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        agent_id: 'oma',
        title: '接管仓库',
        goal_prompt: '帮我接管这个仓库',
      })) as {
        stage_runs: Array<{ stage_id: string }>;
        execution_track?: { track_id: string | null };
      };
      assert.equal(takeover.execution_track?.track_id, 'express_takeover');
      assert.deepEqual(
        takeover.stage_runs.map((s) => s.stage_id),
        ['mission-intake', 'target-agent-assessment', 'evaluation-design'],
      );

      const improve = (await rpc.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        agent_id: 'oma',
        title: '改进智能体',
        goal_prompt: '最近这个智能体总是漏掉重要信息',
      })) as {
        stage_runs: Array<{ stage_id: string }>;
        execution_track?: { track_id: string | null };
      };
      assert.equal(improve.execution_track?.track_id, 'express_improve');
      assert.deepEqual(
        improve.stage_runs.map((s) => s.stage_id),
        ['target-agent-assessment', 'evidence-diagnosis', 'evolution-proposal'],
      );

      const quickFix = (await rpc.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        agent_id: 'oma',
        title: '修复提示词',
        goal_prompt: '修复一个提示词里日期解析的小 bug',
      })) as {
        stage_runs: Array<{ stage_id: string }>;
        execution_track?: { track_id: string | null };
      };
      assert.equal(quickFix.execution_track?.track_id, 'express_fix');
      assert.deepEqual(quickFix.stage_runs.map((s) => s.stage_id), ['evidence-diagnosis', 'evolution-proposal']);

      const unbound = (await rpc.call('runway.task.create', {
        workspace_id: ws.workspace_id,
        title: 'Generic task',
        goal_prompt: 'Summarize local markdown notes',
      })) as {
        task: { agent_id: string | null };
        stage_runs: Array<{ stage_id: string }>;
      };
      assert.equal(unbound.task.agent_id, null);
      assert.deepEqual(unbound.stage_runs.map((s) => s.stage_id), ['stage_1']);
    } finally {
      await rpc.close();
    }
  } finally {
    await sandbox.cleanup();
  }
});
