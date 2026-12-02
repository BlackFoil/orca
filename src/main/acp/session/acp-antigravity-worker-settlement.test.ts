import { homedir } from 'node:os'
import { antigravityHostAccountHome } from '../../antigravity/antigravity-host-acp'
import { QUEUED_RIG_CALLER } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import {
  hostTestAttachParams,
  hostTestOperationId
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { afterEach, expect, it, vi } from 'vitest'
import { testOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address-test-fixture'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionRequestFailure } from '../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities,
  structuredWorkerProcessIncarnation
} from '../../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import {
  START_TEARDOWN_WAIT_MS,
  escalateChatWorkerError
} from '../../runtime/orchestration/workers/turn-stops/chat-worker-error-escalation'
import {
  chatWorkerDeathEvidenceOwner,
  chatWorkerRestartFailure
} from '../../runtime/orchestration/workers/turn-stops/chat-worker-runtime-events'
import {
  ANTIGRAVITY_RIG_WAIT as WAIT,
  antigravityChat,
  type AntigravityRigScript as Script
} from './testing/acp-antigravity-chat-rig.test-fixture'

const SESSION = testOrcaSessionId('6b1e9f40-2c7d-4a83-b5e1-0d9c3f7a2b58')
const HANDLE = mintStructuredWorkerHandle()
const THIS_ORCA = 'runtime-under-test'
let cleanup = async () => {}
afterEach(async () => {
  setStructuredAgentSessionHost(null)
  structuredWorkerIdentities.forget(HANDLE)
  await cleanup()
  cleanup = async () => {}
})

function readyWorker() {
  const database = new OrchestrationDb(':memory:')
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
    runtimeEpoch: 'runtime-before-restart'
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
  return { database, dispatchId: dispatch.id }
}

function mailCount(database: OrchestrationDb): number {
  const row = database.db.prepare('SELECT COUNT(*) AS n FROM messages').get()
  return typeof row?.n === 'number' ? row.n : -1
}

type Restart = ReturnType<typeof chatWorkerRestartFailure>

/** A worker an earlier Orca started, whose chat a restarted host attaches directly: the attach's
 *  child holds its first reopen until a current-fence send waits on it, then fails it with an
 *  outage, and its close is held until released. Escalation runs the production wiring.
 *  `cameUpFirst`: the attach's child comes up instead and ends; the send's own start then fails. */
async function attachedWorkerChat(
  restart: (wired: Restart) => Restart = (wired) => wired,
  options: { expireTeardownWait?: true; cameUpFirst?: true } = {}
) {
  const teardownWaits: number[] = []
  const { database, dispatchId } = readyWorker()
  const escalations: Promise<void>[] = []
  const deps = { getDb: () => database, notify: () => {}, isWaitingForMail: () => false }
  const holds: { release: () => void }[] = []
  const resumes: (() => void)[] = []
  const outageHeldClose: Script = (agent, child) => {
    holds.push(child.holdClose())
    agent.on('session/resume', (frame) => {
      const fail = () =>
        agent.fail(frame, -32603, 'Internal error', { errorName: 'ServerUnavailable' })
      if (resumes.length === 0) {
        resumes.push(fail)
      } else {
        fail()
      }
    })
  }
  const failures: StructuredAgentSessionRequestFailure[] = []
  const chat = await antigravityChat({
    sessionId: SESSION,
    scripts: options.cameUpFirst ? [() => {}, outageHeldClose] : [outageHeldClose],
    onRequestFailure: (failure) => {
      failures.push(failure)
      const escalate = () =>
        escalateChatWorkerError(failure, deps, restart(chatWorkerRestartFailure(THIS_ORCA)))
      escalations.push(
        options.expireTeardownWait ? withExpiredTeardownWait(escalate, teardownWaits) : escalate()
      )
    }
  })
  const release = () => holds.forEach((hold) => hold.release())
  cleanup = async () => {
    release()
    await chat.dispose()
    database.close()
  }
  setStructuredAgentSessionHost(chat.rig.host)
  const fence = chat.rig.store.getRecord(SESSION)!.lease.runtimeFence
  const attached = await chat.rig.host.attach(
    QUEUED_RIG_CALLER,
    hostTestAttachParams(fence, {
      envelope: {
        sessionId: SESSION,
        clientOperationId: hostTestOperationId(),
        expectedRuntimeFence: fence,
        payloadFingerprint: ''
      },
      provider: 'antigravity',
      agent: 'antigravity',
      providerHandle: undefined,
      accountHome: antigravityHostAccountHome(homedir())
    })
  )
  expect(attached).toMatchObject({ ok: true })
  const { sessions, runtimeState } = chat.rig.host.collaboratorsForTests()
  if (options.cameUpFirst) {
    await vi.waitFor(() => expect(sessions.get(SESSION)?.child?.phase).toBe('ready'), WAIT)
    expect(chat.rig.host.cameUpThisProcess(SESSION)).toBe(true)
    chat.children[1]?.exit({ code: 1, signal: null, processless: false })
    await vi.waitFor(() => expect(sessions.get(SESSION)?.child ?? null).toBeNull(), WAIT)
  } else {
    await vi.waitFor(() => expect(resumes).toHaveLength(1), WAIT)
    // The attach's own child, with no start flight owning it.
    expect(sessions.get(SESSION)?.child?.phase).toBe('starting')
    expect(runtimeState.startFlights.get(SESSION)).toBeUndefined()
  }
  // The attach's own fence: the send waits on this child, at the fence it will fail at.
  const current = chat.rig.store.getRecord(SESSION)!.lease.runtimeFence
  const sent = chat.rig.send('Continue')
  expect(await sent.result).toMatchObject({ ok: true, fence: current })
  await vi.waitFor(() => expect(resumes).toHaveLength(1), WAIT)
  resumes[0]?.()
  if (options.cameUpFirst) {
    // A start flight records its failure only once its child ended.
    release()
  }
  await vi.waitFor(() => expect(escalations).toHaveLength(1), WAIT)
  const [failure] = failures
  expect(failure?.kind).toBe('refused-send')
  expect(failure?.startFailure).toMatchObject({ reopenFailed: true })
  return {
    chat,
    database,
    dispatchId,
    escalation: escalations[0]!,
    escalations,
    release,
    teardownWaits
  }
}

