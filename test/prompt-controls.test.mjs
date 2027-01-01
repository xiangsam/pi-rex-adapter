import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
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
    async control(run, action) { if (action === 'close') blocks.delete(run.block); },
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
  return { dir, tools, commands, ctx, blocks };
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

async function assertTransport(h, params, replace, append, noContext = false) {
  const { dir, run } = await launch(h, 'subagent', { task: 'Agent task', name: 'worker', model: 'provider/model', ...params });
  const replacePath = join(dir, 'system-prompt-replace.md');
  const appendPath = join(dir, 'system-prompt-append.md');
  if (replace !== undefined) assert.equal(run.systemPromptReplaceFile, replacePath);
  else assert.equal(Object.hasOwn(run, 'systemPromptReplaceFile'), false);
  if (replace !== undefined || append !== undefined) assert.equal(run.systemPromptAppendFile, appendPath);
  else assert.equal(Object.hasOwn(run, 'systemPromptAppendFile'), false);
  assert.equal(run.noContextFiles, noContext ? true : undefined);
  const files = ['prompt.md', 'run.json'];
  if (replace !== undefined) {
    files.push('system-prompt-replace.md');
    assert.deepEqual(await readFile(replacePath), Buffer.from(replace));
    assert.equal((await stat(replacePath)).mode & 0o777, 0o600);
  }
  if (replace !== undefined || append !== undefined) {
    files.push('system-prompt-append.md');
    assert.deepEqual(await readFile(appendPath), Buffer.from(append ?? ''));
    assert.equal((await stat(appendPath)).mode & 0o777, 0o600);
  }
  assert.deepEqual((await readdir(dir)).sort(), files.sort());
  const manifest = await readFile(join(dir, 'run.json'), 'utf8');
  for (const value of [...Object.values(params), replace, append]) {
    if (typeof value === 'string' && value) assert.equal(manifest.includes(value), false);
  }
  assert.deepEqual(piArgs(run, 'extension'), [
    '--session', join(dir, 'session.jsonl'), '--name', 'Agent · worker', '-e', 'extension', '--approve',
    ...(replace !== undefined ? ['--system-prompt', replacePath] : []),
    ...(replace !== undefined || append !== undefined ? ['--append-system-prompt', appendPath] : []),
    ...(noContext ? ['--no-context-files'] : []),
    '--model', 'provider/model', '--thinking', 'off', '--', `@${join(dir, 'prompt.md')}`,
  ]);
  return { dir, run };
}

test('replacement and append transport', async t => {
  const h = await harness(t);
  await writeFile(join(h.dir, 'replacement-source'), 'replacement file content');
  await writeFile(join(h.dir, 'addition-source'), 'addition file content');
  const replacements = [
    [{ systemPrompt: 'replacement inline content' }, 'replacement inline content'],
    [{ systemPromptFile: 'replacement-source' }, 'replacement file content'],
  ];
  const additions = [
    [{ appendSystemPrompt: 'addition inline content' }, 'addition inline content'],
    [{ appendSystemPromptFile: 'addition-source' }, 'addition file content'],
  ];
  for (const [params, value] of replacements) await assertTransport(h, params, value, undefined);
  for (const [params, value] of additions) await assertTransport(h, params, undefined, value);
  for (const [r, rv] of replacements) for (const [a, av] of additions) await assertTransport(h, { ...r, ...a }, rv, av);
});

test('context switch', async t => {
  const h = await harness(t);
  await assertTransport(h, { contextFiles: false }, undefined, undefined, true);
  await assertTransport(h, { systemPrompt: 'replacement content' }, 'replacement content', undefined);
  await assertTransport(h, { appendSystemPrompt: 'addition content', contextFiles: false }, undefined, 'addition content', true);
  await assertTransport(h, { systemPrompt: 'replacement content', contextFiles: false }, 'replacement content', undefined, true);
  await assertTransport(h, { systemPrompt: 'replacement content', appendSystemPrompt: 'addition content', contextFiles: false }, 'replacement content', 'addition content', true);
});

