import { afterEach, expect, it, vi } from 'vitest'
import { agentSessionFailureFact } from '../../../../../shared/agent-session/failures/agent-session-failure'
import { testOrcaSessionId } from '../../../../../shared/agent-session/identity/orca-session-address-test-fixture'
import type { StructuredAgentSessionRequestFailure } from '../../../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { OrchestrationDb } from '../../db/orchestration-db'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities,
  structuredWorkerProcessIncarnation
} from '../../terminal-authority/structured-sessions/structured-worker-identity'
import { START_TEARDOWN_WAIT_MS, escalateChatWorkerError } from './chat-worker-error-escalation'
import type { StructuredAgentSessionStartFailureProvenance } from '../../../../native-chat/agent-session-wire/observations/structured-agent-session-start-failure-provenance'

const SESSION = testOrcaSessionId('4d2a8c61-9b3e-4f17-a5c0-7e1f3b9d2a46')
const HANDLE = mintStructuredWorkerHandle()
let db: OrchestrationDb | undefined

afterEach(() => {
  structuredWorkerIdentities.forget(HANDLE)
  db?.close()
  db = undefined
})

const EARLIER_ORCA = 'runtime-before-restart'
const THIS_ORCA = 'runtime-under-test'

function readyWorker(startedBy = EARLIER_ORCA) {
  const database = new OrchestrationDb(':memory:')
  db = database
  const run = database.createRun({
    objective: 'collect a report',
    coordinatorHandle: 'term_coordinator',
    coordinatorPaneKey: 'tab_coordinator:11111111-1111-4111-8111-111111111111'
  })
  const task = database.createTask({ spec: 'inspect a file', runId: run.id })
  const { dispatch } = database.createStartingWorkerDispatch({
    creator: { kind: 'system' },
    maxDepth: 10,
    taskId: task.id,
    startOptions: {},
    runtimeEpoch: startedBy
  })
  database.prepareStartingWorkerAuthority({
    dispatchId: dispatch.id,
    handle: HANDLE,
    paneKey: mintStructuredWorkerPaneKey(SESSION),
    processIncarnation: structuredWorkerProcessIncarnation(SESSION),
    hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
    worktreeId: 'wt-1',
    terminalOwnership: 'created',
    effects: [],
    setupState: 'not_applicable'
  })
  database.markWorkerDispatchReady(dispatch.id)
  return { database, taskId: task.id, dispatchId: dispatch.id }
}

// Each delivery retry fails the same restart under a new request id.
function restartFailed(id: string): StructuredAgentSessionRequestFailure {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the escalation reads only the failure fact of `death`, not the ended child's identity.
  return {
    sessionId: SESSION,
    agent: 'antigravity',
    kind: 'turn',
    id,
    outcome: 'interruption',
    death: { failure: agentSessionFailureFact('restartFailed', { neverReachedAgent: true }) },
    read: async () => undefined
  } as unknown as StructuredAgentSessionRequestFailure
}

function mailCount(database: OrchestrationDb): number {
  const row = database.db.prepare('SELECT COUNT(*) AS n FROM messages').get()
  return typeof row?.n === 'number' ? row.n : -1
}

const deps = (database: OrchestrationDb) => ({
  getDb: () => database,
  notify: () => {},
  isWaitingForMail: () => false
})

it('fails a proven-exited worker once on repeated restart failures, so its Task can be retried at once', async () => {
  const { database, taskId, dispatchId } = readyWorker()
  const restart = {
    runtimeId: THIS_ORCA,
    settledRun: () => 1,
    idleNow: () => true,
    runLiveness: async () => 'exited' as const
  }

  for (const id of ['req-1', 'req-2', 'req-3']) {
    await escalateChatWorkerError(restartFailed(id), deps(database), restart)
  }

  expect(database.getDispatchContextById(dispatchId)?.status).toBe('failed')
  expect(mailCount(database)).toBe(1)
  const retry = database.createStartingWorkerDispatch({
    creator: { kind: 'system' },
    maxDepth: 10,
    taskId,
    startOptions: {},
    retryOf: dispatchId
  })
  expect(retry.dispatch.id).not.toBe(dispatchId)
})

it('never settles a worker whose agent may still be running', async () => {
  const { database, dispatchId } = readyWorker()
  const restart = {
    runtimeId: THIS_ORCA,
    settledRun: () => 1,
    idleNow: () => true,
    runLiveness: async () => 'unverifiable' as const
  }

  await escalateChatWorkerError(restartFailed('req-1'), deps(database), restart)

  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
})

it('leaves a worker this Orca started to its coordinator, since its restart can be retried', async () => {
  const { database, dispatchId } = readyWorker(THIS_ORCA)
  const restart = {
    runtimeId: THIS_ORCA,
    settledRun: () => 1,
    idleNow: () => true,
    runLiveness: async () => 'exited' as const
  }

  await escalateChatWorkerError(restartFailed('req-1'), deps(database), restart)

  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
})

it('never settles on a refusal that came while the lease was unreconciled', async () => {
  const { database, dispatchId } = readyWorker()
  const restart = {
    runtimeId: THIS_ORCA,
    settledRun: () => null,
    idleNow: () => true,
    runLiveness: async () => 'exited' as const
  }

  await escalateChatWorkerError(restartFailed('req-1'), deps(database), restart)

  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
})

