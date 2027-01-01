import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, readJson } from './core.mjs';

export async function writeInput(dir, text) {
  const files = (await readdir(dir)).filter(file => /^input-.*\.json$/.test(file));
  const inputs = await Promise.all(files.map(file => readJson(join(dir, file))));
  const stamps = inputs.map(input => Date.parse(input?.createdAt)).filter(Number.isFinite);
  const last = stamps.length ? stamps.reduce((max, stamp) => Math.max(max, stamp)) : 0;
  const id = randomUUID();
  await atomicJson(join(dir, `input-${id}.json`), { id, text, createdAt: new Date(Math.max(Date.now(), last + 1)).toISOString() });
  return id;
}
