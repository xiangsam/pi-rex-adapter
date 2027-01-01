import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile, stat, readdir } from 'node:fs/promises';
import { constants, openSync, writeSync, closeSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import adapter from '../src/index.mjs';
import { registerChild } from '../src/child.mjs';
import { prepareRun, atomicJson, readJson, exec, listRuns } from '../src/core.mjs';
import { withLayoutLock } from '../src/layout.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 300; i++) { if (await predicate()) return; await delay(10); }
  assert.fail('Timed out waiting for condition');
}
async function scanned(h) {
  const shown = h.updates.length;
  h.events.turn_end({ entries: [], context: { canContinue: false }, outcome: 'completed' }, h.ctx);
  await until(() => h.updates.length > shown);
}
async function fixture(t, rex = {}, activeTools) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-reliability-'));
  const root = join(dir, 'rex-adapter', 'parent');
  const events = {}, tools = {}, commands = {}, entries = [], updates = [], messages = [];
  const ctx = { cwd: dir, hasUI: true, isIdle: () => false, sessionManager: {
    getSessionDir: () => dir, getSessionId: () => 'parent', getEntries: () => entries, getBranch: () => entries,
  }, ui: { setWidget: (...a) => updates.push(a), setStatus: (...a) => updates.push(a), notify: (...a) => updates.push(a) } };
  const pi = { on: (n, f) => { events[n] = f; }, registerTool: tool => { tools[tool.name] = tool; },
    registerCommand: (n, c) => { commands[n] = c; }, getThinkingLevel: () => 'off',
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendMessage: m => { messages.push(m); entries.push({ type: 'custom_message', ...m }); },
  };
  if (activeTools) pi.getActiveTools = () => activeTools;
  adapter(pi, { rex });
  t.after(async () => { events.session_shutdown(); await delay(20); await rm(dir, { recursive: true, force: true }); });
  const call = (name, params, signal) => tools[name].execute('call', params, signal, undefined, ctx);
  const boundary = () => events.turn_end({ entries: [], context: { canContinue: true }, outcome: 'completed' }, ctx);
  return { dir, root, events, tools, commands, entries, updates, messages, ctx, call, boundary };
}
function inRex(t) {
  const previous = [process.env.REX_SESSION, process.env.REX_BLOCK];
  process.env.REX_SESSION = 'rex'; process.env.REX_BLOCK = 'parent';
  t.after(() => {
    for (const [i, key] of ['REX_SESSION', 'REX_BLOCK'].entries()) {
      if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
    }
  });
}
function overlays(h, scripts, screens = []) {
  h.ctx.ui.custom = async (factory) => {
    let result;
    const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {},
      { matches: (data, key) => data === key }, value => { result = value; });
    screens.push(component.render(84).join('\n'));
    const script = scripts.shift() || ['cancel'];
    for (const key of script) component.handleInput(`tui.select.${key}`);
    return result;
  };
}

test('unused session outside Rex/Tern registers no tools or commands and starts no directory, watcher or UI', async t => {
  const keys = ['REX_SESSION', 'REX_BLOCK', 'TERN_PANE', 'TERM_PROGRAM'];
  const previous = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const [i, key] of keys.entries()) if (previous[i] !== undefined) process.env[key] = previous[i];
  });
  const before = process.getActiveResourcesInfo().filter(x => x === 'FSEventWrap').length;
  const h = await fixture(t);
  assert.deepEqual(Object.keys(h.tools), []);
  assert.deepEqual(Object.keys(h.commands), []);
  await h.events.session_start({}, h.ctx);
  const updates = h.updates.length;
  for (let i = 0; i < 20; i++) assert.equal(h.boundary(), undefined);
  await delay(120);
  await assert.rejects(stat(h.root), { code: 'ENOENT' });
  assert.equal(h.updates.length, updates);
  assert.equal(process.getActiveResourcesInfo().filter(x => x === 'FSEventWrap').length, before);
  assert.deepEqual(Object.keys(h.tools), []);
  assert.deepEqual(Object.keys(h.commands), []);
});

test('outside Rex/Tern, resumed session with history delivers results and dynamically loads read-only tools, hiding them on clean sessions', async t => {
  const keys = ['REX_SESSION', 'REX_BLOCK', 'TERN_PANE', 'TERM_PROGRAM'];
  const previous = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const [i, key] of keys.entries()) if (previous[i] !== undefined) process.env[key] = previous[i];
  });
  let sessionId = 'clean-1';
  const h = await fixture(t, { inspect: async () => ({ window: 'w1' }) }, ['read', 'bash', 'tool_search']);
  h.ctx.sessionManager.getSessionId = () => sessionId;
  assert.deepEqual(Object.keys(h.tools), []);
  assert.deepEqual(Object.keys(h.commands), []);

  // Clean session: still zero tools registered.
  await h.events.session_start({}, h.ctx);
  assert.deepEqual(Object.keys(h.tools), []);
  assert.deepEqual(Object.keys(h.commands), []);

  // Resumed session with a completed agent handoff and a running shell job.
  sessionId = 'resumed-rex';
  const resumedRoot = join(h.dir, 'rex-adapter', sessionId);
  const agent = await prepareRun(resumedRoot, { kind: 'agent', name: 'review', task: 'check', block: 'b1', rexSession: 's1' }, '');
  await atomicJson(join(agent.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(agent.dir, 'result.json'), { text: 'Agent done', status: 'completed', sequence: 1 });
  await atomicJson(join(agent.dir, 'turn-1.json'), { text: 'Agent done', status: 'completed', sequence: 1 });
  const shell = await prepareRun(resumedRoot, { kind: 'shell', name: 'build', task: 'npm test', block: 'b2', rexSession: 's1' }, '');
  await writeFile(join(shell.dir, 'output.log'), 'running tests\n');

  await h.events.session_start({}, h.ctx);
  // Only read-only rex_tasks and bg_logs are dynamically loaded; no launch/control tools or slash commands.
  assert.deepEqual(Object.keys(h.tools).sort(), ['bg_logs', 'rex_tasks']);
  assert.equal(h.tools.rex_tasks.exposure, 'deferred');
  assert.equal(h.tools.bg_logs.exposure, 'deferred');
  assert.deepEqual(Object.keys(h.commands), []);
  // Delivery works automatically and omits rex_finish guidance outside Rex/Tern.
  const batch = h.boundary();
  assert.ok(batch?.entries?.length === 1);
  assert.match(batch.entries[0].content, /Agent done/);
  assert.doesNotMatch(batch.entries[0].content, /rex_finish/);
  // Read-only tools work on the resumed session.
  assert.equal((await h.call('rex_tasks', { id: agent.id })).details[0].name, 'review');
  assert.equal((await h.call('bg_logs', { id: shell.id })).details.output, 'running tests\n');

  // Switching to a clean session hides the previously registered read-only tools.
  sessionId = 'clean-2';
  await h.events.session_start({}, h.ctx);
  assert.equal(h.tools.rex_tasks.exposure, 'hidden');
  assert.equal(h.tools.bg_logs.exposure, 'hidden');

  // Switching back to the resumed session restores them.
  sessionId = 'resumed-rex';
  await h.events.session_start({}, h.ctx);
  assert.equal(h.tools.rex_tasks.exposure, 'deferred');
  assert.equal(h.tools.bg_logs.exposure, 'deferred');
});

test('Rex exposes only subagent, bg_run and rex_finish directly with prompt guidance; btw and controls stay deferred', async t => {
  inRex(t); const h = await fixture(t);
  assert.deepEqual(Object.values(h.tools).filter(tool => tool.exposure === 'direct').map(tool => tool.name).sort(),
    ['bg_run', 'rex_finish', 'subagent']);
  assert.equal(h.tools.btw.exposure, 'deferred');
  for (const name of ['bg_run', 'rex_finish', 'subagent']) {
    assert.ok(h.tools[name].promptSnippet, `${name} should define promptSnippet inside Rex`);
    assert.ok(h.tools[name].promptGuidelines?.some(rule => rule.includes(name)), `${name} guideline should explicitly name ${name}`);
  }
  assert.match(h.tools.bg_run.description, /bash/i);
  assert.match(h.tools.bg_run.promptGuidelines.join(' '), /timeout|nohup|bash/i);
});

test('explicit close of a forked BTW deletes session.jsonl while retaining result and run records', async t => {
  inRex(t);
  const h = await fixture(t, { control: async () => '' });
  const branch = [
    { id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'Context' } },
    { id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', content: 'Reply' } },
  ];
  const run = await prepareRun(h.root, { kind: 'btw', name: 'side', task: 'q', block: 'b-btw', rexSession: 'rex', cwd: h.dir }, '', { branch });
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { text: 'Answer', status: 'completed' });
  await h.events.session_start({}, h.ctx);
  const closed = await h.call('rex_control', { id: run.id, action: 'close' });
  assert.equal(closed.isError, undefined);
  assert.equal(closed.details.status, 'completed');
  assert.equal((await readJson(join(run.dir, 'run.json'))).sessionCleaned, true);
  await assert.rejects(stat(join(run.dir, 'session.jsonl')), { code: 'ENOENT' });
  assert.equal((await readJson(join(run.dir, 'result.json'))).text, 'Answer');
});

test('without tool discovery, controls become direct only while owned tasks need attention', async t => {
  inRex(t);
  const h = await fixture(t, {}, ['read', 'bash']);
  assert.equal(h.tools.rex_control.exposure, 'deferred');
  const run = await prepareRun(h.root, { kind: 'agent', name: 'review', task: 'review' }, '');
  await h.events.session_start({}, h.ctx);
  assert.equal(h.tools.rex_control.exposure, 'direct');
  await atomicJson(join(run.dir, 'run.json'), { ...run, closed: true, taskCompletedBeforeClose: true });
  h.boundary();
  await until(() => h.tools.rex_control.exposure === 'deferred');
});

test('already cancelled or lock-queued launch never opens a block', async t => {
  inRex(t); let opens = 0;
  const h = await fixture(t, { open: async () => { opens++; return 'block'; } });
  await h.events.session_start({}, h.ctx);
  const aborted = AbortSignal.abort();
  assert.equal((await h.call('bg_run', { command: 'true' }, aborted)).isError, true);
  let release, locked;
  const held = withLayoutLock(h.root, () => new Promise(resolve => { release = resolve; locked = true; }));
  await until(() => locked);
  const controller = new AbortController();
  const queued = h.call('bg_run', { command: 'true' }, controller.signal);
  controller.abort(); release(); await held;
  assert.equal((await queued).isError, true);
  assert.equal(opens, 0);
  assert.deepEqual(await listRuns(h.root), []);
});

test('cancellation after dispatch preserves uncertain creation and never retries', async t => {
  inRex(t); let opens = 0; const controller = new AbortController();
  const h = await fixture(t, { open: async (_run, _runner, signal) => {
    opens++; controller.abort(); signal.throwIfAborted();
  } });
  await h.events.session_start({}, h.ctx);
  const result = await h.call('bg_run', { command: 'printf hello' }, controller.signal);
  assert.equal(result.details.status, 'uncertain'); assert.equal(opens, 1);
  const [run] = await listRuns(h.root);
  assert.equal(run.name, 'printf hello'); assert.equal(run.closed, undefined);
});

test('CLI execution propagates abort to the subprocess', async () => {
  const controller = new AbortController();
  const pending = exec(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], controller.signal);
  controller.abort();
  await assert.rejects(pending, /abort/i);
});

test('slow shell cleanup does not block boundaries or delivery from another task', async t => {
  let release, started = false;
  const h = await fixture(t, { control: () => new Promise(resolve => { release = resolve; started = true; }) });
  const shell = await prepareRun(h.root, { kind: 'shell', name: 'done', task: 'true', block: 'shell' }, '');
  await atomicJson(join(shell.dir, 'exit.json'), { code: 0 });
  await atomicJson(join(shell.dir, 'result.json'), { status: 'completed', text: 'done' });
  const agent = await prepareRun(h.root, { kind: 'agent', name: 'review', task: 'review' }, '');
  h.entries.push({ type: 'custom_message', customType: 'rex_result', details: { receipts: [`${shell.id}/result.json`] } });
  await h.events.session_start({}, h.ctx);
  await until(() => started);
  t.after(() => release?.());
  assert.equal(h.boundary(), undefined); // A synchronous return while Rex close remains unresolved.
  await atomicJson(join(agent.dir, 'turn-z.json'), { text: 'independent result', status: 'completed', sequence: 1 });
  let batch;
  await until(() => Boolean(batch = h.boundary()));
  assert.match(batch.entries[0].content, /independent result/);
  assert.equal((await readJson(join(shell.dir, 'run.json'))).closed, undefined);
  release();
  await until(async () => (await readJson(join(shell.dir, 'run.json')))?.closed);
});

