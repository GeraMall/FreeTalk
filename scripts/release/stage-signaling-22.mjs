import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
const [outputArg, wsArg, liveArg, rebuildArg, apiLockArg] = process.argv.slice(2);
assert(
  outputArg && wsArg && liveArg && rebuildArg && apiLockArg,
  'Usage: stage-signaling-22.mjs <new-dir> <verified-ws-package-dir> <captured-live-bundle> <rebuilt-b775f28-bundle> <verified-api-lock>',
);
const output = resolve(outputArg),
  ws = resolve(wsArg),
  live = readFileSync(liveArg),
  rebuilt = readFileSync(rebuildArg);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const liveHash = '4c6228c683ede9be8226f6e20f724080bc4b335bae58a394ff42f8946179f54b';
assert.equal(digest(live), liveHash);
assert(live.equals(rebuilt), 'Recorded source does not reproduce the entire live signaling bundle');
assert.equal(JSON.parse(readFileSync(join(ws, 'package.json'))).version, '8.23.1');
assert.equal(JSON.parse(readFileSync('apps/signaling/package.json')).version, '0.1.22');
assert(!existsSync(output), 'Choose a new artifact directory');
const pinned = JSON.parse(readFileSync(apiLockArg)).packages['node_modules/ws'].integrity;
const tar = readFileSync(join(ws, '../ws-8.23.1.tgz'));
assert.equal('sha512-' + createHash('sha512').update(tar).digest('base64'), pinned);
function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
const protectedFiles = [
  'apps/signaling/src/local-turn.ts',
  'apps/signaling/src/turn.ts',
  'apps/signaling/src/room-chat-files.ts',
  'packages/config/src/index.ts',
  'apps/api/src/call-room-access.ts',
];
const protectedGitBlobs = {};
for (const file of protectedFiles) {
  const before = git(['rev-parse', 'b775f28:' + file]),
    after = git(['rev-parse', 'HEAD:' + file]);
  assert.equal(after, before, 'Protected routing/ACL source changed: ' + file);
  protectedGitBlobs[file] = after;
}
mkdirSync(output, { recursive: true });
const require = createRequire(resolve('apps/api/package.json')),
  esbuild = require.resolve('esbuild/bin/esbuild');
const target = join(output, 'server.bundle.mjs');
const result = spawnSync(
  process.execPath,
  [
    esbuild,
    'src/server.ts',
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node18',
    "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    '--alias:ws=' + join(ws, 'wrapper.mjs'),
    '--outfile=' + target,
  ],
  { cwd: resolve('apps/signaling'), windowsHide: true, stdio: 'inherit' },
);
assert.equal(result.status, 0);
assert.equal(spawnSync(process.execPath, ['--check', target], { windowsHide: true }).status, 0);
const bytes = readFileSync(target),
  text = bytes.toString('utf8');
assert(text.includes('version: "0.1.22"'));
for (const marker of [
  'hasPlus',
  'planLimits',
  '/v1/internal/users/plus-badges',
  'subscription-changed',
])
  assert(text.includes(marker), 'Missing expected source marker: ' + marker);
const metadata = {
  version: '0.1.22',
  source: git(['rev-parse', 'HEAD']),
  functionalSource: 'e47303f3094936b0c64a2bf227630c377c04335f',
  baselineSource: 'b775f28',
  baselineBundleSha256: liveHash,
  baselineBytes: live.length,
  wholeLiveBundleReproduced: true,
  wsVersion: '8.23.1',
  wsIntegrity: pinned,
  protectedGitBlobs,
  environmentNames: [
    ...new Set(
      [
        'LOCAL_TURN_SECRET',
        ...text.matchAll(/(?:process\.env|env\d*|environment\d*)\.([A-Z_][A-Z0-9_]*)/g),
      ].map((match) => (typeof match === 'string' ? match : match[1])),
    ),
  ].sort(),
  sha256: digest(bytes),
  bytes: bytes.length,
};
writeFileSync(join(output, 'metadata.json'), JSON.stringify(metadata, null, 2) + '\n');
console.log(JSON.stringify(metadata));
