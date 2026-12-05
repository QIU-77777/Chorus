import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'admin/public/logo.png');
const output = join(root, 'build');

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${result.stderr || result.stdout || result.status}`);
  }
}

async function resize(input, destination, size) {
  run('sips', ['-s', 'format', 'png', '-z', String(size), String(size), input, '--out', destination]);
}

async function makeIco(entries, destination) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const records = [];
  const payloads = [];
  for (const { size, file } of entries) {
    const data = await readFile(file);
    const record = Buffer.alloc(16);
    record.writeUInt8(size === 256 ? 0 : size, 0);
    record.writeUInt8(size === 256 ? 0 : size, 1);
    record.writeUInt16LE(1, 4);
    record.writeUInt16LE(32, 6);
    record.writeUInt32LE(data.length, 8);
    record.writeUInt32LE(offset, 12);
    records.push(record);
    payloads.push(data);
    offset += data.length;
  }

  await writeFile(destination, Buffer.concat([header, ...records, ...payloads]));
}

async function main() {
  if (process.platform !== 'darwin') {
    throw new Error('图标重建需要 macOS 的 sips 和 iconutil。已提交的图标可直接用于打包。');
  }

  await mkdir(output, { recursive: true });
  const temporary = await mkdtemp(join(tmpdir(), 'chorus-desktop-icons-'));
  try {
    const largePng = join(temporary, 'icon-1024.png');
    await resize(source, largePng, 1024);
    await writeFile(join(output, 'icon.png'), await readFile(largePng));

    const iconset = join(temporary, 'icon.iconset');
    await mkdir(iconset);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = size * scale;
        await resize(largePng, join(iconset, `icon_${size}x${size}@${scale}x.png`), pixels);
      }
    }
    run('iconutil', ['-c', 'icns', iconset, '-o', join(output, 'icon.icns')]);

    const entries = [];
    for (const size of [16, 24, 32, 48, 64, 128, 256]) {
      const file = join(temporary, `icon-${size}.png`);
      await resize(largePng, file, size);
      entries.push({ size, file });
    }
    await makeIco(entries, join(output, 'icon.ico'));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
