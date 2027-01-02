import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';

const SCHEMA_PATH = resolve(
  import.meta.dirname,
  '../../../contracts/opl-framework/scientific-agent-computer.v1.schema.json',
);

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateRoot = ajv.compile(schema);
const validatePanel = ajv.compile({
  $ref: `${schema.$id}#/$defs/PanelDataV1`,
  $defs: schema.$defs,
});
const validateGeometry = ajv.compile({
  $ref: `${schema.$id}#/$defs/GeometryAuditV1`,
  $defs: schema.$defs,
});

const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;
const HASH_D = `sha256:${'d'.repeat(64)}`;

function baseEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 'opl.scientific_computer.v1',
    domain_id: 'medautoscience',
    stage_phase: 'analysis',
    execution_backend: 'sandbox',
    isolation_mode: 'sandbox',
    network_mode: 'none',
    image_profile: 'opl-sci-biomed',
    package_install_during_render_allowed: false,
    workspace: {
      raw_mounted: true,
      raw_path: '/data/raw',
      raw_mode: 'ro',
      derived_path: `/work/derived/${HASH_D}/`,
      derived_mode: 'rw',
      figures_path: '/work/figures/',
      scratch_path: '/work/scratch/',
    },
    cache_key: {
      raw_inputs_sha256: HASH_A,
      script_sha256: HASH_B,
      profile_sha256: HASH_C,
    },
    analysis_hash: HASH_D,
    authority_boundary: {
      can_sign_domain_conclusion: false,
      can_authorize_publication_readiness: false,
      can_write_study_truth: false,
      can_create_typed_blocker: false,
    },
    ...overrides,
  };
}

test('accepts valid analysis envelope, panel_data.v1, geometry_audit.v1, and receipt extension', () => {
  const validPanel = {
    schema_version: 'panel_data.v1',
    analysis_hash: HASH_D,
    cache_key: {
      raw_inputs_sha256: HASH_A,
      script_sha256: HASH_B,
      profile_sha256: HASH_C,
    },
    domain_id: 'medautoscience',
    figure_id: 'fig1_km',
    panel_id: 'panel_a',
    template_id: 'kaplan_meier_grouped',
    created_at: '2027-01-02T00:00:00Z',
    phi_redaction: {
      status: 'synthetic',
      scanner_version: 'mas-phi-gate.v1',
      checked_fields: ['group', 'time_month', 'surv_prob'],
      row_level_exposed: false,
      min_cell_count: 5,
      suppressed_cell_count: 0,
      blocked_reasons: [],
    },
    provenance: {
      script_ref: 'analysis/km.R',
      script_sha256: HASH_B,
      raw_inputs_sha256: HASH_A,
      profile_sha256: HASH_C,
      execution_backend: 'sandbox',
      environment_manifest_ref: 'artifacts/env/env-1234.manifest.json',
    },
    units: { time_month: 'months' },
    series: [{ group: 'A', points: [] }],
    tables: {},
    summary_stats: { median_months: 18.2 },
    annotations: [],
  };

  const validAudit = {
    schema_version: 'geometry_audit.v1',
    status: 'pass',
    authority: false,
    publication_ready: false,
    can_create_typed_blocker: false,
    target_refs: {
      svg_ref: 'figures/fig1_km.svg',
      pdf_ref: null,
      png_ref: null,
      layout_sidecar_ref: null,
    },
    device_pt: {
      width_pt: 518.4,
      height_pt: 360.0,
      device_size_source: 'svg_viewbox',
    },
    metrics: { text_box_count: 8, min_font_size_pt: 8.5 },
    finding_counts: { fail: 0, warn: 0 },
    findings: [],
    repair_loop_budget: { max_auto_repair_rounds: 2, round_index: 0 },
  };

  const full = baseEnvelope({
    panel_data: validPanel,
    geometry_audit: validAudit,
    codemode_summary: {
      max_bytes: 65536,
      byte_length: 256,
      max_rows_preview: 20,
      max_categories_per_col: 30,
      truncated: false,
      dropped_fields: [],
      phi_status: 'synthetic',
      blocked_reasons: [],
      summary: { n_rows: 240 },
    },
    execution_receipt_extension: {
      execution_backend: 'sandbox',
      analysis_cache_hit: false,
      panel_data_sha256: HASH_A,
      analysis_hash: HASH_D,
      cache_key: {
        raw_inputs_sha256: HASH_A,
        script_sha256: HASH_B,
        profile_sha256: HASH_C,
      },
      isolation_mode: 'sandbox',
      network_mode: 'none',
      geometry_audit: {
        schema_version: 'geometry_audit.v1',
        status: 'pass',
        report_ref: 'figures/fig1_km.geometry_audit.json',
        finding_counts: { fail: 0, warn: 0 },
        authority: false,
      },
    },
  });

  assert.equal(validateRoot(full), true, JSON.stringify(validateRoot.errors));
  assert.equal(validatePanel(validPanel), true, JSON.stringify(validatePanel.errors));
  assert.equal(validateGeometry(validAudit), true, JSON.stringify(validateGeometry.errors));
});

test('enforces display phase decoupling: forbids /data/raw mount and requires derived :ro and network none', () => {
  const displayOk = baseEnvelope({
    stage_phase: 'display',
    workspace: {
      raw_mounted: false,
      raw_path: '/data/raw',
      raw_mode: 'ro',
      derived_path: `/work/derived/${HASH_D}/`,
      derived_mode: 'ro',
      figures_path: '/work/figures/',
      scratch_path: '/work/scratch/',
    },
  });
  assert.equal(validateRoot(displayOk), true, JSON.stringify(validateRoot.errors));

  const displayWithRaw = baseEnvelope({
    stage_phase: 'display',
    workspace: {
      ...displayOk.workspace,
      raw_mounted: true,
    },
  });
  assert.equal(validateRoot(displayWithRaw), false);

  const displayWithNetwork = baseEnvelope({
    stage_phase: 'display',
    network_mode: 'gateway-only',
    workspace: displayOk.workspace,
  });
  assert.equal(validateRoot(displayWithNetwork), false);
});

test('rejects authority escalation, package installs during render, row-level PHI exposure, and oversized codemode', () => {
  assert.equal(validateRoot(baseEnvelope({ package_install_during_render_allowed: true })), false);
  assert.equal(
    validateRoot(
      baseEnvelope({
        authority_boundary: {
          can_sign_domain_conclusion: true,
          can_authorize_publication_readiness: false,
          can_write_study_truth: false,
          can_create_typed_blocker: false,
        },
      }),
    ),
    false,
  );
  assert.equal(
    validateRoot(
      baseEnvelope({
        workspace: {
          raw_mounted: true,
          raw_path: '/data/raw',
          raw_mode: 'rw',
          derived_path: `/work/derived/${HASH_D}/`,
          derived_mode: 'rw',
          figures_path: '/work/figures/',
          scratch_path: '/work/scratch/',
        },
      }),
    ),
    false,
  );
  assert.equal(
    validateRoot(
      baseEnvelope({
        codemode_summary: {
          max_bytes: 65536,
          byte_length: 70000,
          max_rows_preview: 20,
          max_categories_per_col: 30,
          truncated: true,
          dropped_fields: [],
          phi_status: 'synthetic',
          blocked_reasons: [],
          summary: {},
        },
      }),
    ),
    false,
  );
});
