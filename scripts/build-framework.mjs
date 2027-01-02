import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { buildMcpAppView } from './build-mcp-app-view.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const typescriptManifestPath = fileURLToPath(import.meta.resolve('typescript/package.json'));
const typescriptManifest = JSON.parse(fs.readFileSync(typescriptManifestPath, 'utf8'));
const compilerPath = path.resolve(path.dirname(typescriptManifestPath), typescriptManifest.bin.tsc);
const compilerArgs = [compilerPath, '-b', 'tsconfig.packages.json', ...args];
const result = spawnSync(process.execPath, compilerArgs, { cwd: repoRoot, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
if (!args.some((arg) => ['--clean', '--dry', '--help', '--noEmit'].includes(arg))) {
  await buildMcpAppView();
  await esbuild({
    entryPoints: [path.join(repoRoot, 'packages/daemon/dist/cli/bin-opl.js')],
    outfile: path.join(repoRoot, 'packages/daemon/dist/cli/bin-opl.bundle.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
    external: [
      '@opl/pack',
      '../daemon.js',
      '../errors.js',
      './legacy-runs.js',
      './package-sources.js',
      './gateway-account.js',
      './extensions.js',
      './mcp-app-stdio.js',
    ],
  });
}
