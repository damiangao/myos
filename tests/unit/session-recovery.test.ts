/**
 * T05 safe recovery (offline, faux provider, real durable + SQLite):
 * opening an existing store must not silently resume unfinished work.
 * Covers: readOnly inspect purity, unconfirmed/cancelled = zero requests,
 * explicit continue, explicit abandon via the public API, cross-session
 * authorization, re-check changes, check failure, and shared A/B store use.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import {
  inspectUnfinished, openSession, recoveryFingerprint, RecoveryBlockedError,
  type RecoveryReport,
} from '../../src/harness/session.ts';
import { listSessions, readDelegates, storeDbPath } from '../../src/harness/home.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import { confirmRecoveryPrompt } from '../../src/cli.ts';
import { PassThrough } from 'node:stream';

const seedPath = join(dirname(fileURLToPath(import.meta.url)), 'recovery-seed.ts');
const delegateSeedPath = join(dirname(fileURLToPath(import.meta.url)), 'delegate-recovery-seed.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

const opts = (home: string, id: string | undefined, fx: ReturnType<typeof fauxModels>, extra: Record<string, unknown> = {}) => ({
  home, cwd: '/tmp', models: fx.models, model: fx.model, ...(id ? { id } : {}), ...extra,
});

async function waitForFile(file: string, child: ChildProcess, stderr: () => string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (existsSync(file)) return;
    if (child.exitCode !== null) throw new Error(`seed child exited early (${child.exitCode}): ${stderr()}`);
    await sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error(`seed child never started: ${stderr()}`);
}

interface SeededHome { home: string; sessionId: string; report: RecoveryReport }

/** Seed a crashed (killed) session with one running task, then checkpoint its WAL via a read-only inspect. */
async function seedHome(): Promise<SeededHome> {
  const home = mkdtempSync(join(tmpdir(), 'myos-rec-'));
  const ready = join(home, 'ready');
  let err = '';
  const child = spawn(process.execPath, [seedPath, home, ready], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr?.on('data', (d) => { err += String(d); });
  try {
    await waitForFile(ready, child, () => err);
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    const fx = fauxModels();
    const report = await inspectUnfinished(opts(home, sessionId, fx));
    assert.equal(fx.faux.state.callCount, 0, 'read-only inspect must make zero model requests');
    assert.equal(report.tasks.length, 1, `seed must leave one unfinished task, got ${JSON.stringify(report)}`);
    assert.deepEqual(report.affectedSessionIds, [sessionId]);
    return { home, sessionId, report };
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

function copyHome(src: string): string {
  const dst = mkdtempSync(join(tmpdir(), 'myos-rec-copy-'));
  cpSync(src, dst, { recursive: true });
  return dst;
}

const dbHash = (home: string) => createHash('sha256').update(readFileSync(storeDbPath(home))).digest('hex');

test('只读 inspect 看见未完成任务，不续跑、不改记录、零请求', async () => {
  const { home, sessionId, report } = await seedHome();
  const fx = fauxModels();
  const hashBefore = dbHash(home);
  const again = await inspectUnfinished(opts(home, sessionId, fx));
  assert.equal(fx.faux.state.callCount, 0);
  assert.equal(again.fingerprint, report.fingerprint, 'second read-only inspect must see the same unfinished set');
  assert.equal(dbHash(home), hashBefore, 'read-only inspect must not rewrite the store file');
  const task = again.tasks[0]!;
  assert.equal(task.kind, 'pi.generation');
  assert.equal(task.status, 'running', 'committed record stays running under readOnly (no running->pending rewrite)');
  assert.equal(task.stateKind, 'pending', 'inspect derives pending: no invocation in this process');
  assert.equal(task.sessionId, sessionId);
  assert.equal(again.submissions[0]?.status, 'placed');
  assert.notEqual(
    recoveryFingerprint([{ ...task, status: 'pending' }], again.submissions),
    again.fingerprint,
    'fingerprint must change when the unfinished set changes',
  );
});

test('未确认（默认与显式取消）打开直接阻断，零请求且集合不变', async () => {
  const { home, sessionId, report } = await seedHome();
  const fx = fauxModels();
  await assert.rejects(
    openSession(opts(home, sessionId, fx)),
    (e: unknown) => e instanceof RecoveryBlockedError,
    'non-interactive open must block',
  );
  assert.equal(fx.faux.state.callCount, 0, 'blocked open must make zero requests');
  const fx2 = fauxModels();
  await assert.rejects(
    openSession(opts(home, sessionId, fx2, { confirmRecovery: async () => ({ action: 'cancel' }) })),
    (e: unknown) => e instanceof RecoveryBlockedError,
    'cancelled recovery must block',
  );
  assert.equal(fx2.faux.state.callCount, 0, 'cancelled recovery must make zero requests');
  const after = await inspectUnfinished(opts(home, sessionId, fauxModels()));
  assert.equal(after.fingerprint, report.fingerprint, 'blocked opens must leave the unfinished set untouched');
});

test('显式继续才续跑旧轮，且只跑一次', async () => {
  const { home, sessionId } = await seedHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('resumed answer')])]);
  const s = await openSession(opts(dst, sessionId, fx, { recoveryDecision: { action: 'continue' } }));
  for (let i = 0; i < 100 && fx.faux.state.callCount < 1; i++) await sleep(50);
  assert.equal(fx.faux.state.callCount, 1, 'continued old turn makes exactly one request');
  for (let i = 0; i < 100; i++) {
    const hist = await s.history(10);
    if (hist.some((h) => h.text.includes('resumed answer'))) break;
    await sleep(50);
  }
  const hist = await s.history(10);
  assert.ok(hist.some((h) => h.text.includes('resumed answer')), 'resumed answer must be committed');
  await s.close();
  const after = await inspectUnfinished(opts(dst, sessionId, fauxModels()));
  assert.equal(after.tasks.length, 0);
});