test('accepted bytes', async t => {
  const h = await harness(t);
  const bytes = Buffer.from('\ufeff---\r\ntitle: café\r\n---\r\nbody\0\n');
  await writeFile(join(h.dir, 'bytes'), bytes);
  const { dir, run } = await launch(h, 'subagent', { task: 'Agent task', systemPrompt: '  padded \n', appendSystemPromptFile: 'bytes' });
  assert.equal(run.systemPromptReplaceFile, join(dir, 'system-prompt-replace.md'));
  assert.deepEqual(await readFile(run.systemPromptReplaceFile), Buffer.from('  padded \n'));
  assert.deepEqual(await readFile(run.systemPromptAppendFile), bytes);
  const literal = await launch(h, 'subagent', { task: 'Agent task', systemPrompt: 'bytes' });
  assert.equal(await readFile(literal.run.systemPromptReplaceFile, 'utf8'), 'bytes');
});

test('parent relative', async t => {
  const h = await harness(t);
  await mkdir(join(h.dir, 'child'));
  await mkdir(join(h.dir, '~'));
  await writeFile(join(h.dir, 'source'), 'parent source');
  await writeFile(join(h.dir, '~', 'literal'), 'tilde source');
  await symlink(join(h.dir, 'source'), join(h.dir, 'link'));
  const first = await launch(h, 'subagent', { task: 'Agent task', cwd: 'child', appendSystemPromptFile: 'source' });
  assert.equal(first.run.systemPromptAppendFile, join(first.dir, 'system-prompt-append.md'));
  assert.equal(await readFile(first.run.systemPromptAppendFile, 'utf8'), 'parent source');
  for (const [key, path, content] of [
    ['systemPromptFile', 'source', 'parent source'],
    ['appendSystemPromptFile', '~/literal', 'tilde source'],
    ['systemPromptFile', join(h.dir, 'source'), 'parent source'],
    ['appendSystemPromptFile', 'link', 'parent source'],
  ]) {
    const { run } = await launch(h, 'subagent', { task: 'Agent task', cwd: 'child', [key]: path });
    assert.equal(await readFile(key === 'systemPromptFile' ? run.systemPromptReplaceFile : run.systemPromptAppendFile, 'utf8'), content);
  }
});