test('delivered closed history leaves the hot path and does not redraw on boundaries', async t => {
  const h = await fixture(t);
  const runs = await Promise.all(Array.from({ length: 60 }, (_, i) => prepareRun(h.root,
    { kind: 'shell', task: 'true', name: `old-${i}`, closed: true, completedBeforeClose: true }, '')));
  for (const run of runs) {
    await atomicJson(join(run.dir, 'exit.json'), { code: 0 });
    await atomicJson(join(run.dir, 'result.json'), { status: 'completed', text: 'x'.repeat(16000) });
  }
  h.entries.push({ type: 'custom_message', customType: 'rex_result', details: { receipts: runs.map(r => `${r.id}/result.json`) } });
  await h.events.session_start({}, h.ctx);
  const count = h.updates.length;
  // If cold records are reread, this corruption would surface a scan error/UI update.
  await writeFile(join(runs[0].dir, 'result.json'), '{');
  for (let i = 0; i < 10; i++) assert.equal(h.boundary(), undefined);
  await delay(150);
  assert.equal(h.updates.length, count);
});

test('restored multi-turn results follow report order, not random filenames', async t => {
  const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', name: 'review', task: 'review' }, '');
  await atomicJson(join(run.dir, 'turn-a.json'), { sequence: 200, status: 'completed', text: 'SECOND' });
  await atomicJson(join(run.dir, 'turn-z.json'), { sequence: 100, status: 'completed', text: 'FIRST' });
  await h.events.session_start({}, h.ctx);
  const message = h.boundary().entries[0];
  assert.ok(message.content.indexOf('FIRST') < message.content.indexOf('SECOND'));
  assert.deepEqual(message.details.results.map(r => r.order), [100, 200]);
});

test('BTW async rejection is not acknowledged, retries on reload, and persisted receipt prevents replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rex-input-'));
  const events = {}, entries = [], sent = [];
  let accept = false;
  const ctx = { isIdle: () => true, hasUI: false,
    sessionManager: { getEntries: () => entries, getBranch: () => [{ type: 'message' }] } };
  registerChild({ on: (n, f) => { events[n] = f; }, registerCommand() {},
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: text => {
      sent.push(text);
      // Pi's void API can return with no message persisted. Mimic that failure.
      if (accept) setImmediate(() => {
        entries.push({ type: 'message', message: { role: 'user', content: text } });
        events.message_end({ message: { role: 'user', content: text } });
      });
    },
  }, dir);
  t.after(async () => { events.session_shutdown(); await rm(dir, { recursive: true, force: true }); });
  await events.session_start({}, ctx);
  await atomicJson(join(dir, 'input-one.json'), { id: 'one', text: 'literal /question', createdAt: '1' });
  await until(() => sent.length === 1);
  await delay(1100); // Slow/ambiguous calls are not blindly sent twice.
  assert.equal(sent.length, 1);
  assert.equal(entries.filter(e => e.customType === 'rex_input').length, 0);
  accept = true;
  await events.session_start({}, ctx);
  await until(() => entries.some(e => e.customType === 'rex_input'));
  assert.equal(sent.length, 2);
  await events.session_start({}, ctx); await delay(1100);
  assert.equal(sent.length, 2);
});

test('unknown task exposes recovery instead of impossible controls; only explicit confirmation retires it', async t => {
  inRex(t); let opens = 0;
  const h = await fixture(t, { open: async run => { opens++; run.window = 'new'; return 'new-block'; } });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'unknown', task: 'review', rexSession: 'rex',
    layout: { role: 'agents', page: 1 }, status: 'uncertain' }, '');
  await h.events.session_start({}, h.ctx);
  const screens = [];
  overlays(h, [['down', 'confirm'], ['down', 'confirm'], ['cancel'], ['cancel'], ['cancel']], screens);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.doesNotMatch(screens[1], /Focus task|Close task/);
  assert.match(screens[1], /Confirm resource removed/);
  assert.equal((await readJson(join(run.dir, 'run.json'))).closed, undefined);
  overlays(h, [['down', 'confirm'], ['down', 'confirm'], ['down', 'confirm'], ['cancel']]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.equal((await readJson(join(run.dir, 'run.json'))).closed, true);
  const result = await h.call('subagent', { task: 'new review' });
  assert.equal(result.isError, undefined); assert.equal(opens, 1);
});

test('details and operation errors return to the selected task menu and list position', async t => {
  inRex(t);
  const h = await fixture(t, { control: async () => { throw new Error('offline'); } });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'review', task: 'task', block: 'block' }, '');
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await h.events.session_start({}, h.ctx);
  const screens = [];
  overlays(h, [['down', 'confirm'], ['confirm'], ['cancel'], ['down', 'confirm'], ['cancel'], ['cancel'], ['cancel']], screens);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.match(screens[3], /› View task and result/);
  assert.match(screens[4], /offline/);
  assert.match(screens[5], /› Focus task/);
  assert.match(screens[6], /› \[Agent\] review/);
});

test('close reports and persists the derived outcome, including repeat closes of older records', async t => {
  inRex(t);
  let closes = 0;
  const h = await fixture(t, { control: async run => {
    closes++;
    await atomicJson(join(run.dir, 'exit.json'), { code: null, error: 'SIGTERM' });
  } });
  await h.events.session_start({}, h.ctx);
  for (const outcome of ['completed', 'failed', 'interrupted']) {
    const run = await prepareRun(h.root, { kind: 'agent', name: outcome, block: 'block' }, '');
    await atomicJson(join(run.dir, 'run.json'), { ...run, status: 'running' });
    await atomicJson(join(run.dir, 'activity.json'), { task: outcome, process: 'idle' });
    await atomicJson(join(run.dir, 'result.json'), { status: outcome, text: outcome });
    const closed = await h.call('rex_control', { id: run.id, action: 'close' });
    assert.equal(closed.details.status, outcome);
    assert.equal(closed.details.taskState, outcome);
    assert.equal(closed.details.blockState, 'closed');
    assert.equal((await readJson(join(run.dir, 'run.json'))).status, outcome);
    // Older manifests can still have a stale status; a repeat close repairs it.
    const saved = await readJson(join(run.dir, 'run.json'));
    await atomicJson(join(run.dir, 'run.json'), { ...saved, status: 'running' });
    const repeated = await h.call('rex_control', { id: run.id, action: 'close' });
    const row = (await h.call('rex_tasks', {})).details.find(row => row.id === run.id);
    assert.equal(repeated.details.status, row.status);
    assert.equal((await readJson(join(run.dir, 'run.json'))).status, outcome);
  }
  assert.equal(closes, 3);
});

test('missing logs are a normal result; empty logs and real filesystem errors stay distinct', async t => {
  inRex(t);
  const h = await fixture(t);
  await h.events.session_start({}, h.ctx);
  for (const kind of ['agent', 'btw', 'shell']) {
    const run = await prepareRun(h.root, { kind, name: kind }, '');
    const missing = await h.call('bg_logs', { id: run.id });
    assert.equal(missing.isError, undefined);
    assert.equal(missing.details.logAvailable, false);
    assert.equal(missing.details.output, '');
    assert.match(missing.details.note, /No output log/);
    assert.doesNotMatch(missing.details.note, /ENOENT/);
    await writeFile(join(run.dir, 'output.log'), '');
    assert.deepEqual((await h.call('bg_logs', { id: run.id })).details, { output: '', logAvailable: true });
    await rm(join(run.dir, 'output.log'));
    await mkdir(join(run.dir, 'output.log'));
    assert.equal((await h.call('bg_logs', { id: run.id })).isError, true);
  }
});

test('task queries accept an optional owned ID and inspect only that task', async t => {
  inRex(t);
  const inspected = [];
  const h = await fixture(t, { inspect: async run => { inspected.push(run.id); return { window: 'window' }; } });
  await h.events.session_start({}, h.ctx);
  const one = await prepareRun(h.root, { kind: 'agent', name: 'one', block: 'one' }, '');
  await prepareRun(h.root, { kind: 'agent', name: 'two', block: 'two' }, '');
  assert.equal(h.tools.rex_tasks.parameters.properties.id.type, 'string');
  assert.deepEqual(h.tools.rex_tasks.parameters.required, []);
  const selected = await h.call('rex_tasks', { id: one.id });
  assert.deepEqual(selected.details.map(row => row.id), [one.id]);
  assert.deepEqual(inspected, [one.id]);
  assert.equal((await h.call('rex_tasks', { id: '../other' })).isError, true);
  assert.equal((await h.call('rex_tasks', { id: '00000000-0000-0000-0000-000000000000' })).isError, true);
  assert.equal((await h.call('rex_tasks', {})).details.length, 2);
});

test('finish explains failed and interrupted outcomes without silently closing them', async t => {
  inRex(t);
  let closes = 0;
  const h = await fixture(t, { control: async () => { closes++; } });
  await h.events.session_start({}, h.ctx);
  for (const outcome of ['failed', 'interrupted']) {
    const run = await prepareRun(h.root, { kind: 'agent', name: outcome, block: 'block' }, '');
    await atomicJson(join(run.dir, 'activity.json'), { task: outcome, process: 'idle' });
    await atomicJson(join(run.dir, 'result.json'), { status: outcome });
    const response = await h.call('rex_finish', { id: run.id });
    assert.equal(response.isError, true);
    assert.match(response.details.error, new RegExp(`task=${outcome}`));
    assert.match(response.details.error, /process=idle/);
    assert.match(response.details.error, /rex_control.*close/);
    assert.equal((await readJson(join(run.dir, 'run.json'))).closed, undefined);
  }
  assert.equal(closes, 0);
});

test('repeated task-manager commands share one panel and a later invocation can reopen it', async t => {
  inRex(t);
  const h = await fixture(t);
  await h.events.session_start({}, h.ctx);
  const overlays = [];
  h.ctx.ui.custom = factory => new Promise(resolve => {
    overlays.push(factory({ terminal: { rows: 24 }, requestRender() {} }, {},
      { matches: (data, key) => data === key }, resolve));
  });
  const first = h.commands['rex-tasks'].handler('', h.ctx);
  const repeated = h.commands['rex-tasks'].handler('', h.ctx);
  await until(() => overlays.length > 0);
  await delay(20);
  const opened = overlays.length;
  // Always settle all panels, including the duplicate created by the old code.
  for (const overlay of overlays) overlay.handleInput('tui.select.cancel');
  await Promise.all([first, repeated]);
  assert.equal(opened, 1);
  const reopened = h.commands['rex-tasks'].handler('', h.ctx);
  await until(() => overlays.length === 2);
  overlays[1].handleInput('tui.select.cancel');
  await reopened;
});