test('显式放弃经公共 API 清空未完成项，零请求，新轮次正常', async () => {
  const { home, sessionId } = await seedHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('新回答')])]);
  const s = await openSession(opts(dst, sessionId, fx, { recoveryDecision: { action: 'abandon' } }));
  await sleep(400);
  assert.equal(fx.faux.state.callCount, 0, 'abandoned work must make zero requests (abort handlers only)');
  const r = await s.ask('你好');
  assert.equal(r.status, 'ok');
  assert.equal(fx.faux.state.callCount, 1, 'only the new turn requests');
  await s.close();
  const after = await inspectUnfinished(opts(dst, sessionId, fauxModels()));
  assert.equal(after.tasks.length, 0);
  assert.equal(after.submissions.length, 0);
});

test('跨会话未授权阻断：只授权打开的会话不放行别人的未完成任务', async () => {
  const { home, sessionId, report } = await seedHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  await assert.rejects(
    openSession(opts(dst, 'other-session', fx, { recoveryDecision: { action: 'continue', sessions: ['other-session'] } })),
    (e: unknown) => e instanceof RecoveryBlockedError,
    'decision covering only the target session must block',
  );
  assert.equal(fx.faux.state.callCount, 0);
  const after = await inspectUnfinished(opts(dst, sessionId, fauxModels()));
  assert.equal(after.fingerprint, report.fingerprint);
});

test('未知会话阻断：无法归属的未完成任务即使显式决定也不续跑', async () => {
  const { home, sessionId } = await seedHome();
  const dst = copyHome(home);
  // Drop the MYOS index entry (our own index file, not the durable database):
  // the conversation can no longer be attributed to a public session.
  writeFileSync(join(dst, 'harness', 'sessions.json'), JSON.stringify({ version: 1, sessions: [] }));
  const fx = fauxModels();
  const report = await inspectUnfinished(opts(dst, sessionId, fx));
  assert.ok(report.unknownConversationIds.length >= 1, `expected unknown conversations, got ${JSON.stringify(report)}`);
  assert.equal(fx.faux.state.callCount, 0);
  await assert.rejects(
    openSession(opts(dst, sessionId, fx, { recoveryDecision: { action: 'continue' } })),
    (e: unknown) => e instanceof RecoveryBlockedError,
    'unknown-session work must block even with an explicit decision',
  );
  assert.equal(fx.faux.state.callCount, 0);
});