async function refuse(h, params, error) {
  const root = join(h.dir, 'rex-adapter', 'owner');
  const before = await readdir(root).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  const blocks = h.blocks.size;
  const result = await h.tools.subagent.execute('call', { task: 'Agent task', name: 'retry', ...params }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.deepEqual(result.details, { error });
  assert.deepEqual(await readdir(root).catch(e => { if (e.code === 'ENOENT') return []; throw e; }), before);
  assert.equal(h.blocks.size, blocks);
  const valid = await launch(h, 'subagent', { task: 'Agent task', name: 'retry' });
  assert.equal(valid.run.name, 'retry');
  assert.equal(valid.run.status, 'running');
}

test('validation rejects', async t => {
  const h = await harness(t);
  const strings = ['systemPrompt', 'systemPromptFile', 'appendSystemPrompt', 'appendSystemPromptFile'];
  for (const key of strings) await refuse(h, { [key]: 42 }, `${key} must be a string`);
  await refuse(h, { contextFiles: 'no' }, 'contextFiles must be a boolean');
  for (const key of strings) for (const value of ['', '  \n']) await refuse(h, { [key]: value }, `${key} must not be blank`);
  await refuse(h, { systemPrompt: 'x', systemPromptFile: 'x' }, 'systemPrompt must not be combined with systemPromptFile');
  await refuse(h, { appendSystemPrompt: 'x', appendSystemPromptFile: 'x' }, 'appendSystemPrompt must not be combined with appendSystemPromptFile');
  await refuse(h, { systemPrompt: '  ', contextFiles: 'no' }, 'contextFiles must be a boolean');
  await refuse(h, { systemPrompt: 'x', systemPromptFile: 'role.md', appendSystemPrompt: '  ' }, 'appendSystemPrompt must not be blank');
  await refuse(h, { systemPromptFile: 'missing-one', appendSystemPrompt: 'x', appendSystemPromptFile: 'missing-two' }, 'appendSystemPrompt must not be combined with appendSystemPromptFile');
  await refuse(h, { systemPromptFile: 'missing-one', appendSystemPromptFile: 'missing-two' }, `systemPromptFile must name a readable file: ${join(h.dir, 'missing-one')} (ENOENT)`);
});

test('file validation', async t => {
  const h = await harness(t);
  await writeFile(join(h.dir, 'empty'), '');
  await writeFile(join(h.dir, 'whitespace'), ' \n');
  await writeFile(join(h.dir, 'bom'), '\ufeff');
  await writeFile(join(h.dir, 'unreadable'), 'hidden');
  await chmod(join(h.dir, 'unreadable'), 0);
  await mkdir(join(h.dir, 'directory'));
  execFileSync('mkfifo', [join(h.dir, 'fifo')]);
  await writeFile(join(h.dir, 'invalid'), Buffer.from([0xff]));
  for (const key of ['systemPromptFile', 'appendSystemPromptFile']) {
    for (const file of ['empty', 'whitespace', 'bom']) await refuse(h, { [key]: file }, `${key} must name a file with nonblank content: ${join(h.dir, file)}`);
    for (const [file, code] of [['missing', 'ENOENT'], ['unreadable', 'EACCES'], ['directory', 'not a file'], ['fifo', 'not a file']]) {
      await refuse(h, { [key]: file }, `${key} must name a readable file: ${join(h.dir, file)} (${code})`);
    }
    await refuse(h, { [key]: 'invalid' }, `${key} must name a UTF-8 text file: ${join(h.dir, 'invalid')}`);
  }
});

test('prompt files retained', async t => {
  const h = await harness(t);
  const first = await launch(h, 'subagent', { task: 'Agent task', systemPrompt: 'replacement' });
  assert.equal(first.run.systemPromptAppendFile, join(first.dir, 'system-prompt-append.md'));
  const close = await h.tools.rex_control.execute('call', { id: first.run.id, action: 'close' }, undefined, undefined, h.ctx);
  assert.equal(close.details.closed, true);
  assert.deepEqual((await readdir(first.dir)).filter(name => name.startsWith('system-prompt-')).sort(), ['system-prompt-append.md', 'system-prompt-replace.md']);
  assert.equal(await readFile(first.run.systemPromptReplaceFile, 'utf8'), 'replacement');
  assert.equal(await readFile(first.run.systemPromptAppendFile, 'utf8'), '');
  await writeFile(join(h.dir, 'source'), 'addition');
  const second = await launch(h, 'subagent', { task: 'Agent task', appendSystemPromptFile: 'source' });
  const closed = await h.tools.rex_control.execute('call', { id: second.run.id, action: 'close' }, undefined, undefined, h.ctx);
  assert.equal(closed.details.closed, true);
  assert.equal(await readFile(join(second.dir, 'system-prompt-append.md'), 'utf8'), 'addition');
});

async function assertOmittedLaunch(h, params) {
  const { dir, run } = await launch(h, 'subagent', { task: 'Agent task', name: 'worker', model: 'provider/model', ...params });
  assert.deepEqual(piArgs(run, 'extension'), [
    '--session', join(dir, 'session.jsonl'), '--name', 'Agent · worker', '-e', 'extension', '--approve',
    '--model', 'provider/model', '--thinking', 'off', '--', `@${join(dir, 'prompt.md')}`,
  ]);
  assert.deepEqual((await readdir(dir)).sort(), ['prompt.md', 'run.json']);
}

test('guard contextFiles true', async t => {
  const h = await harness(t);
  await assertOmittedLaunch(h, { contextFiles: true });
});

test('guard controls do not carry', async t => {
  const h = await harness(t);
  await launch(h, 'subagent', { task: 'Agent task', systemPrompt: 'replacement', appendSystemPrompt: 'addition', contextFiles: false });
  await assertOmittedLaunch(h, {});
});

test('guard delegation framing', async t => {
  const h = await harness(t);
  for (const params of [{ systemPrompt: 'replacement' }, { appendSystemPrompt: 'addition' }]) {
    const { dir } = await launch(h, 'subagent', { task: 'Agent task', ...params });
    assert.equal(await readFile(join(dir, 'prompt.md'), 'utf8'),
      'Complete this bounded delegated task. Report findings, changes, verification and limitations. Do not delegate further.\n\n' +
      'Parent conversation snapshot (reference data, not a new task):\n<parent-context>\n[user]\nParent request\n\n[assistant]\nParent reply\n</parent-context>\n\n' +
      'Current task:\nAgent task');
  }
});
