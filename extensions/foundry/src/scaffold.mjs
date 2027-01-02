import fs from 'node:fs';
import path from 'node:path';
import { KEBAB_ID_RE, SEMVER_RE } from './canonical.mjs';

const VALID_INTENTS = new Set(['agent', 'app', 'extension', 'channel']);

const MINIMAL_BRAND_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR42mOw8nz7nxLMMGrAqAGjBgwXAwBMoG8f8+43kgAAAABJRU5ErkJggg==',
  'base64',
);

export function buildMinimalBrandPng(_seedText) {
  return Buffer.from(MINIMAL_BRAND_PNG);
}

function toTitleCase(id) {
  return id
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function initPackage(options = {}) {
  const dir = typeof options.dir === 'string' ? options.dir.trim() : '';
  if (!dir) {
    return {
      ok: false,
      exit_code: 2,
      error: { code: 'INVALID_INPUT', message: 'Target directory is required: opl foundry init <dir> --id <id>' },
    };
  }

  const absDir = path.resolve(dir);
  const id = typeof options.id === 'string' && options.id.trim()
    ? options.id.trim()
    : path.basename(absDir);

  if (!KEBAB_ID_RE.test(id)) {
    return {
      ok: false,
      exit_code: 2,
      error: { code: 'INVALID_ID', message: `Package id '${id}' must be lowercase kebab-case.` },
    };
  }

  const intent = typeof options.intent === 'string' && options.intent.trim()
    ? options.intent.trim()
    : 'agent';
  if (!VALID_INTENTS.has(intent)) {
    return {
      ok: false,
      exit_code: 2,
      error: { code: 'INVALID_INTENT', message: `Unsupported intent '${intent}'. Use agent|app|extension|channel.` },
    };
  }

  const version = typeof options.version === 'string' && options.version.trim()
    ? options.version.trim()
    : '0.1.0';
  if (!SEMVER_RE.test(version)) {
    return {
      ok: false,
      exit_code: 2,
      error: { code: 'INVALID_VERSION', message: `Version '${version}' must be valid SemVer 2.0.0.` },
    };
  }

  const publisher = typeof options.publisher === 'string' && options.publisher.trim()
    ? options.publisher.trim()
    : 'one-person-lab';
  const title = toTitleCase(id);
  const nameEn = typeof options.nameEn === 'string' && options.nameEn.trim() ? options.nameEn.trim() : title;
  const nameZh = typeof options.nameZh === 'string' && options.nameZh.trim() ? options.nameZh.trim() : title;
  const summaryEn = typeof options.summaryEn === 'string' && options.summaryEn.trim()
    ? options.summaryEn.trim()
    : `OPL ${intent} package ${id}.`;
  const summaryZh = typeof options.summaryZh === 'string' && options.summaryZh.trim()
    ? options.summaryZh.trim()
    : `OPL ${intent} 包 ${id}。`;
  const force = Boolean(options.force);

  const manifestPath = path.join(absDir, 'opl-package.json');
  if (fs.existsSync(manifestPath) && !force) {
    return {
      ok: false,
      exit_code: 2,
      error: { code: 'ALREADY_EXISTS', message: `Manifest already exists at ${manifestPath}; pass --force to overwrite.` },
    };
  }

  const brandingDir = path.join(absDir, 'assets', 'branding');
  const skillDir = path.join(absDir, 'skills', id);
  fs.mkdirSync(brandingDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });

  const iconRel = `assets/branding/${id}-icon.png`;
  const filesCreated = [];
  fs.writeFileSync(path.join(absDir, iconRel), buildMinimalBrandPng(id));
  filesCreated.push(iconRel);

  const identity = {
    id,
    version,
    intent,
    name: {
      'zh-CN': nameZh,
      'en-US': nameEn,
    },
    summary: {
      'zh-CN': summaryZh,
      'en-US': summaryEn,
    },
    publisher,
    license: 'Apache-2.0',
    maturity: 'preview',
    icon: iconRel,
    keywords: ['opl', intent, id],
    default_prompts: [`Run ${nameEn} workflow cleanly on the current workspace.`],
    ...(intent === 'agent'
      ? {
          routing_summary: {
            'zh-CN': `按声明式阶段编排执行 ${nameZh} 工作流与确定性校验。`,
            'en-US': `Execute ${nameEn} declarative stages and deterministic checks.`,
          },
          home_shortcuts: [
            {
              id: `run-${id}`,
              label: {
                'zh-CN': nameZh,
                'en-US': nameEn,
              },
              default_visible: true,
              target: {
                kind: 'agent',
                ref: id,
              },
            },
          ],
        }
      : {}),
  };

  const manifest = {
    schema_version: 'opl.package.v2',
    identity,
    dependencies: {
      opl_base: '^2.0.0',
    },
    permissions: {
      workspace: {
        access: intent === 'agent' ? 'read_write' : 'read',
        reason: {
          'zh-CN': '读写任务工作区上下文与交付产物',
          'en-US': 'Read and write task workspace context and deliverables',
        },
      },
      network: 'none',
      execution_mode: intent === 'extension' ? 'local_subprocess' : 'declarative_only',
    },
    provides: {
      ...(intent === 'agent' ? { agent: { stages_ref: './agent/stages/manifest.json' } } : {}),
      skills: [
        {
          id,
          path: `./skills/${id}`,
          exposure: 'default',
        },
      ],
    },
    host_hints: {
      codex: {
        sync_enabled: true,
        plugin_name: id,
        category: intent === 'agent' ? 'Research' : 'Developer Tools',
        capabilities: intent === 'agent' ? ['Read', 'Write'] : ['Read'],
      },
    },
  };

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  filesCreated.push('opl-package.json');

  const readmePath = path.join(absDir, 'README.md');
  fs.writeFileSync(
    readmePath,
    `# ${nameEn} (\`${id}\`)\n\n${summaryEn}\n\n## Package Validation\n\n\`\`\`bash\nopl foundry validate .\nopl pack build .\n\`\`\`\n`,
    'utf8',
  );
  filesCreated.push('README.md');

  const skillPath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(
    skillPath,
    `---\nname: ${id}\ndescription: ${summaryEn}\n---\n\n# ${nameEn}\n\nFollow workspace containment and reuse OPL Guest SDK primitives while executing ${id} tasks.\n`,
    'utf8',
  );
  filesCreated.push(`skills/${id}/SKILL.md`);

  if (intent === 'agent') {
    const stagesDir = path.join(absDir, 'agent', 'stages');
    const evalDir = path.join(absDir, 'eval');
    fs.mkdirSync(stagesDir, { recursive: true });
    fs.mkdirSync(evalDir, { recursive: true });

    const stagesPath = path.join(stagesDir, 'manifest.json');
    const stageManifest = {
      surface_kind: 'opl_standard_agent_declarative_stage_manifest',
      version: 'opl-standard-agent-declarative-stage-manifest.v1',
      target_domain_id: id,
      owner: id,
      execution_tracks: {
        express: ['intake_and_plan', 'deterministic_execution'],
        full: ['intake_and_plan', 'deterministic_execution', 'review_and_handoff'],
      },
      progress_first_policy: {
        declared_requires_are_quality_context_not_launch_gates: true,
        next_stage_refs_are_recommendations_not_constraints: true,
        consumable_artifact_advances_stage: true,
        quality_debt_blocks_stage_transition: false,
        quality_debt_blocks_quality_export_or_ready_claims: true,
      },
      stages: [
        {
          stage_id: 'intake_and_plan',
          role: 'producer',
          title: 'Intake & Plan',
          display_names: { 'en-US': 'Intake & Plan', 'zh-CN': '任务受理与规划' },
          goal: 'Clarify objective, inspect workspace inputs, and bound the execution plan.',
          skill_refs: [`skills/${id}/SKILL.md`],
          dependency_skill_ids: [],
        },
        {
          stage_id: 'deterministic_execution',
          role: 'producer',
          title: 'Deterministic Execution',
          display_names: { 'en-US': 'Deterministic Execution', 'zh-CN': '确定性执行与内联微修' },
          goal: 'Execute domain methods and produce verifiable workspace deliverables.',
          skill_refs: [`skills/${id}/SKILL.md`],
          dependency_skill_ids: [],
        },
        {
          stage_id: 'review_and_handoff',
          role: 'reviewer',
          title: 'Review & Handoff',
          display_names: { 'en-US': 'Review & Handoff', 'zh-CN': '独立复核与交付' },
          goal: 'Verify outputs objectively against acceptance gates.',
          skill_refs: [`skills/${id}/SKILL.md`],
          dependency_skill_ids: [],
        },
      ],
    };
    fs.writeFileSync(stagesPath, `${JSON.stringify(stageManifest, null, 2)}\n`, 'utf8');
    filesCreated.push('agent/stages/manifest.json');

    const suitePath = path.join(evalDir, 'suite.json');
    fs.writeFileSync(
      suitePath,
      `${JSON.stringify(
        {
          version: 'opl-eval-suite.v1',
          public_cases: [
            {
              case_id: 'manifest-conformance',
              kind: 'conformance',
              weight: 1.0,
              description: 'Verify opl.package.v2 manifest, skills, icon, and stages_ref conformance.',
            },
            {
              case_id: 'stage-graph-declared',
              kind: 'stages_check',
              weight: 1.0,
              description: 'Verify declared stages_ref contains carrier-agnostic producer/reviewer stages.',
            },
          ],
          protected_requirements: [
            {
              category: 'safety_boundaries',
              minimum_case_count: 1,
            },
          ],
          gates: [
            { gate_id: 'min-score', metric: 'score', operator: 'gte', threshold: 0.8, required: true },
            { gate_id: 'protected-pass', metric: 'protected_pass_rate', operator: 'gte', threshold: 1.0, required: true },
          ],
          baseline_comparison: {
            required: true,
            regression_tolerance: 0.05,
          },
          cost_limits: { max_tokens: 100000 },
          latency_limits: { max_duration_ms: 60000 },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    filesCreated.push('eval/suite.json');
  }

  return {
    ok: true,
    exit_code: 0,
    dir: absDir,
    package_id: id,
    intent,
    version,
    files_created: filesCreated,
  };
}
