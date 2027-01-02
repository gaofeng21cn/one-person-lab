import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const rootBin = path.join(repoRoot, 'bin', 'opl');
const distBin = path.join(repoRoot, 'packages', 'daemon', 'dist', 'cli', 'bin-opl.js');
const distDaemonBin = path.join(repoRoot, 'packages', 'daemon', 'dist', 'cli', 'bin-opld.js');

function runBuiltCli(command, args, envOverrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-built-cli-state-'));
  try {
    return spawnSync(command, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: tmpDir,
        OPL_STATE_DIR: path.join(tmpDir, 'state'),
        NODE_NO_WARNINGS: '1',
        OPL_USE_DIST: '1',
        ...envOverrides,
      },
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('built v2 daemon CLI entrypoints exist and load via OPL_USE_DIST=1', () => {
  assert.equal(fs.existsSync(rootBin), true);
  assert.equal(fs.existsSync(distBin), true);
  assert.equal(fs.existsSync(distDaemonBin), true);

  const versionDirect = runBuiltCli(process.execPath, [distBin, '--version']);
  assert.equal(versionDirect.status, 0, versionDirect.stderr);
  assert.match(versionDirect.stdout.trim(), /^\d+\.\d+\.\d+$/);

  const versionRoot = runBuiltCli(rootBin, ['--version']);
  assert.equal(versionRoot.status, 0, versionRoot.stderr);
  assert.equal(versionRoot.stdout.trim(), versionDirect.stdout.trim());

  const versionNodeRoot = runBuiltCli(process.execPath, [rootBin, '--version']);
  assert.equal(versionNodeRoot.status, 0, versionNodeRoot.stderr);
  assert.equal(versionNodeRoot.stdout.trim(), versionDirect.stdout.trim());
});

test('bin/opl prefers source by default even when dist/cli/bin-opl.bundle.mjs exists, and uses dist only with OPL_USE_DIST=1 or missing srcBin', () => {
  const distBundleBin = path.join(repoRoot, 'packages', 'daemon', 'dist', 'cli', 'bin-opl.bundle.mjs');
  assert.equal(fs.existsSync(distBundleBin), true, 'Run npm run build before built CLI tests');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-bin-source-first-'));
  try {
    const cleanEnv = { ...process.env, HOME: tmpDir, NODE_NO_WARNINGS: '1' };
    delete cleanEnv.OPL_USE_DIST;
    delete cleanEnv.OPL_USE_SOURCE;

    // Real repo bin/opl succeeds by default when dist bundle exists
    const realDefault = spawnSync(rootBin, ['--version'], { cwd: repoRoot, encoding: 'utf8', env: cleanEnv });
    assert.equal(realDefault.status, 0, realDefault.stderr);
    assert.match(realDefault.stdout.trim(), /^\d+\.\d+\.\d+$/);

    // Isolated fixture checkout mimicking repo layout proves exact routing precedence
    const fakeBin = path.join(tmpDir, 'bin', 'opl');
    const fakeSrc = path.join(tmpDir, 'packages', 'daemon', 'src', 'cli', 'bin-opl.ts');
    const fakeDistBundle = path.join(tmpDir, 'packages', 'daemon', 'dist', 'cli', 'bin-opl.bundle.mjs');
    const fakeDistJs = path.join(tmpDir, 'packages', 'daemon', 'dist', 'cli', 'bin-opl.js');
    fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
    fs.mkdirSync(path.dirname(fakeSrc), { recursive: true });
    fs.mkdirSync(path.dirname(fakeDistBundle), { recursive: true });
    fs.copyFileSync(rootBin, fakeBin);
    fs.chmodSync(fakeBin, 0o755);
    fs.writeFileSync(fakeSrc, "const mode: string = 'source';\nprocess.stdout.write(mode + '\\n');\n");
    fs.writeFileSync(fakeDistBundle, "process.stdout.write('dist-bundle\\n');\n");
    fs.writeFileSync(fakeDistJs, "process.stdout.write('dist-js\\n');\n");

    const defaultRes = spawnSync(fakeBin, [], { cwd: tmpDir, encoding: 'utf8', env: cleanEnv });
    assert.equal(defaultRes.status, 0, defaultRes.stderr);
    assert.equal(defaultRes.stdout.trim(), 'source');

    const distRes = spawnSync(fakeBin, [], {
      cwd: tmpDir,
      encoding: 'utf8',
      env: { ...cleanEnv, OPL_USE_DIST: '1' },
    });
    assert.equal(distRes.status, 0, distRes.stderr);
    assert.equal(distRes.stdout.trim(), 'dist-bundle');

    const explicitSourceRes = spawnSync(fakeBin, [], {
      cwd: tmpDir,
      encoding: 'utf8',
      env: { ...cleanEnv, OPL_USE_DIST: '0' },
    });
    assert.equal(explicitSourceRes.status, 0, explicitSourceRes.stderr);
    assert.equal(explicitSourceRes.stdout.trim(), 'source');

    fs.rmSync(fakeSrc);
    const noSrcRes = spawnSync(fakeBin, [], { cwd: tmpDir, encoding: 'utf8', env: cleanEnv });
    assert.equal(noSrcRes.status, 0, noSrcRes.stderr);
    assert.equal(noSrcRes.stdout.trim(), 'dist-bundle');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installer starts the fresh v2 daemon and leaves it stopped during a carrier-only update', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-install-'));
  const source = path.join(root, 'source');
  const installDir = path.join(root, 'installed');
  const prefix = path.join(root, 'prefix');
  const cli = path.join(prefix, 'bin', 'opl');
  const stateDir = path.join(root, 'state');
  const branch = 'bootstrap-fixture';
  const installer = path.join(repoRoot, 'install.sh');
  const env = {
    ...process.env,
    HOME: root,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
    CODEX_HOME: path.join(root, 'codex'),
    OPL_STATE_DIR: stateDir,
    OPL_CODEX_MARKETPLACE_DIR: path.join(root, 'marketplace'),
    OPL_REPO_URL: source,
    OPL_INSTALL_DIR: installDir,
    OPL_INSTALL_BRANCH: branch,
    OPL_INSTALL_SOURCE_MODE: 'auto',
    OPL_FRAMEWORK_SOURCE_COMMIT: '',
    OPL_NPM_GLOBAL_PREFIX: prefix,
    OPL_PREFILLED_NODE_MODULES_DIR: path.join(repoRoot, 'node_modules'),
    OPL_CARRIER_ONLY: '0',
    OPL_USE_DIST: '0',
    NODE_NO_WARNINGS: '1',
    npm_config_offline: 'true',
    npm_config_cache: path.join(root, 'npm-cache'),
  };
  function run(command, args) {
    const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', timeout: 45_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  }

  try {
    run('git', ['clone', '--quiet', '--shared', repoRoot, source]);
    run('git', ['-C', source, 'switch', '-c', branch]);

    const fresh = run('/bin/bash', [installer]);
    assert.match(fresh, /OPL Framework is ready/);
    assert.equal(fs.realpathSync(cli), fs.realpathSync(path.join(installDir, 'bin', 'opl')));
    assert.equal(JSON.parse(run(cli, ['daemon', 'status', '--json'])).running, true);
    const readiness = JSON.parse(run(cli, ['daemon', 'doctor', '--include-first-run', '--json']));
    assert.equal(readiness.ok, true);
    assert.equal(readiness.api_version, '2.0');
    assert.equal(readiness.paths.state_dir, stateDir);
    assert.equal(readiness.first_run.installed_package_count, 0);
    const codex = env.OPL_CODEX_BIN || 'codex';
    if (spawnSync(codex, ['--version'], { cwd: root, env }).status === 0) {
      const registered = JSON.parse(run(codex, ['mcp', 'get', 'opl-apps', '--json']));
      assert.ok(path.isAbsolute(registered.transport.command));
      assert.match(run(registered.transport.command, ['--version']), /^v(?:24|26)\./);
      assert.deepEqual(registered.transport.args, [cli, 'connect', 'mcp-app-stdio']);
      assert.equal(registered.transport.env.OPL_STATE_DIR, stateDir);
      const client = new Client({ name: 'fresh-install-test', version: '1' });
      try {
        await client.connect(new StdioClientTransport({
          command: registered.transport.command,
          args: registered.transport.args,
          env: { ...env, ...registered.transport.env, PATH: '' },
        }));
        assert.ok((await client.listTools()).tools.some(tool => tool.name === 'open_opl_apps'));
        const { contents } = await client.readResource({ uri: 'ui://opl/apps.html' });
        assert.equal(contents[0]?.mimeType, 'text/html;profile=mcp-app');
        assert.ok(contents[0]?.text?.includes('<!DOCTYPE html>') || contents[0]?.text?.includes('<!doctype html>'));
      } finally {
        await client.close();
      }

      const config = path.join(env.CODEX_HOME, 'config.toml');
      fs.writeFileSync(config, '[mcp_servers.opl-apps]\ncommand = "custom-workbench"\nenabled = false\n');
      const previous = fs.readFileSync(config, 'utf8');
      run(process.execPath, [path.join(installDir, 'scripts/register-codex-workbench.mjs'), cli]);
      assert.equal(fs.readFileSync(config, 'utf8'), previous);
    }
    run(cli, ['daemon', 'stop']);

    run('git', ['-C', source, '-c', 'user.name=Bootstrap fixture', '-c', 'user.email=bootstrap@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Advance the install source']);
    const updateCommit = run('git', ['-C', source, 'rev-parse', 'HEAD']).trim();
    const updated = run('/bin/bash', [installer, '--headless', '--skip-packages', '--carrier-only']);
    assert.match(updated, /OPL base carrier is ready/);
    const identity = JSON.parse(fs.readFileSync(path.join(installDir, '.opl-framework-installed-source-identity.json')));
    assert.equal(identity.framework_sha, updateCommit);
    assert.equal(JSON.parse(run(cli, ['daemon', 'status', '--json'])).running, false);
  } finally {
    if (fs.existsSync(cli)) spawnSync(cli, ['daemon', 'stop'], { cwd: root, env, timeout: 10_000 });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('built v2 CLI --help exposes only the 6 core namespaces and rejects retired v1 commands with exit 2', () => {
  const helpRes = runBuiltCli(rootBin, ['--help']);
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /OPL Framework CLI v/);
  for (const ns of ['daemon', 'workspace', 'pack', 'connect', 'runway', 'ledger']) {
    assert.match(helpRes.stdout, new RegExp(`\\b${ns}:`));
  }

  for (const retired of [['app', 'state'], ['agents', 'modules'], ['cordis', 'status'], ['contract', 'validate']]) {
    const res = runBuiltCli(rootBin, retired);
    assert.equal(res.status, 2, `Expected exit 2 for retired command: ${retired.join(' ')}`);
  }
});

test('built v2 CLI pack inspect validates contracts/opl-package.v2.schema.json and package manifests', () => {
  const schemaPath = path.join(repoRoot, 'contracts', 'opl-package.v2.schema.json');
  assert.equal(fs.existsSync(schemaPath), true);
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  assert.equal(typeof schema, 'object');

  const foundryRes = runBuiltCli(rootBin, [
    'pack',
    'inspect',
    path.join(repoRoot, 'extensions', 'foundry'),
    '--json',
  ]);
  assert.equal(foundryRes.status, 0, foundryRes.stderr);
  const parsed = JSON.parse(foundryRes.stdout.trim());
  assert.equal(parsed.manifest?.identity?.id, 'opl-foundry');
});

test('built v2 CLI flushes >128KB piped --json stdout without truncation (OPL_USE_DIST=1)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-built-pipe-'));
  try {
    const pkgDir = path.join(tmpDir, 'large-pkg');
    fs.mkdirSync(path.join(pkgDir, 'files'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'opl-package.json'),
      JSON.stringify({
        schema_version: 'opl.package.v2',
        identity: {
          id: 'large-pipe-pkg',
          version: '1.0.0',
          intent: 'extension',
          name: { 'zh-CN': '大输出测试包', 'en-US': 'Large Pipe Package' },
          summary: { 'zh-CN': '管道缓冲测试', 'en-US': 'Pipe buffer test' },
          publisher: 'one-person-lab',
        },
      }),
    );
    for (let i = 0; i < 3500; i += 1) {
      fs.writeFileSync(
        path.join(pkgDir, 'files', `item-${String(i).padStart(4, '0')}-payload-padding-entry.txt`),
        `${i}\n`,
        'utf8',
      );
    }

    const res = await new Promise((resolve, reject) => {
      const child = spawn(rootBin, ['pack', 'build', pkgDir, '--no-write-lock', '--json'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: tmpDir,
          OPL_STATE_DIR: path.join(tmpDir, 'state'),
          NODE_NO_WARNINGS: '1',
          OPL_USE_DIST: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.pause();
      const chunks = [];
      let stderr = '';
      child.stdout.on('data', (c) => chunks.push(c));
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      setTimeout(() => child.stdout.resume(), 50);
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr });
      });
    });

    assert.equal(res.code, 0, res.stderr);
    assert.ok(Buffer.byteLength(res.stdout, 'utf8') > 128 * 1024, `Expected >128KB JSON, got ${res.stdout.length}`);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.lock.file_count >= 3500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('built v2 CLI handles early stdout pipe closure (EPIPE) cleanly without unhandled error crash (OPL_USE_DIST=1)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opl-built-epipe-'));
  try {
    const pkgDir = path.join(tmpDir, 'epipe-pkg');
    fs.mkdirSync(path.join(pkgDir, 'files'), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'opl-package.json'),
      JSON.stringify({
        schema_version: 'opl.package.v2',
        identity: {
          id: 'epipe-pipe-pkg',
          version: '1.0.0',
          intent: 'extension',
          name: { 'zh-CN': '断管测试包', 'en-US': 'EPIPE Pipe Package' },
          summary: { 'zh-CN': 'EPIPE 防护测试', 'en-US': 'EPIPE guard test' },
          publisher: 'one-person-lab',
        },
      }),
    );
    for (let i = 0; i < 3500; i += 1) {
      fs.writeFileSync(
        path.join(pkgDir, 'files', `epipe-${String(i).padStart(4, '0')}-payload-padding-entry.txt`),
        `${i}\n`,
        'utf8',
      );
    }

    const runEnv = {
      ...process.env,
      HOME: tmpDir,
      OPL_STATE_DIR: path.join(tmpDir, 'state'),
      NODE_NO_WARNINGS: '1',
      OPL_USE_DIST: '1',
    };

    const runDestroyCase = (immediate) =>
      new Promise((resolve, reject) => {
        const child = spawn(rootBin, ['pack', 'build', pkgDir, '--no-write-lock', '--json'], {
          cwd: repoRoot,
          env: runEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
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
    assert.doesNotMatch(immediateRes.stderr, /Unhandled 'error' event|Error: write EPIPE|ERR_STREAM_DESTROYED/);

    for (let trial = 0; trial < 3; trial += 1) {
      const postChunkRes = await runDestroyCase(false);
      assert.equal(postChunkRes.signal, null);
      assert.equal(postChunkRes.code, 0, `trial ${trial}: ${postChunkRes.stderr}`);
      assert.doesNotMatch(postChunkRes.stderr, /Unhandled 'error' event|Error: write EPIPE|ERR_STREAM_DESTROYED/);
    }

    const headPipeRes = await new Promise((resolve, reject) => {
      const child = spawn(
        '/bin/bash',
        ['-c', '"$1" pack build "$2" --no-write-lock --json | head -c 100 >/dev/null; exit "${PIPESTATUS[0]}"', 'bash', rootBin, pkgDir],
        {
          cwd: repoRoot,
          env: runEnv,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.equal(headPipeRes.code, 0, headPipeRes.stderr);
    assert.doesNotMatch(headPipeRes.stderr, /Unhandled 'error' event|Error: write EPIPE|ERR_STREAM_DESTROYED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