test('确认期间集合变化则复检阻断', async () => {
  const { home, sessionId } = await seedHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  const confirmRecovery = async (report: RecoveryReport) => {
    // Another actor changes the store during confirmation, through the public API only.
    const { registry } = await buildRegistry({ cwd: '/tmp' });
    const h = await Harness.open(
      await openNodeSqliteStorage(storeDbPath(dst)),
      {
        models: fx.models, registry,
        env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? '/tmp' }),
        settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } },
      },
      BACKGROUND_CONTEXT,
    );
    await h.abortTask(report.tasks[0]!.id as any, BACKGROUND_CONTEXT);
    await h.close(BACKGROUND_CONTEXT);
    return { action: 'continue' as const };
  };
  await assert.rejects(
    openSession(opts(dst, sessionId, fx, { confirmRecovery })),
    (e: unknown) => e instanceof RecoveryBlockedError && /变化/.test((e as RecoveryBlockedError).reason),
    'changed unfinished set during confirmation must block',
  );
  assert.equal(fx.faux.state.callCount, 0, 're-check block must make zero requests');
});

test('检查失败（库损坏）阻断，不打开', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-rec-bad-'));
  mkdirSync(join(home, 'harness'), { recursive: true });
  writeFileSync(join(home, 'harness', 'store.sqlite'), 'not a sqlite database');
  const fx = fauxModels();
  const report = await inspectUnfinished(opts(home, 'any-session', fx));
  assert.ok(report.checkError, `corrupt store must report a check error, got ${JSON.stringify(report)}`);
  await assert.rejects(
    openSession(opts(home, 'any-session', fx)),
    (e: unknown) => e instanceof RecoveryBlockedError,
  );
  assert.equal(fx.faux.state.callCount, 0);
});

test('fresh id pre-check still sees unfinished work in the shared store', async () => {
  const { home, sessionId } = await seedHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  // A fresh interactive start passes its own new id to inspectUnfinished;
  // the shared store check must still report the crashed session work.
  const fresh = await inspectUnfinished(opts(dst, 'brand-new-session', fx));
  assert.equal(fx.faux.state.callCount, 0, 'pre-check must make zero requests');
  assert.ok(fresh.tasks.length >= 1, `fresh pre-check must see unfinished work, got ${JSON.stringify(fresh)}`);
  assert.deepEqual(fresh.affectedSessionIds, [sessionId]);
  await assert.rejects(
    openSession(opts(dst, 'brand-new-session', fx)),
    (e: unknown) => e instanceof RecoveryBlockedError,
    'fresh open without a decision must block',
  );
  assert.equal(fx.faux.state.callCount, 0);
});

test('恢复提示解析：只有明确的 continue/abandon 放行，其余一律取消', async () => {
  const fakeReport: RecoveryReport = {
    dbPath: '/tmp/x', targetSessionId: 's1',
    tasks: [{ id: 1, kind: 'pi.generation', conversationId: 2, sessionId: 's1', status: 'running', stateKind: 'pending' }],
    submissions: [], affectedSessionIds: ['s1'], unknownConversationIds: [], fingerprint: 'x',
  };
  const ask = async (text: string) => {
    const inp = new PassThrough();
    const out = new PassThrough();
    const p = confirmRecoveryPrompt(fakeReport, inp, out);
    inp.end(text);
    return p;
  };
  assert.equal((await ask('continue\n')).action, 'continue');
  assert.equal((await ask('abandon\n')).action, 'abandon');
  assert.equal((await ask('继续\n')).action, 'continue');
  assert.equal((await ask('放弃\n')).action, 'abandon');
  assert.equal((await ask('\n')).action, 'cancel', 'empty answer defaults to cancel');
  assert.equal((await ask('yes\n')).action, 'cancel', 'ambiguous answer cancels');
  assert.equal((await ask('')).action, 'cancel', 'EOF without an answer cancels');
});

