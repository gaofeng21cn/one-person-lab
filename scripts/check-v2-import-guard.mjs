#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';

const allowedDependencies = {
  core: [],
  ledger: ['core'],
  workspace: ['core', 'ledger'],
  connect: ['core', 'ledger'],
  pack: ['core', 'connect', 'ledger'],
  runway: ['core', 'workspace', 'connect', 'pack', 'ledger'],
  daemon: ['core', 'ledger', 'workspace', 'connect', 'pack', 'runway', 'mcp-app-shared'],
  'mcp-app-shared': ['core'],
};

const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const sourceFile = /\.[cm]?[jt]sx?$/;
const retiredDependency = /^(?:@temporalio\/|@deepseek-ai\/cordis(?:\/|$))/;
const guardPath = fileURLToPath(import.meta.url);

function moduleReferences(filename) {
  const ast = parse(fs.readFileSync(filename, 'utf8'), {
    sourceType: 'unambiguous',
    plugins: [...(/\.[cm]?tsx?$/.test(filename) ? ['typescript'] : []), ...(filename.endsWith('x') ? ['jsx'] : [])],
    createImportExpressions: true,
  });
  const references = [];

  function visit(node) {
    if (!node?.type) return;
    let argument;
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
      case 'ImportExpression':
        argument = node.source;
        break;
      case 'TSImportType':
        argument = node.source ?? node.argument;
        break;
      case 'TSExternalModuleReference':
        argument = node.expression;
        break;
      case 'CallExpression':
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') argument = node.arguments[0];
        break;
    }
    if (argument?.type === 'StringLiteral') references.push([argument.value, node.loc.start.line]);
    if (argument?.type === 'TemplateLiteral' && argument.expressions.length === 0) {
      references.push([argument.quasis[0].value.cooked, node.loc.start.line]);
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child?.type) visit(child);
    }
  }

  visit(ast.program);
  return references;
}

function sourceFiles(root, directory) {
  return fs.globSync(`${directory}/**/*`, {
    cwd: root,
    exclude: ['**/node_modules', '**/dist'],
  }).filter(file => sourceFile.test(file) && fs.statSync(path.join(root, file)).isFile()).sort();
}

function workspaceTarget(root, filename, specifier) {
  const named = /^@opl\/([^/]+)/.exec(specifier);
  if (named) return named[1];
  if (!specifier.startsWith('.') && !specifier.startsWith('file:') && !path.isAbsolute(specifier)) return null;
  const target = specifier.startsWith('file://') ? fileURLToPath(specifier)
    : path.resolve(path.dirname(filename), specifier.replace(/^file:/, ''));
  return /^packages\/([^/]+)(?:\/|$)/.exec(path.relative(root, target).split(path.sep).join('/'))?.[1] ?? null;
}

function checkCycles(graph, add) {
  const visited = new Set();
  const stack = [];
  function visit(name) {
    if (stack.includes(name)) {
      add('package-dag-cycle', `packages/${name}/package.json`, 1,
        `Package dependency cycle: ${[...stack.slice(stack.indexOf(name)), name].join(' -> ')}.`);
      return;
    }
    if (visited.has(name) || !graph.has(name)) return;
    stack.push(name);
    graph.get(name).forEach(visit);
    stack.pop();
    visited.add(name);
  }
  graph.forEach((_, name) => visit(name));
}

export function runV2ImportGuard({ rootDir = process.cwd() } = {}) {
  const root = path.resolve(rootDir);
  const violations = [];
  const add = (rule, file, line, message) => violations.push({ rule, file, line, message });
  const manifests = fs.globSync('packages/*/package.json', { cwd: root }).sort();
  const graph = new Map();

  function scan(file, check) {
    let references;
    try {
      references = moduleReferences(path.join(root, file));
    } catch (error) {
      add('source-parse-error', file, error.loc?.line ?? 1, error.message);
      return;
    }
    for (const [specifier, line] of references) check(specifier, line);
  }

  for (const manifest of manifests) {
    const directory = path.dirname(manifest);
    const name = path.basename(directory);
    const edges = new Set();
    graph.set(name, edges);
    const allowed = Object.hasOwn(allowedDependencies, name) ? allowedDependencies[name] : [];
    function checkEdge(target, file, line, rule, record) {
      if (record) edges.add(target);
      if (!allowed.includes(target)) add(rule, file, line, `Package @opl/${name} may not depend on @opl/${target}.`);
    }

    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8'));
      for (const field of dependencyFields) {
        for (const [dependency, version] of Object.entries(pkg[field] ?? {})) {
          const manifestPath = path.join(root, manifest);
          const targets = new Set([
            workspaceTarget(root, manifestPath, dependency),
            workspaceTarget(root, manifestPath, version.replace(/^(?:npm|workspace):(@opl\/[^@/]+)(?:@.*)?$/, '$1')),
          ]);
          targets.delete(null);
          for (const target of targets) checkEdge(target, manifest, 1, 'dag-violation-package-json', true);
          if (retiredDependency.test(dependency)) add('forbidden-legacy-dependency', manifest, 1, `Forbidden dependency "${dependency}".`);
          if (name === 'core' && targets.size === 0) add('core-zero-dependencies', manifest, 1, `Core may not declare "${dependency}".`);
        }
      }
    } catch (error) {
      add('invalid-package-json', manifest, 1, error.message);
    }

    for (const group of ['src', 'tests']) {
      for (const file of sourceFiles(root, `${directory}/${group}`)) {
        scan(file, (specifier, line) => {
          const absoluteFile = path.join(root, file);
          const target = workspaceTarget(root, absoluteFile, specifier);
          if (target && (target !== name || (group === 'src' && specifier.startsWith('@opl/')))) {
            checkEdge(target, file, line, 'dag-violation-import', group === 'src');
          }
          if (retiredDependency.test(specifier)) add('forbidden-legacy-import', file, line, `Forbidden import "${specifier}".`);
          if (!target && specifier.startsWith('.')) {
            const relative = path.relative(path.join(root, directory), path.resolve(path.dirname(absoluteFile), specifier));
            const guardTest = group === 'tests' && path.resolve(path.dirname(absoluteFile), specifier) === path.join(root, 'scripts', path.basename(guardPath));
            if (relative.startsWith(`..${path.sep}`) && !guardTest) {
              add('escaping-relative-import', file, line, `Import "${specifier}" escapes ${directory}.`);
            }
          }
        });
      }
    }
  }

  for (const file of sourceFiles(root, 'scripts')) {
    scan(file, (specifier, line) => {
      if (!specifier.startsWith('.')) return;
      const relative = path.relative(root, path.resolve(root, path.dirname(file), specifier)).split(path.sep).join('/');
      const target = /^packages\/([^/]+)\/src(?:\/|$)/.exec(relative);
      if (target) add('script-package-internal-import', file, line, `Use a public @opl/${target[1]} entry point for "${specifier}".`);
    });
  }

  checkCycles(graph, add);
  const packagesChecked = [...graph.keys()];
  const dagEdges = [...graph].flatMap(([name, edges]) => [...edges].sort().map(target => `${name} -> ${target}`));
  return { ok: violations.length === 0, rootDir: root, packagesChecked, dagEdges, violations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  const report = runV2ImportGuard({ rootDir: rootIndex < 0 ? undefined : args[rootIndex + 1] });
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[v2:guard] ${report.ok ? 'PASS' : 'FAIL'} | packages=[${report.packagesChecked.join(', ')}] | violations=${report.violations.length}`);
    for (const { rule, file, line, message } of report.violations) console.error(`  - [${rule}] ${file}:${line} ${message}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}
