import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import adapter from '../src/index.mjs';
import { prepareRun, atomicJson, readJson } from '../src/core.mjs';
import { overviewLines, fit, orderRows, activeOverviewRows } from '../src/overview.mjs';
import { t as translate } from '../src/i18n.mjs';

async function fixture(t, control) {
  const keys = ['REX_SESSION', 'REX_BLOCK', 'TERN_PANE', 'TERM_PROGRAM'];
  const previous = keys.map(k => process.env[k]);
  delete process.env.TERN_PANE; delete process.env.TERM_PROGRAM;
  process.env.REX_SESSION = 'rex'; process.env.REX_BLOCK = 'parent';
  const dir = await mkdtemp(join(tmpdir(), 'rex-overview-'));
  const events = {}, commands = {}, tools = {}, entries = [], widgets = [], messages = [], calls = [];
  const ctx = { cwd: dir, hasUI: true, isIdle: () => false,
    sessionManager: { getSessionDir: () => dir, getSessionId: () => 'parent', getEntries: () => entries },
    ui: { setWidget: (...args) => widgets.push(args), setStatus() {}, notify() {} },
  };
  adapter({ on: (name, handler) => { events[name] = handler; }, registerCommand: (name, command) => { commands[name] = command; },
    registerTool: tool => { tools[tool.name] = tool; },
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendMessage: message => { messages.push(message); entries.push({ type: 'custom_message', ...message }); },
  }, { cleanupRetryMs: 100, rex: { control: async (...args) => { calls.push(args); return control?.(...args); }, inspect: async () => ({ window: 'window' }) } });
  const root = join(dir, 'rex-adapter', 'parent');
  const boundary = () => events.turn_end({ entries: [], context: { canContinue: true }, outcome: 'completed' }, ctx);
  t.after(async () => {
    events.session_shutdown();
    for (const [i, k] of keys.entries()) {
      if (previous[i] === undefined) delete process.env[k]; else process.env[k] = previous[i];
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, root, events, commands, tools, entries, widgets, messages, calls, ctx, boundary };
}
async function until(predicate) {
  for (let i = 0; i < 400; i++) { if (await predicate()) return; await new Promise(r => setTimeout(r, 10)); }
  assert.fail('Timed out');
}
function driveOverlays(ctx, scripts) {
  ctx.ui.custom = async (factory, options) => {
    assert.equal(options.overlay, true);
    let result;
    const component = factory({ terminal: { rows: 24 }, requestRender() {} }, {},
      { matches: (data, key) => data === key }, value => { result = value; });
    component.render(100);
    const script = scripts.shift() || ['cancel'];
    if (typeof script === 'function') script(component);
    else for (const key of script) component.handleInput(`tui.select.${key}`);
    return result;
  };
}
async function task(root, kind, status = 'completed') {
  const run = await prepareRun(root, { kind, name: `${kind}-test`, task: `${kind} delegated task`, cwd: root, block: `${kind}-block` }, '');
  await atomicJson(join(run.dir, 'result.json'), { text: 'result text', status });
  if (kind === 'shell') await atomicJson(join(run.dir, 'exit.json'), { code: status === 'completed' ? 0 : 7 });
  else await atomicJson(join(run.dir, 'activity.json'), { task: status, process: status === 'running' ? 'running' : 'idle' });
  return run;
}

for (const [language, expected] of [
  ['en', 'Rex · Input not confirmed; retained. Fix the input error, then /reload.'],
  ['zh', 'Rex · 输入尚未确认接收，已保留；修复输入错误后 /reload 重试'],
]) test(`pending-input text applies to both pane kinds (${language})`, () => {
  assert.equal(translate(language, 'inputPending'), expected);
});

test('syntax check includes the inbox module', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.scripts.check, /node --check src\/inbox\.mjs(?:\s|$)/);
});

