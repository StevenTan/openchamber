import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTargetArchitecture } from './target-architecture.mjs';

const electronRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot = path.resolve(electronRoot, '..', '..', 'vendor', 'opencode');
const outputDir = path.join(electronRoot, 'resources', 'opencode-cli');
const { version } = JSON.parse(fs.readFileSync(path.join(electronRoot, 'opencode-build.json'), 'utf8'));
const architecture = resolveTargetArchitecture();
const target = `${process.platform === 'win32' ? 'windows' : process.platform}-${architecture.opencode}`;
const binaryName = process.platform === 'win32' ? 'opencode.exe' : 'opencode';

const run = (args, cwd, env = process.env) => {
  const result = spawnSync('bun', args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`OpenCode build failed: bun ${args.join(' ')}`);
};

run(['install', '--frozen-lockfile', '--os=*', '--cpu=*', '--libc=*'], sourceRoot);
run(['run', 'script/build.ts', '--skip-install'], path.join(sourceRoot, 'packages', 'cli'), {
  ...process.env,
  OPENCODE_VERSION: version,
  OPENCODE_CHANNEL: 'latest',
  OPENCODE_TARGET: target,
});

fs.mkdirSync(outputDir, { recursive: true });
const outputBinary = path.join(outputDir, binaryName);
fs.copyFileSync(path.join(sourceRoot, 'packages', 'cli', 'dist', `cli-${target}`, 'bin', binaryName), outputBinary);
if (process.platform !== 'win32') fs.chmodSync(outputBinary, 0o755);
fs.copyFileSync(path.join(sourceRoot, 'LICENSE'), path.join(outputDir, 'LICENSE'));
fs.writeFileSync(path.join(outputDir, 'build.json'), `${JSON.stringify({ version, platform: process.platform, arch: architecture.node }, null, 2)}\n`);
console.log(`[electron] prepared OpenCode ${version} (${target}): ${outputBinary}`);
