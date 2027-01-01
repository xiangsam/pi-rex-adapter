import test from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import * as core from '../src/core.mjs';

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rex-resources-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function assertError(action, message) {
  assert.throws(action, { name: 'Error', message });
}

test('B1: resource controls validate in phases and return only effective resolved fields', async t => {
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

test('B2: resource arguments retain shared launch ordering and stay agent-only', async t => {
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
  assert.deepEqual(core.directPiCommand(controlled), ['/usr/bin/env', `PI_REX_RUN_DIR=${dir}`, '/fake/pi', ...expected]);
  assert.deepEqual(core.launchCommand(controlled, '/runner'), ['/usr/bin/env', `PI_REX_RUN_DIR=${dir}`, '/fake/pi', ...expected]);
  const launcher = fileURLToPath(new URL('../src/env-launcher.mjs', import.meta.url));
  assert.deepEqual(core.launchCommand({ ...controlled, envSocket: '/socket' }, '/runner'), [process.execPath, launcher, '/socket', dir, '/fake/pi', ...expected]);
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