test('main-page widget shows active agents and shell tasks only; can hide and restore across reload', async t => {
  const h = await fixture(t);
  for (const kind of ['agent', 'shell', 'btw']) {
    const run = await task(h.root, kind, 'running');
    if (kind === 'shell') {
      await rm(join(run.dir, 'exit.json'));
      await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
    }
  }
  await h.events.session_start({}, h.ctx); await h.boundary();
  const widget = h.widgets.at(-1);
  assert.equal(widget[2].placement, 'aboveEditor');
  const lines = widget[1]().render(120).join('\n');
  for (const kind of ['agent', 'shell']) assert.match(lines, new RegExp(`${kind} delegated task`));
  assert.doesNotMatch(lines, /BTW|btw delegated|Pi idle|Closed/);
  assert.equal(widget[1]().render(120).length, 5);
  driveOverlays(h.ctx, [['confirm'], ['cancel']]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.equal(h.widgets.at(-1)?.[1], undefined);
  await h.events.session_start({}, h.ctx); await h.boundary();
  assert.equal(h.widgets.at(-1)?.[1], undefined);
  driveOverlays(h.ctx, [['confirm'], ['cancel']]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.equal(typeof h.widgets.at(-1)[1], 'function');
  h.events.session_shutdown(); assert.equal(h.widgets.at(-1)?.[1], undefined);
});

for (const status of ['completed', 'failed']) test(`shell ${status}: close only after its result is persisted, retain outcome and records`, async t => {
  const h = await fixture(t), run = await task(h.root, 'shell', status);
  await h.events.session_start({}, h.ctx);
  const batch = await h.boundary();
  assert.equal(h.calls.length, 0);
  h.entries.push(...batch.entries);
  await h.boundary();
  await until(async () => (await readJson(join(run.dir, 'run.json')))?.closed);
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0][1], 'close');
  assert.equal((await readJson(join(run.dir, 'run.json'))).closed, true);
  assert.equal((await readJson(join(run.dir, 'result.json'))).status, status);
  await h.boundary(); assert.equal(h.calls.length, 1);
});

test('agent remains open after delivery; main agent can finish only when completed and idle', async t => {
  const h = await fixture(t), run = await task(h.root, 'agent');
  await atomicJson(join(run.dir, 'turn-1.json'), { text: 'done', status: 'completed' });
  await h.events.session_start({}, h.ctx);
  const batch = await h.boundary();
  assert.match(batch.entries[0].content, /rex_finish/);
  assert.match(batch.entries[0].content, /promptly call rex_finish/);
  assert.match(batch.entries[0].content, /Closing retains its files, result, and session records/);
  assert.match(batch.entries[0].content, /unless you need another turn/);
  h.entries.push(...batch.entries); await h.boundary();
  assert.equal(h.calls.length, 0);
  const finish = () => h.tools.rex_finish.execute('x', { id: run.id }, undefined, undefined, h.ctx);
  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  assert.equal((await finish()).isError, true); assert.equal(h.calls.length, 0);
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  assert.equal((await finish()).isError, undefined); assert.equal(h.calls.length, 1);
  await finish(); assert.equal(h.calls.length, 1);
  const row = (await h.tools.rex_tasks.execute('x', {}, undefined, undefined, h.ctx)).details[0];
  assert.equal(row.taskState, 'completed'); assert.equal(row.blockState, 'closed');
});

