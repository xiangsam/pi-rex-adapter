import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import adapter from '../src/index.mjs';
import { piArgs } from '../src/core.mjs';

async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-prompt-'));
  const keys = ['PI_CODING_AGENT_DIR', 'REX_SESSION', 'REX_BLOCK', 'TERN_PANE', 'PI_REX_RUN_DIR'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
  process.env.REX_SESSION = 'rex';
  process.env.REX_BLOCK = 'parent';
  delete process.env.TERN_PANE;
  delete process.env.PI_REX_RUN_DIR;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  const events = {}, tools = {}, commands = {};
  const blocks = new Map([['parent', 'main']]);
  let count = 0;
  const rex = {
    async inspect(run) { return { window: blocks.get(run.block) }; },
    async open(run) {
      const block = `block-${++count}`;
      run.window = run.layout.window || `window-${count}`;
      run.layout.window = run.window;
      blocks.set(block, run.window);
      return block;
    },
  };
  const branch = [
    { type: 'message', message: { role: 'user', content: 'Parent request' } },
    { type: 'message', message: { role: 'assistant', content: 'Parent reply' } },
  ];
  const ctx = {
    cwd: dir, hasUI: false, isIdle: () => false,
    sessionManager: { getSessionDir: () => dir, getSessionId: () => 'owner', getEntries: () => [], getBranch: () => branch },
  };
  adapter({
    on: (name, handler) => { events[name] = handler; },
    registerTool: definition => { tools[definition.name] = definition; },
    registerCommand: (name, definition) => { commands[name] = definition; },
    getThinkingLevel: () => 'off',
  }, { rex, offerEnvironment: async () => undefined });
  t.after(() => events.session_shutdown());
  await events.session_start({}, ctx);
  return { dir, tools, commands, ctx };
}

async function launch(h, name, params) {
  const result = await h.tools[name].execute('call', params, undefined, undefined, h.ctx);
  assert.equal(result.isError, undefined, JSON.stringify(result.details));
  const dir = result.details.artifacts;
  const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'));
  return { dir, run };
}

test('guard omission preserves launch', async t => {
  const h = await harness(t);
  const { dir, run } = await launch(h, 'subagent', { task: 'Agent task', name: 'worker', model: 'provider/model' });
  assert.deepEqual(piArgs(run, 'extension'), [
    '--session', join(dir, 'session.jsonl'), '--name', 'Agent · worker', '-e', 'extension', '--approve',
    '--model', 'provider/model', '--thinking', 'off', '--', `@${join(dir, 'prompt.md')}`,
  ]);
  assert.deepEqual((await readdir(dir)).sort(), ['prompt.md', 'run.json']);
  assert.equal(await readFile(join(dir, 'prompt.md'), 'utf8'),
    'Complete this bounded delegated task. Report findings, changes, verification and limitations. Do not delegate further.\n\n' +
    'Parent conversation snapshot (reference data, not a new task):\n<parent-context>\n[user]\nParent request\n\n[assistant]\nParent reply\n</parent-context>\n\n' +
    'Current task:\nAgent task');
});

test('guard btw preserves launch', async t => {
  const h = await harness(t);
  const { dir, run } = await launch(h, 'btw', { task: 'Side task', name: 'side', fork: false, model: 'provider/side' });
  assert.deepEqual(piArgs(run, 'extension'), [
    '--session', join(dir, 'session.jsonl'), '--name', 'BTW · side', '-e', 'extension', '--approve',
    '--append-system-prompt', join(dir, 'system-prompt.md'), '--model', 'provider/side', '--thinking', 'off',
    '--', `@${join(dir, 'prompt.md')}`, 'Answer the BTW side question above directly.',
  ]);
  assert.deepEqual((await readdir(dir)).sort(), ['prompt.md', 'run.json', 'system-prompt.md']);
  assert.equal(await readFile(join(dir, 'prompt.md'), 'utf8'), 'Side question:\nSide task');
});

test('schema exposes prompt controls', async t => {
  const h = await harness(t);
  const schema = h.tools.subagent.parameters;
  assert.deepEqual(schema.properties.systemPrompt, { type: 'string', description: 'Text that replaces the system prompt' });
  assert.deepEqual(schema.properties.systemPromptFile, { type: 'string', description: 'File whose text replaces the system prompt' });
  assert.deepEqual(schema.properties.appendSystemPrompt, { type: 'string', description: 'Text appended to the system prompt' });
  assert.deepEqual(schema.properties.appendSystemPromptFile, { type: 'string', description: 'File whose text is appended to the system prompt' });
  assert.deepEqual(schema.properties.contextFiles, { type: 'boolean', description: 'Skip AGENTS.md and CLAUDE.md context files when false' });
  for (const name of ['task', 'name', 'cwd', 'model']) assert.deepEqual(schema.properties[name], { type: 'string', minLength: 1 });
  assert.deepEqual(schema.properties.fork, { type: 'boolean' });
  assert.deepEqual(schema.required, ['task']);
  assert.equal(schema.additionalProperties, false);
});

test('guard other launch paths', async t => {
  const h = await harness(t);
  assert.deepEqual(Object.keys(h.tools.btw.parameters.properties), ['task', 'name', 'cwd', 'model', 'fork', 'thinking', 'fresh']);
  assert.deepEqual(Object.keys(h.tools.bg_run.parameters.properties), ['command', 'name', 'cwd']);

  await h.commands['rex-agent'].handler('Command task', h.ctx);
  const root = join(h.dir, 'rex-adapter', 'owner');
  const names = await readdir(root);
  assert.equal(names.length, 1);
  const dir = join(root, names[0]);
  const run = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'));
  assert.deepEqual(piArgs(run, 'extension'), [
    '--session', join(dir, 'session.jsonl'), '--name', 'Agent · Command task', '-e', 'extension', '--approve',
    '--thinking', 'off', '--', `@${join(dir, 'prompt.md')}`,
  ]);
  assert.deepEqual((await readdir(dir)).sort(), ['prompt.md', 'run.json']);
  assert.equal(await readFile(join(dir, 'prompt.md'), 'utf8'),
    'Complete this bounded delegated task. Report findings, changes, verification and limitations. Do not delegate further.\n\n' +
    'Parent conversation snapshot (reference data, not a new task):\n<parent-context>\n[user]\nParent request\n\n[assistant]\nParent reply\n</parent-context>\n\n' +
    'Current task:\nCommand task');

  const shell = await launch(h, 'bg_run', { command: 'printf hello', name: 'job' });
  assert.deepEqual((await readdir(shell.dir)).sort(), ['prompt.md', 'run.json']);
  for (const field of ['systemPromptReplaceFile', 'systemPromptAppendFile', 'noContextFiles']) {
    assert.equal(Object.hasOwn(shell.run, field), false);
  }
});
