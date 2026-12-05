import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const version = readJson('package.json').version;
const desktop = readJson('apps/desktop/package.json');
const config = readJson('apps/desktop/src-tauri/tauri.conf.json');
assert.equal(version, '0.4.0-beta.240');
assert.equal(desktop.version, version);
assert.equal(config.version, version);
assert.equal(config.identifier, 'io.freetalk.desktop');
assert.deepEqual(config.plugins['deep-link'].desktop.schemes, ['freetalk']);
assert.deepEqual(config.plugins.updater.endpoints, [
  'https://github.com/GeraMall/FreeTalk/releases/latest/download/latest.json',
]);
assert(config.plugins.updater.pubkey.length > 100);
assert.notEqual(process.env.VITE_CALL_LAYOUT_PREVIEW, 'true');

const assets = 'apps/desktop/dist/assets';
const scripts = fs.readdirSync(assets).filter((name) => name.endsWith('.js'));
assert(scripts.length > 0, 'Production frontend has no JavaScript assets');
for (const name of scripts) {
  const content = fs.readFileSync(path.join(assets, name), 'utf8');
  for (const marker of [
    'CallLayoutPreview',
    'call-preview-frame',
    'Пример видео',
    'Локальный предпросмотр интерфейса',
  ]) {
    assert(!content.includes(marker), `Preview fixture found in ${name}: ${marker}`);
  }
}
console.log(
  `Verified normal TRLKA ${version}: identity, updater, links and ${scripts.length} scripts`,
);
