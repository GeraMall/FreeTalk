import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);
const site = process.argv[2] || 'https://trlka.com/';
const desktopVersion = process.argv[3] || version;
const linuxVersion = process.argv[4] || version;
const androidVersion = process.argv[5] || version;
for (const value of [desktopVersion, linuxVersion, androidVersion]) {
  assert(/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(value), 'Invalid channel version');
}
const response = await fetch(site, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
assert.equal(response.status, 200, `Landing unavailable: ${site}`);
const html = await response.text();
const links = [
  ...html.matchAll(
    /href=["']((?:https:\/\/github\.com\/GeraMall\/FreeTalk\/releases\/download\/|\/downloads\/android\/)[^"']+)["']/g,
  ),
].map((match) => match[1]);
assert.equal(new Set(links).size, 5, 'Expected Windows, Mac, two Linux formats and Android');
for (const link of new Set(links)) {
  const url = new URL(link, site);
  const android = url.pathname.endsWith('_android.apk');
  const linux = /(?:_amd64\.deb|_x86_64\.AppImage)$/.test(url.pathname);
  const expectedVersion = android ? androidVersion : linux ? linuxVersion : desktopVersion;
  const expectedFolder = android
    ? '/downloads/android/'
    : `/GeraMall/FreeTalk/releases/download/${linux ? 'linux' : 'desktop'}-v${expectedVersion}/`;
  assert(url.pathname.startsWith(expectedFolder), `Outdated release folder: ${link}`);
  const name = decodeURIComponent(url.pathname.slice(expectedFolder.length));
  assert(
    name.startsWith(`Trlka_${expectedVersion}_`),
    `Installer filename differs from release version: ${link}`,
  );
  const content = await fetch(url, {
    headers: { Range: 'bytes=0-7' },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(content.status, 206, `Download does not support bounded verification: ${link}`);
  const magic = Buffer.from(await content.arrayBuffer());
  const expected = name.endsWith('.exe')
    ? Buffer.from('MZ')
    : name.endsWith('.apk')
      ? Buffer.from('PK')
      : name.endsWith('.deb')
        ? Buffer.from('!<arch>\n')
        : name.endsWith('.AppImage')
          ? Buffer.from([0x7f, 0x45, 0x4c, 0x46])
          : null;
  if (expected)
    assert(magic.subarray(0, expected.length).equals(expected), `Wrong binary format: ${link}`);
  const asset = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30000) });
  assert.equal(asset.status, 200, `Installer unavailable: ${link}`);
  assert(
    Number(asset.headers.get('content-length')) > 1000000,
    `Unexpected installer size: ${link}`,
  );
  assert(
    !asset.headers.get('content-type')?.includes('text/html'),
    `Download returned a webpage: ${link}`,
  );
  console.log(
    JSON.stringify({
      name,
      status: asset.status,
      bytes: Number(asset.headers.get('content-length')),
    }),
  );
}
console.log(
  `Verified ${links.length} download buttons: desktop ${desktopVersion}, Linux ${linuxVersion}, Android ${androidVersion}.`,
);