async function childFixture(t, { kind = 'agent', entries = [], hasUI = false, idle = true, run = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-child-tracking-'));
  const events = {}, sent = [], notices = [];
  const ctx = { cwd: dir, hasUI, isIdle: () => idle, sessionManager: {
    getEntries: () => entries, getBranch: () => [{ type: 'message' }],
  }, ui: { notify: (...args) => notices.push(args), setStatus() {}, setWidget() {} } };
  if (run) await atomicJson(join(dir, 'run.json'), { kind, interactive: kind === 'agent', inputProtocol: 1, cwd: dir });
  const pi = { on: (name, handler) => { events[name] = handler; }, registerCommand() {},
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: (text, options) => sent.push({ text, options }),
  };
  registerChild(pi, dir);
  t.after(async () => { await events.session_shutdown(); await delay(20); await rm(dir, { recursive: true, force: true }); });
  return { dir, events, sent, notices, entries, ctx, pi };
}
const tracking = (confirmed = [], stuck = []) => ({ version: 1, confirmed, stuck });
const queueChildInput = (dir, id, text = id) => atomicJson(join(dir, `input-${id}.json`), { id, text, createdAt: id });
function storeChildMessage(h, text) {
  h.entries.push({ type: 'message', message: { role: 'user', content: text } });
  h.events.message_end({ message: { role: 'user', content: text } });
}
async function childTurns(dir) {
  return Promise.all((await readdir(dir)).filter(name => /^turn-.*\.json$/.test(name)).map(name => readJson(join(dir, name))));
}

async function roundTripFixture(t) {
  inRex(t);
  const parent = await fixture(t, { process: async () => ({}), inspect: async () => ({ window: 'window' }) });
  const run = await prepareRun(parent.root, { kind: 'agent', name: 'worker', task: 'work', block: 'block', rexSession: 'rex', cwd: parent.dir }, '');
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed', text: 'prior', sequence: Date.now() - 100 });
  const events = {}, entries = [], sent = [];
  let idle = true;
  const ctx = { cwd: parent.dir, hasUI: false, isIdle: () => idle,
    sessionManager: { getEntries: () => entries, getBranch: () => entries } };
  registerChild({ on: (name, handler) => { events[name] = handler; }, registerCommand() {},
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: (text, options) => sent.push({ text, options }),
  }, run.dir);
  t.after(async () => { await events.session_shutdown(); });
  await events.session_start({}, ctx);
  await parent.events.session_start({}, parent.ctx);
  return { parent, run, events, entries, sent, ctx, setIdle: value => { idle = value; } };
}
async function settleRoundTrip(h, text) {
  h.entries.push({ type: 'message', message: { role: 'user', content: text } });
  h.events.message_end({ message: { role: 'user', content: text } });
  h.entries.push({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'child answer' }] } });
  await h.events.agent_settled({ aborted: false }, h.ctx);
}
async function roundTripDelivery(h) {
  let batch;
  await until(() => Boolean(batch = h.parent.boundary()));
  return batch.entries[0];
}

test('real adapter and child round trip exact whitespace for single and busy messages', async t => {
  const h = await roundTripFixture(t), single = '  first\n  indented\n';
  const first = await h.parent.call('rex_followup', { id: h.run.id, text: single });
  assert.equal(first.details.status, 'queued');
  assert.equal((await readJson(join(h.run.dir, `input-${first.details.request}.json`))).text, single);
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].text, single);
  await settleRoundTrip(h, single);
  await until(async () => (await readJson(join(h.run.dir, 'followups.json'))).confirmed.includes(first.details.request));
  const delivery = await roundTripDelivery(h);
  assert.match(delivery.content, new RegExp(first.details.request));
  h.parent.entries.push(delivery);
  h.setIdle(false);
  const one = '  next\n', two = '\n  last\n';
  const a = await h.parent.call('rex_followup', { id: h.run.id, text: one });
  const b = await h.parent.call('rex_followup', { id: h.run.id, text: two });
  assert.equal((await readJson(join(h.run.dir, `input-${a.details.request}.json`))).text, one);
  assert.equal((await readJson(join(h.run.dir, `input-${b.details.request}.json`))).text, two);
  await delay(1100);
  assert.equal(h.sent.length, 1);
  h.setIdle(true);
  await until(() => h.sent.length === 2);
  assert.equal(h.sent[1].text, `${one}\n\n${two}`);
  await settleRoundTrip(h, h.sent[1].text);
  const next = await roundTripDelivery(h);
  assert.match(next.content, new RegExp(a.details.request)); assert.match(next.content, new RegExp(b.details.request));
});

test('slash follow-up reaches child unchanged without template expansion', async t => {
  const h = await roundTripFixture(t), text = '/review\n  indented\n';
  const result = await h.parent.call('rex_followup', { id: h.run.id, text });
  assert.equal(result.details.status, 'queued');
  assert.equal((await readJson(join(h.run.dir, `input-${result.details.request}.json`))).text, text);
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].text, text); assert.equal(h.sent[0].options.expandPromptTemplates, false);
});

test('busy combined follow-up produces one later receipt in order', async t => {
  const h = await roundTripFixture(t);
  h.setIdle(false);
  const a = await h.parent.call('rex_followup', { id: h.run.id, text: ' first\n' });
  const b = await h.parent.call('rex_followup', { id: h.run.id, text: ' second\n' });
  await delay(1100);
  assert.equal(h.sent.length, 0);
  h.entries.push({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'earlier turn' }] } });
  await h.events.agent_settled({ aborted: false }, h.ctx);
  const earlier = await roundTripDelivery(h);
  h.parent.entries.push(earlier);
  h.setIdle(true);
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].text, ' first\n\n\n second\n');
  await settleRoundTrip(h, h.sent[0].text);
  const later = await roundTripDelivery(h);
  assert.equal(earlier.details.receipts.length, 1); assert.equal(later.details.receipts.length, 1);
  assert.ok(earlier.details.results[0].order < later.details.results[0].order);
  const turns = (await childTurns(h.run.dir)).sort((x, y) => x.sequence - y.sequence);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].requests, []);
  assert.deepEqual(turns[1].requests, [a.details.request, b.details.request]);
  assert.match(later.content, new RegExp(a.details.request)); assert.match(later.content, new RegExp(b.details.request));
});

test('outside-host handoff includes unreported state without naming tools', async t => {
  const keys = ['REX_SESSION', 'REX_BLOCK', 'TERN_PANE', 'TERM_PROGRAM'], previous = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  t.after(() => { for (const [i, key] of keys.entries()) if (previous[i] !== undefined) process.env[key] = previous[i]; });
  const h = await fixture(t), run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'turn-one.json'), { status: 'completed', text: 'REPORT BODY' });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.match(content, /one \(unread\)/); assert.doesNotMatch(content, /rex_finish|rex_followup/);
});

test('outside-host failed handoff preserves text without naming tools', async t => {
  const keys = ['REX_SESSION', 'REX_BLOCK', 'TERN_PANE', 'TERM_PROGRAM'], previous = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  t.after(() => { for (const [i, key] of keys.entries()) if (previous[i] !== undefined) process.env[key] = previous[i]; });
  const h = await fixture(t), run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  await atomicJson(join(run.dir, 'turn-one.json'), { status: 'failed', text: 'FAILED BODY' });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.match(content, /FAILED BODY/); assert.doesNotMatch(content, /rex_finish|rex_followup/);
});

test('task manager shows finish refusal for unread request in state form', async t => {
  inRex(t);
  const h = await fixture(t, { control: async () => {} });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed', text: 'done' });
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  const screens = [];
  overlays(h, [['down', 'confirm'], ['down', 'down', 'confirm'], ['cancel'], ['cancel'], ['cancel']], screens);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.match(screens.join('\n'), /one \(unread\)/);
});

test('tracking helpers preserve unsupported and malformed records and union confirmations', async t => {
  const h = await childFixture(t);
  const { readFollowupTracking, writeFollowupTracking } = await import('../src/inbox.mjs');
  const path = join(h.dir, 'followups.json');
  assert.equal(await readFollowupTracking(h.dir), undefined);
  for (const bytes of ['{"version":2,"confirmed":[],"stuck":[]}', '{"confirmed":[],"stuck":[]}', '{']) {
    await writeFile(path, bytes);
    const expected = bytes === '{' ? SyntaxError : new RegExp(`Follow-up tracking in .* is version ${bytes.includes(':2') ? '2' : 'undefined'}; this Pi session supports version 1\\. Reload this Pi session to load the installed adapter\\.`);
    await assert.rejects(readFollowupTracking(h.dir), expected);
    await assert.rejects(writeFollowupTracking(h.dir, tracking(['new'])), expected);
    assert.equal(await readFile(path, 'utf8'), bytes);
  }
  await atomicJson(path, tracking(['old'], ['stale']));
  assert.deepEqual(await writeFollowupTracking(h.dir, tracking(['new'], ['current'])), tracking(['old', 'new'], ['current']));
  assert.deepEqual(await readFollowupTracking(h.dir), tracking(['old', 'new'], ['current']));
});

test('child session start unions persisted and session confirmations and clears stuck', async t => {
  const entries = [{ type: 'custom', customType: 'rex_input', data: { ids: ['session'] } }];
  const h = await childFixture(t, { entries });
  await atomicJson(join(h.dir, 'followups.json'), tracking(['persisted'], ['old']));
  await h.events.session_start({}, h.ctx);
  assert.deepEqual(await readJson(join(h.dir, 'followups.json')), tracking(['persisted', 'session'], []));
});

for (const kind of ['agent', 'btw']) test(`${kind} reports unreadable tracking and resumes pickup after repair`, async t => {
  const h = await childFixture(t, { kind, hasUI: true });
  const path = join(h.dir, 'followups.json');
  const unhandled = [];
  const listener = error => unhandled.push(error);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  await writeFile(path, '{');
  await queueChildInput(h.dir, 'one', 'waiting');
  await h.events.session_start({}, h.ctx);
  await delay(2200);
  assert.deepEqual(h.sent, []);
  assert.ok(h.notices.some(([message]) => message.startsWith('Rex input:')));
  await rm(path);
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].text, 'waiting');
  assert.deepEqual(await readJson(path), tracking());
  assert.deepEqual(unhandled, []);
});

for (const [label, bytes] of [
  ['malformed', '{'], ['version 2', '{"version":2,"confirmed":[],"stuck":[]}'],
  ['missing version', '{"confirmed":[],"stuck":[]}'],
]) test(`child holds input and preserves ${label} tracking across session start`, async t => {
  const h = await childFixture(t);
  const path = join(h.dir, 'followups.json');
  await writeFile(path, bytes);
  await queueChildInput(h.dir, 'one', 'waiting');
  await h.events.session_start({}, h.ctx);
  await delay(2200);
  assert.deepEqual(h.sent, []);
  assert.equal(await readFile(path, 'utf8'), bytes);
});

test('fresh child session skips durable confirmations', async t => {
  const h = await childFixture(t);
  await atomicJson(join(h.dir, 'followups.json'), tracking(['one']));
  await queueChildInput(h.dir, 'one', 'already received');
  await h.events.session_start({}, h.ctx);
  await delay(2200);
  assert.deepEqual(h.sent, []);
});

for (const reason of ['new', 'resume', 'fork', 'reload']) test(`fresh child ${reason} skips confirmed input`, async t => {
  const h = await childFixture(t);
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one', 'confirmed text');
  await until(() => h.sent.length === 1);
  storeChildMessage(h, h.sent[0].text);
  await until(() => h.entries.some(entry => entry.customType === 'rex_input'));
  await h.events.session_shutdown({ reason });
  const next = {}, sent = [], entries = [];
  registerChild({ on: (name, handler) => { next[name] = handler; }, registerCommand() {},
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: text => sent.push(text),
  }, h.dir);
  const ctx = { ...h.ctx, sessionManager: { getEntries: () => entries, getBranch: () => [{ type: 'message' }] } };
  t.after(async () => { await next.session_shutdown(); });
  await next.session_start({}, ctx);
  await delay(2200);
  assert.deepEqual(sent, []);
});

for (const hasUI of [false, true]) test(`stuck retry persists and confirmation clears it (UI ${hasUI})`, { timeout: 20000 }, async t => {
  const h = await childFixture(t, { hasUI });
  await atomicJson(join(h.dir, 'followups.json'), tracking(['C'], ['F']));
  await queueChildInput(h.dir, 'F'); await queueChildInput(h.dir, 'G');
  await h.events.session_start({}, h.ctx);
  assert.deepEqual(await readJson(join(h.dir, 'followups.json')), tracking(['C'], []));
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].text, 'F\n\nG');
  await delay(10500);
  await until(async () => (await readJson(join(h.dir, 'followups.json')))?.stuck.length === 2);
  assert.deepEqual((await readJson(join(h.dir, 'followups.json'))).stuck, ['F', 'G']);
  storeChildMessage(h, h.sent[0].text);
  await until(async () => (await readJson(join(h.dir, 'followups.json')))?.confirmed.includes('G'));
  assert.deepEqual(await readJson(join(h.dir, 'followups.json')), tracking(['C', 'F', 'G'], []));
});

test('headless child retains stuck attempt and blocks later input', { timeout: 20000 }, async t => {
  const h = await childFixture(t);
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'first');
  await until(() => h.sent.length === 1);
  await delay(10500);
  await queueChildInput(h.dir, 'second');
  await delay(2200);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(await readJson(join(h.dir, 'followups.json')), tracking([], ['first']));
});

