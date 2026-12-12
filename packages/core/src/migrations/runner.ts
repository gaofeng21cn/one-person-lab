import type { DatabaseSync } from 'node:sqlite';

import { KernelError, toErrorMessage } from '../errors.ts';
import { nowIso } from '../ids.ts';
import { txImmediate } from '../sqlite.ts';
import { MIGRATION_0001_INITIAL_V2, type SqliteMigration } from './0001_initial_v2.ts';

const PACKAGE_UPDATE_SOURCE: SqliteMigration = {
  version: 1001,
  name: '1001_package_update_source',
  sql: 'ALTER TABLE installed_packages ADD COLUMN update_source_json TEXT;',
};

function tableHasColumns(
  db: DatabaseSync,
  table: 'attempts' | 'tasks' | 'package_operations',
  requiredCols: readonly string[],
): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const present = new Set(rows.map((r) => r.name));
  return requiredCols.every((col) => present.has(col));
}

const HOT_POLLING_AND_FK_INDEXES: SqliteMigration = {
  version: 1005,
  name: '1005_hot_polling_and_fk_indexes',
  sql: `
CREATE INDEX IF NOT EXISTS idx_attempts_stage_run
  ON attempts(stage_run_id, attempt_no);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status_created
  ON tasks(workspace_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_created
  ON tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_package_ops_status_updated
  ON package_operations(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_package_ops_package_created
  ON package_operations(package_id, created_at DESC);
`,
  apply(db: DatabaseSync) {
    if (tableHasColumns(db, 'attempts', ['stage_run_id', 'attempt_no'])) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_attempts_stage_run ON attempts(stage_run_id, attempt_no);');
    }
    if (tableHasColumns(db, 'tasks', ['workspace_id', 'status', 'created_at'])) {
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status_created ON tasks(workspace_id, status, created_at DESC);',
      );
    } else if (tableHasColumns(db, 'tasks', ['workspace_id', 'status'])) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status ON tasks(workspace_id, status);');
    }
    if (tableHasColumns(db, 'tasks', ['created_at'])) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);');
    }
    if (tableHasColumns(db, 'package_operations', ['status', 'updated_at'])) {
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_package_ops_status_updated ON package_operations(status, updated_at DESC);',
      );
    }
    if (tableHasColumns(db, 'package_operations', ['package_id', 'created_at'])) {
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_package_ops_package_created ON package_operations(package_id, created_at DESC);',
      );
    }
  },
};

export interface MigrationResult {
  readonly applied: readonly number[];
  readonly skipped: readonly number[];
  readonly current_version: number;
}

export function runMigrations(
  db: DatabaseSync,
  extraMigrations: readonly SqliteMigration[] = [],
): MigrationResult {
  const all = [
    MIGRATION_0001_INITIAL_V2,
    PACKAGE_UPDATE_SOURCE,
    HOT_POLLING_AND_FK_INDEXES,
    ...extraMigrations,
  ].sort((a, b) => a.version - b.version);
  const seenVersions = new Set<number>();
  for (const migration of all) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new KernelError('DB_MIGRATION_FAILED', 'Migration version must be a positive integer.', {
        version: migration.version,
        name: migration.name,
      });
    }
    if (seenVersions.has(migration.version)) {
      throw new KernelError('DB_MIGRATION_FAILED', `Duplicate migration version ${migration.version}.`, {
        version: migration.version,
        name: migration.name,
      });
    }
    seenVersions.add(migration.version);
  }

  return txImmediate(db, () => {
    db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
    );
    const appliedRows = db
      .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
      .all() as Array<{ version: number }>;
    const alreadyApplied = new Set(appliedRows.map((row) => row.version));

    const applied: number[] = [];
    const skipped: number[] = [];
    const insertStmt = db.prepare(
      'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
    );

    for (const migration of all) {
      if (alreadyApplied.has(migration.version)) {
        skipped.push(migration.version);
        continue;
      }
      try {
        if (migration.apply) {
          migration.apply(db);
        } else {
          db.exec(migration.sql);
        }
        insertStmt.run(migration.version, migration.name, nowIso());
        applied.push(migration.version);
      } catch (error) {
        throw new KernelError(
          'DB_MIGRATION_FAILED',
          `Migration ${migration.version} (${migration.name}) failed: ${toErrorMessage(error)}`,
          { version: migration.version, name: migration.name },
          { cause: error },
        );
      }
    }

    const currentVersion = all.length > 0 ? all[all.length - 1]!.version : 0;
    return {
      applied,
      skipped,
      current_version: currentVersion,
    };
  });
}
