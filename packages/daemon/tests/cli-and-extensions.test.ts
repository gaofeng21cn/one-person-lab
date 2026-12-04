import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it as _node_it } from 'node:test';
import { CAN_BIND_UNIX_SOCKET } from '../../core/tests/helpers/socket-capability.ts';
const it: typeof _node_it = CAN_BIND_UNIX_SOCKET ? _node_it : Object.assign(((...args: any[]) => (_node_it.skip as any)(...args)) as any, _node_it);
import { openSqliteStore, txImmediate } from '@opl/core';
import { buildPackage, extractPackageSourceArchive, verifyReleaseLock } from '@opl/pack';
import {
  V2_OPL_BIN,
  WORKTREE_ROOT,
  connectTestRpc,
  createDaemonSandbox,
  writeMinimalV2Package,
  type DaemonSandbox,
} from './helpers/sandbox.ts';

const sandboxes: DaemonSandbox[] = [];

function trackSandbox(): DaemonSandbox {
  const sb = createDaemonSandbox();
  sandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await sandboxes.pop()!.cleanup();
  }
});

describe('pure v2 CLI, root bin/opl coexistence, exit codes 0..4, and dynamic cli_extensions', () => {
  it('rejects unexpected workspace arguments before creating or registering a directory', async () => {
    const sb = trackSandbox();
    await sb.startInProcess();
    const target = path.join(sb.root, 'new-workspace');
    const unexpected = path.join(sb.workspaceDir, 'deck-001');
    const run = (args: string[]) => sb.spawnCli(['workspace', ...args, '--json']);
    for (const args of [
      ['init', target, '--project-id', 'deck-001', '--project-root', path.join(target, 'deck-001')],
      ['init', '--project-id', 'deck-001', target],
      ['init', target, '--workspace', target],
      ['init', target, '--name'],
      ['init', target, '--name', '--domain', 'mas'],
      ['init', target, 'extra'],
      ['init', '-x'],
      ['list', 'extra'],
      ['inspect', 'some-workspace', '--name', 'unexpected'],
      ['sources', 'list', '--scope', 'project_local'],
      ['sources', 'remove', 'first', 'second'],
      ['snapshot', '--stage-run'],
      ['writeback', 'propose', 'extra'],
      ['delete', target],
    ]) {
      const result = await run(args);
      assert.equal(result.code, 2, args.join(' ') + ': ' + result.stdout + result.stderr);
      assert.match(result.stdout, /INVALID_INPUT/);
    }
    const list = await run(['list']);
    assert.equal(list.code, 0, list.stdout + list.stderr);
    assert.deepEqual(list.json, { workspaces: [] });
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(unexpected), false);

    const valid = await run(['init', target, '--name', 'Named workspace', '--domain', 'mas']);
    assert.equal(valid.code, 0, valid.stdout + valid.stderr);
    const created = valid.json as { workspace_id: string; root_path: string; name: string; domain_id: string };
    assert.ok(created.workspace_id);
    assert.equal(created.root_path, fs.realpathSync(target));
    assert.equal(created.name, 'Named workspace');
    assert.equal(created.domain_id, 'mas');
  });

  it('accepts YAML frontmatter as workspace writeback content while requiring flag values', async () => {
    const sb = trackSandbox();
    await sb.startInProcess();
    const rpc = await connectTestRpc(sb.sessionPath, 'opl_app', '2.0');
    try {
      const ws = await rpc.call('workspace.init', { root_path: sb.workspaceDir }) as { workspace_id: string };
      const sourceRoot = path.join(sb.root, 'knowledge');
      fs.mkdirSync(sourceRoot, { recursive: true });
      fs.writeFileSync(path.join(sourceRoot, 'note.md'), '# Existing note\n', 'utf8');
      const source = await rpc.call('workspace.sources.bind', {
        workspace_id: ws.workspace_id,
        scope: 'project_local',
        adapter_kind: 'local_dir',
        root_path: sourceRoot,
      }) as { source_id: string; accepted_revision: string };

      const content = '---\ntitle: Note\n---';
      const proposed = await sb.spawnCli([
        'workspace', 'writeback', 'propose',
        '--workspace', ws.workspace_id,
        '--source', source.source_id,
        '--target', 'note.md',
        '--content', content,
        '--revision', source.accepted_revision,
        '--json',
      ]);
      assert.equal(proposed.code, 0, proposed.stdout + proposed.stderr);
      assert.equal((proposed.json as { content_sha256: string }).content_sha256.startsWith('sha256:'), true);

      const missingValue = await sb.spawnCli([
        'workspace', 'init', path.join(sb.root, 'missing-value'), '--name', '--domain', 'mas', '--json',
      ]);
      assert.equal(missingValue.code, 2, missingValue.stdout + missingValue.stderr);
    } finally {
      await rpc.close();
    }
  });

  it('manages one daemon software source through both bin/opl command paths', async () => {
    const sb = trackSandbox();
    const selected = sb.stateDir;
    const sourceId = 'github-packages:example';
    const prefix = ['--state-dir', selected, 'sources'];
    const sourceArg = ['--source-id', sourceId];
    const handle = 'env:OPL_GITHUB_PACKAGES_TOKEN';
    const env = { OPL_GITHUB_PACKAGES_TOKEN: '' };
    const run = (args: string[], alias = false) => sb.spawnRootCli(
      [...(alias ? ['--state-dir', selected, 'pack', 'sources'] : prefix), ...args, '--json'], env,
    );
    const configFile = path.join(selected, 'software-sources.json');

    const missingStateDir = await sb.spawnRootCli(['--state-dir', '--quiet', 'sources', 'configure', ...sourceArg, '--enabled', 'false', '--json'], env);
    assert.equal(missingStateDir.code, 2);
    assert.equal(fs.existsSync(path.join(sb.workspaceDir, '--quiet', 'software-sources.json')), false);
    const invalidFlag = await run(['configure', ...sourceArg, '--enabled', 'no']);
    assert.equal(invalidFlag.code, 2);
    const absentValue = await run(['configure', ...sourceArg, '--credential-handle']);
    assert.equal(absentValue.code, 2);
    const secret = await run(['configure', ...sourceArg, '--secret', 'unused-fixture-value']);
    assert.equal(secret.code, 2);
    assert.doesNotMatch(secret.stdout + secret.stderr, /unused-fixture-value/);
    assert.equal(fs.existsSync(configFile), false);

    type Entry = { source_id: string; enabled: boolean; status: string; credential_handle_present: boolean };
    const daemon = await sb.startInProcess();
    const initial = await run(['list'], true);
    assert.equal(initial.code, 0, initial.stdout + initial.stderr);
    const args = ['configure', ...sourceArg, '--provider-id', 'github_packages', '--credential-handle', handle];
    const configured = await run(args);
    assert.equal(configured.code, 0, configured.stdout + configured.stderr);
    const source = (configured.json as { software_source: Entry }).software_source;
    assert.equal(source.source_id, sourceId);
    assert.equal(source.enabled, true);
    assert.equal(source.credential_handle_present, true);
    assert.doesNotMatch(configured.stdout, /env:OPL_GITHUB_PACKAGES_TOKEN/);
    const row = daemon.runtime.db.prepare('SELECT credential_handle FROM package_sources WHERE source_id = ?').get(sourceId);
    assert.equal(row?.credential_handle, handle);
    assert.equal(fs.existsSync(configFile), false);

    const checked = await run(['check', ...sourceArg], true);
    assert.equal(checked.code, 0, checked.stdout + checked.stderr);
    assert.equal((checked.json as { software_source: Entry }).software_source.status, 'signed_out');
    const disabled = await run([...args, '--enabled=false']);
    assert.equal(disabled.code, 0, disabled.stdout + disabled.stderr);
    assert.equal((disabled.json as { software_source: Entry }).software_source.enabled, false);
    const disconnected = await run(['disconnect', ...sourceArg], true);
    assert.equal(disconnected.code, 0, disconnected.stdout + disconnected.stderr);
    const list = await run(['list']);
    const sourceAfterDisconnect = (list.json as { software_sources: { entries: Entry[] } }).software_sources.entries.find(
      entry => entry.source_id === sourceId,
    );
    assert.equal(sourceAfterDisconnect?.credential_handle_present, false);
    assert.equal(sourceAfterDisconnect.status, 'signed_out');
  });

  it('ensures the exact approved release through CLI and RPC and rejects partial selections', async () => {
    const sb = trackSandbox();
    const id = 'approved-extension';
    const version = '1.2.3';
    const gitCommit = 'a'.repeat(40);
    const prefix = ['pack', 'ensure', id];
    const features = await sb.spawnCli(['--version', '--json']);
    assert.ok((features.json as { features: string[] }).features.includes('pack.ensure.exact-release'));
    for (const flags of [['--release-version', version], ['--release-digest'], ['--release-commit=']]) {
      const invalid = await sb.spawnCli([...prefix, ...flags, '--json']);
      assert.equal(invalid.code, 2, invalid.stderr);
      assert.match(invalid.stdout, /INVALID_INPUT/);
    }
    assert.equal(fs.existsSync(sb.sessionPath), false);

    const sourceRepo = 'https://github.com/gaofeng21cn/' + id;
    const sourceDir = writeMinimalV2Package(path.join(sb.root, 'modules', id), { id, version, intent: 'extension' });
    fs.writeFileSync(path.join(sourceDir, 'opl-runtime-module.json'), JSON.stringify({
      packaged_runtime: true, repo_name: id, source_git: { head_sha: gitCommit },
    }));
    const { digest } = buildPackage(sourceDir, { gitCommit });
    const catalogDir = path.join(sb.root, 'opl', 'catalog-seed');
    fs.mkdirSync(catalogDir, { recursive: true });
    fs.writeFileSync(path.join(catalogDir, 'catalog-index.json'), JSON.stringify({
      schema_version: 'opl_software_catalog_index.v1', catalog_id: 'public-registry:opl',
      packages: [{ package_id: id, visibility: 'public',
        manifest: { package_id: id, source_repo: sourceRepo },
        payload: { package_id: id, source_repo: sourceRepo, source_commit: gitCommit },
      }],
    }));
    await sb.startInProcess();
    const flags = ['--release-version', version, '--release-commit', gitCommit, '--release-digest', digest];
    const env = { OPL_FULL_RUNTIME_HOME: sb.root };
    const installed = await sb.spawnCli([...prefix, ...flags, '--json'], env);
    assert.equal(installed.code, 0, installed.stdout + installed.stderr);
    assert.equal((installed.json as { status: string }).status, 'installed');

    const rpc = await connectTestRpc(sb.sessionPath);
    try {
      const request = { package_id: id, runtime_root: sb.root };
      await assert.rejects(rpc.call('pack.ensureExact', request), /INVALID_INPUT/);
      await assert.rejects(rpc.call('pack.ensure', { ...request, exact_release: null }), /INVALID_INPUT/);
      const repeated = await rpc.call('pack.ensure', {
        ...request, exact_release: { version, git_commit: gitCommit, digest },
      }) as { status: string };
      assert.equal(repeated.status, 'already_present');
      await assert.rejects(rpc.call('pack.ensureExact', {
        ...request, exact_release: { version, git_commit: 'b'.repeat(40), digest },
      }), /PACK_LOCK_MISMATCH/);
    } finally {
      await rpc.close();
    }
  });

  it('resolves relative package install and update sources in the caller workspace', async () => {
    const sb = trackSandbox();
    const id = 'relative-source';
    for (const [version, directory] of [['1.0.0', 'initial'], ['1.0.1', 'updated']]) {
      writeMinimalV2Package(path.join(sb.workspaceDir, directory), { id, version });
      const build = await sb.spawnCli(['pack', 'build', directory, '--json']);
      assert.equal(build.code, 0, build.stdout + build.stderr);
    }

    const install = await sb.spawnCli(['pack', 'install', 'initial', '--no-codex-sync', '--json']);
    assert.equal(install.code, 0, install.stdout + install.stderr);
    const update = await sb.spawnCli(['pack', 'update', id, '--source', './updated', '--json']);
    assert.equal(update.code, 0, update.stdout + update.stderr);
    const list = await sb.spawnCli(['pack', 'list', '--json']);
    assert.equal(list.code, 0, list.stdout + list.stderr);
    const { packages } = JSON.parse(list.stdout);
    assert.equal(packages.find((pkg: { package_id: string }) => pkg.package_id === id)?.version, '1.0.1');
  });

  it('advertises Gateway with the base subcommands, rejects legacy/unknown commands with exit 2 and zero codex fallback, and supports coexistence routing', async () => {
    const sb = trackSandbox();

    const ver = await sb.spawnCli(['--version']);
    assert.equal(ver.code, 0);
    assert.match(ver.stdout, /\d+\.\d+\.\d+/);

    const help = await sb.spawnCli(['--help']);
    assert.equal(help.code, 0);
    for (const ns of ['daemon', 'workspace', 'sources', 'pack', 'connect', 'runway', 'ledger']) {
      assert.match(help.stdout, new RegExp(`\\b${ns}:`));
    }
    assert.doesNotMatch(help.stdout, /^\s*foundry:/m);

    assert.match(help.stdout, /^\s*connect:.*\bgateway\b/m);
    assert.match(help.stdout, /^\s*daemon:.*\bapply-codex-profile\b/m);

    // Retired / unknown commands fail with exit 2 and never call codex stub
    for (const retired of [['app', 'state', '--json'], ['agents', 'modules'], ['cordis', 'status'], ['foundry', '--help']]) {
      const res = await sb.spawnCli(retired);
      assert.equal(res.code, 2, `Expected exit 2 for ${retired.join(' ')}`);
    }
    assert.equal(fs.existsSync(path.join(sb.stubLogDir, 'codex.jsonl')), false);

    // Root bin/opl routes unconditionally to v2 CLI (both direct exec and `node bin/opl`)
    const rootHelp = await sb.spawnRootCli(['--help']);
    assert.equal(rootHelp.code, 0);
    assert.match(rootHelp.stdout, /OPL Framework CLI v/);
    const rootVer = await sb.spawnRootCli(['--version']);
    assert.equal(rootVer.code, 0);
    assert.match(rootVer.stdout, /\d+\.\d+\.\d+/);
    for (const retired of [['app', 'state', '--json'], ['agents', 'modules']]) {
      const rootRetired = await sb.spawnRootCli(retired);
      assert.equal(rootRetired.code, 2, `Expected root bin/opl exit 2 for ${retired.join(' ')}`);
    }
    const nodeRootHelp = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(WORKTREE_ROOT, 'bin', 'opl'), '--help'], {
        cwd: sb.workspaceDir,
        env: sb.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
    assert.equal(nodeRootHelp.code, 0, nodeRootHelp.stderr);
    assert.match(nodeRootHelp.stdout, /OPL Framework CLI v/);
  });

  it('returns exit 2 with JSON error, exit 3 on auth failure, exit 4 on paused_by_human, and handles --quiet', async () => {
    const sb = trackSandbox();
    await sb.startInProcess();

    const badBuild = await sb.spawnCli(['pack', 'build', path.join(sb.root, 'missing'), '--json']);
    assert.equal(badBuild.code, 2);
    assert.equal((badBuild.json as { ok: boolean }).ok, false);

    // Tamper session token -> CLI fails with exit 3 without restarting daemon
    const origSess = fs.readFileSync(sb.sessionPath, 'utf8');
    const parsedSess = JSON.parse(origSess) as { token: string };
    fs.writeFileSync(
      sb.sessionPath,
      JSON.stringify({ ...parsedSess, token: parsedSess.token === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64) }),
      { mode: 0o600 },
    );
    try {
      const authFail = await sb.spawnCli(['pack', 'list', '--json']);
      assert.equal(authFail.code, 3);
      assert.equal((authFail.json as { ok: boolean }).ok, false);
    } finally {
      fs.writeFileSync(sb.sessionPath, origSess, { mode: 0o600 });
    }

    // Seed paused_by_human task -> runway status exits 4
    const ws = await sb.spawnCli(['workspace', 'init', sb.workspaceDir, '--name', 'PauseWS', '--json']);
    assert.equal(ws.code, 0);
    const wsId = (ws.json as { workspace_id: string }).workspace_id;

    const db = openSqliteStore(sb.dbPath);
    const taskId = 'task-paused-cli-test';
    txImmediate(db, () => {
      const ts = new Date().toISOString();
      db.prepare(
        "INSERT INTO tasks (task_id, workspace_id, agent_id, title, goal_prompt, status, revision, created_at, updated_at) VALUES (?, ?, 'mas', 'Paused', 'Wait', 'paused_by_human', 1, ?, ?)",
      ).run(taskId, wsId, ts, ts);
    });
    db.close();

    const statusRes = await sb.spawnCli(['runway', 'status', taskId, '--json']);
    assert.equal(statusRes.code, 4);
    assert.equal((statusRes.json as { status: string }).status, 'paused_by_human');

    // --quiet strips ANSI/box drawing
    const quietList = await sb.spawnCli(['pack', 'list', '--quiet']);
    assert.equal(quietList.code, 0);
    assert.doesNotMatch(quietList.stdout, /\x1b\[|[┌─└│]/);
  });

  it('discovers valid cli_extensions dynamically, rejects throwing extensions fail-closed, and cleans up on unlink', async () => {
    const sb = trackSandbox();
    await sb.startInProcess();
    const rpc = await connectTestRpc(sb.sessionPath, 'opl_app', '2.0');

    // Throwing extension fails closed with zero installed_packages row
    const brokenDir = writeMinimalV2Package(path.join(sb.root, 'broken-ext'), {
      id: 'broken-ext',
      intent: 'extension',
      extraManifest: {
        provides: {
          cli_extensions: [
            {
              namespace: 'broken',
              entrypoint: { kind: 'esm_module', module: './scripts/cli.mjs', export: 'registerBrokenCli' },
            },
          ],
        },
      },
    });
    fs.mkdirSync(path.join(brokenDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(brokenDir, 'scripts', 'cli.mjs'),
      'throw new Error("boom ext init");\nexport function registerBrokenCli() { return {}; }\n',
      'utf8',
    );
    await assert.rejects(() => rpc.call('pack.link', { dir: brokenDir }));
    const listAfterBroken = (await rpc.call('pack.list', {})) as { packages: Array<{ package_id: string }> };
    assert.equal(listAfterBroken.packages.some((p) => p.package_id === 'broken-ext'), false);

    // Valid extension registers dynamically and disappears on unlink
    const dynDir = writeMinimalV2Package(path.join(sb.root, 'dyn-probe-ext'), {
      id: 'dyn-probe-ext',
      intent: 'extension',
      extraManifest: {
        provides: {
          cli_extensions: [
            {
              namespace: 'dynprobe',
              entrypoint: { kind: 'esm_module', module: './scripts/cli.mjs', export: 'registerDynProbeCli' },
            },
          ],
        },
      },
    });
    fs.mkdirSync(path.join(dynDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(dynDir, 'scripts', 'cli.mjs'),
      [
        'export function registerDynProbeCli() {',
        '  return {',
        '    namespace: "dynprobe",',
        '    commands: ["ping", "init"],',
        '    handlers: {',
        '      ping: () => ({ ok: true, pong: true, state_dir: process.env.OPL_STATE_DIR }),',
        '      init: (args, opts) => ({ ok: true, args, opts }),',
        '    },',
        '  };',
        '}',
      ].join('\n'),
      'utf8',
    );

    const beforeExt = await sb.spawnCli(['dynprobe', 'ping', '--json']);
    assert.equal(beforeExt.code, 2);

    await rpc.call('pack.link', { dir: dynDir });
    const pingRes = await sb.spawnRootCli(['dynprobe', 'ping', '--json']);
    assert.equal(pingRes.code, 0);
    assert.equal((pingRes.json as { pong: boolean }).pong, true);

    const emptyProfile = trackSandbox();
    const emptyHelp = await sb.spawnRootCli(['--state-dir', emptyProfile.stateDir, '--help']);
    assert.equal(emptyHelp.code, 0);
    assert.doesNotMatch(emptyHelp.stdout, /^\s*dynprobe:/m);
    const missing = await sb.spawnRootCli(['--state-dir', emptyProfile.stateDir, 'dynprobe', 'ping', '--json']);
    assert.equal(missing.code, 2);
    assert.equal((missing.json as { error: { code: string } }).error.code, 'METHOD_NOT_FOUND');
    const selected = await emptyProfile.spawnRootCli(['--state-dir', sb.stateDir, 'dynprobe', 'ping', '--json']);
    assert.equal(selected.code, 0);
    assert.equal((selected.json as { state_dir: string }).state_dir, sb.stateDir);

    // Regression (E2E-M4/M6 2f): --id is a VALUE_FLAGS entry, not a boolean flag
    const initRes = await sb.spawnCli(['dynprobe', 'init', '--id', 'my-ext-id', '--json']);
    assert.equal(initRes.code, 0);
    assert.equal((initRes.json as { opts: { id: string } }).opts.id, 'my-ext-id');
    assert.deepEqual((initRes.json as { args: string[] }).args, []);

    await rpc.call('pack.unlink', { package_id: 'dyn-probe-ext' });
    const afterUnlink = await sb.spawnCli(['dynprobe', 'ping', '--json']);
    assert.equal(afterUnlink.code, 2);

    // Extension exit_code propagation, subcommand --help forwarding, and generic VALUE_FLAGS
    const extBehavDir = writeMinimalV2Package(path.join(sb.root, 'ext-behav'), {
      id: 'ext-behav',
      intent: 'extension',
      extraManifest: {
        provides: {
          cli_extensions: [
            {
              namespace: 'extbehav',
              entrypoint: { kind: 'esm_module', module: './scripts/cli.mjs', export: 'registerBehavCli' },
            },
          ],
        },
      },
    });
    fs.mkdirSync(path.join(extBehavDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(extBehavDir, 'scripts', 'cli.mjs'),
      [
        'export function registerBehavCli() {',
        '  return {',
        '    namespace: "extbehav",',
        '    commands: ["check", "faildefault"],',
        '    handlers: {',
        '      check: (args, opts) => {',
        '        if (opts.help) return { ok: true, help: "Usage: opl extbehav check [--state-dir <dir>]" };',
        '        if (args[0] === "bad") return { ok: false, exit_code: 2, error: { code: "INVALID", message: "bad input" } };',
        '        return { ok: true, args, opts };',
        '      },',
        '      faildefault: () => ({ ok: false, error: { code: "FAIL", message: "default exit 1" } }),',
        '    },',
        '  };',
        '}',
      ].join('\n'),
      'utf8',
    );
    await rpc.call('pack.link', { dir: extBehavDir });

    const subHelpText = await sb.spawnCli(['extbehav', 'check', '--help']);
    assert.equal(subHelpText.code, 0);
    assert.match(subHelpText.stdout, /Usage: opl extbehav check/);

    const subHelpJson = await sb.spawnCli(['extbehav', 'check', '--help', '--json']);
    assert.equal(subHelpJson.code, 0);
    assert.equal((subHelpJson.json as { ok: boolean; help: string }).ok, true);

    const exit2Res = await sb.spawnCli(['extbehav', 'check', 'bad', '--json']);
    assert.equal(exit2Res.code, 2);
    assert.equal((exit2Res.json as { ok: boolean }).ok, false);

    const exit1Res = await sb.spawnCli(['extbehav', 'faildefault', '--json']);
    assert.equal(exit1Res.code, 1);

    const valFlagsRes = await sb.spawnCli([
      'extbehav',
      'check',
      'ok',
      '--state-dir',
      '/tmp/ext-state',
      '--pkg-version',
      '1.2.3',
      '--json',
    ]);
    assert.equal(valFlagsRes.code, 0);
    assert.equal((valFlagsRes.json as { opts: { 'state-dir': string; 'pkg-version': string } }).opts['state-dir'], '/tmp/ext-state');
    assert.equal((valFlagsRes.json as { opts: { 'state-dir': string; 'pkg-version': string } }).opts['pkg-version'], '1.2.3');
    await rpc.call('pack.unlink', { package_id: 'ext-behav' });

    // Reserved core namespace collision fails closed on pack.link
    const reservedExtDir = writeMinimalV2Package(path.join(sb.root, 'reserved-ns-ext'), {
      id: 'reserved-ns-ext',
      intent: 'extension',
      extraManifest: {
        provides: {
          cli_extensions: [
            {
              namespace: 'pack',
              entrypoint: { kind: 'esm_module', module: './scripts/cli.mjs', export: 'registerReservedCli' },
            },
          ],
        },
      },
    });
    fs.mkdirSync(path.join(reservedExtDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(reservedExtDir, 'scripts', 'cli.mjs'),
      'export function registerReservedCli() { return { namespace: "pack", commands: ["noop"], handlers: { noop: () => ({ ok: true }) } }; }\n',
      'utf8',
    );
    await assert.rejects(
      () => rpc.call('pack.link', { dir: reservedExtDir }),
      (err: Error & { message: string }) => /INVALID_MANIFEST|reserved core namespace/i.test(err.message),
    );
    const listAfterReserved = (await rpc.call('pack.list', {})) as { packages: Array<{ package_id: string }> };
    assert.equal(listAfterReserved.packages.some((p) => p.package_id === 'reserved-ns-ext'), false);

    // Regression (E2E-M4/M6 2a): pack.inspect({ dir }) & opl pack inspect <dir> verify opl-release.lock.json cleanly
    const inspectableDir = writeMinimalV2Package(path.join(sb.root, 'inspectable-agent'), {
      id: 'inspectable-agent',
      intent: 'agent',
    });
    const builtCli = await sb.spawnCli(['pack', 'build', inspectableDir, '--json']);
    assert.equal(builtCli.code, 0);

    const inspectCli = await sb.spawnCli(['pack', 'inspect', inspectableDir, '--json']);
    assert.equal(inspectCli.code, 0);
    assert.match((inspectCli.json as { lock: { digest: string } }).lock.digest, /^sha256:/);

    const inspectRpc = (await rpc.call('pack.inspect', { dir: inspectableDir })) as {
      lock: { digest: string };
    };
    assert.match(inspectRpc.lock.digest, /^sha256:/);

    // Tamper README.md -> both RPC & CLI fail closed on lock verification
    fs.appendFileSync(path.join(inspectableDir, 'README.md'), 'tampered\n', 'utf8');
    await assert.rejects(
      () => rpc.call('pack.inspect', { dir: inspectableDir }),
      (err: Error & { message: string }) => /PACK_LOCK_MISMATCH|digest/i.test(err.message),
    );
    const tamperedCli = await sb.spawnCli(['pack', 'inspect', inspectableDir, '--json']);
    assert.notEqual(tamperedCli.code, 0);

    // Regression (E2E-M4/M6 2b): opl pack migrate-v1 fails atomically with exit 2 on corrupt JSON
    const corruptRepo = path.join(sb.root, 'corrupt-mig');
    fs.mkdirSync(path.join(corruptRepo, '.codex-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(corruptRepo, 'opl-package.json'),
      JSON.stringify({ surface_kind: 'opl_agent_package_manifest.v1', package_id: 'corrupt-mig', version: '0.1.0' }),
    );
    fs.writeFileSync(path.join(corruptRepo, '.codex-plugin', 'plugin.json'), '{bad-json', 'utf8');
    const migFail = await sb.spawnCli(['pack', 'migrate-v1', corruptRepo, '--json']);
    assert.equal(migFail.code, 2);
    assert.equal((migFail.json as { error: { code: string } }).error.code, 'PACK_MIGRATION_FAILED');

    // Regression (M4.1 r2): extension-to-extension CLI namespace collision fails closed on pack.link & pack.install
    const firstExtDir = writeMinimalV2Package(path.join(sb.root, 'first-ns-ext'), {
      id: 'first-ns-ext',
      intent: 'extension',
      extraManifest: {
        provides: {
          cli_extensions: [
            {
              namespace: 'sharedns',
              entrypoint: { kind: 'esm_module', module: './scripts/cli.mjs', export: 'registerFirst' },
            },
          ],
        },
      },
    });
    fs.mkdirSync(path.join(firstExtDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(firstExtDir, 'scripts', 'cli.mjs'),
      'export function registerFirst() { return { namespace: "sharedns", commands: ["ping"], handlers: { ping: () => ({ ok: true }) } }; }\n',
      'utf8',
    );
    await rpc.call('pack.link', { dir: firstExtDir });

    const collidingExtDir = writeMinimalV2Package(path.join(sb.root, 'colliding-ns-ext'), {
      id: 'colliding-ns-ext',
      intent: 'extension',
      extraManifest: {
        provides: {
          cli_extensions: [
            {
              namespace: 'sharedns',
              entrypoint: { kind: 'esm_module', module: './scripts/cli.mjs', export: 'registerColliding' },
            },
          ],
        },
      },
    });
    fs.mkdirSync(path.join(collidingExtDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(collidingExtDir, 'scripts', 'cli.mjs'),
      'export function registerColliding() { return { namespace: "sharedns", commands: ["ping"], handlers: { ping: () => ({ ok: true }) } }; }\n',
      'utf8',
    );
    await assert.rejects(
      () => rpc.call('pack.link', { dir: collidingExtDir }),
      (err: Error & { message: string }) => /INVALID_MANIFEST|collides with already-installed package/i.test(err.message),
    );
    const listAfterCollision = (await rpc.call('pack.list', {})) as { packages: Array<{ package_id: string }> };
    assert.equal(listAfterCollision.packages.some((p) => p.package_id === 'colliding-ns-ext'), false);
    await rpc.call('pack.unlink', { package_id: 'first-ns-ext' });

    // Regression (M4.1 r2): dynamic cli_extensions resolve relative paths against caller cwd, leaving install_path unmodified
    const stagedFoundry = path.join(sb.root, 'staged-foundry');
    fs.cpSync(path.join(WORKTREE_ROOT, 'extensions', 'foundry'), stagedFoundry, {
      recursive: true,
      filter: (src) => !src.includes('node_modules') && !src.endsWith('opl-release.lock.json'),
    });
    await rpc.call('pack.link', { dir: stagedFoundry });

    const userCwd = path.join(sb.root, 'user-cwd');
    fs.mkdirSync(userCwd, { recursive: true });
    const runAtCwd = (args: readonly string[], cwd: string) =>
      new Promise<{ code: number; stdout: string; stderr: string; json: unknown }>((resolve, reject) => {
        const child = spawn(V2_OPL_BIN, [...args], {
          cwd,
          env: sb.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
        child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code) => {
          let json: unknown = null;
          try { json = JSON.parse(stdout.trim()); } catch { json = null; }
          resolve({ code: code ?? 1, stdout, stderr, json });
        });
      });

    const relInit = await runAtCwd(['foundry', 'init', './rel-agent', '--id', 'rel-agent', '--json'], userCwd);
    assert.equal(relInit.code, 0, relInit.stderr);
    assert.equal(fs.existsSync(path.join(userCwd, 'rel-agent', 'opl-package.json')), true);
    assert.equal(fs.existsSync(path.join(stagedFoundry, 'rel-agent')), false);

    const relVal = await runAtCwd(['foundry', 'validate', '.', '--json'], path.join(userCwd, 'rel-agent'));
    assert.equal(relVal.code, 0, relVal.stderr);
    assert.equal((relVal.json as { package_id: string }).package_id, 'rel-agent');

    await rpc.call('pack.unlink', { package_id: 'opl-foundry' });
    await rpc.close();
  });

  it('flushes >128KB piped --json stdout without mid-JSON truncation under reader backpressure', async () => {
    const sb = trackSandbox();
    const bigPkgDir = writeMinimalV2Package(path.join(sb.root, 'big-json-pkg'), {
      id: 'big-json-pkg',
      intent: 'agent',
    });
    const filesDir = path.join(bigPkgDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    for (let i = 0; i < 3500; i += 1) {
      fs.writeFileSync(
        path.join(filesDir, `item-${String(i).padStart(4, '0')}-payload-padding-entry.txt`),
        `${i}\n`,
        'utf8',
      );
    }

    const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(path.join(WORKTREE_ROOT, 'bin', 'opl'), ['pack', 'build', bigPkgDir, '--no-write-lock', '--json'], {
        cwd: WORKTREE_ROOT,
        env: { ...sb.env, OPL_USE_DIST: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.pause();
      const chunks: Buffer[] = [];
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      setTimeout(() => child.stdout.resume(), 50);
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr });
      });
    });

    assert.equal(res.code, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') > 128 * 1024, `Expected >128KB JSON, got ${res.stdout.length}`);
    const parsed = JSON.parse(res.stdout) as { lock: { file_count: number; paths: string[] } };
    assert.ok(parsed.lock.file_count >= 3500);
    assert.ok(parsed.lock.paths.length >= 3500);
  });

  it('handles early stdout pipe closure (EPIPE) cleanly without unhandled error crash under immediate, post-first-chunk, and head -c 100', async () => {
    const sb = trackSandbox();
    const bigPkgDir = writeMinimalV2Package(path.join(sb.root, 'epipe-json-pkg'), {
      id: 'epipe-json-pkg',
      intent: 'agent',
    });
    const filesDir = path.join(bigPkgDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    for (let i = 0; i < 3500; i += 1) {
      fs.writeFileSync(
        path.join(filesDir, `epipe-${String(i).padStart(4, '0')}-payload-padding-entry.txt`),
        `${i}\n`,
        'utf8',
      );
    }

    const binPath = path.join(WORKTREE_ROOT, 'bin', 'opl');

    const runDestroyCase = (immediate: boolean) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
        const child = spawn(binPath, ['pack', 'build', bigPkgDir, '--no-write-lock', '--json'], {
          cwd: WORKTREE_ROOT,
          env: { ...sb.env, OPL_USE_DIST: '0' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
        if (immediate) {
          child.stdout.destroy();
        } else {
          child.stdout.once('data', () => {
            child.stdout.destroy();
          });
        }
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal, stderr }));
      });

    const immediateRes = await runDestroyCase(true);
    assert.equal(immediateRes.signal, null);
    assert.equal(immediateRes.code, 0, immediateRes.stderr);
    assert.doesNotMatch(immediateRes.stderr, /Unhandled 'error' event|Error: write (?:EPIPE|ENOTCONN|ECONNRESET)|ERR_STREAM_DESTROYED|ENOTCONN|ECONNRESET/);

    for (let trial = 0; trial < 3; trial += 1) {
      const postChunkRes = await runDestroyCase(false);
      assert.equal(postChunkRes.signal, null);
      assert.equal(postChunkRes.code, 0, `trial ${trial}: ${postChunkRes.stderr}`);
      assert.doesNotMatch(postChunkRes.stderr, /Unhandled 'error' event|Error: write (?:EPIPE|ENOTCONN|ECONNRESET)|ERR_STREAM_DESTROYED|ENOTCONN|ECONNRESET/);
    }

    const headPipeRes = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(
        '/bin/bash',
        ['-c', '"$1" pack build "$2" --no-write-lock --json | head -c 100 >/dev/null; exit "${PIPESTATUS[0]}"', 'bash', binPath, bigPkgDir],
        {
          cwd: WORKTREE_ROOT,
          env: { ...sb.env, OPL_USE_DIST: '0' },
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.equal(headPipeRes.code, 0, headPipeRes.stderr);
    assert.doesNotMatch(headPipeRes.stderr, /Unhandled 'error' event|Error: write (?:EPIPE|ENOTCONN|ECONNRESET)|ERR_STREAM_DESTROYED|ENOTCONN|ECONNRESET/);
  });

  it('ignores ENOTCONN and ECONNRESET stream errors in both bin-opl.ts and bin/opl while rethrowing non-pipe errors', async () => {
    const sb = trackSandbox();
    const binOplTs = path.join(WORKTREE_ROOT, 'packages', 'daemon', 'src', 'cli', 'bin-opl.ts');
    const rootBinOpl = path.join(WORKTREE_ROOT, 'bin', 'opl');

    const runStreamErrorProbe = (entryFile: string, codesToEmit: string[]) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
        const script = [
          "import { pathToFileURL } from 'node:url';",
          'const [entryFile, ...codes] = process.argv.slice(1);',
          "process.argv = [process.execPath, entryFile, '--version'];",
          'const installHook = (stream) => {',
          '  let fired = false;',
          "  stream.on('newListener', (event) => {",
          "    if (event !== 'error' || fired) return;",
          '    fired = true;',
          '    queueMicrotask(() => {',
          '      for (const code of codes) {',
          '        stream.emit(\'error\', Object.assign(new Error(`write ${code}`), { code, syscall: \'write\' }));',
          '      }',
          '    });',
          '  });',
          '};',
          'installHook(process.stdout);',
          'installHook(process.stderr);',
          'await import(pathToFileURL(entryFile).href);',
        ].join('\n');

        const child = spawn(
          process.execPath,
          ['--conditions=opl-source', '--experimental-strip-types', '--input-type=module', '-e', script, entryFile, ...codesToEmit],
          {
            cwd: WORKTREE_ROOT,
            env: { ...sb.env, OPL_USE_DIST: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
        child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
      });

    for (const entry of [binOplTs, rootBinOpl]) {
      const okRes = await runStreamErrorProbe(entry, ['EPIPE', 'ERR_STREAM_DESTROYED', 'ENOTCONN', 'ECONNRESET']);
      assert.equal(okRes.signal, null);
      assert.equal(okRes.code, 0, `${entry} stderr: ${okRes.stderr}`);
      assert.equal(okRes.stderr, '');
      assert.match(okRes.stdout, /\d+\.\d+\.\d+/);

      const errRes = await runStreamErrorProbe(entry, ['EIO']);
      assert.notEqual(errRes.code, 0, `${entry} should rethrow non-pipe EIO error`);
      assert.match(errRes.stderr, /write EIO/);
    }
  });

  it('keeps opl pack build --dry-run and pack.build RPC dry_run strictly non-mutating whether lockfile is absent or pre-existing', async () => {
    const sb = trackSandbox();
    const pkgAbsent = path.join(sb.workspaceDir, 'pkg-absent');
    writeMinimalV2Package(pkgAbsent, { id: 'pkg-absent', intent: 'agent' });
    fs.mkdirSync(path.join(pkgAbsent, 'workbench', 'node_modules', '.bin'), { recursive: true });
    fs.mkdirSync(path.join(pkgAbsent, 'workbench', 'node_modules', 'esbuild'), { recursive: true });
    fs.writeFileSync(path.join(pkgAbsent, 'workbench', 'node_modules', 'esbuild', 'cli.js'), 'console.log(1)\n');
    fs.symlinkSync('../esbuild/cli.js', path.join(pkgAbsent, 'workbench', 'node_modules', '.bin', 'esbuild'));
    fs.mkdirSync(path.join(pkgAbsent, '.codegraph'), { recursive: true });
    fs.writeFileSync(path.join(pkgAbsent, '.codegraph', 'codegraph.db'), 'db');
    fs.mkdirSync(path.join(pkgAbsent, '.tsbuildinfo'), { recursive: true });
    fs.writeFileSync(path.join(pkgAbsent, '.tsbuildinfo', 'tests.tsbuildinfo'), '{}');
    fs.writeFileSync(path.join(pkgAbsent, 'workbench', 'types.tsbuildinfo'), '{}');

    const absentLockPath = path.join(pkgAbsent, 'opl-release.lock.json');
    assert.equal(fs.existsSync(absentLockPath), false);

    // 1. CLI --dry-run when lockfile is absent
    const cliAbsent = await sb.spawnRootCli(['pack', 'build', pkgAbsent, '--dry-run', '--json']);
    assert.equal(cliAbsent.code, 0, cliAbsent.stderr);
    assert.equal(fs.existsSync(absentLockPath), false);
    const cliAbsentJson = cliAbsent.json as { lock?: { paths?: string[]; digest?: string } };
    assert.match(String(cliAbsentJson.lock?.digest), /^sha256:[0-9a-f]{64}$/);
    const pathsAbsent = cliAbsentJson.lock?.paths ?? [];
    assert.equal(
      pathsAbsent.some((p) => p.includes('node_modules') || p.includes('.codegraph') || p.includes('.tsbuildinfo')),
      false,
    );

    // 2. CLI --dry-run when lockfile already exists -> bytes & mtime unchanged
    const pkgExisting = path.join(sb.workspaceDir, 'pkg-existing');
    writeMinimalV2Package(pkgExisting, { id: 'pkg-existing', intent: 'agent' });
    const existingLockPath = path.join(pkgExisting, 'opl-release.lock.json');
    const sentinel = '{"preexisting":true}\n';
    fs.writeFileSync(existingLockPath, sentinel, 'utf8');
    const fixedTime = new Date(Date.now() - 120_000);
    fs.utimesSync(existingLockPath, fixedTime, fixedTime);
    const beforeStat = fs.statSync(existingLockPath);

    const cliExisting = await sb.spawnRootCli(['pack', 'build', pkgExisting, '--dry-run', '--json']);
    assert.equal(cliExisting.code, 0, cliExisting.stderr);
    const afterStat = fs.statSync(existingLockPath);
    assert.equal(fs.readFileSync(existingLockPath, 'utf8'), sentinel);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

    // 3. RPC pack.build with dry_run: true -> zero disk writes
    await sb.startInProcess();
    const rpc = await connectTestRpc(sb.sessionPath, 'opl_app');
    try {
      const rpcAbsent = (await rpc.call('pack.build', { dir: pkgAbsent, dry_run: true })) as {
        lock?: { digest?: string; paths?: string[] };
      };
      assert.match(String(rpcAbsent.lock?.digest), /^sha256:[0-9a-f]{64}$/);
      assert.equal(fs.existsSync(absentLockPath), false);

      await rpc.call('pack.build', { dir: pkgExisting, dry_run: true });
      const afterRpcStat = fs.statSync(existingLockPath);
      assert.equal(fs.readFileSync(existingLockPath, 'utf8'), sentinel);
      assert.equal(afterRpcStat.mtimeMs, beforeStat.mtimeMs);
    } finally {
      await rpc.close();
    }
  });

  it('opl pack build --out writes opl-release.lock.json and deterministic .oplpack archive and rejects --dry-run', async () => {
    const sb = trackSandbox();
    const pkgDir = path.join(sb.workspaceDir, 'pkg-out');
    writeMinimalV2Package(pkgDir, { id: 'pkg-out', intent: 'agent', version: '1.2.3' });
    const outDir = path.join(sb.root, 'dist', 'v2-package');

    const bad = await sb.spawnRootCli(['pack', 'build', pkgDir, '--out', outDir, '--dry-run', '--json']);
    assert.notEqual(bad.code, 0);

    const res = await sb.spawnRootCli(['pack', 'build', pkgDir, '--out', outDir, '--json']);
    assert.equal(res.code, 0, res.stderr);
    const body = res.json as { archive_path?: string; archive_sha256?: string; out_lock_path?: string; digest?: string };
    const expectedArchive = path.join(outDir, 'pkg-out-1.2.3.oplpack');
    const expectedLock = path.join(outDir, 'opl-release.lock.json');
    assert.equal(body.archive_path, expectedArchive);
    assert.equal(body.out_lock_path, expectedLock);
    assert.match(String(body.archive_sha256), /^sha256:[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(expectedArchive), true);
    assert.equal(fs.existsSync(expectedLock), true);

    const unpacked = path.join(sb.root, 'unpacked-out');
    extractPackageSourceArchive(expectedArchive, unpacked);
    const verified = verifyReleaseLock(unpacked);
    assert.equal(verified.digest, body.digest);
  });
});
