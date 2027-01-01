import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as config from '../src/config.mjs';
import { piArgs } from '../src/core.mjs';
import adapter from '../src/index.mjs';

const extension = '/adapter/index.mjs';

async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-controls-'));
  const keys = ['PI_CODING_AGENT_DIR', 'REX_SESSION', 'REX_BLOCK', 'TERN_PANE', 'PI_REX_RUN_DIR'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
  process.env.REX_SESSION = 'rex'; process.env.REX_BLOCK = 'parent-block';
  delete process.env.TERN_PANE; delete process.env.PI_REX_RUN_DIR;
  const events = {}, tools = {}, calls = [], windows = new Map([['parent-block', 'parent-window']]);
  let serial = 0, cleaned = false;
  const client = {
    async open(run) {
      calls.push(run);
      const block = `block-${++serial}`;
      run.window = run.layout.window || `window-${serial}`;
      run.layout.window = run.window;
      windows.set(block, run.window);
      return block;
    },
    async inspect(run) { return { window: windows.get(run.block) }; },
    events() { return () => {}; },
  };
  const ctx = { cwd: dir, model: { provider: 'provider', id: 'model' }, hasUI: false, isIdle: () => false,
    sessionManager: { getSessionDir: () => dir, getSessionId: () => 'parent', getEntries: () => [], getBranch: () => [] } };
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await events.session_shutdown();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(dir, { recursive: true, force: true });
  };
  t.after(cleanup);
  adapter({ on: (name, handler) => { events[name] = handler; }, registerTool: tool => { tools[tool.name] = tool; },
    registerCommand() {}, getThinkingLevel: () => 'medium' }, { rex: client, offerEnvironment: async () => undefined });
  await events.session_start({}, ctx);
  const launch = (controls = {}, kind = 'subagent') => tools[kind].execute('call', { task: 'task', name: 'scout', ...controls }, undefined, undefined, ctx);
  const launched = async (controls = {}, kind = 'subagent') => {
    const result = await launch(controls, kind);
    assert.equal(result.isError, undefined);
    const run = JSON.parse(await readFile(join(result.details.artifacts, 'run.json'), 'utf8'));
    return { run, args: piArgs(run, extension) };
  };
  return { dir, tools, calls, launch, launched, cleanup };
}

function flag(args, name, value) {
  const index = args.indexOf(name);
  assert.notEqual(index, -1);
  assert.equal(args[index + 1], value);
}