it('keeps the Dispatch of a worker whose agent started again while its exit was read', async () => {
  const { database, dispatchId } = readyWorker()
  const restart = {
    runtimeId: THIS_ORCA,
    settledRun: () => 1,
    idleNow: () => false,
    runLiveness: async () => 'exited' as const
  }

  await escalateChatWorkerError(restartFailed('req-1'), deps(database), restart)

  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
})

it('keeps the Dispatch when a newer run began while the failed one was proven exited', async () => {
  const { database, dispatchId } = readyWorker()
  let run = 1
  const restart = {
    runtimeId: THIS_ORCA,
    settledRun: () => run,
    idleNow: () => true,
    runLiveness: async () => {
      run = 2
      return 'exited' as const
    }
  }

  await escalateChatWorkerError(restartFailed('req-1'), deps(database), restart)

  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
})

/** A send the failed start itself rejected, carrying what the start proved. */
function reopenRefusal(
  id: string,
  startFailure?: Partial<StructuredAgentSessionStartFailureProvenance>
): StructuredAgentSessionRequestFailure {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the escalation reads only the failure fact of `death`, not the ended child's identity.
  return {
    sessionId: SESSION,
    agent: 'antigravity',
    kind: 'refused-send',
    id,
    outcome: 'failure',
    death: { failure: agentSessionFailureFact('startFailed') },
    ...(startFailure
      ? {
          startFailure: {
            requestId: id,
            startKey: 'generation-1',
            fence: 7,
            reopenFailed: true,
            ...startFailure
          }
        }
      : {}),
    read: async () => undefined
  } as unknown as StructuredAgentSessionRequestFailure
}

const exitedRun = (
  fields: Partial<Parameters<typeof escalateChatWorkerError>[2] & object> = {}
) => ({
  runtimeId: THIS_ORCA,
  settledRun: () => 1,
  idleNow: () => true,
  runLiveness: async () => 'exited' as const,
  ...fields
})

const released =
  (ownerFence = 7) =>
  () => ({ claimStatus: 'released', ownerFence })

it("settles once a worker an earlier Orca started whose start proved its saved session can't reopen", async () => {
  const { database, dispatchId } = readyWorker()
  await escalateChatWorkerError(reopenRefusal('send-1', {}), deps(database), exitedRun())
  await escalateChatWorkerError(reopenRefusal('send-2', {}), deps(database), exitedRun())
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('failed')
  expect(mailCount(database)).toBe(1)
})

it('rests the same refusal without the start proving a failed reopen', async () => {
  const { database, dispatchId } = readyWorker()
  await escalateChatWorkerError(reopenRefusal('send-1'), deps(database), exitedRun())
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
})

it('rests a worker whose agent came up in this Orca, whatever the start proved', async () => {
  const { database, dispatchId } = readyWorker()
  await escalateChatWorkerError(
    reopenRefusal('send-1', {}),
    deps(database),
    exitedRun({ cameUpThisProcess: () => true })
  )
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
})

it("waits for a direct attach's teardown and reads the run it adjudicated", async () => {
  const { database, dispatchId } = readyWorker()
  const torn = Promise.withResolvers<{ stopped: boolean }>()
  let run: number | null = null
  const escalation = escalateChatWorkerError(
    reopenRefusal('send-1', { teardown: torn.promise }),
    deps(database),
    exitedRun({ settledRun: () => run, deathEvidenceOwner: released() })
  )
  await new Promise((resolve) => setImmediate(resolve))
  expect(mailCount(database)).toBe(0)
  run = 1
  torn.resolve({ stopped: true })
  await escalation
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('failed')
})

it.each([
  ['another owner released', { stopped: true }, released(8)],
  ['the stop did not finish', { stopped: false }, released()],
  ['the claim is not released', { stopped: true }, () => ({ claimStatus: 'live', ownerFence: 7 })]
])('rests when %s', async (_name, outcome, deathEvidenceOwner) => {
  const { database, dispatchId } = readyWorker()
  await escalateChatWorkerError(
    reopenRefusal('send-1', { teardown: Promise.resolve(outcome) }),
    deps(database),
    exitedRun({ deathEvidenceOwner })
  )
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
})

it('rests after its bounded 30 s teardown wait and clears that one timer (T4(g′))', async () => {
  const { database, dispatchId } = readyWorker()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const setTimer = vi.spyOn(globalThis, 'setTimeout')
    const escalation = escalateChatWorkerError(
      reopenRefusal('send-1', { teardown: new Promise(() => {}) }),
      deps(database),
      exitedRun({ deathEvidenceOwner: released() })
    )
    await vi.advanceTimersByTimeAsync(START_TEARDOWN_WAIT_MS)
    await escalation
    expect(setTimer.mock.calls.filter(([, ms]) => ms === START_TEARDOWN_WAIT_MS)).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
})

it('never waits on the teardown of an ineligible failure (T2(j))', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const setTimer = vi.spyOn(globalThis, 'setTimeout')
    const { database, dispatchId } = readyWorker(THIS_ORCA)
    await escalateChatWorkerError(
      reopenRefusal('send-1', { teardown: new Promise(() => {}) }),
      deps(database),
      exitedRun({ deathEvidenceOwner: released() })
    )
    expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
    expect(mailCount(database)).toBe(1)
    const chat = new OrchestrationDb(':memory:')
    await escalateChatWorkerError(
      reopenRefusal('send-2', { teardown: new Promise(() => {}) }),
      deps(chat),
      exitedRun({ deathEvidenceOwner: released() })
    )
    chat.close()
    expect(setTimer.mock.calls.filter(([, ms]) => ms === START_TEARDOWN_WAIT_MS)).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