test('failed confirmation write holds the next input until repair', async t => {
  const h = await childFixture(t);
  const path = join(h.dir, 'followups.json'), unhandled = [];
  const listener = error => unhandled.push(error); process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one'); await until(() => h.sent.length === 1);
  await writeFile(path, '{'); await queueChildInput(h.dir, 'two');
  storeChildMessage(h, 'one'); await delay(2200);
  assert.equal(h.sent.length, 1);
  await rm(path); await until(() => h.sent.length === 2);
  assert.deepEqual((await readJson(path)).confirmed, ['one']);
  assert.deepEqual(unhandled, []);
});

test('failed stuck record write retries after repair without unhandled rejection', { timeout: 20000 }, async t => {
  const h = await childFixture(t);
  const path = join(h.dir, 'followups.json'), unhandled = [];
  const listener = error => unhandled.push(error); process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one'); await until(() => h.sent.length === 1);
  await writeFile(path, '{'); await delay(10500); await rm(path);
  await delay(1200);
  assert.deepEqual(await readJson(path), tracking([], ['one']));
  assert.deepEqual(unhandled, []);
});

test('shutdown waits for a confirmation write', async t => {
  const h = await childFixture(t);
  await atomicJson(join(h.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx); await queueChildInput(h.dir, 'one');
  await until(() => h.sent.length === 1); storeChildMessage(h, 'one'); await delay(0);
  await h.events.session_shutdown();
  assert.deepEqual(JSON.parse(readFileSync(join(h.dir, 'followups.json'), 'utf8')).confirmed, ['one']);
});

test('unawaited shutdown preserves confirmations across a new session', async t => {
  const h = await childFixture(t);
  await atomicJson(join(h.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx); await queueChildInput(h.dir, 'one');
  await until(() => h.sent.length === 1); storeChildMessage(h, 'one'); await delay(0);
  const shutdown = h.events.session_shutdown();
  h.entries.push({ type: 'custom', customType: 'rex_input', data: { ids: ['two'] } });
  await h.events.session_start({}, h.ctx); await shutdown;
  assert.deepEqual((await readJson(join(h.dir, 'followups.json'))).confirmed, ['one', 'two']);
});

async function fifoWriter(path, stopped = () => false) {
  for (let i = 0; i < 300; i++) {
    if (stopped()) return undefined;
    try { return openSync(path, constants.O_WRONLY | constants.O_NONBLOCK); }
    catch (error) { if (error.code !== 'ENXIO') throw error; }
    await delay(10);
  }
  assert.fail('Timed out waiting for FIFO reader');
}
function unblockFifo(path) {
  try {
    if (!lstatSync(path).isFIFO()) return;
    const fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
    try { writeSync(fd, JSON.stringify(tracking())); } finally { closeSync(fd); }
  } catch (error) {
    if (!['ENOENT', 'ENXIO', 'EPIPE'].includes(error.code)) throw error;
  }
}
async function replaceWithFifo(path) { await rm(path, { force: true }); execFileSync('mkfifo', [path]); }

test('in-flight and malformed record writes hold later inputs', { timeout: 15000 }, async t => {
  const h = await childFixture(t), path = join(h.dir, 'followups.json');
  try {
    await h.events.session_start({}, h.ctx); await queueChildInput(h.dir, 'one');
    await until(() => h.sent.length === 1); await replaceWithFifo(path);
    await queueChildInput(h.dir, 'two'); storeChildMessage(h, 'one');
    await delay(2200); assert.equal(h.sent.length, 1);
    let fd = await fifoWriter(path); writeSync(fd, '{'); closeSync(fd);
    await delay(2200); assert.equal(h.sent.length, 1);
    fd = await fifoWriter(path); writeSync(fd, JSON.stringify(tracking())); closeSync(fd);
    await until(() => h.sent.length === 2);
    assert.deepEqual((await readJson(path)).confirmed, ['one']);
  } finally { unblockFifo(path); }
});

test('shutdown flushes confirmation queued behind a held session-start write', { timeout: 10000 }, async t => {
  const entries = [{ type: 'custom', customType: 'rex_input_attempt', data: { ids: ['one'], text: 'one' } }];
  const h = await childFixture(t, { entries, idle: false }), path = join(h.dir, 'followups.json');
  let fd;
  try {
    await replaceWithFifo(path);
    let started = false;
    const start = h.events.session_start({}, h.ctx).then(() => { started = true; });
    await delay(50); assert.equal(started, false);
    fd = await fifoWriter(path);
    storeChildMessage(h, 'one');
    await until(() => entries.some(entry => entry.customType === 'rex_input'));
    const shutdown = h.events.session_shutdown();
    writeSync(fd, JSON.stringify(tracking())); closeSync(fd); fd = undefined;
    await shutdown; await start;
    assert.deepEqual((await readJson(path)).confirmed, ['one']);
  } finally { if (fd !== undefined) { writeSync(fd, JSON.stringify(tracking())); closeSync(fd); } unblockFifo(path); }
});

test('confirmation during inbox reads holds pickup until the record is current', { timeout: 12000 }, async t => {
  const entries = [{ type: 'custom', customType: 'rex_input_attempt', data: { ids: ['one'], text: 'one' } }];
  const h = await childFixture(t, { entries, run: false }), path = join(h.dir, 'followups.json');
  let armed = false, settled, fd;
  h.ctx.isIdle = () => {
    if (armed) {
      armed = false; entries.push({ type: 'message', message: { role: 'user', content: 'one' } });
      settled = h.events.agent_settled({}, h.ctx);
    }
    return true;
  };
  const seen = [];
  h.pi.sendUserMessage = text => {
    const record = lstatSync(path).isFIFO() ? 'held' : JSON.parse(readFileSync(path, 'utf8'));
    seen.push({ text, record });
  };
  try {
    await queueChildInput(h.dir, 'one'); await queueChildInput(h.dir, 'two');
    await h.events.session_start({}, h.ctx); await replaceWithFifo(path); armed = true;
    fd = await fifoWriter(path, () => seen.length > 0);
    assert.deepEqual(seen, []);
    await delay(2200);
    assert.deepEqual(seen, []);
    writeSync(fd, JSON.stringify(tracking())); closeSync(fd); fd = undefined;
    await until(() => seen.length === 1);
    assert.equal(seen[0].text, 'two'); assert.deepEqual(seen[0].record.confirmed, ['one']);
    await settled;
  } finally { if (fd !== undefined) { writeSync(fd, JSON.stringify(tracking())); closeSync(fd); } unblockFifo(path); }
});

test('child reports only confirmed request IDs not already reported', async t => {
  const entries = [{ type: 'custom', customType: 'rex_input', data: { ids: ['old', 'new'] } }];
  const h = await childFixture(t, { entries });
  await atomicJson(join(h.dir, 'turn-earlier.json'), { requests: ['old'] });
  await atomicJson(join(h.dir, 'turn-legacy.json'), { text: 'older report' });
  await h.events.session_start({}, h.ctx); await h.events.agent_settled({}, h.ctx);
  const reports = await childTurns(h.dir);
  assert.deepEqual(reports.find(report => report.status === 'completed').requests, ['new']);
  assert.equal((await readJson(join(h.dir, 'result.json'))).requests, undefined);
});

for (const status of ['completed', 'failed', 'interrupted']) test(`consumed request appears in ${status} report`, async t => {
  const entries = [{ type: 'custom', customType: 'rex_input', data: { ids: ['one'] } }];
  const h = await childFixture(t, { entries });
  h.ctx.sessionManager.getBranch = () => [{ type: 'message', message: { role: 'assistant', content: 'answer', stopReason: status === 'failed' ? 'error' : 'stop' } }];
  await h.events.session_start({}, h.ctx); await h.events.agent_settled({ aborted: status === 'interrupted' }, h.ctx);
  const [report] = await childTurns(h.dir);
  assert.equal(report.status, status); assert.deepEqual(report.requests, ['one']);
});

test('fresh child attributes durable confirmed request without session entries', async t => {
  const h = await childFixture(t);
  await atomicJson(join(h.dir, 'followups.json'), tracking(['one']));
  await h.events.session_start({}, h.ctx); await h.events.agent_settled({}, h.ctx);
  assert.deepEqual((await childTurns(h.dir))[0].requests, ['one']);
});

test('settled handler hold attributes a waiting input to the next turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rex-settle-'));
  const handlers = {}, entries = [], queued = [];
  let release, dispatching = false;
  const held = new Promise(resolve => { release = resolve; });
  const ctx = { cwd: dir, hasUI: false, isIdle: () => true, sessionManager: {
    getEntries: () => entries, getBranch: () => [{ type: 'message' }],
  } };
  const pi = { on: (name, handler) => { (handlers[name] ||= []).push(handler); }, registerCommand() {},
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: (text, options) => { assert.equal(dispatching, true); queued.push({ text, options }); },
  };
  pi.on('agent_settled', async () => { await held; });
  await atomicJson(join(dir, 'run.json'), { kind: 'agent', interactive: true, inputProtocol: 1, cwd: dir });
  registerChild(pi, dir);
  async function dispatch(name, event = {}) {
    if (name === 'agent_settled') dispatching = true;
    for (const handler of handlers[name] || []) await handler(event, ctx);
    if (name === 'agent_settled') {
      dispatching = false;
      for (const message of queued.splice(0)) {
        await dispatch('agent_start');
        entries.push({ type: 'message', message: { role: 'user', content: message.text } });
        await dispatch('message_end', { message: { role: 'user', content: message.text } });
      }
    }
  }
  t.after(async () => { release(); await dispatch('session_shutdown'); await rm(dir, { recursive: true, force: true }); });
  await dispatch('session_start');
  const settling = dispatch('agent_settled');
  try {
    await queueChildInput(dir, 'one');
    await delay(1100);
    await until(() => entries.some(entry => entry.customType === 'rex_input_attempt'));
    assert.deepEqual((await childTurns(dir)), []);
    assert.deepEqual(queued, [{ text: 'one', options: { expandPromptTemplates: false } }]);
    release(); await settling;
    assert.deepEqual((await childTurns(dir))[0].requests, []);
    await until(() => entries.some(entry => entry.customType === 'rex_input'));
    await dispatch('agent_settled');
    assert.deepEqual((await childTurns(dir)).sort((a, b) => a.sequence - b.sequence).map(report => report.requests), [[], ['one']]);
  } finally { release(); }
});

test('settling report omits a confirmation made while its handler reads earlier reports', { timeout: 10000 }, async t => {
  const entries = [{ type: 'custom', customType: 'rex_input_attempt', data: { ids: ['one'], text: 'one' } }];
  const h = await childFixture(t, { entries, idle: false }), held = join(h.dir, 'turn-held.json');
  let fd;
  try {
    await h.events.session_start({}, h.ctx);
    execFileSync('mkfifo', [held]);
    const settling = h.events.agent_settled({}, h.ctx);
    fd = await fifoWriter(held);
    storeChildMessage(h, 'one');
    await until(() => entries.some(entry => entry.customType === 'rex_input'));
    writeSync(fd, '{}'); closeSync(fd); fd = undefined;
    await settling; await rm(held);
    assert.deepEqual((await childTurns(h.dir)).map(report => report.requests), [[]]);
    await h.events.agent_settled({}, h.ctx);
    assert.deepEqual((await childTurns(h.dir)).sort((a, b) => a.sequence - b.sequence).map(report => report.requests), [[], ['one']]);
  } finally { if (fd !== undefined) { writeSync(fd, '{}'); closeSync(fd); } await rm(held, { force: true }); }
});

test('interrupted first turn permits a waiting input once', async t => {
  const h = await childFixture(t);
  h.ctx.sessionManager.getBranch = () => [];
  await queueChildInput(h.dir, 'one'); await h.events.session_start({}, h.ctx);
  await delay(2200); assert.deepEqual(h.sent, []);
  await h.events.agent_settled({ aborted: true }, h.ctx);
  assert.equal((await childTurns(h.dir))[0].status, 'interrupted');
  await until(() => h.sent.length === 1);
  assert.deepEqual(h.sent[0], { text: 'one', options: { expandPromptTemplates: false } });
  await delay(1100); assert.equal(h.sent.length, 1);
});