/** Runs `escalate`, whose teardown wait arms before its first await, with that 30 s wait
 *  elapsing at once; the host's own timers, armed outside this call, keep their delays. */
function withExpiredTeardownWait(escalate: () => Promise<void>, waits: number[]): Promise<void> {
  const setTimer = globalThis.setTimeout
  const expiring = (callback: () => void, ms?: number) => {
    if (ms !== START_TEARDOWN_WAIT_MS) {
      return setTimer(callback, ms)
    }
    waits.push(ms)
    return setTimer(callback, 0)
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: it forwards to the real setTimeout, whose callers here pass only a callback and a delay.
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(expiring as typeof setTimeout)
  try {
    return escalate()
  } finally {
    spy.mockRestore()
  }
}

/** Whether `work` is still waiting after the event loop drained its ready work several times. */
async function stillWaiting(work: Promise<unknown>): Promise<boolean> {
  let settled = false
  void work.then(() => (settled = true))
  for (let turn = 0; turn < 20; turn++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  return !settled
}

it("settles its worker once, only after the failed start's held close releases its owner (T4(g))", async () => {
  const { chat, database, dispatchId, escalation, escalations, release } =
    await attachedWorkerChat()
  expect(await stillWaiting(escalation)).toBe(true)
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(0)
  expect(chat.failures[0]?.startFailure?.teardown).toBeInstanceOf(Promise)
  release()
  await escalation
  const lease = chat.rig.store.getRecord(SESSION)?.lease
  expect(lease).toMatchObject({ claimStatus: 'released' })
  expect(lease?.deathEvidence?.ownerFence).toBe(chat.failures[0]?.startFailure?.fence)
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('failed')
  expect(mailCount(database)).toBe(1)
  // Nothing else reports the same rejected send.
  await Promise.all(escalations)
  expect(escalations).toHaveLength(1)
  expect(mailCount(database)).toBe(1)
})

it('rests its worker when the held close outlasts the 30 s teardown wait (T4(g′))', async () => {
  const { database, dispatchId, escalation, teardownWaits } = await attachedWorkerChat(undefined, {
    expireTeardownWait: true
  })
  await escalation
  expect(teardownWaits).toEqual([START_TEARDOWN_WAIT_MS])
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
})

it("rests its worker when the released owner's death evidence names another fence", async () => {
  const { database, dispatchId, escalation, release } = await attachedWorkerChat((wired) => ({
    ...wired,
    deathEvidenceOwner: (sessionId) => {
      const owner = chatWorkerDeathEvidenceOwner(sessionId)
      return owner && { ...owner, ownerFence: (owner.ownerFence ?? 0) + 1 }
    }
  }))
  release()
  await escalation
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
})

it(
  'rests a worker whose agent came up in this Orca before a restart failed its reopen (I-CU)',
  // Two agent starts on a real host, after the attach's own; waits share WAIT's bound.
  { timeout: 30_000 },
  async () => {
    const { database, dispatchId, escalation, release } = await attachedWorkerChat(undefined, {
      cameUpFirst: true
    })
    release()
    await escalation
    // The same refusal and provenance as the settling case: only the came-up mark differs.
    expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
    expect(mailCount(database)).toBe(1)
  }
)
