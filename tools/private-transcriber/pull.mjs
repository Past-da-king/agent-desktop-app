import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const home = process.env.AGENT_TRANSCRIBER_HOME ?? homedir();
const dataDir = join(home, '.local/share/agent-node');
const root = join(dataDir, 'private-transcriber');
const incoming = join(root, 'incoming');
const inbox = join(root, 'inbox');
const manifest = join(root, 'phone-transfers.json');
const cli = join(home, 'agent-node/bin/agent-node');
const device = process.env.AGENT_TRANSCRIBER_PHONE ?? "Ayanda's A35";
const folders = ['Recordings/Call', 'CubeCallRecorder/All'];
const extensions = new Set(['.m4a', '.wav', '.mp3', '.aac', '.ogg', '.opus', '.amr', '.flac']);
const env = { ...process.env, HOME: home, AGENT_DATA_DIR: dataDir, PATH: `${process.execPath.slice(0, process.execPath.lastIndexOf('/'))}:${process.env.PATH}` };

process.umask(0o077);
for (const directory of [root, incoming, inbox]) await mkdir(directory, { recursive: true, mode: 0o700 });
const state = JSON.parse(await readFile(manifest, 'utf8').catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return '{}';
}));
const save = async () => {
  await writeFile(manifest + '.new', JSON.stringify(state), { mode: 0o600 });
  await rename(manifest + '.new', manifest);
};
const call = async (...args) => JSON.parse((await run(cli, ['transfer', ...args, '--json'], {
  env, timeout: 25_000,
})).stdout);

const listing = Buffer.from(process.argv[2] ?? '', 'base64').toString('utf8');
let queued = 0;
let delivered = 0;
for (const row of Object.values(state)) {
  if (row.done) continue;
  if (!row.transfer) continue;
  const transfer = await call('status', '--id', row.transfer);
  if (!transfer || ['failed', 'expired'].includes(transfer.status)) {
    row.transfer = null;
    continue;
  }
  if (transfer.status !== 'delivered') continue;
  const destination = join(inbox, row.key + '~' + row.name);
  try {
    await chmod(row.staged, 0o600);
    await rename(row.staged, destination);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await chmod(destination, 0o600);
  }
  row.done = true;
  await save();
  delivered++;
}
for (const line of listing.split('\n')) {
  const match = line.match(/^\/storage\/emulated\/0\/(.+) · ([^·]+) · ([^·]+)$/);
  if (!match) continue;
  const [, path, size, modified] = match;
  const name = basename(path);
  const folder = path.slice(0, path.lastIndexOf('/'));
  if (!folders.includes(folder) || !extensions.has(extname(name).toLowerCase())) continue;
  const key = createHash('sha256').update(JSON.stringify([path, size, modified])).digest('hex').slice(0, 24);
  if (state[key]?.done || state[key]?.transfer) continue;
  const staged = join(incoming, key + extname(name));
  const now = Date.now();
  if (!state[key]) {
    state[key] = { key, name, staged, firstSeenAt: now, transfer: null, done: false };
    await save();
    continue;
  }
  if (now - (state[key].firstSeenAt ?? 0) < 60_000) continue;
  const transfer = await call('pull', '--from', device, '--path', path, '--save', staged);
  state[key] = { key, name, staged, transfer: transfer.id, done: false };
  await save();
  queued++;
}
console.log(JSON.stringify({ queued, delivered }));