for (const language of ['en', 'zh']) test(`agent overlay uses durable latest-turn receipts, survives reload and keeps lifecycle unchanged (${language})`, async t => {
  const h = await fixture(t), run = await task(h.root, 'agent');
  await mkdir(join(h.dir, '.pi'));
  await atomicJson(join(h.dir, '.pi', 'rex.json'), { language });
  const report = { text: 'same answer', status: 'completed', sequence: 1, createdAt: '2026-01-01T00:00:00.001Z' };
  await atomicJson(join(run.dir, 'result.json'), report);
  await atomicJson(join(run.dir, 'turn-first.json'), report);
  await h.events.session_start({}, h.ctx);
  const pending = language === 'en' ? /Completed · awaiting delivery/ : /已完成 · 待回传/;
  const delivered = language === 'en' ? /Delivered · awaiting close/ : /已回传 · 待关闭/;
  async function screen(scripts = [['cancel']]) {
    const screens = [];
    driveOverlays(h.ctx, scripts.map(keys => component => {
      screens.push(component.render(100).join('\n'));
      for (const key of keys) component.handleInput(`tui.select.${key}`);
    }));
    await h.commands['rex-tasks'].handler('', h.ctx);
    return screens.join('\n');
  }
  assert.match(await screen(), pending);
  const batch = h.boundary(); // Queued at a boundary, but not persisted yet.
  assert.match(await screen(), pending);
  assert.equal(h.calls.length, 0);
  h.entries.push(...batch.entries);
  const received = await screen([['down', 'confirm'], ['confirm'], ['cancel'], ['cancel'], ['cancel']]);
  assert.match(received, delivered);
  assert.match(received, language === 'en' ? /review is not confirmed/ : /不代表已审核/);
  assert.doesNotMatch(received, pending);
  await h.events.session_start({}, h.ctx);
  assert.match(await screen(), delivered);

  // Same answer on a new turn is still a new delivery, including the brief
  // interval between writing result.json and publishing its turn file.
  const next = { ...report, sequence: 2, createdAt: '2026-01-01T00:00:00.002Z' };
  await atomicJson(join(run.dir, 'result.json'), next);
  assert.match(await screen(), pending);
  await atomicJson(join(run.dir, 'turn-second.json'), next);
  assert.match(await screen(), pending);
  h.entries.push({ type: 'custom_message', customType: 'rex_result', details: { receipts: [`${run.id}/turn-second.json`] } });
  assert.match(await screen(), delivered);
  assert.equal(h.calls.length, 0); assert.equal(h.messages.length, 0);
  assert.equal(h.widgets.at(-1)?.[1], undefined); // Completed tasks stay off the main overview.

  await atomicJson(join(run.dir, 'activity.json'), { task: 'running', process: 'running' });
  const running = await screen();
  assert.doesNotMatch(running, pending); assert.doesNotMatch(running, delivered);
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  assert.equal((await h.tools.rex_finish.execute('finish', { id: run.id }, undefined, undefined, h.ctx)).isError, undefined);
  const closed = await screen();
  assert.match(closed, language === 'en' ? /Closed/ : /已关闭/);
  assert.doesNotMatch(closed, pending); assert.doesNotMatch(closed, delivered);
  assert.equal(h.calls.length, 1);
});