test('followup tool follows control exposure and discovery', async t => {
  inRex(t);
  const active = ['read'];
  const h = await fixture(t, {}, active);
  assert.ok(h.tools.rex_followup);
  assert.equal(h.tools.rex_followup.exposure, 'deferred');
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  await h.events.session_start({}, h.ctx);
  assert.equal(h.tools.rex_followup.exposure, 'direct');
  await atomicJson(join(run.dir, 'run.json'), { ...run, closed: true });
  h.boundary();
  await until(() => h.tools.rex_followup.exposure === 'deferred');
  active.push('tool_search');
  await atomicJson(join(run.dir, 'run.json'), run);
  await h.events.session_start({}, h.ctx);
  assert.equal(h.tools.rex_followup.exposure, 'deferred');
});

for (const action of ['close', 'finish']) for (const first of ['send', 'control']) test(`followup and ${action} serialize with ${first} first`, async t => {
  inRex(t); let release, entered = false, processCalls = 0, closeCalls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const h = await fixture(t, {
    process: async () => { processCalls++; if (first === 'send') { entered = true; await gate; } return { last_exit: null }; },
    control: async () => { closeCalls++; if (first === 'control') { entered = true; await gate; } },
  });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block', rexSession: 'rex' }, '');
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx);
  const send = () => h.call('rex_followup', { id: run.id, text: 'hello' });
  const control = () => action === 'finish' ? h.call('rex_finish', { id: run.id }) : h.call('rex_control', { id: run.id, action });
  try {
    const earlier = first === 'send' ? send() : control();
    await until(() => entered);
    const later = first === 'send' ? control() : send();
    await delay(30);
    assert.equal(first === 'send' ? closeCalls : processCalls, 0);
    release();
    const [a, b] = await Promise.all([earlier, later]);
    if (first === 'send') {
      assert.equal(a.isError, undefined);
      if (action === 'finish') { assert.equal(b.isError, true); assert.match(b.details.error, /Unreported follow-ups/); }
      else assert.equal(b.details.discarded[0].request, a.details.request);
    } else {
      assert.equal(a.isError, undefined);
      assert.equal(b.isError, true); assert.match(b.details.error, /is closed/);
      assert.equal(processCalls, 0);
    }
  } finally { release(); }
});

test('followups accept live failed, interrupted and starting agents only after tracking exists', async t => {
  inRex(t); const h = await fixture(t, { process: async () => ({ last_exit: null }) });
  const runs = [];
  for (const state of ['failed', 'interrupted', 'running']) {
    const run = await prepareRun(h.root, { kind: 'agent', task: state, block: state, rexSession: 'rex' }, '');
    await atomicJson(join(run.dir, 'activity.json'), { task: state, process: 'running' });
    runs.push(run);
  }
  await h.events.session_start({}, h.ctx);
  const initial = await h.call('rex_followup', { id: runs[2].id, text: 'hello' });
  assert.equal(initial.isError, true);
  assert.deepEqual((await readdir(runs[2].dir)).filter(file => file.startsWith('input-')), []);
  const requests = [];
  for (const run of runs) {
    await atomicJson(join(run.dir, 'followups.json'), tracking());
    const result = await h.call('rex_followup', { id: run.id, text: 'hello' });
    assert.equal(result.isError, undefined);
    assert.equal((await readJson(join(run.dir, `input-${result.details.request}.json`))).text, 'hello');
    requests.push(result.details.request);
  }
  assert.equal(new Set(requests).size, 3);
});

for (const outcome of ['exit', 'missing', 'transport']) test(`followup process probe handles ${outcome} without queueing`, async t => {
  inRex(t);
  const h = await fixture(t, { process: async run => {
    if (outcome === 'exit') return { last_exit: { exit_code: 7 } };
    if (outcome === 'missing') throw Object.assign(new Error('missing'), { code: 'REX_BLOCK_NOT_FOUND', block: run.block, rexSession: run.rexSession });
    throw new Error('transport unavailable');
  } });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work', runtime: 'direct-pi', block: 'block', rexSession: 'rex' }, '');
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'prior', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  const before = await readFile(join(run.dir, 'run.json'), 'utf8');
  const result = await h.call('rex_followup', { id: run.id, text: 'new' });
  assert.equal(result.isError, true);
  assert.match(result.details.error, outcome === 'exit' ? /has exited/ : outcome === 'missing' ? /is closed/ : /transport unavailable/);
  assert.deepEqual((await readdir(run.dir)).filter(file => file.startsWith('input-')), ['input-one.json']);
  await delay(30);
  const batch = h.boundary();
  if (outcome === 'transport') {
    assert.equal(await readFile(join(run.dir, 'run.json'), 'utf8'), before);
    assert.equal(await readJson(join(run.dir, 'exit.json')), undefined);
    assert.equal(batch, undefined);
    await delay(250);
    assert.equal(h.boundary(), undefined);
  } else {
    assert.equal((await readJson(join(run.dir, 'run.json'))).closed === true, outcome === 'missing');
    if (outcome === 'exit') assert.equal((await readJson(join(run.dir, 'exit.json'))).code, 7);
    assert.ok(batch?.entries[0].details.receipts.includes(`${run.id}/followup-terminal`));
    assert.match(batch.entries[0].content, new RegExp(`${outcome === 'exit' ? 'exited' : 'closed'} before answering these follow-ups: one \\(unread\\)`));
  }
});

test('task-manager close delivers terminal notice once across parent reload', async t => {
  inRex(t); let closes = 0;
  const h = await fixture(t, { control: async () => { closes++; } });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  overlays(h, [['down', 'confirm'], ['down', 'down', 'confirm'], ['cancel']]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  let batch;
  await until(() => Boolean(batch = h.boundary()));
  assert.ok(batch.entries[0].details.receipts.includes(`${run.id}/followup-terminal`));
  assert.match(batch.entries[0].content, /closed before answering these follow-ups: one \(unread\)/);
  assert.equal(closes, 1);
  h.entries.push(...batch.entries);
  await h.events.session_start({}, h.ctx);
  assert.equal(h.boundary(), undefined);
});

for (const bytes of ['{', '{"version":2,"confirmed":[],"stuck":[]}']) test(`bad tracking blocks finish and close: ${bytes}`, async t => {
  inRex(t); let closes = 0;
  const h = await fixture(t, { control: async () => { closes++; } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await writeFile(join(run.dir, 'followups.json'), bytes);
  await h.events.session_start({}, h.ctx);
  const finished = await h.call('rex_finish', { id: run.id });
  assert.equal(finished.isError, true); assert.match(finished.details.error, bytes === '{' ? /JSON|position|property/i : /supports version 1/); assert.equal(closes, 0);
  assert.equal((await readJson(join(run.dir, 'run.json'))).closed, undefined);
  const closed = await h.call('rex_control', { id: run.id, action: 'close' });
  assert.equal(closed.isError, true); assert.match(closed.details.error, bytes === '{' ? /JSON|position|property/i : /supports version 1/); assert.equal(closes, 1);
  assert.equal((await readJson(join(run.dir, 'run.json'))).closed, undefined);
});

for (const bytes of ['{', '{"version":2,"confirmed":[],"stuck":[]}']) test(`bad tracking stops scan until repair: ${bytes}`, async t => {
  inRex(t); const h = await fixture(t);
  for (const name of ['first', 'second']) {
    const run = await prepareRun(h.root, { kind: 'agent', name, task: 'work' }, '');
    await atomicJson(join(run.dir, 'turn-one.json'), { status: 'completed', text: name, sequence: 1 });
  }
  const runs = await listRuns(h.root);
  await atomicJson(join(runs[0].dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await writeFile(join(runs[0].dir, 'followups.json'), bytes);
  await h.events.session_start({}, h.ctx);
  assert.equal(h.boundary(), undefined);
  await atomicJson(join(runs[0].dir, 'followups.json'), tracking());
  const receipts = new Set();
  await until(() => {
    const batch = h.boundary();
    if (batch) { h.entries.push(...batch.entries); for (const receipt of batch.entries[0].details.receipts) receipts.add(receipt); }
    return runs.every(run => receipts.has(`${run.id}/turn-one.json`));
  });
  assert.equal(receipts.size, 2);
});

test('waiting stuck notice retains its original content for the same oldest request', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  for (const [id, createdAt] of [['one', '1'], ['two', '2']]) {
    await atomicJson(join(run.dir, `input-${id}.json`), { id, text: id, createdAt });
  }
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one']));
  await h.events.session_start({}, h.ctx);
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one', 'two']));
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  await scanned(h);
  const batch = h.boundary();
  assert.deepEqual(batch.entries[0].details.receipts, [`${run.id}/followup-stuck/one`]);
  assert.match(batch.entries[0].content, /one \(unconfirmed\)/);
  assert.doesNotMatch(batch.entries[0].content, /two \(unconfirmed\)/);
});

test('stuck retry before delivery keeps one receipt for the oldest request', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one']));
  await h.events.session_start({}, h.ctx);
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  await scanned(h);
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one']));
  let batch;
  await until(() => Boolean(batch = h.boundary()));
  assert.deepEqual(batch.entries[0].details.receipts, [`${run.id}/followup-stuck/one`]);
  assert.equal(h.boundary(), undefined);
});

for (const clearance of ['reload', 'confirmation']) test(`waiting stuck notice is withdrawn after ${clearance}`, async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one']));
  await h.events.session_start({}, h.ctx);
  await atomicJson(join(run.dir, 'followups.json'), tracking(clearance === 'confirmation' ? ['one'] : []));
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  await scanned(h);
  assert.equal(h.boundary(), undefined);
  const state = await h.call('rex_tasks', { id: run.id });
  assert.equal(state.details[0].followups[0].state, clearance === 'confirmation' ? 'read' : 'unread');
});

test('idle parent wakes once per oldest stuck request across reload and later episode', async t => {
  inRex(t); const h = await fixture(t); h.ctx.isIdle = () => true;
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  for (const [id, createdAt] of [['one', '1'], ['two', '2']]) {
    await atomicJson(join(run.dir, `input-${id}.json`), { id, text: id, createdAt });
  }
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one']));
  await h.events.session_start({}, h.ctx);
  await until(() => h.messages.length === 1);
  assert.deepEqual(h.messages[0].details.receipts, [`${run.id}/followup-stuck/one`]);
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  await delay(250);
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one', 'two']));
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'idle' });
  await delay(500);
  assert.equal(h.messages.length, 1);
  await atomicJson(join(run.dir, 'followups.json'), tracking(['one'], ['two']));
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  await until(() => h.messages.length === 2);
  assert.deepEqual(h.messages[1].details.receipts, [`${run.id}/followup-stuck/two`]);
});

test('clean agent exit reports unread followup without an ordinary exit receipt', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await atomicJson(join(run.dir, 'exit.json'), { code: 0, at: '2020-01-01T00:00:00.000Z' });
  await h.events.session_start({}, h.ctx);
  const batch = h.boundary();
  assert.ok(batch);
  assert.deepEqual(batch.entries[0].details.receipts, [`${run.id}/followup-terminal`]);
  assert.match(batch.entries[0].content, /exited before answering these follow-ups: one \(unread\)/);
});

test('exited agent with an unconfirmed followup gets the terminal notice only', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one']));
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await atomicJson(join(run.dir, 'exit.json'), { code: 0, at: '2020-01-01T00:00:00.000Z' });
  await h.events.session_start({}, h.ctx);
  const batch = h.boundary();
  assert.ok(batch);
  assert.deepEqual(batch.entries[0].details.receipts, [`${run.id}/followup-terminal`]);
  assert.match(batch.entries[0].content, /exited before answering these follow-ups: one \(unconfirmed\)/);
});

test('confirmed removal delivers a terminal followup notice', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  overlays(h, [['down', 'confirm'], ['down', 'confirm'], ['down', 'confirm'], ['cancel']]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  let batch; await until(() => Boolean(batch = h.boundary()));
  assert.ok(batch.entries[0].details.receipts.includes(`${run.id}/followup-terminal`));
  assert.match(batch.entries[0].content, /closed before answering these follow-ups: one \(unread\)/);
});

test('model close returns discards without a duplicate terminal notice', async t => {
  inRex(t); const h = await fixture(t, { control: async () => {} });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await h.events.session_start({}, h.ctx);
  const result = await h.call('rex_control', { id: run.id, action: 'close' });
  assert.deepEqual(result.details.discarded.map(item => item.request), ['one']);
  await delay(250);
  assert.equal(h.boundary(), undefined);
});

