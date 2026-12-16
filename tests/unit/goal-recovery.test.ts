/**
 * Goal recovery gate (offline, faux provider, real durable + SQLite):
 * a process killed between rounds leaves only a session goal document with a
 * persisted pending round id (no task or submission). The read-only report
 * must show it, unconfirmed/cancelled opens make zero requests, changing the
 * goal or its quota during confirmation invalidates the old decision, and an
 * explicit continue drives the pending round at most once while inheriting
 * remaining quota and clearing through the public API on abandon.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { Harness, DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { inspectUnfinished, openSession, recoveryFingerprint, RecoveryBlockedError, type HarnessSession } from '../../src/harness/session.ts';
import { storeDbPath } from '../../src/harness/home.ts';
import { buildRegistry } from '../../src/harness/registry.ts';
import { GoalDoc, GOAL_BLOCKED_MARKER, runGoalLoop } from '../../src/harness/goal.ts';
import { attachInteractiveRecovery } from '../../src/cli.ts';

const seedPath = join(dirname(fileURLToPath(import.meta.url)), 'goal-pending-seed.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fauxModels() {
  const faux = fauxProvider({});
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  return { faux, models, model: { provider: m.provider, modelId: m.id } };
}

const opts = (home: string, cwd: string, id: string | undefined, fx: ReturnType<typeof fauxModels>, extra: Record<string, unknown> = {}) => ({
  home, cwd, models: fx.models, model: fx.model, ...(id ? { id } : {}), ...extra,
});

function spawnSeed(home: string, ready: string, cwd: string): { child: ChildProcess; stderr: () => string } {
  let err = '';
  const child = spawn(process.execPath, [seedPath, home, ready, cwd], {
    env: { PATH: process.env.PATH ?? '', HOME: home, MYOS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d) => { err += String(d); });
  return { child, stderr: () => err };
}

async function waitForFile(file: string, child: ChildProcess, stderr: () => string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(file)) return;
    if (child.exitCode !== null) throw new Error(`seed child exited early (${child.exitCode}): ${stderr()}`);
    await sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error(`seed child never became ready: ${stderr()}`);
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await Promise.race([exited, sleep(5_000)]);
}

interface SeedInfo { sessionId: string; pendingRoundId: string; round: number; rounds: number; until: number; objective: string; files: string[] }
interface SeededGoalHome { home: string; cwd: string; info: SeedInfo; report: Awaited<ReturnType<typeof inspectUnfinished>> }

async function seedGoalHome(): Promise<SeededGoalHome> {
  const home = mkdtempSync(join(tmpdir(), 'myos-goal-rec-'));
  const cwd = mkdtempSync(join(tmpdir(), 'myos-goal-rec-work-'));
  const ready = join(home, 'ready');
  const { child, stderr } = spawnSeed(home, ready, cwd);
  try {
    await waitForFile(ready, child, stderr);
    const info = JSON.parse(readFileSync(ready, 'utf8')) as SeedInfo;
    await killAndWait(child);
    const fx = fauxModels();
    const report = await inspectUnfinished(opts(home, cwd, info.sessionId, fx));
    assert.equal(fx.faux.state.callCount, 0, 'read-only inspect must make zero model requests');
    assert.equal(report.tasks.length, 0, 'between-round crash leaves no live task');
    assert.equal(report.submissions.length, 0, 'between-round crash leaves no submission');
    assert.equal(report.goals?.length, 1, `only the goal document remains, got ${JSON.stringify(report)}`);
    const g = report.goals![0]!;
    assert.equal(g.sessionId, info.sessionId);
    assert.equal(g.objective, info.objective);
    assert.equal(g.round, info.round);
    assert.equal(g.rounds, info.rounds);
    assert.equal(g.until, info.until);
    assert.equal(g.pendingRoundId, info.pendingRoundId);
    assert.deepEqual(report.affectedSessionIds, [info.sessionId]);
    assert.deepEqual(report.unknownConversationIds, []);
    return { home, cwd, info, report };
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

function copyHome(src: string): string {
  const dst = mkdtempSync(join(tmpdir(), 'myos-goal-rec-copy-'));
  cpSync(src, dst, { recursive: true });
  return dst;
}

async function mutateGoalDoc(home: string, sessionId: string, mutate: (g: any) => void): Promise<void> {
  const fx = fauxModels();
  const { registry } = await buildRegistry({ cwd: '/tmp' });
  const h = await Harness.open(
    await openNodeSqliteStorage(storeDbPath(home)),
    {
      models: fx.models, registry,
      env: (t: any) => new NodeExecutionEnv({ cwd: t.cwd ?? '/tmp' }),
      settings: { compaction: { ...DEFAULT_COMPACTION_POLICY } },
    } as any,
    BACKGROUND_CONTEXT,
  );
  try {
    await h.commit(async (tx: any) => {
      const doc = await tx.doc(GoalDoc, sessionId, null);
      mutate(doc);
    }, BACKGROUND_CONTEXT);
  } finally {
    await h.close(BACKGROUND_CONTEXT);
  }
}

function drive(session: HarnessSession, notices: string[], requestIds: string[]): Promise<void> {
  return runGoalLoop({
    goalNextRound: () => session.goalNextRound(),
    goalAfterRound: (ticket, outcome) => session.goalAfterRound(ticket, outcome),
    goalAbortRound: (ticket, reason) => session.goalAbortRound(ticket, reason),
  }, async (prompt, display, askOpts) => {
    requestIds.push(askOpts.runId);
    const r = await session.ask(prompt, { runId: askOpts.runId, goalRoundId: askOpts.runId, displayText: display });
    return { ok: r.status === 'ok', text: r.answer, status: r.status, runId: r.run_id, events: r.events, usage: r.usage };
  }, (line) => notices.push(line));
}

test('between-round goal appears in read-only report; unconfirmed/cancelled opens make zero requests', async () => {
  const { home, cwd, info, report } = await seedGoalHome();
  try {
    assert.equal(report.fingerprint, recoveryFingerprint([], [], report.goals));
    assert.notEqual(
      recoveryFingerprint([], [], [{ ...report.goals![0]!, objective: 'changed' }]),
      report.fingerprint,
      'changing the goal objective must change the recovery fingerprint',
    );
    assert.notEqual(
      recoveryFingerprint([], [], [{ ...report.goals![0]!, until: info.until - 60_000 }]),
      report.fingerprint,
      'changing the quota deadline must change the recovery fingerprint',
    );
    const fx = fauxModels();
    await assert.rejects(
      openSession(opts(home, cwd, info.sessionId, fx)),
      (e: unknown) => e instanceof RecoveryBlockedError,
      'a pending goal alone must block unconfirmed open',
    );
    assert.equal(fx.faux.state.callCount, 0, 'blocked open makes zero requests');
    const fx2 = fauxModels();
    await assert.rejects(
      openSession(opts(home, cwd, info.sessionId, fx2, { confirmRecovery: async () => ({ action: 'cancel' }) })),
      (e: unknown) => e instanceof RecoveryBlockedError,
      'cancelled recovery must block',
    );
    assert.equal(fx2.faux.state.callCount, 0, 'cancelled recovery makes zero requests');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('changing the goal or its quota during confirmation invalidates the old decision', async () => {
  const { home, cwd, info } = await seedGoalHome();
  try {
    for (const [label, mutate] of [
      ['objective', (doc: any) => { doc.objective = '被改掉的目标'; }],
      ['deadline', (doc: any) => { doc.until = doc.until - 60_000; doc.minutes = 1; }],
      ['rounds', (doc: any) => { doc.rounds = doc.rounds + 1; }],
    ] as const) {
      const dst = copyHome(home);
      const fx = fauxModels();
      const confirmRecovery = async () => {
        await mutateGoalDoc(dst, info.sessionId, mutate);
        return { action: 'continue' as const };
      };
      await assert.rejects(
        openSession(opts(dst, cwd, info.sessionId, fx, { confirmRecovery })),
        (e: unknown) => e instanceof RecoveryBlockedError && /变化/.test((e as RecoveryBlockedError).reason),
        `${label} change during confirmation must block the stale confirmation`,
      );
      assert.equal(fx.faux.state.callCount, 0, `${label}: re-check block makes zero requests`);
      rmSync(dst, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('CLI interactive recovery wiring binds confirmation to openSession report; goal/quota change rejects with zero requests', async () => {
  const { home, cwd, info } = await seedGoalHome();
  const dst = copyHome(home);
  try {
    const fx = fauxModels();
    const options = opts(dst, cwd, info.sessionId, fx);
    let displayedFingerprint = '';
    attachInteractiveRecovery(options, true, async (report: any) => {
      displayedFingerprint = report.fingerprint;
      await mutateGoalDoc(dst, info.sessionId, (doc: any) => {
        doc.objective = '确认期间改掉的目标';
        doc.until = doc.until - 60_000;
        doc.minutes = 1;
      });
      return { action: 'continue' as const };
    });
    await assert.rejects(
      openSession(options),
      (e: unknown) => e instanceof RecoveryBlockedError && /变化/.test((e as RecoveryBlockedError).reason),
      'goal or quota change while the interactive prompt is open must reject the stale decision',
    );
    assert.ok(displayedFingerprint, 'the prompt received the report fingerprint');
    assert.equal(fx.faux.state.callCount, 0, 'rejected confirmation makes zero model requests');
  } finally {
    rmSync(dst, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('explicit continue inherits remaining quota and drives the persisted pending round at most once', async () => {
  const { home, cwd, info } = await seedGoalHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  fx.faux.setResponses([
    async () => fauxAssistantMessage([fauxText(`无法继续 ${GOAL_BLOCKED_MARKER}`)]),
    async () => fauxAssistantMessage([fauxText('must not be requested')]),
  ]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession(opts(dst, cwd, info.sessionId, fx, { recoveryDecision: { action: 'continue' } }));
    assert.equal(fx.faux.state.callCount, 0, 'opening after confirmation alone makes zero requests; the host drives the round');
    const before = await session.goalStatus();
    assert.equal(before.state, 'running');
    assert.equal(before.round, info.round, 'used continuation count survives restart');
    assert.equal(before.rounds, info.rounds, 'round limit is not reset on restart');
    assert.equal(before.until, info.until, 'absolute deadline is not reset on restart');
    assert.equal(before.pendingRoundId, info.pendingRoundId, 'the persisted unique round id is reused, not regenerated');

    const notices: string[] = [];
    const requestIds: string[] = [];
    await drive(session, notices, requestIds);
    assert.equal(fx.faux.state.callCount, 1, 'pending round is driven exactly once');
    assert.deepEqual(requestIds, [info.pendingRoundId], 'the admission requestId is the persisted unique round id');
    assert.ok(notices.some((n) => n.includes('blocked')), `expected blocked stop notice, got ${JSON.stringify(notices)}`);
    const after = await session.goalStatus();
    assert.equal(after.state, 'blocked');
    assert.equal(after.round, info.round);
    assert.equal(after.until, info.until);
    assert.equal(after.pendingRoundId, undefined);
    // Driving again after the stop is a no-op: zero additional requests.
    await drive(session, notices, requestIds);
    assert.equal(fx.faux.state.callCount, 1, 'stopped goal never duplicates the continuation');
    await session.close();
    session = undefined;

    const report = await inspectUnfinished(opts(dst, cwd, info.sessionId, fauxModels()));
    assert.equal(report.tasks.length, 0);
    assert.equal(report.submissions.length, 0);
    assert.equal(report.goals?.length ?? 0, 0, 'settled goal is no longer unfinished');
  } finally {
    await session?.close().catch(() => {});
    rmSync(dst, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('explicit abandon pauses the pending goal with zero requests and no later dispatch', async () => {
  const { home, cwd, info } = await seedGoalHome();
  const dst = copyHome(home);
  const fx = fauxModels();
  fx.faux.setResponses([async () => fauxAssistantMessage([fauxText('must not be requested')])]);
  let session: HarnessSession | undefined;
  try {
    session = await openSession(opts(dst, cwd, info.sessionId, fx, { recoveryDecision: { action: 'abandon' } }));
    await sleep(200);
    assert.equal(fx.faux.state.callCount, 0, 'abandon makes zero requests');
    const st = await session.goalStatus();
    assert.equal(st.state, 'paused');
    assert.equal(st.reason, 'recovery-abandoned');
    assert.equal(st.pendingRoundId, undefined);
    const pending = await session.goalResumePending();
    assert.equal(pending.run, false, 'abandoned goal is not auto-resumed on startup');
    const notices: string[] = [];
    const requestIds: string[] = [];
    await drive(session, notices, requestIds);
    assert.equal(fx.faux.state.callCount, 0);
    await session.close();
    session = undefined;
    const report = await inspectUnfinished(opts(dst, cwd, info.sessionId, fauxModels()));
    assert.equal(report.goals?.length ?? 0, 0);
    assert.equal(report.tasks.length, 0);
    assert.equal(report.submissions.length, 0);
  } finally {
    await session?.close().catch(() => {});
    rmSync(dst, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