test('BTW and failed tasks never acquire a delivery/close label', async t => {
  const h = await fixture(t);
  const btw = await task(h.root, 'btw'), failed = await task(h.root, 'agent', 'failed');
  for (const run of [btw, failed]) h.entries.push({ type: 'custom_message', customType: 'rex_result', details: { receipt: `${run.id}/result.json` } });
  await h.events.session_start({}, h.ctx);
  let screen;
  driveOverlays(h.ctx, [component => { screen = component.render(100).join('\n'); component.handleInput('tui.select.cancel'); }]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.match(screen, /BTW/); assert.match(screen, /Failed/);
  assert.doesNotMatch(screen, /awaiting delivery|awaiting close/);
  assert.equal(h.calls.length, 0);
});

test('finish rejects BTW and failed subagents', async t => {
  const h = await fixture(t);
  const btw = await task(h.root, 'btw'), failed = await task(h.root, 'agent', 'failed');
  await h.events.session_start({}, h.ctx);
  for (const run of [btw, failed]) {
    const result = await h.tools.rex_finish.execute('x', { id: run.id }, undefined, undefined, h.ctx);
    assert.equal(result.isError, true);
  }
  assert.equal(h.calls.length, 0);
});

test('automatic shell close failure keeps the terminal and result; subsequent reconciliation retries', async t => {
  let attempts = 0;
  const h = await fixture(t, () => { if (++attempts === 1) throw new Error('Rex unavailable'); });
  const run = await task(h.root, 'shell');
  await h.events.session_start({}, h.ctx);
  const batch = await h.boundary(); h.entries.push(...batch.entries);
  await h.boundary();
  await until(() => attempts === 1);
  assert.equal((await readJson(join(run.dir, 'run.json'))).closed, undefined);
  assert.equal(h.widgets.at(-1)?.[1], undefined); // Completed tasks live in the panel/history only.
  await until(async () => { await h.boundary(); return (await readJson(join(run.dir, 'run.json')))?.closed; });
  assert.equal(attempts, 2);
});

test('overview is bounded, prioritizes active tasks, and sanitizes terminal control input', () => {
  const rows = Array.from({ length: 9 }, (_, i) => ({ id: `id-${i}`, name: `name-${i}`, kind: 'agent',
    task: '\x1b[31m中文任务\nnext\x1b]0;title\x07', closed: false, taskState: 'running',
    processState: i === 8 ? 'running' : 'exited', createdAt: '2026-01-01T00:00:00Z' }));
  assert.equal(orderRows(rows).length, 9);
  const lines = overviewLines(rows, 30);
  assert.equal(lines.length, 10);
  assert.ok(lines.every(line => !/[\x00-\x1f\x7f]/.test(line)));
  assert.match(lines.at(-2), /3 more/);
  assert.equal(fit('中文中文', 5), '中文…');
  assert.equal(fit('abc', 0), '');
});

test('panel maps selected task to owned full ID and rejects actions after session switch', async t => {
  const h = await fixture(t); await task(h.root, 'agent');
  await h.events.session_start({}, h.ctx); await h.boundary();
  driveOverlays(h.ctx, [['down', 'confirm'], component => {
    h.events.session_shutdown(); component.handleInput('tui.select.confirm');
  }]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.equal(h.calls.length, 0);
});


test('completed, failed, interrupted, cancelled, closed and BTW tasks are hidden; history is unchanged', () => {
  const rows = ['completed', 'failed', 'interrupted', 'cancelled', 'exited'].map((taskState, i) => ({
    id: `${i}`, kind: 'agent', taskState, closed: false,
  }));
  rows.push({ id: 'btw', kind: 'btw', taskState: 'running' }, { id: 'closed', kind: 'shell', taskState: 'running', closed: true });
  assert.deepEqual(activeOverviewRows(rows), []);
  assert.deepEqual(overviewLines(rows, 80), []);
  assert.equal(rows.length, 7);
});

test('widget disappears as the last running task completes without deleting panel history', async t => {
  const h = await fixture(t), run = await task(h.root, 'agent', 'running');
  await h.events.session_start({}, h.ctx); await h.boundary();
  assert.equal(typeof h.widgets.at(-1)[1], 'function');
  await atomicJson(join(run.dir, 'result.json'), { text: 'done', status: 'completed' });
  await atomicJson(join(run.dir, 'activity.json'), { task: 'completed', process: 'idle' });
  await h.boundary();
  await until(() => h.widgets.at(-1)[1] === undefined);
  const history = await h.tools.rex_tasks.execute('x', {}, undefined, undefined, h.ctx);
  assert.equal(history.details.length, 1);
  assert.equal(history.details[0].taskState, 'completed');
});

test('compact theme uses desaturated blue title/rules and muted one-line task text', () => {
  const tokens = [];
  const theme = { fg: (token, text) => { tokens.push(token); return text; }, style: (text, options) => { tokens.push(options.fg); return text; } };
  const rows = [{ id: 'a', kind: 'agent', taskState: 'running', name: 'review', task: 'Review the change' }];
  const lines = overviewLines(rows, 80, theme);
  assert.equal(lines.length, 4);
  assert.equal(lines[0], '─'.repeat(80));
  assert.equal(lines.at(-1), lines[0]);
  assert.match(lines[2], /review.*Review the change/);
  assert.ok(tokens.some(token => token?.kind === 'rgb' && token.r === 126 && token.g === 152 && token.b === 173));
  assert.ok(!tokens.includes('warning')); assert.ok(tokens.includes('muted'));
  const noCmd = overviewLines(Array.from({ length: 7 }, (_, i) => ({ id: `${i}`, kind: 'shell', taskState: 'running', name: `j${i}`, task: 'run' })), 80, theme, 'en', { showCommand: false });
  assert.doesNotMatch(noCmd.join('\n'), /\/rex-tasks/);
});

for (const status of ['completed', 'failed', 'interrupted']) test(`turn handoff orders consumed requests for ${status}`, async t => {
  const h = await fixture(t), run = await task(h.root, 'agent', status);
  await atomicJson(join(run.dir, 'turn-one.json'), { status, text: 'REPORT BODY', requests: ['request-one'] });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.ok(content.indexOf('request-one') > content.indexOf(`: ${status}`));
  assert.ok(content.indexOf('request-one') < content.indexOf('REPORT BODY'));
  assert.match(content, new RegExp(`consumed by this turn \\(${status}`));
  assert.match(content, /rex_followup/);
  if (status === 'completed') assert.match(content, /rex_finish/);
  else assert.doesNotMatch(content, /rex_finish/);
});

test('turn handoff places two unreported IDs before previews and text without finish guidance', async t => {
  const h = await fixture(t), run = await task(h.root, 'agent');
  for (const id of ['one', 'two']) await atomicJson(join(run.dir, `input-${id}.json`), { id, text: `preview-${id}`, createdAt: id });
  await atomicJson(join(run.dir, 'turn-one.json'), { status: 'completed', text: 'REPORT BODY' });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.ok(content.indexOf('one (unread)') > 0);
  assert.ok(content.indexOf('two (unread)') > content.indexOf('one (unread)'));
  assert.ok(content.indexOf('two (unread)') < content.indexOf('preview-one'));
  assert.ok(content.indexOf('two (unread)') < content.indexOf('REPORT BODY'));
  assert.doesNotMatch(content, /rex_finish|rex_followup/);
});

test('failed live handoff includes unreported state and follow-up guidance', async t => {
  const h = await fixture(t), run = await task(h.root, 'agent', 'failed');
  await atomicJson(join(run.dir, 'input-one.json'), { id: 'one', text: 'preview', createdAt: '1' });
  await atomicJson(join(run.dir, 'turn-one.json'), { status: 'failed', text: 'REPORT BODY' });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.match(content, /one \(unread\)/); assert.match(content, /rex_followup/); assert.doesNotMatch(content, /rex_finish/);
});

test('exited completed handoff offers finish but not follow-up', async t => {
  const h = await fixture(t), run = await task(h.root, 'agent');
  await atomicJson(join(run.dir, 'exit.json'), { code: 0 });
  await atomicJson(join(run.dir, 'turn-one.json'), { status: 'completed', text: 'REPORT BODY' });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.match(content, /rex_finish/); assert.doesNotMatch(content, /rex_followup/);
});

for (const status of ['failed', 'interrupted']) test(`exited ${status} handoff names no tool`, async t => {
  const h = await fixture(t), run = await task(h.root, 'agent', status);
  await atomicJson(join(run.dir, 'exit.json'), { code: 0 });
  await atomicJson(join(run.dir, 'turn-one.json'), { status, text: 'REPORT BODY' });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.match(content, /REPORT BODY/); assert.doesNotMatch(content, /rex_finish|rex_followup/);
});

for (const status of ['completed', 'failed']) test(`closed agent ${status} handoff names no tool`, async t => {
  const h = await fixture(t), run = await task(h.root, 'agent', status);
  await atomicJson(join(run.dir, 'run.json'), { ...run, closed: true });
  await atomicJson(join(run.dir, 'turn-one.json'), { status, text: 'REPORT BODY' });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.match(content, /REPORT BODY/); assert.doesNotMatch(content, /rex_finish|rex_followup/);
});

for (const requests of [undefined, []]) test(`empty requests add no line (${String(requests)})`, async t => {
  const h = await fixture(t), run = await task(h.root, 'agent');
  await atomicJson(join(run.dir, 'turn-one.json'), { status: 'completed', text: 'REPORT BODY', requests });
  await h.events.session_start({}, h.ctx);
  assert.equal(h.boundary().entries[0].content.split('\n')[1], 'REPORT BODY');
});

test('six-item batch retains unreported IDs ahead of long report text', async t => {
  const h = await fixture(t), run = await task(h.root, 'agent');
  for (const id of ['one', 'two']) await atomicJson(join(run.dir, `input-${id}.json`), { id, text: `preview-${id}`, createdAt: id });
  for (let i = 0; i < 6; i++) await atomicJson(join(run.dir, `turn-${i}.json`), { status: 'completed', text: 'X'.repeat(16000), sequence: i + 1 });
  await h.events.session_start({}, h.ctx);
  const content = h.boundary().entries[0].content;
  assert.match(content, /one \(unread\), two \(unread\)/);
});

test('task list and details stay in overlays, with no notification or transcript dump', async t => {
  const h = await fixture(t); await task(h.root, 'agent');
  await h.events.session_start({}, h.ctx); await h.boundary();
  let notices = 0;
  h.ctx.ui.notify = () => { notices++; };
  driveOverlays(h.ctx, [['down', 'confirm'], ['confirm'], ['cancel'], ['cancel']]);
  await h.commands['rex-tasks'].handler('', h.ctx);
  assert.equal(notices, 0); assert.equal(h.messages.length, 0);
  assert.deepEqual(Object.keys(h.commands).sort(), ['bg', 'btw', 'rex-agent', 'rex-tasks']);
});