test('side-conversation exit does not create a followup terminal notice or status field', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'btw', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'exit.json'), { code: 0 });
  await h.events.session_start({}, h.ctx);
  assert.equal(h.boundary(), undefined);
  const status = await h.call('rex_tasks', { id: run.id });
  assert.equal('followups' in status.details[0], false);
});

test('terminal followup notice follows turn and exit in one batch', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'input-two.json'), { id: 'two', text: 'next', createdAt: '2' });
  await atomicJson(join(run.dir, 'followups.json'), tracking(['two']));
  await atomicJson(join(run.dir, 'turn-one.json'), { status: 'completed', text: 'done', sequence: 1 });
  await atomicJson(join(run.dir, 'exit.json'), { code: 7, at: '2020-01-01T00:00:00.000Z' });
  await h.events.session_start({}, h.ctx);
  const batch = h.boundary();
  assert.ok(batch);
  assert.deepEqual(batch.entries[0].details.receipts, [`${run.id}/turn-one.json`, `${run.id}/exit.json`, `${run.id}/followup-terminal`]);
  assert.match(batch.entries[0].content, /exited before answering these follow-ups: one \(unread\), two \(read\)/);
  assert.ok(batch.entries[0].content.indexOf('two (read)') < batch.entries[0].content.indexOf('one (unread): pending'));
});

test('stuck followup notice lists unconfirmed requests before previews and omits blocked followers', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  for (const [id, createdAt] of [['one', '1'], ['two', '2'], ['later', '3']]) {
    await atomicJson(join(run.dir, `input-${id}.json`), { id, text: id === 'one' ? 'x'.repeat(200) : id, createdAt });
  }
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one', 'two']));
  await h.events.session_start({}, h.ctx);
  const batch = h.boundary();
  assert.ok(batch);
  const message = batch.entries[0];
  assert.deepEqual(message.details.receipts, [`${run.id}/followup-stuck/one`]);
  assert.match(message.content, /one \(unconfirmed\), two \(unconfirmed\)/);
  assert.match(message.content, /one \(unconfirmed\): x{159}…/);
  assert.ok(message.content.indexOf('two (unconfirmed)') < message.content.indexOf('one (unconfirmed):'));
  assert.doesNotMatch(message.content, /later \(unread\)/);
});

test('followup schema requires exactly id and text strings', async t => {
  inRex(t);
  const h = await fixture(t);
  assert.ok(h.tools.rex_followup);
  const schema = h.tools.rex_followup.parameters;
  assert.deepEqual(Object.keys(schema.properties).sort(), ['id', 'text']);
  assert.deepEqual(schema.required, ['id', 'text']);
  assert.equal(schema.additionalProperties, false);
  for (const field of ['id', 'text']) {
    assert.equal(schema.properties[field].type, 'string');
    assert.equal(schema.properties[field].minLength, undefined);
  }
});

test('followup preserves text and allocates distinct ordered requests', async t => {
  inRex(t);
  const h = await fixture(t, { process: async () => ({ last_exit: null }) });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block', rexSession: 'rex' }, '');
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await atomicJson(join(run.dir, 'input-earlier.json'), { id: 'earlier', text: 'old', createdAt: '2099-01-01T00:00:00.000Z' });
  await h.events.session_start({}, h.ctx);
  assert.ok(h.tools.rex_followup);
  const text = '  first\n  second\n';
  const first = await h.call('rex_followup', { id: run.id, text });
  const second = await h.call('rex_followup', { id: run.id, text });
  assert.equal(first.isError, undefined); assert.equal(second.isError, undefined);
  assert.deepEqual(Object.keys(first.details).sort(), ['id', 'note', 'request', 'status']);
  assert.equal(first.details.id, run.id); assert.equal(first.details.status, 'queued');
  assert.equal(first.details.note, 'Queued means the message was written to the inbox, not that the agent has confirmed reading it or replied. Track the returned request ID. The answer arrives automatically in a later agent report listing that ID. Only a completed report counts as an answer. Do not poll or resend while waiting.');
  assert.notEqual(first.details.request, second.details.request);
  const one = await readJson(join(run.dir, `input-${first.details.request}.json`));
  const two = await readJson(join(run.dir, `input-${second.details.request}.json`));
  assert.equal(one.text, text); assert.equal(two.text, text);
  assert.equal(one.createdAt, '2099-01-01T00:00:00.001Z');
  assert.equal(two.createdAt, '2099-01-01T00:00:00.002Z');
});

test('blank followup does not contact host or write input', async t => {
  inRex(t); let calls = 0;
  const h = await fixture(t, { process: async () => { calls++; }, inspect: async () => { calls++; } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  await h.events.session_start({}, h.ctx);
  assert.ok(h.tools.rex_followup);
  const before = calls;
  const response = await h.call('rex_followup', { id: run.id, text: ' \n\t' });
  assert.equal(response.isError, true);
  assert.equal(response.details.error, 'rex_followup requires message text with at least one non-whitespace character.');
  assert.equal(calls, before);
  assert.deepEqual((await readdir(run.dir)).filter(file => file.startsWith('input-')), []);
});

test('followup preserves future ordering across parent restart', async t => {
  inRex(t);
  const h = await fixture(t, { process: async () => ({ last_exit: null }) });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block', rexSession: 'rex' }, '');
  await atomicJson(join(run.dir, 'input-old.json'), { id: 'old', text: 'old', createdAt: '2099-01-01T00:00:00.000Z' });
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx); await h.events.session_start({}, h.ctx);
  assert.ok(h.tools.rex_followup);
  const sent = await h.call('rex_followup', { id: run.id, text: 'new' });
  assert.equal(sent.isError, undefined);
  assert.equal((await readJson(join(run.dir, `input-${sent.details.request}.json`))).createdAt, '2099-01-01T00:00:00.001Z');
});

test('task status derives followup states and bounded previews for agents only', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  const closed = await prepareRun(h.root, { kind: 'agent', task: 'closed', closed: true }, '');
  const closedPending = await prepareRun(h.root, { kind: 'agent', task: 'closed pending', closed: true }, '');
  await atomicJson(join(closedPending.dir, 'input-closed.json'), { id: 'closed', text: 'retained', createdAt: '1' });
  const shell = await prepareRun(h.root, { kind: 'shell', task: 'shell' }, '');
  const btw = await prepareRun(h.root, { kind: 'btw', task: 'side' }, '');
  for (const [id, createdAt, text] of [['a', '1', 'unread'], ['b', '2', 'stuck'], ['c', '3', 'x'.repeat(200)], ['d', '4', 'reported']]) {
    await atomicJson(join(run.dir, `input-${id}.json`), { id, text, createdAt });
  }
  await atomicJson(join(run.dir, 'followups.json'), tracking(['c', 'd', 'missing'], ['b', 'c', 'missing']));
  await atomicJson(join(run.dir, 'turn-one.json'), { requests: ['d', 'missing'], status: 'completed' });
  await h.events.session_start({}, h.ctx);
  const response = await h.call('rex_tasks', {});
  assert.equal(response.isError, undefined);
  const rows = response.details;
  const items = rows.find(row => row.id === run.id).followups;
  assert.ok(Array.isArray(items));
  assert.deepEqual(items.map(({ request, state, queuedAt }) => ({ request, state, queuedAt })), [
    { request: 'a', state: 'unread', queuedAt: '1' }, { request: 'b', state: 'unconfirmed', queuedAt: '2' },
    { request: 'c', state: 'read', queuedAt: '3' },
  ]);
  assert.equal(items[2].preview, `${'x'.repeat(159)}…`);
  assert.deepEqual(rows.find(row => row.id === closed.id).followups, []);
  assert.deepEqual(rows.find(row => row.id === closedPending.id).followups,
    [{ request: 'closed', state: 'unread', queuedAt: '1', preview: 'retained' }]);
  assert.equal('followups' in rows.find(row => row.id === shell.id), false);
  assert.equal('followups' in rows.find(row => row.id === btw.id), false);
});

test('finish reports read and unread requests before task-state errors', async t => {
  inRex(t); let closes = 0;
  const h = await fixture(t, { control: async () => { closes++; } });
  for (const [state, outcome] of [['read', 'running'], ['unread', 'failed']]) {
    const run = await prepareRun(h.root, { kind: 'agent', task: outcome }, '');
    await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'preview', createdAt: '1' });
    await atomicJson(join(run.dir, 'input-two.json'), { id: 'two', text: 'next', createdAt: '2' });
    await atomicJson(join(run.dir, 'followups.json'), tracking(state === 'read' ? ['one'] : []));
    await atomicJson(join(run.dir, 'activity.json'), { task: outcome, process: 'running' });
    await atomicJson(join(run.dir, 'result.json'), { status: outcome });
    await h.events.session_start({}, h.ctx);
    const result = await h.call('rex_finish', { id: run.id });
    assert.equal(result.isError, true);
    assert.match(result.details.error, new RegExp(`one \\(${state}\\)`));
    assert.match(result.details.error, new RegExp(`one \\(${state}\\): preview`));
    assert.ok(result.details.error.includes(`one (${state}), two (unread)`));
    assert.ok(result.details.error.includes(`one (${state}): preview\ntwo (unread): next`));
    assert.doesNotMatch(result.details.error, /Cannot finish: task=/);
  }
  assert.equal(closes, 0);
});

test('finish rejects a failed followup settled during its inbox read', { timeout: 10000 }, async t => {
  inRex(t); let closes = 0;
  const h = await fixture(t, { control: async () => { closes++; } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'done', block: 'block' }, '');
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx);
  const path = join(run.dir, 'input-one.json'), input = { id: 'one', text: 'message', createdAt: '1' };
  let fd;
  try {
    await replaceWithFifo(path);
    const finish = h.call('rex_finish', { id: run.id });
    fd = await fifoWriter(path);
    await atomicJson(join(run.dir, 'result.json'), { status: 'failed', text: 'failed' });
    await atomicJson(join(run.dir, 'activity.json'), { task: 'failed', process: 'idle' });
    await atomicJson(join(run.dir, 'turn-failed.json'), { status: 'failed', sequence: 2, requests: ['one'] });
    await rm(path); await atomicJson(path, input);
    writeSync(fd, JSON.stringify(input)); closeSync(fd); fd = undefined;
    const result = await finish;
    assert.equal(result.isError, true);
    assert.match(result.details.error, /Cannot finish: task=failed, process=idle/);
    assert.equal(closes, 0);
    assert.equal((await readJson(join(run.dir, 'run.json'))).closed, undefined);
  } finally { if (fd !== undefined) { writeSync(fd, JSON.stringify(input)); closeSync(fd); } unblockFifo(path); }
});

