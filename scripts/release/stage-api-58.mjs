// Build a reviewable API58 archive tree against a captured production package/lock/vendor.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [baselineArg, outputArg] = process.argv.slice(2);
assert(
  baselineArg && outputArg,
  'Usage: node scripts/release/stage-api-58.mjs <captured-production-base> <new-output-directory>',
);
const baseline = resolve(baselineArg),
  output = resolve(outputArg),
  source = resolve('.'),
  version = '0.4.0-beta.58';
assert(
  !existsSync(output),
  'Choose a new output directory; existing evidence is never overwritten',
);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const original = json(join(baseline, 'package.json')),
  beforeLock = json(join(baseline, 'package-lock.json')),
  current = json(join(source, 'apps/api/package.json'));
assert(['0.4.0-beta.56', '0.4.0-beta.57'].includes(original.version));
assert.equal(current.version, version);
assert.deepEqual(original.dependencies, {
  ...current.dependencies,
  '@freetalk/config': 'file:./vendor/config',
  '@freetalk/protocol': 'file:./vendor/protocol',
});
assert.deepEqual(beforeLock.packages[''].dependencies, original.dependencies);
function run(file, args, cwd = source, shell = false) {
  const result = spawnSync(file, args, { cwd, shell, windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Build/lock command failed');
}
const require = createRequire(join(source, 'apps/api/package.json')),
  tsc = require.resolve('typescript/bin/tsc'),
  esbuild = require.resolve('esbuild/bin/esbuild');
run(process.execPath, [tsc, '-p', 'apps/api/tsconfig.build.json']);
mkdirSync(output, { recursive: true });
for (const name of ['dist', 'migrations'])
  cpSync(join(source, 'apps/api', name), join(output, name), { recursive: true });
cpSync(join(baseline, 'vendor'), join(output, 'vendor'), { recursive: true });
run(process.execPath, [
  esbuild,
  'apps/api/src/web-push-vendor-entry.ts',
  '--bundle',
  '--platform=node',
  '--format=cjs',
  `--outfile=${join(output, 'vendor/web-push.cjs')}`,
]);
run(process.execPath, [
  esbuild,
  'packages/protocol/src/index.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--external:zod',
  `--outfile=${join(output, 'vendor/protocol/index.js')}`,
]);
const manifest = { ...original, version, overrides: { ...original.overrides, ws: '8.23.1' } };
const lock = structuredClone(beforeLock);
lock.version = lock.packages[''].version = version;
writeFileSync(join(output, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(output, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
run(
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'],
  output,
  process.platform === 'win32',
);
const afterLock = json(join(output, 'package-lock.json'));
const wsPath = (path) => /(?:^|\/)node_modules\/ws$/.test(path);
const changed = [];
for (const path of new Set([
  ...Object.keys(beforeLock.packages),
  ...Object.keys(afterLock.packages),
])) {
  if (path === '') continue;
  if (wsPath(path)) {
    assert.equal(afterLock.packages[path]?.version, '8.23.1');
    if (JSON.stringify(beforeLock.packages[path]) !== JSON.stringify(afterLock.packages[path]))
      changed.push(path);
    continue;
  }
  assert.deepEqual(
    afterLock.packages[path],
    beforeLock.packages[path],
    `Unexpected production dependency change: ${path}`,
  );
}
assert(changed.length > 0, 'Expected ws security update was not recorded');
const protectedFiles = [
  'dist/call-room-access.js',
  'dist/call-invitation-state.js',
  'dist/apple-voip.js',
  'dist/apple-voip-provider.js',
];
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
for (const name of protectedFiles)
  if (existsSync(join(baseline, name)))
    assert.equal(
      hash(join(output, name)),
      hash(join(baseline, name)),
      `Protected module changed: ${name}`,
    );
assert.equal(
  hash(join(output, 'dist/call-room-access.js')),
  'dd718995906dc7b3ccdab12c05a11a2ba3f71d9f600dd5ae167b1a4cb91d7b53',
);
const oldMigrations = readdirSync(join(baseline, 'migrations')).filter((name) =>
  name.endsWith('.sql'),
);
for (const name of oldMigrations)
  assert.equal(
    hash(join(output, 'migrations', name)),
    hash(join(baseline, 'migrations', name)),
    `Existing migration changed: ${name}`,
  );
assert.deepEqual(
  readdirSync(join(output, 'migrations')).filter(
    (name) => name.endsWith('.sql') && !oldMigrations.includes(name),
  ),
  ['034_subscriptions_and_file_uploads.sql'],
);
const files = [];
function walk(directory, prefix = '') {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) walk(join(directory, entry.name), name + '/');
    else {
      assert(entry.isFile(), `Unexpected link/special file: ${name}`);
      files.push(name);
    }
  }
}
walk(output);
const revision = spawnSync('git', ['rev-parse', 'HEAD'], {
  cwd: source,
  encoding: 'utf8',
  windowsHide: true,
});
assert.equal(revision.status, 0);
const metadata = {
  version,
  source: revision.stdout.trim(),
  baselineVersion: original.version,
  runtimeWs: '8.23.1',
  changedDependencyFamily: changed,
  requiresMigration: '034_subscriptions_and_file_uploads',
  initialResumableStorage: 'disabled',
  sha256: Object.fromEntries(files.sort().map((name) => [name, hash(join(output, name))])),
};
writeFileSync(output + '.metadata.json', JSON.stringify(metadata, null, 2) + '\n');
console.log(
  JSON.stringify({
    version,
    source: metadata.source,
    files: files.length,
    output,
    runtimeWs: '8.23.1',
  }),
);
