import {
  runMigrations,
  type MigrationResult,
  type SqliteDb,
  type SqliteMigration,
} from '@opl/core';

export const MIGRATION_0004_RUNWAY: SqliteMigration = {
  version: 4001,
  name: '0004_runway',
  sql: `
ALTER TABLE schedules ADD COLUMN buffered_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedules ADD COLUMN last_status TEXT;
CREATE INDEX IF NOT EXISTS idx_schedules_due
  ON schedules(enabled, next_run_at);
`,
};

export function ensureRunwaySchema(db: SqliteDb): MigrationResult {
  return runMigrations(db, [MIGRATION_0004_RUNWAY, {
    version: 4002,
    name: 'runway_capability_calls',
    sql: `
      ALTER TABLE attempts ADD COLUMN reviewed_attempt_id TEXT REFERENCES attempts(attempt_id);
      CREATE TABLE runway_capability_calls (
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
        call_id_source TEXT NOT NULL,
        call_id TEXT NOT NULL,
        server TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        output_digest TEXT NOT NULL,
        binding_digest TEXT,
        status TEXT NOT NULL DEFAULT 'observed' CHECK (status IN ('observed', 'conflict')),
        PRIMARY KEY (attempt_id, call_id_source, call_id)
      );
    `,
  }, {
    version: 4003,
    name: 'runway_task_artifact_domain',
    sql: `
      ALTER TABLE tasks ADD COLUMN artifact_domain_json TEXT;
    `,
  }, {
    version: 4004,
    name: 'runway_reviewed_attempt_index',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_attempts_reviewed_attempt
        ON attempts(reviewed_attempt_id);
    `,
  }, {
    version: 4005,
    name: 'perf_composite_and_fk_indexes',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_attempts_stage_attempt_no
        ON attempts(stage_run_id, attempt_no);
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace_created
        ON tasks(workspace_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_status_created
        ON tasks(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_ledger_stage_run
        ON ledger_entries(stage_run_id);
      CREATE INDEX IF NOT EXISTS idx_ledger_task_kind_created
        ON ledger_entries(task_id, entry_kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_schedules_workspace
        ON schedules(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_connection_grants_connection
        ON connection_grants(connection_id);
      CREATE INDEX IF NOT EXISTS idx_package_operations_pkg_status
        ON package_operations(package_id, status);
    `,
  }]);
}
