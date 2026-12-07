// The phone app's version is the VOOL release's version, read where Expo reads its config (cut list 114).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import makeConfig, {voolVersion} from '../app.config.js';

const require = createRequire(import.meta.url);
const mobileRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const project = fs.readFileSync(path.join(mobileRoot, '..', 'pyproject.toml'), 'utf8').split(/^\[/m).find(s => s.startsWith('project]'));
const release = /^version\s*=\s*"([^"]+)"/m.exec(project)[1];

test('Expo resolves the app version and versionCode from the VOOL release, not 1.0.0 and 1', () => {
  const {getConfig} = require('@expo/config');
  const {exp} = getConfig(mobileRoot, {skipSDKVersionRequirement: true, isPublicConfig: true});
  const [major, minor, patch] = release.split('.').map(Number);
  assert.equal(exp.version, release);
  assert.equal(exp.android.versionCode, major * 10000 + minor * 100 + patch);
  assert.equal(exp.ios.buildNumber, String(exp.android.versionCode));
  assert.equal(exp.android.package, 'systems.vool.companion');
});

function rootWith(pyproject) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vool-app-version-'));
  fs.mkdirSync(path.join(root, 'mobile'));
  fs.writeFileSync(path.join(root, 'pyproject.toml'), pyproject);
  return path.join(root, 'mobile');
}

test('every later release counts higher, so Android installs it as an update', () => {
  const order = ['0.8.0', '0.8.1', '0.8.10', '0.9.0', '1.0.0', '1.2.3'];
  const codes = order.map(v => voolVersion(rootWith(`[project]\nname = "vool"\nversion = "${v}"\n`)).code);
  assert.deepEqual([...codes].sort((a, b) => a - b), codes);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes[0] > 1, 'above the 1 every earlier APK carried');
});

test('a version that cannot be read stops the build instead of shipping 1.0.0 again', () => {
  for (const pyproject of ['[project]\nname = "vool"\n', '[project]\nversion = "0.8.0-beta"\n',
                           '[tool.other]\nversion = "0.8.1"\n[project]\nname = "vool"\n']) {
    assert.throws(() => voolVersion(rootWith(pyproject)), /could not be read/);
    assert.throws(() => makeConfig({config: {android: {}, ios: {}}, projectRoot: rootWith(pyproject)}), /could not be read/);
  }
});