test('共享同库 A/B：B 只读检查看见 A 的未完成任务，B 未确认打开被阻断且零请求', async () => {
  const home = mkdtempSync(join(tmpdir(), 'myos-rec-ab-'));
  const fxA = fauxModels();
  let aStarted = false;
  // A's response is held back by a gate the test controls: A stays unfinished
  // until release() runs, so B can inspect the shared store mid-turn. (A faux
  // abort would hang: the faux factory ignores cancellation, unlike a real fetch.)
  let release!: (v: ReturnType<typeof fauxAssistantMessage>) => void;
  const gate = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { release = resolve; });
  fxA.faux.setResponses([
    async () => {
      aStarted = true;
      return await gate;
    },
  ]);
  const a = await openSession(opts(home, undefined, fxA));
  const asking = a.ask('hanging turn');
  for (let i = 0; i < 100 && !aStarted; i++) await sleep(50);
  assert.ok(aStarted, 'A must have started its request');
  const fxB = fauxModels();
  const report = await inspectUnfinished(opts(home, a.id, fxB));
  assert.equal(fxB.faux.state.callCount, 0, 'B read-only check makes zero requests');
  assert.ok(report.tasks.length >= 1, `B must see A's unfinished task, got ${report.fingerprint}`);
  assert.deepEqual(report.affectedSessionIds, [a.id]);
  await assert.rejects(
    openSession(opts(home, a.id, fxB)),
    (e: unknown) => e instanceof RecoveryBlockedError,
    'B unconfirmed open of the shared store must block',
  );
  assert.equal(fxB.faux.state.callCount, 0, 'B blocked open makes zero requests');
  release(fauxAssistantMessage([fauxText('A answer')]));
  const r = await asking;
  assert.equal(r.status, 'ok');
  await a.close();
});

test('指纹含归属：只改会话归属（任务与提交）指纹也变', async () => {
  const task = { id: 1, kind: 'pi.generation', conversationId: 2, sessionId: 's1', status: 'running', stateKind: 'pending' };
  const sub = { id: 1, conversationId: 2, sessionId: 's1', type: 'input', status: 'placed' };
  const base = recoveryFingerprint([task], [sub]);
  assert.notEqual(recoveryFingerprint([{ ...task, sessionId: 's2' }], [sub]), base, 'rebound task attribution must change the fingerprint');
  assert.notEqual(recoveryFingerprint([task], [{ ...sub, sessionId: 's2' }]), base, 'rebound submission attribution must change the fingerprint');
  assert.notEqual(recoveryFingerprint([{ ...task, sessionId: undefined }], [sub]), base, 'missing task attribution must change the fingerprint');
  assert.notEqual(recoveryFingerprint([task], [{ ...sub, sessionId: undefined }]), base, 'missing submission attribution must change the fingerprint');
  assert.equal(recoveryFingerprint([{ ...task }], [{ ...sub }]), base, 'identical attribution keeps the fingerprint');
});

test('复检改绑阻断：确认期间 sessions.json 改绑，旧决定不放行且不续跑', async () => {
  const { home, sessionId } = await seedHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('must not run')])]);
  const confirmRecovery = async (_report: RecoveryReport) => {
    // Rebind the same conversation to a different public session id during
    // confirmation (our index file, not the durable database). Task and
    // submission ids/statuses are unchanged, so only an attribution-aware
    // fingerprint / attribution comparison can catch this.
    const idxPath = join(dst, 'harness', 'sessions.json');
    const idx = JSON.parse(readFileSync(idxPath, 'utf8'));
    idx.sessions = idx.sessions.map((s: any) => (s.id === sessionId ? { ...s, id: 'rebound-session' } : s));
    writeFileSync(idxPath, JSON.stringify(idx));
    return { action: 'continue' as const };
  };
  await assert.rejects(
    openSession(opts(dst, sessionId, fx, { confirmRecovery })),
    (e: unknown) => e instanceof RecoveryBlockedError && /归属|无法归属/.test((e as RecoveryBlockedError).reason),
    'rebound attribution during confirmation must block',
  );
  assert.equal(fx.faux.state.callCount, 0, 're-check block must make zero requests (nothing resumed)');
});

test('复检缺失阻断：确认期间索引条目消失变未知，旧决定不放行且不续跑', async () => {
  const { home, sessionId } = await seedHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('must not run')])]);
  const confirmRecovery = async (_report: RecoveryReport) => {
    writeFileSync(join(dst, 'harness', 'sessions.json'), JSON.stringify({ version: 1, sessions: [] }));
    return { action: 'continue' as const };
  };
  await assert.rejects(
    openSession(opts(dst, sessionId, fx, { confirmRecovery })),
    (e: unknown) => e instanceof RecoveryBlockedError && /无法归属|归属/.test((e as RecoveryBlockedError).reason),
    'attribution lost during confirmation must block as unknown',
  );
  assert.equal(fx.faux.state.callCount, 0, 're-check block must make zero requests (nothing resumed)');
});

interface SeededDelegateHome { home: string; sessionId: string; childConvId: number; report: RecoveryReport }

