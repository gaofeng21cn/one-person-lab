import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createDaemonRpcRouter } from '../src/rpc/router.ts';
import type { AppStateSnapshot } from '../src/state/app-state-cache.ts';
import { DaemonRuntime } from '../src/state/runtime.ts';
import { E2E_AGY_STUB, E2E_CODEX_STUB } from './helpers/sandbox.ts';

// Valid 1x1 transparent PNG (67 bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';

test('Zero-touch Open Base: unseen standard agents + companion extension dynamically compose skills, icons, prompts, carrier sync, and dual-SDK contributions', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-open-base-'));
  const homeDir = path.join(root, 'home');
  const oplHome = path.join(homeDir, '.opl');
  const stateDir = path.join(root, 'state');
  const marketplaceDir = path.join(oplHome, 'carriers', 'codex-marketplace');
  const configDir = path.join(root, 'config');
  const codexHome = path.join(root, 'codex');
  const stubLogDir = path.join(root, 'logs');
  for (const d of [homeDir, oplHome, stateDir, marketplaceDir, configDir, codexHome, stubLogDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const savedEnv = new Map<string, string | undefined>();
  const envOverrides: Record<string, string> = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    OPL_HOME: oplHome,
    OPL_STATE_DIR: stateDir,
    OPL_CODEX_MARKETPLACE_DIR: marketplaceDir,
    OPL_CONFIG_DIR: configDir,
    CODEX_HOME: codexHome,
    OPL_STUB_LOG_DIR: stubLogDir,
    OPL_CODEX_BIN: E2E_CODEX_STUB,
    OPL_AGY_BIN: E2E_AGY_STUB,
    PYTHONDONTWRITEBYTECODE: '1',
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    savedEnv.set(k, process.env[k]);
    process.env[k] = v;
  }

  const runtime = DaemonRuntime.start({ stateDir });
  await runtime.initializeAsync();
  const router = createDaemonRpcRouter(runtime);
  t.after(async () => {
    await runtime.shutdown().catch(() => {});
    for (const [k, v] of savedEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const trustedCtx = {
    sessionId: 'sess-open-base',
    clientContext: {
      client_kind: 'opl_app',
      trusted_host: true,
      api_version: '2.0',
      connected_at: new Date().toISOString(),
    },
  } as const;
  const callRpc = (method: string, params: Record<string, unknown> = {}) => {
    const fn = router.get(method);
    assert.ok(fn, `Missing RPC handler for ${method}`);
    return fn(params, trustedCtx as any);
  };

  // 1. Author a completely unseen companion skill extension package (`synth-legal-citations`)
  const extId = 'synth-legal-citations';
  const extRoot = path.join(root, extId);
  fs.mkdirSync(path.join(extRoot, 'skills', 'statute-lookup'), { recursive: true });
  fs.writeFileSync(
    path.join(extRoot, 'skills', 'statute-lookup', 'SKILL.md'),
    '---\nname: statute-lookup\ndescription: Cross-reference statutory clauses and citations.\n---\n# Statute Lookup\n',
  );
  fs.writeFileSync(
    path.join(extRoot, 'opl-package.json'),
    JSON.stringify({
      schema_version: 'opl.package.v2',
      identity: {
        id: extId,
        version: '1.0.0',
        intent: 'extension',
        name: { 'zh-CN': '法规引证扩展包', 'en-US': 'Legal Citations Extension' },
        summary: { 'zh-CN': '提供通用法规条文检索与引证核验技能。', 'en-US': 'Reusable statutory citation lookup skill.' },
        publisher: 'ThirdPartyOpenLab',
      },
      provides: {
        skills: [{ id: 'statute-lookup', path: './skills/statute-lookup', exposure: 'default' }],
      },
    }),
  );

  // 2. Author an unseen Node standard v2 agent (`synth-legal-auditor`) importing `@opl/guest-sdk`
  const agentId = 'synth-legal-auditor';
  const agentRoot = path.join(root, agentId);
  fs.mkdirSync(path.join(agentRoot, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'skills', 'legal-audit'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'agent', 'stages'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'agent', 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'agent', 'policies'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'runtime'), { recursive: true });

  fs.writeFileSync(path.join(agentRoot, 'assets', 'icon.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));
  fs.writeFileSync(
    path.join(agentRoot, 'skills', 'legal-audit', 'SKILL.md'),
    '---\nname: legal-audit\ndescription: Audit contracts and compliance clauses.\n---\n# Legal Audit\n',
  );
  fs.writeFileSync(path.join(agentRoot, 'agent', 'prompts', 'clause-review.md'), 'Review contract clauses objectively.\n');
  fs.writeFileSync(path.join(agentRoot, 'agent', 'policies', 'audit-policy.md'), 'Never fabricate statutory citations.\n');
  fs.writeFileSync(
    path.join(agentRoot, 'agent', 'stages', 'manifest.json'),
    JSON.stringify({
      surface_kind: 'opl_stage_manifest',
      version: 1,
      target_domain_id: agentId,
      stages: [
        {
          stage_id: 'clause_audit',
          role: 'producer',
          prompt_ref: 'agent/prompts/clause-review.md',
          policy_ref: 'agent/policies/audit-policy.md',
          skill_refs: ['skills/legal-audit/SKILL.md'],
          dependency_skill_ids: ['statute-lookup'],
        },
      ],
    }),
  );

  fs.writeFileSync(
    path.join(agentRoot, 'runtime', 'contribution.mjs'),
    [
      "import { pathToFileURL } from 'node:url';",
      'const sdk = await import(pathToFileURL(process.env.OPL_NODE_SDK_ENTRY).href);',
      'const req = sdk.readStdinJson();',
      'const ws = sdk.resolveWorkspaceRoot();',
      "if (req.operation === 'execute') {",
      "  const out = sdk.resolveContainedPath(ws, 'audit-note.json');",
      '  sdk.atomicWriteJson(out, { clause: req.input.clause, verified: true });',
      '  sdk.writeJsonStdout(sdk.actionResponseEnvelope({ ref: req.ref, ok: true, result: { saved: out } }));',
      '} else {',
      "  const out = sdk.resolveContainedPath(ws, 'audit-note.json');",
      '  const data = sdk.readContainedJson(out, { clause: "none", verified: false });',
      '  sdk.writeJsonStdout(sdk.readyEnvelope({ packageId: "synth-legal-auditor", data }));',
      '}',
    ].join('\n'),
  );

  const label = { 'zh-CN': '法务合规审计师', 'en-US': 'Legal Compliance Auditor' };
  const summary = {
    'zh-CN': '对工作区合同条款进行合规审查、引证核验与修订对照。',
    'en-US': 'Audit workspace contracts, verify statutory citations, and generate redline tables.',
  };
  const starterPrompt = '审查本工作区合同条款风险并输出修订对照表';

  fs.writeFileSync(
    path.join(agentRoot, 'opl-package.json'),
    JSON.stringify({
      schema_version: 'opl.package.v2',
      identity: {
        id: agentId,
        version: '1.0.0',
        intent: 'agent',
        icon: './assets/icon.png',
        name: label,
        summary,
        routing_summary: summary,
        default_prompts: [starterPrompt],
        publisher: 'ThirdPartyOpenLab',
        home_shortcuts: [
          {
            id: 'open-legal-audit',
            label,
            default_visible: true,
            target: { kind: 'agent', ref: 'legal-audit' },
          },
        ],
      },
      dependencies: {
        packages: [{ id: extId, version: '^1.0.0' }],
      },
      provides: {
        agent: { stages_ref: './agent/stages/manifest.json' },
        skills: [{ id: 'legal-audit', path: './skills/legal-audit', exposure: 'default' }],
        contribution_handler: { kind: 'cli', argv: ['node', './runtime/contribution.mjs'] },
      },
      ui: {
        declarative: {
          views: [
            {
              id: 'legal.audit.panel',
              view_type: 'list_detail',
              slot: 'workbench.panel',
              title: label,
              data_ref: 'legal.audit.read',
              actions: [{ id: 'legal.audit.save', label, action_ref: 'legal.audit.write' }],
            },
          ],
        },
      },
    }),
  );

  // 3. Author a second unseen Python standard v2 agent (`synth-patent-drafter`) via an
  // extensionless PATH-safe launcher (`./bin/patent-helper`) importing `opl_client`
  const pyAgentId = 'synth-patent-drafter';
  const pyAgentRoot = path.join(root, pyAgentId);
  fs.mkdirSync(path.join(pyAgentRoot, 'skills', 'patent-claim'), { recursive: true });
  fs.mkdirSync(path.join(pyAgentRoot, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(pyAgentRoot, 'skills', 'patent-claim', 'SKILL.md'),
    '---\nname: patent-claim\ndescription: Draft patent claims.\n---\n# Patent Claim\n',
  );
  const pyHelperPath = path.join(pyAgentRoot, 'bin', 'patent-helper');
  fs.writeFileSync(
    pyHelperPath,
    [
      '#!/usr/bin/env python3',
      'import opl_client',
      'from opl_client import helpers',
      'req = helpers.read_stdin_json()',
      'ws = helpers.resolve_workspace_root()',
      'target = helpers.resolve_contained_path(ws, "claim.json")',
      'if req.get("operation") == "execute":',
      '    inp = req.get("input") or req.get("payload") or {}',
      '    helpers.atomic_write_json(target, {"claim": inp.get("claim"), "sdk_ok": True})',
      '    helpers.write_json_stdout(helpers.action_response_envelope(ref=req["ref"], ok=True, result={"written": str(target)}))',
      'else:',
      '    data = helpers.read_contained_json(target, default={"claim": None})',
      '    helpers.write_json_stdout(helpers.ready_envelope(package_id="synth-patent-drafter", data=data))',
    ].join('\n'),
  );
  fs.chmodSync(pyHelperPath, 0o755);
  const pyLabel = { 'zh-CN': '专利权利要求起草师', 'en-US': 'Patent Claim Drafter' };
  fs.writeFileSync(
    path.join(pyAgentRoot, 'opl-package.json'),
    JSON.stringify({
      schema_version: 'opl.package.v2',
      identity: {
        id: pyAgentId,
        version: '1.0.0',
        intent: 'agent',
        name: pyLabel,
        summary: pyLabel,
        publisher: 'ThirdPartyOpenLab',
      },
      provides: {
        skills: [{ id: 'patent-claim', path: './skills/patent-claim', exposure: 'default' }],
        contribution_handler: { kind: 'cli', argv: ['./bin/patent-helper'] },
      },
      ui: {
        declarative: {
          views: [
            {
              id: 'patent.claim.panel',
              view_type: 'list_detail',
              slot: 'workbench.panel',
              title: pyLabel,
              data_ref: 'patent.claim.read',
              actions: [{ id: 'patent.claim.save', label: pyLabel, action_ref: 'patent.claim.write' }],
            },
          ],
        },
      },
    }),
  );

  // Link all three packages (with automatic Codex carrier sync)
  await callRpc('pack.link', { dir: extRoot });
  await callRpc('pack.link', { dir: agentRoot });
  await callRpc('pack.link', { dir: pyAgentRoot });

  // 4. Verify projection in app.state.get
  const state = (await callRpc('app.state.get', { profile: 'fast' })) as AppStateSnapshot;
  const entries = state.app_state.agent_packages.directory.entries;
  const extEntry = entries.find((e) => e.package_id === extId);
  const agentEntry = entries.find((e) => e.package_id === agentId) as Record<string, any> | undefined;

  assert.ok(extEntry, 'companion extension must appear in directory');
  assert.equal(extEntry.catalog_scope, 'dependency');

  assert.ok(agentEntry, 'unseen standard agent must appear in directory');
  assert.equal(agentEntry.catalog_scope, 'software');
  assert.equal(agentEntry.package_role, 'standard_agent');
  assert.equal(agentEntry.management_scope, 'opl_packages');
  assert.equal(agentEntry.codex_visible, true);
  assert.deepEqual(agentEntry.readiness, { status: 'installed', launch_allowed: true, operational_ready: true });
  assert.equal(agentEntry.icon_data_url, `data:image/png;base64,${TINY_PNG_BASE64}`);
  assert.deepEqual(agentEntry.default_prompts, [starterPrompt]);
  assert.equal(agentEntry.home_shortcuts[0]?.route?.codex_visible_entry, 'synth-legal-auditor:legal-audit');

  // 5. Verify Runway stage handoff dynamically composes companion skill (`statute-lookup`) + singular `policy_ref`
  const wsDir = path.join(root, 'contract-ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const wsInit = (await callRpc('workspace.init', { root_path: wsDir, domain_id: agentId })) as {
    workspace: { workspace_id: string };
  };
  const taskBundle = runtime.runwayRuntime.createTask({
    workspace_id: wsInit.workspace.workspace_id,
    title: 'Contract Compliance Audit',
    agent_id: agentId,
    goal_prompt: starterPrompt,
    stages: [{ stage_id: 'clause_audit', executor_id: 'codex' }],
  });
  const packet = await runtime.runwayRuntime.buildStageHandoffPacket(
    taskBundle.task,
    taskBundle.stage_runs[0]!,
  );
  assert.ok(
    packet.skill_dirs.some((d) => d.endsWith(path.join(extId, 'skills', 'statute-lookup'))),
    `Expected companion skill dir in [${packet.skill_dirs.join(', ')}]`,
  );
  assert.ok(
    packet.skill_dirs.some((d) => d.endsWith(path.join(agentId, 'skills', 'legal-audit'))),
    `Expected primary skill dir in [${packet.skill_dirs.join(', ')}]`,
  );
  assert.equal(packet.stage_context?.policies.length, 1);
  assert.match(packet.stage_context?.policies[0]?.content ?? '', /Never fabricate statutory citations/);

  // 6. Verify Node Guest SDK (`@opl/guest-sdk`) write + readback round-trip
  const writeExec = (await callRpc('app.action.execute', {
    action_id: 'package_contribution_execute',
    payload: {
      package_id: agentId,
      ref: 'legal.audit.write',
      input: { workspace_path: wsDir, clause: 'Article-7.2-Liability-Cap' },
    },
  })) as { status: string };
  assert.equal(writeExec.status, 'executed');

  const readRes = (await callRpc('app.contribution.read', {
    package_id: agentId,
    ref: 'legal.audit.read',
    input: { workspace_path: wsDir },
  })) as any;
  assert.deepEqual(readRes.result?.data ?? readRes.data, {
    clause: 'Article-7.2-Liability-Cap',
    verified: true,
  });

  // 7. Verify Python Guest SDK (`opl_client`) write + readback round-trip
  const pyWrite = (await callRpc('app.action.execute', {
    action_id: 'package_contribution_execute',
    payload: {
      package_id: pyAgentId,
      ref: 'patent.claim.write',
      input: { workspace_path: wsDir, claim: 'Claim-1-Modular-Bus' },
    },
  })) as { status: string };
  assert.equal(pyWrite.status, 'executed');

  const pyRead = (await callRpc('app.contribution.read', {
    package_id: pyAgentId,
    ref: 'patent.claim.read',
    input: { workspace_path: wsDir },
  })) as any;
  assert.deepEqual(pyRead.result?.data ?? pyRead.data, {
    claim: 'Claim-1-Modular-Bus',
    sdk_ok: true,
  });
});

test('Foundry v2.3 scaffold -> validate -> eval -> opld zero-touch projection E2E', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-foundry-open-e2e-'));
  const homeDir = path.join(root, 'home');
  const oplHome = path.join(homeDir, '.opl');
  const stateDir = path.join(root, 'state');
  const marketplaceDir = path.join(oplHome, 'carriers', 'codex-marketplace');
  const configDir = path.join(root, 'config');
  const codexHome = path.join(root, 'codex');
  const stubLogDir = path.join(root, 'logs');
  for (const d of [homeDir, oplHome, stateDir, marketplaceDir, configDir, codexHome, stubLogDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const savedEnv = new Map<string, string | undefined>();
  const envOverrides: Record<string, string> = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    OPL_HOME: oplHome,
    OPL_STATE_DIR: stateDir,
    OPL_CODEX_MARKETPLACE_DIR: marketplaceDir,
    OPL_CONFIG_DIR: configDir,
    CODEX_HOME: codexHome,
    OPL_STUB_LOG_DIR: stubLogDir,
    OPL_CODEX_BIN: E2E_CODEX_STUB,
    OPL_AGY_BIN: E2E_AGY_STUB,
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    savedEnv.set(k, process.env[k]);
    process.env[k] = v;
  }

  const foundryCliUrl = pathToFileURL(path.resolve(import.meta.dirname, '..', '..', '..', 'extensions', 'foundry', 'src', 'cli.mjs')).href;
  const foundryCliMod = await import(foundryCliUrl);
  const foundry = foundryCliMod.registerFoundryCli({ caller_cwd: root });
  const scaffoldDir = path.join(root, 'synth-foundry-auditor');
  const foundryStateDir = path.join(root, 'foundry-state');

  const initRes = foundry.handlers.init([scaffoldDir], { id: 'synth-foundry-auditor', 'pkg-version': '0.1.0' });
  assert.equal(initRes.ok, true);

  const valRes = foundry.handlers.validate([scaffoldDir], {});
  assert.equal(valRes.ok, true, JSON.stringify(valRes.errors));
  assert.deepEqual(valRes.warnings, []);

  const evalRes = foundry.handlers.eval([scaffoldDir], { 'state-dir': foundryStateDir });
  assert.equal(evalRes.ok, true);
  assert.equal(evalRes.qualified, true);

  const runtime = DaemonRuntime.start({ stateDir });
  await runtime.initializeAsync();
  const router = createDaemonRpcRouter(runtime);
  t.after(async () => {
    await runtime.shutdown().catch(() => {});
    for (const [k, v] of savedEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const trustedCtx = {
    sessionId: 'sess-foundry-open-e2e',
    clientContext: {
      client_kind: 'opl_app',
      trusted_host: true,
      api_version: '2.0',
      connected_at: new Date().toISOString(),
    },
  } as const;
  const callRpc = (method: string, params: Record<string, unknown> = {}) => {
    const fn = router.get(method);
    assert.ok(fn);
    return fn(params, trustedCtx as any);
  };

  await callRpc('pack.link', { dir: scaffoldDir });
  const state = (await callRpc('app.state.get', { profile: 'fast' })) as AppStateSnapshot;
  const entry = state.app_state.agent_packages.directory.entries.find(
    (e) => e.package_id === 'synth-foundry-auditor',
  ) as Record<string, any> | undefined;

  assert.ok(entry, 'Foundry-scaffolded agent must appear in opld directory projection');
  assert.equal(entry.package_role, 'standard_agent');
  assert.equal(entry.codex_visible, true);
  assert.deepEqual(entry.readiness, { status: 'installed', launch_allowed: true, operational_ready: true });
  assert.match(String(entry.icon_data_url || ''), /^data:image\/png;base64,/);
  assert.ok(Array.isArray(entry.default_prompts) && entry.default_prompts.length > 0);
  assert.equal(entry.home_shortcuts?.[0]?.route?.codex_visible_entry, 'synth-foundry-auditor:synth-foundry-auditor');
});
