import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { requireApi } from './common.mjs';
import { capacityApiSource, fixtureProxyAddresses } from './fixture-trust.mjs';

const { build } = requireApi('esbuild');
const pkg = JSON.parse(await readFile('apps/api/package.json', 'utf8'));
const serverFile = resolve('apps/api/src/server.ts');
const serverSource = await readFile(serverFile, 'utf8');
const fixtureSource = capacityApiSource(serverSource);
await mkdir('output/load', { recursive: true });
await writeFile('output/load/capacity-fixture.json', JSON.stringify({
  sourceCommit: process.env.GITHUB_SHA,
  originalApiSourceSha256: createHash('sha256').update(serverSource).digest('hex'),
  apiSourceModifiedOnDisk: false,
  fixtureOnlyTrustedProxyPeers: fixtureProxyAddresses,
  rateLimitsChanged: false,
  reason: 'Only dedicated CI loopback proxy sources interpret forwarded synthetic client IPs; production trust policy and all account limits remain unchanged.',
}, null, 2) + '\n');
// Bundle workspace TS, keep the same installed third-party API dependencies.
// No tsx/dev-server runtime is included in the measured application.
const external = Object.keys(pkg.dependencies).filter((name) => !name.startsWith('@freetalk/'));
for (const entry of ['server', 'migrate']) {
  await build({
    entryPoints: [`apps/api/src/${entry}.ts`],
    outfile: `apps/api/dist/capacity-${entry}.mjs`,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external,
    plugins: [{
      name: 'isolated-capacity-proxy-peers',
      setup(bundle) {
        bundle.onLoad({ filter: /[/\\]server\.ts$/ }, (args) => {
          if (resolve(args.path) !== serverFile) return;
          return { contents: fixtureSource, loader: 'ts', resolveDir: dirname(serverFile) };
        });
      },
    }],
    banner: {
      js: "import { createRequire as __capacityCreateRequire } from 'node:module'; var require = __capacityCreateRequire(import.meta.url);",
    },
  });
  execFileSync(process.execPath, ['--check', `apps/api/dist/capacity-${entry}.mjs`]);
}