/** Seed a crash during delegation: parent started a hanging child, then the process is killed. */
async function seedDelegateHome(): Promise<SeededDelegateHome> {
  const home = mkdtempSync(join(tmpdir(), 'myos-rec-del-'));
  const ready = join(home, 'ready');
  let err = '';
  const child = spawn(process.execPath, [delegateSeedPath, home, ready], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr?.on('data', (d) => { err += String(d); });
  try {
    await waitForFile(ready, child, () => err);
    const sessionId = readFileSync(ready + '.session', 'utf8').trim();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    const fx = fauxModels();
    const report = await inspectUnfinished(opts(home, sessionId, fx));
    assert.equal(fx.faux.state.callCount, 0, 'read-only inspect must make zero model requests');
    const delegates = readDelegates(home);
    assert.equal(delegates.length, 1, `delegate attribution must be persisted, got ${JSON.stringify(delegates)}`);
    const childConvId = Number(delegates[0]!.childConvId);
    assert.equal(delegates[0]!.parentSessionId, sessionId);
    assert.notEqual(childConvId, Number(delegates[0]!.parentConvId), 'child and parent are different conversations');
    assert.deepEqual(listSessions(home), [sessionId], 'delegate child must not pollute the ordinary session list');
    const childTasks = report.tasks.filter((t) => t.conversationId === childConvId);
    assert.ok(childTasks.length >= 1, `child work must be present, got ${JSON.stringify(report)}`);
    assert.ok(childTasks.every((t) => t.sessionId === sessionId), 'child work must be attributed to the parent session');
    assert.deepEqual(report.unknownConversationIds, [], 'known delegation must not be unknown');
    assert.deepEqual(report.affectedSessionIds, [sessionId]);
    return { home, sessionId, childConvId, report };
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

test('崩溃后已知委派归属可安全处理：显式放弃清空子会话未完成项且零请求', async () => {
  const { home, sessionId } = await seedDelegateHome();
  const dst = copyHome(home);
  // Unconfirmed open blocks for lack of confirmation, not for unknown attribution.
  const fxBlocked = fauxModels();
  await assert.rejects(
    openSession(opts(dst, sessionId, fxBlocked)),
    (e: unknown) => e instanceof RecoveryBlockedError && /未明确确认/.test((e as RecoveryBlockedError).reason),
    'known delegation must block only as unconfirmed, not unknown',
  );
  assert.equal(fxBlocked.faux.state.callCount, 0);
  const fx = fauxModels();
  fx.faux.setResponses([fauxAssistantMessage([fauxText('新回答')])]);
  const s = await openSession(opts(dst, sessionId, fx, { recoveryDecision: { action: 'abandon' } }));
  await sleep(400);
  assert.equal(fx.faux.state.callCount, 0, 'abandoned delegate work must make zero requests');
  const r = await s.ask('你好');
  assert.equal(r.status, 'ok');
  assert.equal(fx.faux.state.callCount, 1, 'only the new turn requests');
  await s.close();
  const after = await inspectUnfinished(opts(dst, sessionId, fauxModels()));
  assert.equal(after.tasks.length, 0);
  assert.equal(after.submissions.length, 0);
});

test('委派归属不可核验仍阻断：父会话与父对话对不上时即使显式决定也不续跑', async () => {
  const { home, sessionId, childConvId } = await seedDelegateHome();
  const dst = copyHome(home);
  const idxPath = join(dst, 'harness', 'delegates.json');
  const idx = JSON.parse(readFileSync(idxPath, 'utf8'));
  idx.delegates = idx.delegates.map((d: any) => ({ ...d, parentConvId: 999999 }));
  writeFileSync(idxPath, JSON.stringify(idx));
  const fx = fauxModels();
  const report = await inspectUnfinished(opts(dst, sessionId, fx));
  assert.ok(report.unknownConversationIds.includes(childConvId), `unverifiable delegation must be unknown, got ${JSON.stringify(report)}`);
  assert.equal(fx.faux.state.callCount, 0);
  await assert.rejects(
    openSession(opts(dst, sessionId, fx, { recoveryDecision: { action: 'abandon' } })),
    (e: unknown) => e instanceof RecoveryBlockedError && /无法归属/.test((e as RecoveryBlockedError).reason),
    'unknown delegation must block even with an explicit decision',
  );
  assert.equal(fx.faux.state.callCount, 0);
});