async function refusal(t, controls, error) {
  const h = await harness(t);
  const result = await h.launch(controls);
  assert.equal(result.isError, true);
  assert.equal(result.details.error, error);
  assert.equal(h.calls.length, 0);
  const files = await readdir(join(h.dir, 'rex-adapter', 'parent')).catch(e => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  assert.deepEqual(files, []);
  const valid = await h.launch();
  assert.equal(valid.isError, undefined);
  assert.equal(h.calls.length, 1);
  await h.cleanup();
}

test('subagent schema exposes the controls and preserves existing fields', async t => {
  const h = await harness(t), schema = h.tools.subagent.parameters;
  const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  assert.deepEqual(schema.properties.thinking, { type: 'string', enum: levels, description: 'Thinking level for this subagent' });
  assert.deepEqual([...config.THINKING_LEVELS], levels);
  assert.deepEqual(schema.properties.tools, { type: 'array', items: { type: 'string' }, description: 'Tool names or patterns to allow' });
  assert.deepEqual(schema.properties.excludeTools, { type: 'array', items: { type: 'string' }, description: 'Tool names or patterns to exclude' });
  assert.deepEqual(schema.properties.mcp, { type: 'boolean', description: 'Disable built-in MCP when false' });
  for (const name of ['task', 'name', 'cwd', 'model']) assert.deepEqual(schema.properties[name], { type: 'string', minLength: 1 });
  assert.deepEqual(schema.properties.fork, { type: 'boolean' });
  assert.deepEqual(Object.keys(schema.properties), ['task', 'name', 'cwd', 'model', 'fork', 'thinking', 'tools', 'excludeTools', 'mcp']);
  assert.deepEqual(schema.required, ['task']);
  assert.equal(schema.additionalProperties, false);
});

test('allowlist normalizes names without leaking to the next launch', async t => {
  const h = await harness(t);
  const { run, args } = await h.launched({ tools: ['read, grep', ' mcp__* ', 'unknown', ' ', ','] });
  assert.equal(run.tools, 'read,grep,mcp__*,unknown');
  flag(args, '--tools', 'read,grep,mcp__*,unknown');
  const next = await h.launched();
  assert.equal(Object.hasOwn(next.run, 'tools'), false);
  assert.equal(next.args.includes('--tools'), false);
});

test('denylist is normalized and follows an overlapping allowlist', async t => {
  const h = await harness(t);
  const one = await h.launched({ excludeTools: ['bash, mcp__*', 'unknown', ' '] });
  assert.equal(one.run.excludeTools, 'bash,mcp__*,unknown');
  flag(one.args, '--exclude-tools', 'bash,mcp__*,unknown');
  assert.equal(one.args.includes('--tools'), false);
  const both = await h.launched({ thinking: 'high', tools: ['read', 'bash'], excludeTools: ['read', 'bash'], mcp: false });
  assert.equal(both.run.tools, 'read,bash');
  assert.equal(both.run.excludeTools, 'read,bash');
  assert.equal(both.run.thinking, 'high');
  assert.equal(both.run.noMcp, true);
  flag(both.args, '--thinking', 'high'); flag(both.args, '--tools', 'read,bash');
  flag(both.args, '--exclude-tools', 'read,bash');
  assert.ok(both.args.includes('--no-mcp'));
  assert.equal(both.args.indexOf('--exclude-tools'), both.args.indexOf('--tools') + 2);
});

test('only mcp false disables built-in MCP', async t => {
  const h = await harness(t);
  const disabled = await h.launched({ mcp: false });
  assert.equal(disabled.run.noMcp, true);
  assert.ok(disabled.args.includes('--no-mcp'));
  for (const controls of [{ mcp: true }, {}, { thinking: undefined, tools: undefined, excludeTools: undefined, mcp: undefined }]) {
    const next = await h.launched(controls);
    assert.equal(Object.hasOwn(next.run, 'noMcp'), false);
    for (const name of ['--tools', '--exclude-tools', '--no-mcp']) assert.equal(next.args.includes(name), false);
  }
});

test('invalid thinking and control order are rejected before launch', async t => {
  const thinking = 'thinking must be one of off, minimal, low, medium, high, xhigh, max';
  for (const value of ['bogus', null, '']) await refusal(t, { thinking: value }, thinking);
  await refusal(t, { thinking: 'bogus', tools: [], excludeTools: [], mcp: 'bad' }, thinking);
  await refusal(t, { tools: [], excludeTools: [], mcp: 'bad' }, 'tools must name at least one tool; omit tools for no restriction');
  await refusal(t, { excludeTools: [], mcp: 'bad' }, 'excludeTools must name at least one tool; omit excludeTools for no restriction');
});

test('invalid and empty lists are rejected before launch', async t => {
  for (const name of ['tools', 'excludeTools']) {
    for (const value of ['read', null, ['read', 1]]) await refusal(t, { [name]: value }, `${name} must be an array of strings`);
    for (const value of [[], ['  '], [',']]) await refusal(t, { [name]: value }, `${name} must name at least one tool; omit ${name} for no restriction`);
  }
});

test('signed normalized list entries are rejected before launch', async t => {
  for (const name of ['tools', 'excludeTools']) {
    for (const [value, entry] of [[['+read'], '+read'], [['-bash'], '-bash'], [['+read', '-bash'], '+read'], [['read,+bash'], '+bash'], [['read,-bash'], '-bash']]) {
      const error = name === 'tools'
        ? `tools must use plain tool names or * patterns, not "${entry}"; use excludeTools to exclude tools`
        : `excludeTools must use plain tool names or * patterns without a + or - prefix (got "${entry}")`;
      await refusal(t, { [name]: value }, error);
    }
  }
});

test('non-boolean MCP values are rejected before launch', async t => {
  for (const value of ['false', null]) await refusal(t, { mcp: value }, 'mcp must be a boolean');
});

test('omitted controls preserve the complete argv', async t => {
  const h = await harness(t), { run, args } = await h.launched();
  assert.deepEqual(args, ['--session', join(run.dir, 'session.jsonl'), '--name', 'Agent · scout', '-e', extension,
    '--approve', '--model', 'provider/model', '--thinking', 'medium', '--', `@${join(run.dir, 'prompt.md')}`]);
});

test('side conversation schema remains unchanged', async t => {
  const h = await harness(t), schema = h.tools.btw.parameters;
  assert.deepEqual(schema, { type: 'object', properties: {
    task: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 },
    cwd: { type: 'string', minLength: 1 }, model: { type: 'string', minLength: 1 }, fork: { type: 'boolean' },
    thinking: { type: 'string', minLength: 1 },
    fresh: { type: 'boolean', description: 'Close any existing side conversation and start a fresh fork from the current branch' },
  }, required: [], additionalProperties: false });
});

test('fresh side conversation retains unvalidated thinking', async t => {
  const h = await harness(t), { run, args } = await h.launched({ fresh: true, thinking: 'bogus' }, 'btw');
  assert.equal(run.thinking, 'bogus'); flag(args, '--thinking', 'bogus');
});

test('explicit thinking overrides parent without leaking across launches', async t => {
  const h = await harness(t);
  for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const { run, args } = await h.launched({ thinking: level, model: 'provider/model:low' });
    assert.equal(run.thinking, level); assert.equal(run.model, 'provider/model:low');
    flag(args, '--thinking', level); flag(args, '--model', 'provider/model:low');
  }
  const next = await h.launched();
  assert.equal(next.run.thinking, 'medium'); flag(next.args, '--thinking', 'medium');
});
