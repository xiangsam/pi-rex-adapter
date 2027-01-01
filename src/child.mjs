import { watch } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, readJson, lastAssistant, messageText, INPUT_PROTOCOL } from './core.mjs';
import { loadConfig } from './config.mjs';
import { t } from './i18n.mjs';
import { fit, softBlue } from './overview.mjs';
import { reportedRequests, writeFollowupTracking } from './inbox.mjs';

export function registerChild(pi, dir) {
  let context, watcher, timer, reading = false, ready = false, generation = 0, attempt, noticeTimer, lastSequence = 0;
  let language = 'en';
  let assignment, childStatus;
  const ui = (key, values) => t(language, key, values);
  const accepted = new Set(), stuck = new Set();
  let dirty = false, writing = false, writes = Promise.resolve();
  function writeTracking(force = false) {
    const pending = writes.then(async () => {
      if (!dirty && !force) return;
      dirty = false; writing = true;
      try {
        const record = await writeFollowupTracking(dir, { confirmed: [...accepted], stuck: [...stuck] });
        for (const id of record.confirmed) accepted.add(id);
      } catch (error) { dirty = true; throw error; }
      finally { writing = false; }
    });
    writes = pending.catch(() => {});
    return pending;
  }
  const activity = (task, process) => atomicJson(join(dir, 'activity.json'), { task, process, at: new Date().toISOString() });
  function ownBranch(ctx, run) {
    const branch = ctx.sessionManager.getBranch?.() || [];
    if (!run?.sessionForked) return branch;
    if (run.forkedLeafId) {
      const index = branch.findIndex(entry => entry.id === run.forkedLeafId);
      if (index >= 0) return branch.slice(index + 1);
    }
    return branch.slice(run.forkedEntryCount || 0);
  }
  function showState(state) {
    if (!context?.hasUI || !assignment) return;
    const kind = assignment.kind === 'btw' ? 'BTW' : 'Agent';
    const key = state === 'completed' ? (assignment.kind === 'btw' ? 'childBtwDone' : 'childAgentDone')
      : state === 'returned' ? 'childReturned' : state;
    const text = `${kind} · ${ui(key)}`;
    if (text === childStatus) return;
    childStatus = text;
    context.ui.setStatus?.('rex-child', text);
  }
  function showAssignment(ctx) {
    if (!ctx.hasUI || !assignment) return;
    const label = ui(assignment.kind === 'btw' ? 'childTopic' : 'childAssignment', { task: fit(assignment.task, 240) });
    ctx.ui.setWidget?.('rex-assignment', (_tui, theme) => ({
      render: width => width > 0 ? [softBlue(theme, fit(label, width))] : [], invalidate() {},
    }), { placement: 'aboveEditor' });
  }
  // sendUserMessage returns void. A call is only an attempt, never an acknowledgement.
  // Keep a non-model session marker so reload can correlate a persisted user message
  // even if the process stopped between message persistence and our receipt.
  function confirmInputs(ctx) {
    const entries = ctx.sessionManager.getEntries();
    let changed = false;
    for (const e of entries) if (e.type === 'custom' && e.customType === 'rex_input') {
      for (const id of e.data?.ids || []) if (!accepted.has(id)) { accepted.add(id); changed = true; }
    }
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.type !== 'custom' || e.customType !== 'rex_input_attempt' || e.data.ids.every(id => accepted.has(id))) continue;
      const nextAttempt = entries.findIndex((next, j) => j > i && next.type === 'custom' && next.customType === 'rex_input_attempt');
      const received = entries.slice(i + 1, nextAttempt < 0 ? undefined : nextAttempt)
        .some(next => next.type === 'message' && next.message?.role === 'user' && messageText(next.message) === e.data.text);
      if (!received) continue;
      pi.appendEntry('rex_input', { ids: e.data.ids });
      for (const id of e.data.ids) if (!accepted.has(id)) { accepted.add(id); changed = true; }
    }
    if (changed) {
      stuck.clear(); dirty = true;
      void writeTracking().catch(() => {});
    }
    if (attempt && attempt.ids.every(id => accepted.has(id))) {
      attempt = undefined; clearTimeout(noticeTimer);
      if (ctx.hasUI) ctx.ui.setStatus?.('rex-input', undefined);
    }
  }
  async function receive() {
    if (reading || !context) return;
    reading = true;
    const epoch = generation, ctx = context;
    try {
      if (attempt) confirmInputs(ctx);
      await writeTracking();
      if (epoch !== generation || !ready || attempt || !ctx.isIdle()) return;
      const files = (await readdir(dir)).filter(f => /^input-.*\.json$/.test(f) && !accepted.has(f.slice(6, -5)));
      if (epoch !== generation) return;
      if (files.length) {
        const reported = await reportedRequests(dir);
        if (epoch !== generation) return;
        for (const id of reported) if (!accepted.has(id)) { accepted.add(id); dirty = true; }
      }
      const inputs = await Promise.all(files.map(file => readJson(join(dir, file))));
      if (epoch !== generation) return;
      const requests = inputs.filter(r => r && !accepted.has(r.id))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (!requests.length) { if (dirty) await writeTracking(); return; }
      await writeTracking(true);
      if (epoch !== generation || attempt || !ready || !ctx.isIdle() || dirty || writing) return;
      const next = { ids: requests.map(r => r.id), text: requests.map(r => r.text).join('\n\n') };
      pi.appendEntry('rex_input_attempt', next);
      attempt = next;
      // Do not blindly retry an ambiguous void call: slow auth/input hooks may still
      // be in flight. Unconfirmed requests remain on disk and retry on /reload.
      noticeTimer = setTimeout(() => {
        if (epoch !== generation) return;
        confirmInputs(ctx);
        if (attempt) {
          for (const id of attempt.ids) stuck.add(id);
          dirty = true; void writeTracking().catch(() => {});
          if (ctx.hasUI) ctx.ui.setStatus?.('rex-input', ui('inputPending'));
        }
      }, 10000);
      noticeTimer.unref();
      pi.sendUserMessage(attempt.text, { expandPromptTemplates: false });
    } catch (error) {
      if (epoch === generation && ctx.hasUI) ctx.ui.notify(`Rex input: ${error.message}`, 'error');
    } finally { if (epoch === generation) reading = false; }
  }
  function stamp() {
    lastSequence = Math.max(Date.now(), lastSequence + 1);
    return { sequence: lastSequence, createdAt: new Date(lastSequence).toISOString() };
  }
  function stop() {
    generation++; if (context?.hasUI) context.ui.setStatus?.('rex-input', undefined);
    if (context?.hasUI && assignment) {
      context.ui.setStatus?.('rex-child', undefined);
      context.ui.setWidget?.('rex-assignment', undefined);
    }
    assignment = undefined; childStatus = undefined;
    context = undefined; watcher?.close(); clearInterval(timer); clearTimeout(noticeTimer); attempt = undefined; reading = false;
  }
  pi.on('session_start', async (_event, ctx) => {
    stop(); stuck.clear(); dirty = true; context = ctx; confirmInputs(ctx);
    const epoch = generation;
    const run = await readJson(join(dir, 'run.json'));
    const settings = await loadConfig(run?.configCwd || run?.cwd || ctx.cwd);
    if (epoch !== generation) return;
    language = settings.config.language;
    if (settings.errors.length && ctx.hasUI) ctx.ui.notify(ui('configWarning', { message: settings.errors.join('\n') }), 'warning');
    const result = await readJson(join(dir, 'result.json'));
    if (epoch !== generation) return;
    lastSequence = result?.sequence || 0;
    try {
      const reported = await reportedRequests(dir);
      if (epoch !== generation) return;
      for (const id of reported) if (!accepted.has(id)) { accepted.add(id); dirty = true; }
    } catch {}
    if (epoch !== generation) return;
    try { await writeTracking(); } catch {}
    if (epoch !== generation) return;
    ready = Boolean(result) || ownBranch(ctx, run).some(entry => entry.type === 'message');
    assignment = ['agent', 'btw'].includes(run?.kind) ? run : undefined;
    showAssignment(ctx);
    showState(!ready ? 'launching' : !ctx.isIdle() ? 'running' : result?.status || 'idle');
    if (run && run.inputProtocol !== INPUT_PROTOCOL) { run.inputProtocol = INPUT_PROTOCOL; await atomicJson(join(dir, 'run.json'), run); }
    // The initial CLI prompt owns startup. Check queued messages on a later tick.
    try { watcher = watch(dir, (_event, file) => { if (!file || String(file).startsWith('input-')) void receive(); }); watcher.on('error', () => watcher?.close()); } catch {}
    timer = setInterval(() => void receive(), 1000); timer.unref();
  });
  pi.on('session_shutdown', async () => {
    if (context) confirmInputs(context);
    stop();
    if (dirty) void writeTracking().catch(() => {});
    await writes;
  });
  pi.on('message_end', event => {
    if (event.message?.role === 'user') setTimeout(() => { if (context) confirmInputs(context); }, 0);
  });
  pi.on('agent_start', () => { showState('running'); return activity('running', 'running'); });
  pi.on('agent_settled', async (event, ctx) => {
    const epoch = generation;
    confirmInputs(ctx);
    const confirmed = [...accepted];
    const reported = await reportedRequests(dir);
    const run = await readJson(join(dir, 'run.json'));
    const message = lastAssistant(ownBranch(ctx, run));
    const result = {
      ...stamp(),
      text: [messageText(message), message?.errorMessage].filter(Boolean).join('\n') || '(no assistant response)',
      status: event.aborted ? 'interrupted' : message?.stopReason === 'error' ? 'failed' : 'completed',
    };
    await atomicJson(join(dir, 'result.json'), result);
    await activity(result.status, 'idle');
    ready = true;
    if (run?.kind === 'agent' && run.interactive) await atomicJson(join(dir, `turn-${randomUUID()}.json`), { ...result, requests: confirmed.filter(id => !reported.has(id)) });
    if (epoch === generation) showState(result.status);
  });
  pi.registerCommand('btw-return', {
    description: 'Send this text (or the last answer) to the parent; keep side conversation open',
    handler: async (args, ctx) => {
      const epoch = generation;
      const run = await readJson(join(dir, 'run.json'));
      if (run?.kind !== 'btw') return ctx.ui.notify(ui('btwOnly'), 'warning');
      const text = args.trim() || messageText(lastAssistant(ownBranch(ctx, run)));
      if (!text) return ctx.ui.notify(ui('noAnswer'), 'warning');
      await atomicJson(join(dir, `return-${randomUUID()}.json`), { text, status: 'returned', ...stamp() });
      if (epoch === generation) showState('returned');
      ctx.ui.notify(ui('returned'), 'info');
    },
  });
}
