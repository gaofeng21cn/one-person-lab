import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { openSqliteStore, txImmediate } from '@opl/core';
import { createWorkspaceService, WorkspaceError } from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('external profile knowledge registry bridge & workspace prune/remove lifecycle', () => {
  it('bridges profile knowledge-sources.json and workspace bindings into opl.db in-situ with zero body copy', () => {
    const root = makeTempDir('opl-ws-bridge-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const db = openSqliteStore(path.join(stateDir, 'opl.db'));

    const profileDir = path.join(root, 'OPL', 'profiles', 'researcher');
    const obsidianVault = path.join(root, 'Vaults', 'Academic');
    const financeDir = path.join(root, 'Projects', 'capital-compass');
    fs.mkdirSync(path.join(obsidianVault, '.obsidian'), { recursive: true });
    fs.mkdirSync(path.join(profileDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(profileDir, 'shared', 'memory'), { recursive: true });
    fs.mkdirSync(financeDir, { recursive: true });

    const secretNoteBody = '# Confidential Research Note\nTOP_SECRET_SENTINEL_99481\n';
    fs.writeFileSync(path.join(obsidianVault, 'note.md'), secretNoteBody, 'utf8');
    fs.writeFileSync(path.join(financeDir, 'ledger.md'), '# Portfolio Policy\n', 'utf8');

    const registryPath = path.join(profileDir, 'data', 'knowledge-sources.json');
    fs.writeFileSync(
      registryPath,
      JSON.stringify({
        surface_kind: 'opl_knowledge_source_registry',
        version: 'knowledge-source-registry.v2',
        sources: [
          {
            source_id: 'researcher.obsidian.academic',
            root: obsidianVault,
            status: 'active',
            writable: true,
            grants: [{ workspace_root: profileDir, domains: ['persona'] }],
          },
          {
            source_id: 'researcher.finance.notes',
            root: financeDir,
            status: 'active',
            writable: true,
            grants: [{ workspace_root: financeDir, domains: ['occ'] }],
          },
        ],
        items: [
          {
            knowledge_id: 'researcher.academic.note',
            status: 'active',
            scope: { kind: 'topic', id: 'academic' },
            body_ref: {
              source_id: 'researcher.obsidian.academic',
              ref: 'note.md',
              sha256: 'sha256:' + 'a'.repeat(64),
            },
          },
          {
            knowledge_id: 'researcher.finance.policy',
            status: 'active',
            scope: { kind: 'project', id: 'capital' },
            body_ref: {
              source_id: 'researcher.finance.notes',
              ref: 'ledger.md',
              sha256: 'sha256:' + 'b'.repeat(64),
            },
          },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(profileDir, 'shared', 'memory', 'knowledge-bindings.json'),
      JSON.stringify({
        surface_kind: 'opl_knowledge_source_bindings',
        version: 'knowledge-source-bindings.v2',
        registries: [{ registry_ref: registryPath }],
      }),
      'utf8',
    );

    const prevProfileEnv = process.env.OPL_PROFILE_WORKSPACE;
    process.env.OPL_PROFILE_WORKSPACE = profileDir;
    try {
      const svc = createWorkspaceService({ db, stateDir });
      const financeWs = svc.initWorkspace({ root_path: financeDir, name: 'Capital Compass', domain_id: 'occ' });
      const sources = svc.listSources();
      assert.equal(sources.length, 2);

      const obs = sources.find((s) => s.source_id === 'researcher.obsidian.academic');
      assert.ok(obs);
      assert.equal(obs.adapter_kind, 'obsidian_vault');
      assert.equal(obs.scope, 'long_term_topic');
      assert.equal(obs.status, 'active');

      const fin = sources.find((s) => s.source_id === 'researcher.finance.notes');
      assert.ok(fin);
      assert.equal(fin.scope, 'project_local');

      const financeBound = svc.listSources(financeWs.workspace_id);
      assert.deepEqual(financeBound.map((s) => s.source_id), ['researcher.finance.notes']);

      // Verify zero private Markdown body bytes were copied into SQLite
      db.exec('PRAGMA wal_checkpoint(FULL);');
      const rawDbText = fs.readFileSync(path.join(stateDir, 'opl.db')).toString('utf8');
      assert.equal(rawDbText.includes('TOP_SECRET_SENTINEL_99481'), false);
    } finally {
      if (prevProfileEnv === undefined) delete process.env.OPL_PROFILE_WORKSPACE;
      else process.env.OPL_PROFILE_WORKSPACE = prevProfileEnv;
      db.close();
    }
  });

  it('prunes missing-path workspaces safely and blocks removing active-task workspaces without force', () => {
    const root = makeTempDir('opl-ws-prune-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const db = openSqliteStore(path.join(stateDir, 'opl.db'));
    // Minimal tasks/schedules tables to exercise active-task protection without importing @opl/runway
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS schedules (
        schedule_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1
      );
    `);

    try {
      const svc = createWorkspaceService({ db, stateDir });
      const aliveDir = path.join(root, 'alive-ws');
      const deletedDir = path.join(root, 'deleted-ws');
      const busyDeletedDir = path.join(root, 'busy-deleted-ws');
      for (const dir of [aliveDir, deletedDir, busyDeletedDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const aliveWs = svc.initWorkspace({ root_path: aliveDir, name: 'Alive' });
      const deletedWs = svc.initWorkspace({ root_path: deletedDir, name: 'Deleted' });
      const busyWs = svc.initWorkspace({ root_path: busyDeletedDir, name: 'BusyDeleted' });

      txImmediate(db, () => {
        db.prepare("INSERT INTO tasks (task_id, workspace_id, status) VALUES ('t_1', ?, 'active')").run(
          busyWs.workspace_id,
        );
      });

      fs.rmSync(deletedDir, { recursive: true, force: true });
      fs.rmSync(busyDeletedDir, { recursive: true, force: true });

      const preview = svc.pruneWorkspaces({ dry_run: true });
      assert.equal(preview.dry_run, true);
      assert.deepEqual(preview.pruned.map((p) => p.workspace_id), [deletedWs.workspace_id]);
      assert.equal(svc.listWorkspaces().length, 3);

      const executed = svc.pruneWorkspaces({ dry_run: false });
      assert.equal(executed.dry_run, false);
      assert.deepEqual(executed.pruned.map((p) => p.workspace_id), [deletedWs.workspace_id]);
      assert.deepEqual(
        svc.listWorkspaces().map((w) => w.workspace_id).sort(),
        [aliveWs.workspace_id, busyWs.workspace_id].sort(),
      );

      assert.throws(
        () => svc.removeWorkspace({ workspace_id: busyWs.workspace_id }),
        (err: unknown) =>
          err instanceof WorkspaceError
          && err.code === 'INVALID_INPUT'
          && /referenced by existing Runway tasks/.test(err.message),
      );
      const forced = svc.removeWorkspace({ workspace_id: busyWs.workspace_id, force: true });
      assert.equal(forced.removed, true);
      assert.deepEqual(svc.listWorkspaces().map((w) => w.workspace_id), [aliveWs.workspace_id]);
    } finally {
      db.close();
    }
  });
});
