#!/usr/bin/env node
// WITH_GENESYS
/**
 * Re-applies the fork's package.json changes on top of upstream's files, so a merge of an upstream release can take
 * upstream's package.json files as they are and then run this. Idempotent.
 *
 * Usage: node .github/scripts/apply-fork-packaging.mjs <version>   (for example 1.6.12-gnsx.0)
 */
import { readFileSync, writeFileSync } from 'node:fs';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+-gnsx\.\d+$/.test(version ?? '')) {
  console.error('Usage: apply-fork-packaging.mjs <upstream version>-gnsx.<n>');
  process.exit(1);
}

const FORK_NOTE =
  'Genesys fork: sends WebTransport session flow-control credit so WebKit (Safari, iOS) can open streams, and ships its binaries in the package.';
const FILES = [
  'lib',
  'dist',
  'build.js',
  'build_*/Release/webtransport.node',
  'src',
  'platform',
  'CMakeLists.txt',
  'tsconfig.json',
  'LICENSE',
  'LICENSE.chromium',
  'LICENSE.envoy',
  'readme.md',
];

function edit(path, change) {
  const json = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify(change(json), null, 2) + '\n');
}

/** Returns a copy of `object` with `key` set, placed after `afterKey` when the key is new. */
function setAfter(object, afterKey, key, value) {
  if (key in object) return { ...object, [key]: value };
  const result = {};
  for (const [k, v] of Object.entries(object)) {
    result[k] = v;
    if (k === afterKey) result[key] = value;
  }
  if (!(key in result)) result[key] = value;
  return result;
}

edit('transports/http3-quiche/package.json', (pkg) => {
  pkg.name = '@gnsx/webtransport-transport-http3-quiche';
  pkg.version = version;
  const description = (pkg.description ?? '').replace(/\s*Genesys fork:.*$/, '').replace(/\.?$/, '.');
  pkg.description = `${description} ${FORK_NOTE}`;
  pkg = setAfter(pkg, 'types', 'files', FILES);
  // No install script: the package ships its binaries, so installs never download or compile.
  const { install, ...scripts } = pkg.scripts ?? {};
  pkg.scripts = { ...scripts, 'build-from-source': install ?? 'node build.js install' };
  pkg.repository = { type: 'git', url: 'git+https://github.com/directivegames/webtransport.git' };
  return pkg;
});

edit('test/package.json', (pkg) => {
  pkg.dependencies['@fails-components/webtransport-transport-http3-quiche'] = 'file:../transports/http3-quiche';
  return pkg;
});

edit('package.json', (pkg) => {
  pkg.scripts = setAfter(pkg.scripts, 'test', 'probe', 'node probe/server.ts');
  return pkg;
});
// !WITH_GENESYS
