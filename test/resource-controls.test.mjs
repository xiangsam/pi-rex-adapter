import test from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import * as core from '../src/core.mjs';
import adapter from '../src/index.mjs';

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-resources-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function assertError(action, message) {
  assert.throws(action, { name: 'Error', message });
}

test('resource controls validate in phases and return only effective resolved fields', async t => {
  assert.equal(typeof core.resolveSubagentResourceControls, 'function');
  const dir = await temporary(t);
  await mkdir(join(dir, '~'));
  await mkdir(join(dir, 'directory'));
  await writeFile(join(dir, '~', 'a,b.md'), 'skill');
  await writeFile(join(dir, 'extension,one.js'), 'extension');
  await symlink(join(dir, '~', 'a,b.md'), join(dir, 'link.md'));
  const resolveControls = (params, fs) => core.resolveSubagentResourceControls(params, dir, fs);
  const skillPaths = [' ~/a,b.md ', 'directory', 'link.md'];
  const extensions = [' extension,one.js ', 'directory', ' builtin:missing ', 'npm:pkg', 'github:owner/repo', 'git://host/repo', 'http://host/a', 'https://host/b', 'ssh://host/c'];
  const skills = [join(dir, '~', 'a,b.md'), join(dir, 'directory'), join(dir, 'link.md')];
  const exts = [join(dir, 'extension,one.js'), join(dir, 'directory'), 'builtin:missing', 'npm:pkg', 'github:owner/repo', 'git://host/repo', 'http://host/a', 'https://host/b', 'ssh://host/c'];
  const keys = ['noSkills', 'skillPaths', 'noExtensions', 'extensions'];
  const cases = [
    [{}, {}],
    [{ ambientSkills: true, ambientExtensions: true }, {}],
    [{ ambientSkills: false }, { noSkills: true }],
    [{ ambientExtensions: false }, { noExtensions: true }],
    [{ skillPaths }, { skillPaths: skills }],
    [{ ambientSkills: true, skillPaths }, { skillPaths: skills }],
    [{ extensions }, { extensions: exts }],
    [{ ambientExtensions: true, extensions }, { extensions: exts }],
    [{ ambientSkills: false, skillPaths, ambientExtensions: false, extensions }, { noSkills: true, skillPaths: skills, noExtensions: true, extensions: exts }],
  ];
  for (const [input, expected] of cases) {
    const result = resolveControls(input);
    assert.deepEqual(result, expected);
    for (const key of keys.filter(key => !(key in expected))) assert.equal(key in result, false, key);
  }
  assert.deepEqual(resolveControls({ skillPaths }), resolveControls({ ambientSkills: true, skillPaths }));
  assert.deepEqual(resolveControls({ extensions }), resolveControls({ ambientExtensions: true, extensions }));

  for (const [input, message] of [
    [{ ambientSkills: 'false', ambientExtensions: 0 }, 'ambientSkills must be a boolean when supplied.'],
    [{ ambientExtensions: 0, skillPaths: 'x' }, 'ambientExtensions must be a boolean when supplied.'],
    [{ skillPaths: 'x', extensions: 0 }, 'skillPaths must be an array of strings when supplied.'],
    [{ extensions: 'x' }, 'extensions must be an array of strings when supplied.'],
    [{ skillPaths: [' ', 1] }, 'skillPaths[1] must be a string.'],
    [{ skillPaths: [' '], extensions: [1] }, 'extensions[0] must be a string.'],
    [{ skillPaths: [] }, 'skillPaths must not be empty; omit skillPaths, and set ambientSkills: false instead if you want to suppress ambient skills.'],
    [{ extensions: [] }, 'extensions must not be empty; omit extensions, and set ambientExtensions: false instead if you want to suppress ambient extensions.'],
    [{ skillPaths: ['  '] }, 'skillPaths[0] "  " is blank; pass a non-blank path or source.'],
    [{ skillPaths: [' FILE:/tmp/a '] }, 'skillPaths[0] " FILE:/tmp/a " is a file: URI; pass a filesystem path instead.'],
  ]) assertError(() => resolveControls(input), message);

  for (const [input, message] of [
    [{ extensions: ['file:///tmp/a\0b'] }, 'extensions[0] "file:///tmp/a\\u0000b" contains a NUL byte; pass a path or source without NUL bytes.'],
    [{ skillPaths: ['missing.md'], extensions: [' FILE:/tmp/example '] }, 'extensions[0] " FILE:/tmp/example " is a file: URI; pass a filesystem path instead.'],
    [{ skillPaths: ['missing.md'], extensions: ['git: //'] }, 'extensions[0] "git: //" has an empty Pi source specifier; provide a non-empty specifier.'],
  ]) {
    let stats = 0, accesses = 0;
    assertError(() => resolveControls(input, { statSync() { stats++; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }, accessSync() { accesses++; } }), message);
    assert.equal(stats, 0); assert.equal(accesses, 0);
  }
  for (const source of ['builtin:', 'npm:   ', 'git:', 'git://', 'git: //', 'github:', 'http://', 'https://', 'ssh://']) {
    assertError(() => resolveControls({ extensions: [source] }), `extensions[0] ${JSON.stringify(source)} has an empty Pi source specifier; provide a non-empty specifier.`);
  }
  for (const local of ['http:foo', 'GITHUB:owner/repo']) {
    assertError(() => resolveControls({ extensions: [local] }), `extensions[0] ${JSON.stringify(local)} resolved to ${JSON.stringify(resolve(dir, local))}: path is missing or a symlink is broken; pass an existing path.`);
  }
  let mode;
  assert.deepEqual(resolveControls({ skillPaths: ['link.md'] }, { accessSync(_path, requested) { mode = requested; } }), { skillPaths: [join(dir, 'link.md')] });
  assert.equal(mode, constants.R_OK);
});