test('finish allows an already reported request', async t => {
  inRex(t); let closes = 0;
  const h = await fixture(t, { control: async () => { closes++; } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'done' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'message', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking(['one']));
  await atomicJson(join(run.dir, 'turn-one.json'), { requests: ['one'], status: 'completed' });
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await h.events.session_start({}, h.ctx);
  const result = await h.call('rex_finish', { id: run.id });
  assert.equal(result.isError, undefined); assert.equal(result.details.action, 'finish');
  assert.equal(result.details.closed, true); assert.equal(closes, 1);
});

test('status propagates bad tracking for one task and whole listing', async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work' }, '');
  await prepareRun(h.root, { kind: 'agent', task: 'healthy' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'one', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  let response = await h.call('rex_tasks', { id: run.id });
  assert.ok(Array.isArray(response.details[0].followups));
  assert.equal(response.details[0].followups[0].state, 'unread');
  await atomicJson(join(run.dir, 'followups.json'), tracking(['missing'], ['unknown']));
  response = await h.call('rex_tasks', { id: run.id });
  assert.deepEqual(response.details[0].followups, [{ request: 'one', state: 'unread', queuedAt: '1', preview: 'one' }]);
  for (const bytes of ['{"version":2,"confirmed":[],"stuck":[]}', '{"confirmed":[],"stuck":[]}', '{']) {
    await writeFile(join(run.dir, 'followups.json'), bytes);
    for (const params of [{ id: run.id }, {}]) {
      response = await h.call('rex_tasks', params);
      assert.equal(response.isError, true);
      assert.equal(Array.isArray(response.details), false);
      assert.ok(response.details.error);
    }
  }
});

test('agent close snapshots followups after host close returns', async t => {
  inRex(t); let release, started = false, closes = 0;
  const h = await fixture(t, { control: async () => {
    closes++; started = true; await new Promise(resolve => { release = resolve; });
  } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'message', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx);
  const closing = h.call('rex_control', { id: run.id, action: 'close' });
  try {
    await until(() => started);
    await atomicJson(join(run.dir, 'followups.json'), tracking(['one']));
    release();
    const result = await closing;
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.details.discarded, [{ request: 'one', state: 'read', queuedAt: '1', preview: 'message' }]);
    assert.deepEqual((await readJson(join(run.dir, 'run.json'))).followupDiscarded, ['one']);
    assert.equal(closes, 1);
  } finally { release?.(); }
});

test('same-action close calls share across an intervening finish', async t => {
  inRex(t); let release, started = false, closes = 0;
  const h = await fixture(t, { control: async () => {
    closes++; started = true; await new Promise(resolve => { release = resolve; });
  } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'message', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  const first = h.call('rex_control', { id: run.id, action: 'close' });
  try {
    await until(() => started);
    const finish = h.call('rex_finish', { id: run.id });
    const second = h.call('rex_control', { id: run.id, action: 'close' });
    release();
    const [a, b, c] = await Promise.all([first, finish, second]);
    assert.deepEqual(a.details, c.details);
    assert.ok(Array.isArray(a.details.discarded));
    assert.equal(a.details.discarded[0].request, 'one');
    assert.equal(b.details.action, 'finish'); assert.equal(b.details.closed, true);
    assert.equal('discarded' in b.details, false); assert.equal(closes, 1);
  } finally { release?.(); }
});

test('close proceeds after a refused finish and after a failed close', async t => {
  inRex(t); let calls = 0;
  const h = await fixture(t, { control: async () => { calls++; if (calls === 1) throw new Error('offline'); } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'message', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  const finish = h.call('rex_finish', { id: run.id });
  const failedClose = h.call('rex_control', { id: run.id, action: 'close' });
  assert.equal((await finish).isError, true);
  assert.equal((await failedClose).isError, true);
  const closed = await h.call('rex_control', { id: run.id, action: 'close' });
  assert.equal(closed.isError, undefined);
  assert.equal(closed.details.discarded[0].request, 'one');
  assert.equal(calls, 2);
});

test('focus and interrupt join an in-flight close or finish', async t => {
  inRex(t); let release, started = false; const calls = [];
  const h = await fixture(t, { control: async (_run, action) => {
    calls.push(action);
    if (action === 'close') { started = true; await new Promise(resolve => { release = resolve; }); }
  } });
  await h.events.session_start({}, h.ctx);
  for (const [action, concurrent] of [['close', 'focus'], ['finish', 'interrupt']]) {
    const run = await prepareRun(h.root, { kind: 'agent', task: 'done', block: 'block' }, '');
    await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
    await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
    started = false;
    const first = action === 'finish' ? h.call('rex_finish', { id: run.id }) : h.call('rex_control', { id: run.id, action });
    try {
      await until(() => started);
      const other = h.call('rex_control', { id: run.id, action: concurrent });
      await delay(30);
      assert.equal(calls.includes(concurrent), false);
      release();
      assert.deepEqual((await other).details, (await first).details);
      await h.call('rex_control', { id: run.id, action: 'focus' });
      assert.equal(calls.at(-1), 'focus');
      calls.length = 0;
    } finally { release?.(); }
  }
});

test('close omits discards for nonagents, finish and already-closed agents', async t => {
  inRex(t); const h = await fixture(t, { control: async () => {} });
  await h.events.session_start({}, h.ctx);
  for (const kind of ['shell', 'btw', 'agent']) {
    const run = await prepareRun(h.root, { kind, task: kind, block: 'block' }, '');
    await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
    await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
    const action = kind === 'agent' ? 'rex_finish' : 'rex_control';
    const params = kind === 'agent' ? { id: run.id } : { id: run.id, action: 'close' };
    const first = await h.call(action, params);
    assert.equal(first.isError, undefined); assert.equal('discarded' in first.details, false);
    if (kind === 'agent') {
      const repeated = await h.call('rex_control', { id: run.id, action: 'close' });
      assert.equal('discarded' in repeated.details, false);
    }
  }
});

test('model close joins a task-manager close without recording suppression', async t => {
  inRex(t); let release, started = false, calls = 0;
  const h = await fixture(t, { control: async () => {
    calls++; started = true; await new Promise(resolve => { release = resolve; });
  } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'message', createdAt: '1' });
  await h.events.session_start({}, h.ctx);
  overlays(h, [['down', 'confirm'], ['down', 'down', 'confirm'], ['cancel']]);
  const panel = h.commands['rex-tasks'].handler('', h.ctx);
  try {
    await until(() => started);
    const joined = h.call('rex_control', { id: run.id, action: 'close' });
    release();
    const result = await joined;
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.details.discarded, [{ request: 'one', state: 'unread', queuedAt: '1', preview: 'message' }]);
    await panel;
    assert.equal((await readJson(join(run.dir, 'run.json'))).followupDiscarded, undefined);
    assert.equal(calls, 1);
  } finally { release?.(); }
});

test('close after an in-flight successful finish does not close twice', async t => {
  inRex(t); let release, started = false, closes = 0;
  const h = await fixture(t, { control: async () => {
    closes++; started = true; await new Promise(resolve => { release = resolve; });
  } });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'done', block: 'block' }, '');
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await atomicJson(join(run.dir, 'result.json'), { status: 'completed' });
  await h.events.session_start({}, h.ctx);
  const finish = h.call('rex_finish', { id: run.id });
  try {
    await until(() => started);
    const close = h.call('rex_control', { id: run.id, action: 'close' });
    release();
    const [finished, closed] = await Promise.all([finish, close]);
    assert.equal(finished.details.action, 'finish');
    assert.equal(closed.details.action, 'close');
    assert.equal(closed.details.closed, true);
    assert.equal('discarded' in closed.details, false);
    assert.equal(closes, 1);
  } finally { release?.(); }
});

test('own agent close returns an empty discard list when nothing remains', async t => {
  inRex(t); const h = await fixture(t, { control: async () => {} });
  const run = await prepareRun(h.root, { kind: 'agent', task: 'work', block: 'block' }, '');
  await h.events.session_start({}, h.ctx);
  const result = await h.call('rex_control', { id: run.id, action: 'close' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.details.discarded, []);
  assert.equal((await readJson(join(run.dir, 'run.json'))).followupDiscarded, undefined);
});

for (const kind of ['rex_followup', 'btw']) test(`aborted ${kind} does not commit input while reading the inbox`, { timeout: 10000 }, async t => {
  inRex(t);
  const h = await fixture(t, { process: async () => ({ last_exit: null }), inspect: async () => ({ window: 'window' }) });
  const run = await prepareRun(h.root, { kind: kind === 'btw' ? 'btw' : 'agent', task: 'work', block: 'block', rexSession: 'rex', cwd: h.dir }, '');
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx);
  const path = join(run.dir, 'input-held.json'), controller = new AbortController();
  let fd;
  try {
    execFileSync('mkfifo', [path]);
    const pending = kind === 'btw' ? h.call('btw', { task: 'question' }, controller.signal)
      : h.call('rex_followup', { id: run.id, text: 'question' }, controller.signal);
    fd = await fifoWriter(path);
    controller.abort();
    writeSync(fd, JSON.stringify({ id: 'held', text: 'old', createdAt: '1' })); closeSync(fd); fd = undefined;
    const result = await pending;
    assert.equal(result.isError, true);
    assert.match(result.details.error, /abort/i);
    assert.deepEqual((await readdir(run.dir)).filter(name => name.startsWith('input-')), ['input-held.json']);
  } finally { if (fd !== undefined) { writeSync(fd, '{}'); closeSync(fd); } unblockFifo(path); }
});

test('partial scan holds higher sequence until lower sequence has been read', { timeout: 10000 }, async t => {
  inRex(t); const h = await fixture(t);
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work' }, '');
  await h.events.session_start({}, h.ctx);
  const paths = ['turn-a.json', 'turn-z.json'];
  for (const name of paths) await writeFile(join(run.dir, name), '{}');
  const ordered = (await readdir(run.dir)).filter(name => paths.includes(name));
  await atomicJson(join(run.dir, ordered[0]), { sequence: 200, status: 'completed', text: 'later' });
  const held = join(run.dir, ordered[1]);
  await replaceWithFifo(held);
  let fd;
  try {
    h.boundary();
    fd = await fifoWriter(held);
    assert.equal(h.boundary(), undefined);
    await rm(held);
    await atomicJson(held, { sequence: 100, status: 'completed', text: 'earlier' });
    writeSync(fd, JSON.stringify({ sequence: 100, status: 'completed', text: 'earlier' })); closeSync(fd); fd = undefined;
    let batch;
    await until(() => Boolean(batch = h.boundary()));
    assert.deepEqual(batch.entries[0].details.results.map(item => item.order), [100, 200]);
  } finally { if (fd !== undefined) { writeSync(fd, '{}'); closeSync(fd); } unblockFifo(held); }
});

test('close during later receipt read preserves waiting report order', { timeout: 10000 }, async t => {
  inRex(t); const h = await fixture(t, { control: async () => {} });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work', block: 'block' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await atomicJson(join(run.dir, 'turn-early.json'), { sequence: 100, status: 'completed', text: 'earlier' });
  await h.events.session_start({}, h.ctx);
  const held = join(run.dir, 'turn-late.json'), trackPath = join(run.dir, 'followups.json');
  const late = { sequence: 200, status: 'completed', text: 'later' };
  let fd, trackingFd;
  try {
    await replaceWithFifo(held);
    h.events.turn_end({ entries: [], context: { canContinue: false }, outcome: 'completed' }, h.ctx);
    fd = await fifoWriter(held);
    await replaceWithFifo(held);
    writeSync(fd, JSON.stringify(late)); closeSync(fd); fd = undefined;
    fd = await fifoWriter(held);
    await rm(held); await atomicJson(held, late);
    const closed = await h.call('rex_control', { id: run.id, action: 'close' });
    assert.equal(closed.isError, undefined);
    await replaceWithFifo(trackPath);
    writeSync(fd, JSON.stringify(late)); closeSync(fd); fd = undefined;
    trackingFd = await fifoWriter(trackPath);
    const batches = [];
    const before = h.boundary();
    if (before) batches.push(before.entries[0]);
    await rm(trackPath); await atomicJson(trackPath, tracking());
    writeSync(trackingFd, JSON.stringify(tracking())); closeSync(trackingFd); trackingFd = undefined;
    await until(() => {
      const batch = h.boundary();
      if (batch) batches.push(batch.entries[0]);
      return batches.flatMap(item => item.details.results).filter(item => item.order === 100 || item.order === 200).length >= 2;
    });
    assert.deepEqual(batches.flatMap(item => item.details.results).filter(item => item.order === 100 || item.order === 200).map(item => item.order), [100, 200]);
    assert.equal(new Set(batches.flatMap(item => item.details.receipts)).size, batches.flatMap(item => item.details.receipts).length);
  } finally {
    if (fd !== undefined) { writeSync(fd, JSON.stringify(late)); closeSync(fd); }
    if (trackingFd !== undefined) { writeSync(trackingFd, JSON.stringify(tracking())); closeSync(trackingFd); }
    unblockFifo(held); unblockFifo(trackPath);
  }
});

test('host closure during receipt read notices all accepted followups once', { timeout: 10000 }, async t => {
  inRex(t); let lifecycle;
  const h = await fixture(t, { process: async () => ({ last_exit: null }),
    events: (_session, handlers) => { lifecycle = handlers; return () => {}; } });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work', runtime: 'direct-pi', block: 'block', rexSession: 'rex' }, '');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'first', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking());
  await h.events.session_start({}, h.ctx);
  await until(() => Boolean(lifecycle));
  const held = join(run.dir, 'turn-held.json'), report = { sequence: 1, status: 'completed', text: 'turn' };
  let fd;
  try {
    await replaceWithFifo(held);
    h.events.turn_end({ entries: [], context: { canContinue: false }, outcome: 'completed' }, h.ctx);
    fd = await fifoWriter(held);
    await replaceWithFifo(held);
    writeSync(fd, JSON.stringify(report)); closeSync(fd); fd = undefined;
    fd = await fifoWriter(held);
    const sent = await h.call('rex_followup', { id: run.id, text: 'second' });
    assert.equal(sent.isError, undefined);
    lifecycle.onEvent({ type: 'block_closed', payload: { block_id: 'block' } });
    await until(async () => (await readJson(join(run.dir, 'run.json')))?.closed === true);
    await rm(held); await atomicJson(held, report);
    writeSync(fd, JSON.stringify(report)); closeSync(fd); fd = undefined;
    let batch;
    await until(() => Boolean(batch = h.boundary()));
    const message = batch.entries[0];
    assert.ok(message.details.receipts.includes(`${run.id}/followup-terminal`));
    assert.match(message.content, new RegExp(`one \\(unread\\), ${sent.details.request} \\(unread\\)`));
    h.entries.push(message);
    for (let i = 0; i < 3; i++) { assert.equal(h.boundary(), undefined); await delay(120); }
    await h.events.session_start({}, h.ctx);
    assert.equal(h.boundary(), undefined);
  } finally { if (fd !== undefined) { writeSync(fd, JSON.stringify(report)); closeSync(fd); } unblockFifo(held); }
});

test('close during receipt read suppresses stale stuck notice', { timeout: 10000 }, async t => {
  inRex(t); const h = await fixture(t, { control: async () => {} });
  const run = await prepareRun(h.root, { kind: 'agent', name: 'worker', task: 'work', block: 'block' }, '');
  await h.events.session_start({}, h.ctx);
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'pending', createdAt: '1' });
  await atomicJson(join(run.dir, 'followups.json'), tracking([], ['one']));
  const held = join(run.dir, 'turn-held.json'), trackPath = join(run.dir, 'followups.json');
  let fd, trackingFd;
  try {
    execFileSync('mkfifo', [held]);
    h.boundary();
    fd = await fifoWriter(held);
    await replaceWithFifo(held);
    writeSync(fd, '{}'); closeSync(fd); fd = undefined;
    fd = await fifoWriter(held);
    await rm(held);
    await atomicJson(held, { sequence: 1, status: 'completed', text: 'turn' });
    const closed = await h.call('rex_control', { id: run.id, action: 'close' });
    assert.deepEqual(closed.details.discarded.map(item => item.request), ['one']);
    await replaceWithFifo(trackPath);
    writeSync(fd, JSON.stringify({ sequence: 1, status: 'completed', text: 'turn' })); closeSync(fd); fd = undefined;
    trackingFd = await fifoWriter(trackPath);
    assert.equal(h.boundary(), undefined);
    await rm(trackPath); await atomicJson(trackPath, tracking([], ['one']));
    writeSync(trackingFd, JSON.stringify(tracking([], ['one']))); closeSync(trackingFd); trackingFd = undefined;
    let batch;
    await until(() => Boolean(batch = h.boundary()));
    assert.ok(batch.entries[0].details.receipts.includes(`${run.id}/turn-held.json`));
    assert.equal(batch.entries[0].details.receipts.includes(`${run.id}/followup-stuck/one`), false);
  } finally {
    if (fd !== undefined) { writeSync(fd, '{}'); closeSync(fd); }
    if (trackingFd !== undefined) { writeSync(trackingFd, JSON.stringify(tracking([], ['one']))); closeSync(trackingFd); }
    unblockFifo(held); unblockFifo(trackPath);
  }
});

test('restarted child receives input while previous session read is blocked', { timeout: 10000 }, async t => {
  const h = await childFixture(t), path = join(h.dir, 'input-one.json');
  const input = { id: 'one', text: 'hello', createdAt: '1' };
  let fd;
  try {
    await h.events.session_start({}, h.ctx);
    await replaceWithFifo(path);
    fd = await fifoWriter(path);
    await h.events.session_shutdown();
    await rm(path); await atomicJson(path, input);
    await h.events.session_start({}, h.ctx);
    await until(() => h.sent.length === 1);
    assert.equal(h.sent[0].text, 'hello');
    writeSync(fd, JSON.stringify(input)); closeSync(fd); fd = undefined;
    await delay(1200);
    assert.equal(h.sent.length, 1);
  } finally { if (fd !== undefined) { writeSync(fd, JSON.stringify(input)); closeSync(fd); } unblockFifo(path); }
});

test('obsolete child inbox read cannot erase replacement child stuck state', { timeout: 20000 }, async t => {
  const h = await childFixture(t), path = join(h.dir, 'input-one.json');
  const input = { id: 'one', text: 'hello', createdAt: '1' };
  const events = {}, entries = [], sent = [];
  let fd;
  try {
    await h.events.session_start({}, h.ctx);
    await replaceWithFifo(path);
    fd = await fifoWriter(path);
    await h.events.session_shutdown();
    await rm(path); await atomicJson(path, input);
    registerChild({ on: (name, handler) => { events[name] = handler; }, registerCommand() {},
      appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
      sendUserMessage: text => sent.push(text),
    }, h.dir);
    const ctx = { ...h.ctx, sessionManager: { getEntries: () => entries, getBranch: () => [{ type: 'message' }] } };
    t.after(async () => { await events.session_shutdown(); });
    await events.session_start({}, ctx);
    await until(() => sent.length === 1);
    await delay(10500);
    assert.deepEqual(await readJson(join(h.dir, 'followups.json')), tracking([], ['one']));
    writeSync(fd, JSON.stringify(input)); closeSync(fd); fd = undefined;
    await delay(300);
    assert.deepEqual(await readJson(join(h.dir, 'followups.json')), tracking([], ['one']));
    assert.deepEqual(sent, ['hello']);
  } finally { if (fd !== undefined) { writeSync(fd, JSON.stringify(input)); closeSync(fd); } unblockFifo(path); }
});

test('shutdown confirms a stored user message before the deferred message handler', async t => {
  const h = await childFixture(t);
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one');
  await until(() => h.sent.length === 1);
  storeChildMessage(h, 'one');
  await h.events.session_shutdown();
  assert.deepEqual((await readJson(join(h.dir, 'followups.json'))).confirmed, ['one']);
});

test('fresh child does not replay a reported input after its confirmation write failed', async t => {
  const h = await childFixture(t), path = join(h.dir, 'followups.json');
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one');
  await until(() => h.sent.length === 1);
  await writeFile(path, '{');
  storeChildMessage(h, 'one');
  await h.events.agent_settled({}, h.ctx);
  assert.deepEqual((await childTurns(h.dir))[0].requests, ['one']);
  await h.events.session_shutdown();
  await atomicJson(path, tracking());
  const events = {}, entries = [], sent = [];
  registerChild({ on: (name, handler) => { events[name] = handler; }, registerCommand() {},
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendUserMessage: text => sent.push(text),
  }, h.dir);
  const ctx = { ...h.ctx, sessionManager: { getEntries: () => entries, getBranch: () => [{ type: 'message' }] } };
  t.after(async () => { await events.session_shutdown(); });
  await events.session_start({}, ctx);
  assert.deepEqual((await readJson(path)).confirmed, ['one']);
  await delay(1200);
  assert.deepEqual(sent, []);
});

test('child refreshes reported requests before picking up waiting input', async t => {
  const h = await childFixture(t);
  let idle = false;
  h.ctx.isIdle = () => idle;
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one');
  await atomicJson(join(h.dir, 'turn-other.json'), { requests: ['one'] });
  idle = true;
  await until(async () => (await readJson(join(h.dir, 'followups.json'))).confirmed.includes('one'));
  await delay(1100);
  assert.deepEqual(h.sent, []);
});

for (const kind of ['agent', 'btw']) test(`${kind} holds input when tracking breaks after startup and recovers`, async t => {
  const h = await childFixture(t, { kind, hasUI: true }), path = join(h.dir, 'followups.json');
  await h.events.session_start({}, h.ctx);
  await writeFile(path, '{');
  await queueChildInput(h.dir, 'one', 'waiting');
  await delay(1200);
  assert.deepEqual(h.sent, []);
  assert.ok(h.notices.some(([message]) => message.startsWith('Rex input:')));
  await rm(path);
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].text, 'waiting');
});

