import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, readJson } from './core.mjs';

const FOLLOWUP_VERSION = 1;

export async function readFollowupTracking(dir) {
  const path = join(dir, 'followups.json');
  const record = await readJson(path);
  if (record !== undefined && record.version !== FOLLOWUP_VERSION) {
    throw new Error(`Follow-up tracking in ${path} is version ${record.version}; this Pi session supports version ${FOLLOWUP_VERSION}. Reload this Pi session to load the installed adapter.`);
  }
  return record;
}

export async function writeFollowupTracking(dir, { confirmed, stuck }) {
  const previous = await readFollowupTracking(dir);
  const record = { version: FOLLOWUP_VERSION, confirmed: [...new Set([...(previous?.confirmed || []), ...confirmed])], stuck };
  await atomicJson(join(dir, 'followups.json'), record);
  return record;
}

export async function reportedRequests(dir) {
  const files = (await readdir(dir)).filter(file => /^turn-.*\.json$/.test(file));
  const reports = await Promise.all(files.map(file => readJson(join(dir, file))));
  return new Set(reports.flatMap(report => report?.requests || []));
}

function deriveFollowups(inputs, tracking, reported) {
  const confirmed = new Set(tracking?.confirmed || []), stuck = new Set(tracking?.stuck || []);
  return inputs.filter(input => !reported.has(input.id)).map(input => ({
    request: input.id, state: confirmed.has(input.id) ? 'read' : stuck.has(input.id) ? 'unconfirmed' : 'unread',
    queuedAt: input.createdAt, text: input.text,
  }));
}

export async function unreportedFollowups(dir) {
  const files = (await readdir(dir)).filter(file => /^input-.*\.json$/.test(file));
  if (!files.length) return [];
  const inputs = await Promise.all(files.map(file => readJson(join(dir, file))));
  inputs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const [tracking, reported] = await Promise.all([readFollowupTracking(dir), reportedRequests(dir)]);
  return deriveFollowups(inputs, tracking, reported);
}

export async function writeInput(dir, text) {
  const files = (await readdir(dir)).filter(file => /^input-.*\.json$/.test(file));
  const inputs = await Promise.all(files.map(file => readJson(join(dir, file))));
  const stamps = inputs.map(input => Date.parse(input?.createdAt)).filter(Number.isFinite);
  const last = stamps.length ? stamps.reduce((max, stamp) => Math.max(max, stamp)) : 0;
  const id = randomUUID();
  await atomicJson(join(dir, `input-${id}.json`), { id, text, createdAt: new Date(Math.max(Date.now(), last + 1)).toISOString() });
  return id;
}