test('resource arguments retain shared launch ordering and stay agent-only', async t => {
  const dir = await temporary(t);
  const extension = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
  const run = { kind: 'agent', runtime: 'direct-pi', name: 'literal $(x)', dir, cwd: dir, piBin: '/fake/pi', model: 'model', thinking: 'low', tools: 'read,bash', noMcp: true };
  const head = ['--session', join(dir, 'session.jsonl'), '--name', 'Agent · literal $(x)', '-e', extension, '--approve', '--model', 'model', '--thinking', 'low', '--tools', 'read,bash', '--no-mcp'];
  const tail = ['--', `@${join(dir, 'prompt.md')}`];
  const skillPaths = ['/a,b.md', '/other skill.md'];
  const extensions = ['/ext,a.js', 'github:owner/repo'];
  const flags = ['--no-skills', '--skill', skillPaths[0], '--skill', skillPaths[1], '--no-extensions', '-e', extensions[0], '-e', extensions[1]];
  const configurations = [
    [{}, []],
    [{ noSkills: true }, ['--no-skills']],
    [{ noExtensions: true }, ['--no-extensions']],
    [{ noSkills: true, noExtensions: true }, ['--no-skills', '--no-extensions']],
    [{ skillPaths }, ['--skill', skillPaths[0], '--skill', skillPaths[1]]],
    [{ extensions }, ['-e', extensions[0], '-e', extensions[1]]],
    [{ noSkills: true, skillPaths }, ['--no-skills', '--skill', skillPaths[0], '--skill', skillPaths[1]]],
    [{ noExtensions: true, extensions }, ['--no-extensions', '-e', extensions[0], '-e', extensions[1]]],
    [{ noSkills: true, skillPaths, noExtensions: true, extensions }, flags],
  ];
  for (const [controls, expected] of configurations) assert.deepEqual(core.piArgs({ ...run, ...controls }, extension), [...head, ...expected, ...tail]);
  const resolveControls = params => core.resolveSubagentResourceControls(params, dir);
  assert.deepEqual(core.piArgs({ ...run, ...resolveControls({}) }, extension), core.piArgs({ ...run, ...resolveControls({ ambientSkills: true, ambientExtensions: true }) }, extension));
  const actualSkill = join(dir, 'skill.md');
  await writeFile(actualSkill, 'skill');
  for (const [list, enabled] of [
    [{ skillPaths: [actualSkill] }, { ambientSkills: true, skillPaths: [actualSkill] }],
    [{ extensions: ['builtin:missing'] }, { ambientExtensions: true, extensions: ['builtin:missing'] }],
  ]) assert.deepEqual(core.piArgs({ ...run, ...resolveControls(list) }, extension), core.piArgs({ ...run, ...resolveControls(enabled) }, extension));

  const controlled = { ...run, noSkills: true, skillPaths, noExtensions: true, extensions };
  const expected = [...head, ...flags, ...tail];
  const runtime = { env: {}, execPath: '/fake/node', versions: { node: '22.0.0' } };
  assert.deepEqual(core.directPiCommand(controlled, runtime), ['/usr/bin/env', `PI_REX_RUN_DIR=${dir}`, '/fake/pi', ...expected]);
  assert.deepEqual(core.launchCommand(controlled, '/runner', runtime), ['/usr/bin/env', `PI_REX_RUN_DIR=${dir}`, '/fake/pi', ...expected]);
  const launcher = fileURLToPath(new URL('../src/env-launcher.mjs', import.meta.url));
  assert.deepEqual(core.launchCommand({ ...controlled, envSocket: '/socket' }, '/runner', runtime), ['/fake/node', launcher, '/socket', dir, '/fake/pi', ...expected]);
  for (const kind of ['btw', 'shell']) {
    assert.deepEqual(core.piArgs({ ...controlled, kind }, extension), core.piArgs({ ...run, kind }, extension));
  }

  const fakePi = join(dir, 'fake-pi.mjs');
  await writeFile(fakePi, "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.PI_REX_RUN_DIR + '/argv.json', JSON.stringify(process.argv.slice(2)));\n");
  await writeFile(join(dir, 'run.json'), JSON.stringify({ ...controlled, piBin: fakePi }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), dir], { stdio: 'ignore' });
  assert.equal((await once(child, 'close'))[0], 0);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'argv.json'), 'utf8')), expected);
});