test('synchronous attempt entry failure releases input for retry', async t => {
  const h = await childFixture(t, { hasUI: true });
  const append = h.pi.appendEntry;
  let first = true;
  h.pi.appendEntry = (type, data) => {
    if (type === 'rex_input_attempt' && first) { first = false; throw new Error('entry failed'); }
    append(type, data);
  };
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one');
  await until(() => h.notices.some(([message]) => message.includes('entry failed')));
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0].text, 'one');
});

for (const hasUI of [false, true]) test(`synchronous send failure remains stuck without retry (UI ${hasUI})`, { timeout: 16000 }, async t => {
  const h = await childFixture(t, { hasUI });
  let calls = 0;
  h.pi.sendUserMessage = () => { calls++; throw new Error('send failed'); };
  await h.events.session_start({}, h.ctx);
  await queueChildInput(h.dir, 'one');
  await until(() => calls === 1);
  await delay(10500);
  assert.equal(calls, 1);
  assert.deepEqual(await readJson(join(h.dir, 'followups.json')), tracking([], ['one']));
});

async function runnerFixture(t, task) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-runner-'));
  const run = await prepareRun(dir, { kind: 'shell', task, cwd: dir }, '');
  const child = spawn(process.execPath, [resolve('src/runner.mjs'), run.dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.resume();
  const closed = once(child, 'close');
  t.after(async () => { if (child.exitCode === null) child.kill('SIGTERM'); await closed; await rm(dir, { recursive: true, force: true }); });
  return { dir, run, child, closed };
}

test('shell tee applies backpressure from a paused terminal without losing the full log', { timeout: 8000 }, async t => {
  const h = await runnerFixture(t, `${JSON.stringify(process.execPath)} -e 'process.stdout.write("x".repeat(4194304))'`);
  await until(async () => (await stat(join(h.run.dir, 'output.log')).catch(() => undefined))?.size > 0);
  await delay(120);
  const stalled = (await stat(join(h.run.dir, 'output.log'))).size;
  assert.ok(stalled < 4194304, `Expected bounded writes while terminal is paused, got ${stalled}`);
  h.child.stdout.resume();
  const [code] = await h.closed;
  assert.equal(code, 0);
  assert.equal((await stat(join(h.run.dir, 'output.log'))).size, 4194304);
});

test('log open failure terminates shell and records the write error', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rex-log-error-'));
  const run = await prepareRun(dir, { kind: 'shell', task: 'printf start; sleep 30', cwd: dir }, '');
  await mkdir(join(run.dir, 'output.log'));
  const child = spawn(process.execPath, [resolve('src/runner.mjs'), run.dir], { stdio: 'ignore' });
  const closed = once(child, 'close');
  t.after(async () => { if (child.exitCode === null) child.kill('SIGTERM'); await closed; await rm(dir, { recursive: true, force: true }); });
  await closed;
  const exit = await readJson(join(run.dir, 'exit.json'));
  assert.notEqual(exit.code, 0); assert.match(exit.error, /Output write failed.*EISDIR/);
});

test('runner termination reaches shell descendants in its isolated process group', { timeout: 8000 }, async t => {
  const h = await runnerFixture(t, 'sleep 30 & echo $! > descendant.pid; wait');
  h.child.stdout.resume();
  await until(async () => Boolean(await readFile(join(h.dir, 'descendant.pid'), 'utf8').catch(() => '')));
  const pid = Number(await readFile(join(h.dir, 'descendant.pid'), 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  h.child.kill('SIGTERM'); await h.closed;
  await until(async () => {
    try { process.kill(pid, 0); } catch (e) { return e.code === 'ESRCH'; }
    if (process.platform !== 'linux') return false;
    // A terminated orphan can remain as a zombie until the host reaps it.
    // kill(pid, 0) succeeds in that state; it does not mean sleep is still running.
    try { return /^State:\s+Z\b/m.test(await readFile(`/proc/${pid}/status`, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return true; throw e; }
  });
  assert.match((await readJson(join(h.run.dir, 'exit.json'))).error, /SIGTERM/);
});
