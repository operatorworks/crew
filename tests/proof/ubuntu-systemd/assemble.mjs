import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { exportOciRootfs } from '../../../node_modules/@earendil-works/gondolin/dist/src/alpine/oci.js';
import { createRootfsImage } from '../../../node_modules/@earendil-works/gondolin/dist/src/alpine/utils.js';
import { computeAssetBuildId } from '../../../node_modules/@earendil-works/gondolin/dist/src/assets.js';

const [output, pinned, image, size = '8192'] = process.argv.slice(2);
assert.ok(output && pinned && /^sha256:[a-f0-9]{64}$/.test(image));
assert.ok(['8192', '16384'].includes(size));
const sizeMb = Number(size);
const assets = output + '/assets', root = output + '/root';
fs.mkdirSync(assets); fs.mkdirSync(root);
let ownership = [], modes = [];
const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const metadata = `import tarfile,json,sys
with tarfile.open(sys.argv[1]) as bundle:
 entries=[]
 for m in bundle:
  if m.isfile() or m.isdir():
   if len(entries)>=100000: raise ValueError('Owned image entry limit')
   entries.append({'path':m.name.rstrip('/'),'mode':(0o100000 if m.isfile() else 0o40000)|m.mode})
 with open(sys.argv[2],'x') as output: json.dump(entries,output)`;
const ociSource = exportOciRootfs({ arch, image, runtime: 'docker', pullPolicy: 'never',
  workDir: output, targetDir: root, log: console.log, ownershipSink: entries => {
    ownership = entries;
    const inventory = output + '/package-modes.json';
    execFileSync('/usr/bin/python3', ['-c', metadata, output + '/oci-rootfs.tar', inventory], { stdio: 'pipe' });
    assert.ok(fs.statSync(inventory).size <= 32 * 1024 ** 2, 'Owned image inventory exceeds its bound');
    modes = JSON.parse(fs.readFileSync(inventory, 'utf8'));
  } });
// Docker export includes runtime markers. They make systemd treat the
// assembled QEMU guest as a container, changing kernel-condition evaluation.
const containerMarkers = new Set(['.dockerenv', 'run/.containerenv']);
for (const marker of containerMarkers) fs.rmSync(root + '/' + marker, { force: true });
ownership = ownership.filter(entry => !containerMarkers.has(entry.path));
modes = modes.filter(entry => !containerMarkers.has(entry.path));
createRootfsImage('mke2fs', assets + '/rootfs.ext4', root, 'crew-ubuntu-proof', sizeMb, ownership);
// Non-Root tar extraction strips setuid bits. Restore the exact package modes
// in the owned disk image, never on files in the shared host filesystem.
const commands = modes.map(entry => {
  assert.ok(entry.path && !entry.path.startsWith('/') && !entry.path.split('/').includes('..') &&
    !/[\x00-\x1f\x7f]/.test(entry.path));
  return 'sif ' + JSON.stringify('/' + entry.path) + ' mode 0' + entry.mode.toString(8);
}).join('\n') + '\n';
fs.writeFileSync(output + '/modes.debugfs', commands);
const modeLog = fs.openSync(output + '/modes.log', 'wx', 0o600);
try {
  execFileSync('debugfs', ['-w', '-f', output + '/modes.debugfs', assets + '/rootfs.ext4'],
    { stdio: ['ignore', modeLog, modeLog] });
} finally { fs.closeSync(modeLog); }
// Gondolin's scratch-image helper disables the journal. These Ubuntu guests
// keep service state across kernel restarts, so use normal ext4 recovery.
execFileSync('tune2fs', ['-j', assets + '/rootfs.ext4'], { stdio: 'pipe' });
execFileSync('e2fsck', ['-fn', assets + '/rootfs.ext4'], { stdio: 'pipe' });
const stock = JSON.parse(fs.readFileSync(pinned + '/manifest.json', 'utf8'));
for (const key of ['kernel', 'initramfs']) fs.copyFileSync(pinned + '/' + stock.assets[key], assets + '/' + stock.assets[key]);
const names = { kernel: stock.assets.kernel, initramfs: stock.assets.initramfs, rootfs: 'rootfs.ext4' }, checksums = {};
for (const [key, name] of Object.entries(names)) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(assets + '/' + name)) hash.update(chunk);
  checksums[key] = hash.digest('hex');
}
const manifest = { version: 1, buildId: computeAssetBuildId({ checksums, arch }),
  config: { arch, distro: 'alpine', oci: { image, pullPolicy: 'never' }, rootfs: { sizeMb } },
  ociSource, buildTime: new Date().toISOString(), assets: names, checksums };
fs.writeFileSync(assets + '/manifest.json', JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ buildId: manifest.buildId, ownershipEntries: ownership.length }));
