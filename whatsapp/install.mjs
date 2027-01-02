// SPDX-License-Identifier: AGPL-3.0
// Installs the dependencies named in package-lock.json next to this program.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = import.meta.dirname;
if (!fs.existsSync(path.join(root, 'node_modules', '.package-lock.json'))) {
  // The npm that came with this Node, which need not be on PATH.
  const bin = path.dirname(fs.realpathSync(process.execPath));
  const npm = [path.join(bin, '..', 'lib', 'node_modules', 'npm'), path.join(bin, 'node_modules', 'npm')]
    .map(directory => path.join(directory, 'bin', 'npm-cli.js')).find(file => fs.existsSync(file));
  const args = ['ci', '--omit=dev', '--omit=optional', '--omit=peer', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error'];
  const { status, error } = npm ? spawnSync(process.execPath, [npm, ...args], { cwd: root, stdio: 'inherit' })
    : spawnSync('npm', args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (error?.code === 'ENOENT') console.error('npm is needed to install this connector');
  process.exit(status ?? 1);
}