const resourceKeys = ['noSkills', 'skillPaths', 'noExtensions', 'extensions'];
const adapterExtension = fileURLToPath(new URL('../src/index.mjs', import.meta.url));

async function adapterFixture(t, { fs = {}, parentLookup = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-controls-'));
  const root = join(dir, 'rex-adapter', 'parent');
  const previous = { REX_SESSION: process.env.REX_SESSION, REX_BLOCK: process.env.REX_BLOCK,
    PI_REX_RUN_DIR: process.env.PI_REX_RUN_DIR, TERN_PANE: process.env.TERN_PANE, TERM_PROGRAM: process.env.TERM_PROGRAM };
  delete process.env.REX_SESSION;
  delete process.env.REX_BLOCK;
  delete process.env.PI_REX_RUN_DIR;
  delete process.env.TERN_PANE;
  delete process.env.TERM_PROGRAM;
  process.env.REX_BLOCK = 'parent-block';
  if (parentLookup) delete process.env.REX_SESSION; else process.env.REX_SESSION = 'rex';
  const events = {}, tools = {}, commands = {}, counts = { parentContext: 0, inspect: 0, open: 0 };
  const ctx = { cwd: dir, hasUI: false, isIdle: () => false, sessionManager: {
    getSessionDir: () => dir, getSessionId: () => 'parent', getEntries: () => [], getBranch: () => [],
  } };
  const pi = { on: (name, handler) => { events[name] = handler; },
    registerTool: tool => { tools[tool.name] = tool; }, registerCommand: (name, command) => { commands[name] = command; },
    getThinkingLevel: () => 'off', sendMessage() {} };
  const rex = {
    parentContext: async () => { counts.parentContext++; return { session: 'rex', block: 'parent-block' }; },
    inspect: async () => { counts.inspect++; return { window: 'window' }; },
    open: async run => { counts.open++; run.window = 'window'; return `block-${counts.open}`; },
    events: () => () => {},
  };
  adapter(pi, { rex, fs, offerEnvironment: async () => undefined });
  let socket, lockedDir, lockedFile;
  t.after(async () => {
    events.session_shutdown();
    if (socket?.listening) await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    if (lockedDir) await chmod(lockedDir, 0o700);
    if (lockedFile) await chmod(lockedFile, 0o600);
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await events.session_start({}, ctx);
  const call = (name, params) => tools[name].execute('call', params, undefined, undefined, ctx);
  return { dir, root, ctx, tools, commands, counts, call,
    setSocket: value => { socket = value; }, setLocked: (directory, file) => { lockedDir = directory; lockedFile = file; } };
}

function resourceFields(run) {
  return Object.fromEntries(resourceKeys.filter(key => Object.hasOwn(run, key)).map(key => [key, run[key]]));
}

function normalizedArgv(run) {
  const args = core.piArgs(run, adapterExtension);
  assert.equal(args[args.indexOf('--session') + 1], join(run.dir, 'session.jsonl'));
  assert.equal(args.at(-1), `@${join(run.dir, 'prompt.md')}`);
  return args.map(value => value === join(run.dir, 'session.jsonl') ? '<session>' : value === `@${join(run.dir, 'prompt.md')}` ? '<prompt>' : value);
}

async function launchAgent(h, controls = {}) {
  const result = await h.call('subagent', { task: 'same task', name: 'same name', ...controls });
  assert.equal(result.isError, undefined, result.details.error);
  assert.equal(result.details.status, 'running', result.details.error);
  return core.readJson(join(result.details.artifacts, 'run.json'));
}

test('schema, persistent controls and launch isolation', async t => {
  const h = await adapterFixture(t);
  const schema = h.tools.subagent.parameters;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.ambientSkills, { type: 'boolean', description: 'Whether Pi loads ambient skills; false suppresses loading discovered and configured skills. Defaults to true.' });
  assert.deepEqual(schema.properties.skillPaths, { type: 'array', items: { type: 'string' }, description: 'Local filesystem paths to add as skills; not skill names.' });
  assert.deepEqual(schema.properties.ambientExtensions, { type: 'boolean', description: 'Whether Pi loads ambient extensions; false suppresses loading discovered, configured, and built-in extensions, including safety gates. Defaults to true.' });
  assert.deepEqual(schema.properties.extensions, { type: 'array', items: { type: 'string' }, description: 'Local filesystem paths or Pi sources to add as extensions; remote sources are requests, not installation guarantees.' });
  assert.deepEqual(Object.keys(h.tools.btw.parameters.properties), ['task', 'name', 'cwd', 'model', 'fork', 'thinking', 'fresh']);
  assert.deepEqual(Object.keys(h.tools.bg_run.parameters.properties), ['command', 'name', 'cwd']);
  assert.deepEqual(h.tools.bg_run.parameters.required, ['command']);
  await mkdir(join(h.dir, 'child'));
  await writeFile(join(h.dir, 'one.md'), 'one');
  await writeFile(join(h.dir, 'two.md'), 'two');
  await writeFile(join(h.dir, 'ext.js'), 'extension');
  const skills = ['one.md', 'two.md'], extensions = ['ext.js', ' github:owner/repo '];
  const expectedSkills = skills.map(value => join(h.dir, value));
  const expectedExtensions = [join(h.dir, 'ext.js'), 'github:owner/repo'];
  const selected = await launchAgent(h, { cwd: 'child', ambientSkills: false, skillPaths: skills, ambientExtensions: false, extensions });
  assert.equal(selected.cwd, join(h.dir, 'child'));
  assert.equal(selected.inputProtocol, 1);
  assert.deepEqual(resourceFields(selected), { noSkills: true, skillPaths: expectedSkills, noExtensions: true, extensions: expectedExtensions });

  for (const [left, right, expected] of [
    [{}, { ambientSkills: true, ambientExtensions: true }, {}],
    [{ skillPaths: skills }, { ambientSkills: true, skillPaths: skills }, { skillPaths: expectedSkills }],
    [{ extensions }, { ambientExtensions: true, extensions }, { extensions: expectedExtensions }],
  ]) {
    const first = await launchAgent(h, left), second = await launchAgent(h, right);
    assert.notEqual(first.dir, second.dir);
    for (const run of [first, second]) {
      assert.equal(run.inputProtocol, 1);
      assert.deepEqual(resourceFields(run), expected);
      for (const key of resourceKeys.filter(key => !Object.hasOwn(expected, key))) assert.equal(Object.hasOwn(run, key), false);
      const args = normalizedArgv(run);
      if (expected.skillPaths) {
        assert.deepEqual(args.flatMap((value, index) => value === '--skill' ? [args[index + 1]] : []), expectedSkills);
        assert.equal(args.includes('--no-skills'), false);
      }
      if (expected.extensions) {
        assert.deepEqual(args.flatMap((value, index) => value === '-e' ? [args[index + 1]] : []), [adapterExtension, ...expectedExtensions]);
        assert.equal(args.includes('--no-extensions'), false);
      }
    }
    assert.deepEqual(normalizedArgv(first), normalizedArgv(second));
    if (!Object.keys(expected).length) {
      assert.deepEqual((await readdir(first.dir)).sort(), ['prompt.md', 'run.json']);
      assert.deepEqual((await readdir(second.dir)).sort(), ['prompt.md', 'run.json']);
      assert.equal(await readFile(join(first.dir, 'prompt.md'), 'utf8'), await readFile(join(second.dir, 'prompt.md'), 'utf8'));
    }
  }
  for (const [input, expected] of [[{ ambientSkills: false }, { noSkills: true }], [{ ambientExtensions: false }, { noExtensions: true }]]) {
    const run = await launchAgent(h, input);
    assert.deepEqual(resourceFields(run), expected);
    for (const key of resourceKeys.filter(key => !Object.hasOwn(expected, key))) assert.equal(Object.hasOwn(run, key), false);
  }
  const isolated = await launchAgent(h, { ambientSkills: false, skillPaths: skills, ambientExtensions: false, extensions });
  const defaultRun = await launchAgent(h);
  assert.deepEqual(resourceFields(defaultRun), {});
  normalizedArgv(defaultRun);
  const expectedDefault = ['--session', join(defaultRun.dir, 'session.jsonl'), '--name', `Agent · ${defaultRun.name}`, '-e', adapterExtension, '--approve'];
  if (defaultRun.model) expectedDefault.push('--model', defaultRun.model);
  if (defaultRun.thinking) expectedDefault.push('--thinking', defaultRun.thinking);
  expectedDefault.push('--', `@${join(defaultRun.dir, 'prompt.md')}`);
  assert.deepEqual(core.piArgs(defaultRun, adapterExtension), expectedDefault);
  const retained = await core.readJson(join(isolated.dir, 'run.json'));
  assert.deepEqual(resourceFields(retained), { noSkills: true, skillPaths: expectedSkills, noExtensions: true, extensions: expectedExtensions });
  assert.deepEqual(core.piArgs(retained, adapterExtension), core.piArgs(isolated, adapterExtension));
  assert.deepEqual(core.piArgs(retained, adapterExtension).slice(-12), ['--no-skills', '--skill', expectedSkills[0], '--skill', expectedSkills[1], '--no-extensions', '-e', expectedExtensions[0], '-e', expectedExtensions[1], '--', `@${join(retained.dir, 'prompt.md')}`]);
  const raw = { ambientSkills: false, skillPaths: ['missing'], ambientExtensions: false, extensions: ['missing'] };
  for (const [name, params] of [['btw', { task: 'side', fork: false, ...raw }], ['bg_run', { command: 'echo ok', ...raw }]]) {
    const result = await h.call(name, params);
    assert.equal(result.isError, undefined, result.details.error);
    const run = await core.readJson(join(result.details.artifacts, 'run.json'));
    assert.deepEqual(resourceFields(run), {});
    const args = core.piArgs(run, adapterExtension);
    assert.equal(args.includes('--no-skills'), false); assert.equal(args.includes('--no-extensions'), false);
    assert.deepEqual(args.flatMap((value, index) => value === '-e' ? [args[index + 1]] : []), [adapterExtension]);
  }
  await h.commands['rex-agent'].handler('command launch', h.ctx);
  const commandRun = (await core.listRuns(h.root)).find(run => run.task === 'command launch');
  assert.ok(commandRun);
  assert.deepEqual(resourceFields(commandRun), {});
});

test('invalid resources fail at the tool boundary without side effects', async t => {
  const fs = {};
  const h = await adapterFixture(t, { fs, parentLookup: true });
  const missing = (key, raw) => `${key}[0] ${JSON.stringify(raw)} resolved to ${JSON.stringify(resolve(h.dir, raw))}: path is missing or a symlink is broken; pass an existing path.`;
  async function refuses(params, message) {
    const result = await h.call('subagent', { task: 'test', ...params });
    assert.equal(result.isError, true);
    assert.equal(result.details.error, message);
    assert.deepEqual(await core.listRuns(h.root), []);
    await assert.rejects(stat(h.root), { code: 'ENOENT' });
    assert.deepEqual(h.counts, { parentContext: 0, inspect: 0, open: 0 });
  }
  for (const [params, message] of [
    [{ ambientSkills: 'off' }, 'ambientSkills must be a boolean when supplied.'],
    [{ ambientExtensions: 0 }, 'ambientExtensions must be a boolean when supplied.'],
    [{ skillPaths: 'a' }, 'skillPaths must be an array of strings when supplied.'],
    [{ extensions: 'a' }, 'extensions must be an array of strings when supplied.'],
    [{ skillPaths: [1] }, 'skillPaths[0] must be a string.'],
    [{ extensions: [1] }, 'extensions[0] must be a string.'],
    [{ skillPaths: [] }, 'skillPaths must not be empty; omit skillPaths, and set ambientSkills: false instead if you want to suppress ambient skills.'],
    [{ extensions: [] }, 'extensions must not be empty; omit extensions, and set ambientExtensions: false instead if you want to suppress ambient extensions.'],
  ]) await refuses(params, message);
  for (const key of ['skillPaths', 'extensions']) {
    for (const [value, reason] of [['a\0b', 'contains a NUL byte; pass a path or source without NUL bytes.'], ['', 'is blank; pass a non-blank path or source.'], ['  ', 'is blank; pass a non-blank path or source.'], [' FILE:/tmp/a ', 'is a file: URI; pass a filesystem path instead.']]) {
      await refuses({ [key]: [value] }, `${key}[0] ${JSON.stringify(value)} ${reason}`);
    }
    await refuses({ [key]: ['missing'] }, missing(key, 'missing'));
  }
  for (const value of ['builtin:', 'npm:   ', 'git:', 'git://', 'git: //', 'github:', 'http://', 'https://', 'ssh://']) {
    await refuses({ extensions: [value] }, `extensions[0] ${JSON.stringify(value)} has an empty Pi source specifier; provide a non-empty specifier.`);
  }
  await writeFile(join(h.dir, 'file.md'), 'skill');
  await writeFile(join(h.dir, 'file.txt'), 'not markdown');
  await writeFile(join(h.dir, 'file.MD'), 'uppercase');
  await symlink('missing', join(h.dir, 'broken'));
  await symlink('loop', join(h.dir, 'loop'));
  await symlink('file.md', join(h.dir, 'link'));
  for (const key of ['skillPaths', 'extensions']) {
    for (const value of ['broken', 'file.md/child']) await refuses({ [key]: [value] }, missing(key, value));
    await refuses({ [key]: ['loop'] }, `${key}[0] "loop" resolved to ${JSON.stringify(join(h.dir, 'loop'))}: cannot inspect path (ELOOP); check the path and filesystem.`);
  }
  for (const value of ['file.txt', 'file.MD', 'link']) {
    await refuses({ skillPaths: [value] }, `skillPaths[0] ${JSON.stringify(value)} resolved to ${JSON.stringify(join(h.dir, value))}: skill file path must end in .md; pass a Markdown file or directory.`);
  }
  const socket = createServer(); h.setSocket(socket);
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(join(h.dir, 'socket'), resolve); });
  for (const key of ['skillPaths', 'extensions']) {
    await refuses({ [key]: ['socket'] }, `${key}[0] "socket" resolved to ${JSON.stringify(join(h.dir, 'socket'))}: target is not a file or directory; pass a file or directory.`);
  }
  if (process.getuid && process.getuid() !== 0) {
    const lockedDir = join(h.dir, 'locked'), lockedFile = join(h.dir, 'unreadable.md');
    await mkdir(lockedDir); await writeFile(lockedFile, 'locked'); h.setLocked(lockedDir, lockedFile);
    await chmod(lockedDir, 0o000); await chmod(lockedFile, 0o000);
    for (const key of ['skillPaths', 'extensions']) {
      await refuses({ [key]: ['locked/child'] }, `${key}[0] "locked/child" resolved to ${JSON.stringify(join(lockedDir, 'child'))}: cannot inspect path (EACCES); check permissions.`);
      await refuses({ [key]: ['unreadable.md'] }, `${key}[0] "unreadable.md" resolved to ${JSON.stringify(lockedFile)}: target is not readable (EACCES); check permissions.`);
    }
  }
  for (const key of ['skillPaths', 'extensions']) {
    const value = 'file.md', prefix = `${key}[0] "file.md" resolved to ${JSON.stringify(join(h.dir, value))}: `;
    for (const code of ['EACCES', 'EIO']) {
      fs.statSync = () => { throw Object.assign(new Error(code), { code }); };
      await refuses({ [key]: [value] }, prefix + (code === 'EACCES' ? `cannot inspect path (${code}); check permissions.` : `cannot inspect path (${code}); check the path and filesystem.`));
      delete fs.statSync;
    }
    for (const code of ['ENOENT', 'ENOTDIR', 'EACCES', 'EIO']) {
      fs.accessSync = () => { throw Object.assign(new Error(code), { code }); };
      const message = ['ENOENT', 'ENOTDIR'].includes(code) ? missing(key, value) : prefix + (code === 'EACCES' ? `target is not readable (${code}); check permissions.` : `cannot check readability (${code}); check the path and filesystem.`);
      await refuses({ [key]: [value] }, message);
      delete fs.accessSync;
    }
  }
});

test('invalid resources are rejected before parent lookup or pane inspection', async t => {
  const h = await adapterFixture(t, { parentLookup: true });
  const run = await core.prepareRun(h.root, { owner: 'parent', kind: 'agent', name: 'existing', task: 'existing', rexSession: 'rex', block: 'old', layout: { role: 'agents', page: 1, window: 'window' } }, '');
  const before = await readFile(join(run.dir, 'run.json'), 'utf8');
  const entries = await readdir(h.root);
  const result = await h.call('subagent', { task: 'invalid', skillPaths: ['missing.md'] });
  assert.equal(result.isError, true);
  assert.equal(result.details.error, `skillPaths[0] "missing.md" resolved to ${JSON.stringify(join(h.dir, 'missing.md'))}: path is missing or a symlink is broken; pass an existing path.`);
  assert.deepEqual(h.counts, { parentContext: 0, inspect: 0, open: 0 });
  assert.equal(await readFile(join(run.dir, 'run.json'), 'utf8'), before);
  assert.deepEqual(await readdir(h.root), entries);
});
