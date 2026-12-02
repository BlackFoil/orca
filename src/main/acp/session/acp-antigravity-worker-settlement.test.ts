import type * as TimersPromises from 'node:timers/promises'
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
  chatWorkerRestartFailure,
  chatWorkerSettledRun
} from '../../runtime/orchestration/workers/turn-stops/chat-worker-runtime-events'
import {
  ANTIGRAVITY_RIG_WAIT as WAIT,
  agentMethods as methods,
  answerPrompts,
  antigravityChat,
  type AntigravityChat,
  type AntigravityRigScript as Script,
  watchReadinessWaits
} from './testing/acp-antigravity-chat-rig.test-fixture'

// The reopen request's 250/500 ms retry backoffs and the start flight's 100 ms-doubling attempt
// backoff elapse at once; every other timer keeps its real delay.
vi.mock('node:timers/promises', async (importOriginal) => {
  const actual: typeof TimersPromises = await importOriginal()
  const backoffs = new Set([100, 200, 250, 400, 500, 800])
  return {
    ...actual,
    setTimeout: <T>(ms?: number, value?: T, options?: { signal?: AbortSignal }) =>
      ms !== undefined && backoffs.has(ms)
        ? actual.setTimeout(0, value, options)
        : actual.setTimeout(ms, value, options)
  }
})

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

const exitOnInitialize: Script = (agent, child) =>
  agent.on('initialize', () => child.exit({ code: 1, signal: null, processless: false }))

/** Resends once the failed start's owner was released; that send's own start claims a newer fence
 *  and its agent exits, so the real lease is released again with that newer owner's evidence. */
async function newerOwnerEnded(chat: AntigravityChat, failedFence: number): Promise<void> {
  const again = chat.rig.send('Again', undefined, { fence: failedFence })
  expect(await again.result).toMatchObject({ ok: true })
  const { sessions, runtimeState } = chat.rig.host.collaboratorsForTests()
  // The resend's start ended for good and nothing runs the chat: only the owner's fence differs.
  await vi.waitFor(async () => {
    expect((await chat.rig.submission(again.id))?.dispatchState).toBe('rejected')
    expect(runtimeState.startFlights.get(SESSION)).toBeUndefined()
    expect(sessions.get(SESSION)?.child ?? null).toBeNull()
    expect(chatWorkerSettledRun(SESSION)).not.toBeNull()
    const lease = chat.rig.store.getRecord(SESSION)?.lease
    expect(lease?.claimStatus).toBe('released')
    expect(lease?.deathEvidence?.ownerFence).toBeGreaterThan(failedFence)
  }, WAIT)
}

/** A worker an earlier Orca started, whose chat a restarted host attaches directly: the attach's
 *  child holds its first reopen until a current-fence send waits on it, then fails it with an
 *  outage, and its close is held until released. Escalation runs the production wiring.
 *  `cameUpFirst`: the attach's child comes up instead and ends; the send's own start then fails.
 *  `newerOwnerFirst`: before the escalation reads the released owner, a resend's own start claims
 *  the chat at a newer fence and ends, so the store's death evidence names that newer owner. */
async function attachedWorkerChat(
  restart: (wired: Restart) => Restart = (wired) => wired,
  options: { expireTeardownWait?: true; cameUpFirst?: true; newerOwnerFirst?: true } = {}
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
      let failed = false
      const fail = () => {
        if (!failed) {
          failed = true
          agent.fail(frame, -32603, 'Internal error', { errorName: 'ServerUnavailable' })
        }
      }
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
    scripts: options.cameUpFirst
      ? [() => {}, outageHeldClose]
      : [outageHeldClose, ...(options.newerOwnerFirst ? [exitOnInitialize] : [])],
    onRequestFailure: (failure) => {
      failures.push(failure)
      // Only the first refusal is the one under test; a newer owner's own refusal is not.
      if (failures.length > 1) {
        return
      }
      const escalated =
        options.newerOwnerFirst && failure.kind === 'refused-send' && failure.startFailure?.teardown
          ? {
              ...failure,
              startFailure: {
                ...failure.startFailure,
                teardown: failure.startFailure.teardown.then(async (outcome) => {
                  await newerOwnerEnded(chat, failure.startFailure!.fence)
                  return outcome
                })
              }
            }
          : failure
      const escalate = () =>
        escalateChatWorkerError(escalated, deps, restart(chatWorkerRestartFailure(THIS_ORCA)))
      escalations.push(
        options.expireTeardownWait ? withExpiredTeardownWait(escalate, teardownWaits) : escalate()
      )
    }
  })
  const release = () => holds.forEach((hold) => hold.release())
  cleanup = async () => {
    resumes.forEach((resume) => resume())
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
  }
  const waits = watchReadinessWaits(chat)
  if (!options.cameUpFirst) {
    await vi.waitFor(() => expect(resumes).toHaveLength(1), WAIT)
    // The attach's own child, with no start flight owning it.
    expect(sessions.get(SESSION)?.child?.phase).toBe('starting')
    expect(runtimeState.startFlights.get(SESSION)).toBeUndefined()
  }
  const attachChild = sessions.get(SESSION)?.child ?? null
  // The attach's own fence: the send waits on this child, at the fence it will fail at.
  const current = chat.rig.store.getRecord(SESSION)!.lease.runtimeFence
  const sent = chat.rig.send('Continue', undefined, { fence: current })
  expect(await sent.result).toMatchObject({ ok: true, fence: current })
  await vi.waitFor(() => expect(resumes).toHaveLength(1), WAIT)
  if (attachChild) {
    // The send's delivery waits on the attach's own child before its reopen fails.
    await vi.waitFor(() => expect(waits).toContain(attachChild.generation), WAIT)
  }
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
  const { chat, database, dispatchId, escalation, escalations, release, teardownWaits } =
    await attachedWorkerChat(undefined, { expireTeardownWait: true })
  await escalation
  expect(teardownWaits).toEqual([START_TEARDOWN_WAIT_MS])
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
  // The proof arrives late, with the host still registered: it neither settles nor reports again.
  release()
  const fence = chat.failures[0]?.startFailure?.fence
  await vi.waitFor(() => {
    const lease = chat.rig.store.getRecord(SESSION)?.lease
    expect(lease?.claimStatus).toBe('released')
    expect(lease?.deathEvidence?.ownerFence).toBe(fence)
  }, WAIT)
  expect(await stillWaiting(Promise.all(escalations))).toBe(false)
  expect(escalations).toHaveLength(1)
  expect(chat.failures.filter(({ kind }) => kind === 'refused-send')).toHaveLength(1)
  expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
  expect(mailCount(database)).toBe(1)
})

it("rests its worker when the released owner's death evidence names another fence", async () => {
  const { chat, database, dispatchId, escalation, release } = await attachedWorkerChat(undefined, {
    newerOwnerFirst: true
  })
  release()
  await escalation
  // The production callback read the real store: released, by an owner newer than the failed start.
  const owner = chatWorkerDeathEvidenceOwner(SESSION)
  expect(owner?.claimStatus).toBe('released')
  expect(owner?.ownerFence).toBeGreaterThan(chat.failures[0]!.startFailure!.fence)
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

it(
  "rests an earlier Orca's worker whose ready agent's permission continuation fails its reopen (I-CU)",
  // Two agent starts on a real host, after the attach's own; waits share WAIT's bound.
  { timeout: 30_000 },
  async () => {
    const { database, dispatchId } = readyWorker()
    const deps = { getDb: () => database, notify: () => {}, isWaitingForMail: () => false }
    const escalations: Promise<void>[] = []
    const answering: Script = (agent) => answerPrompts(agent, 'first answer')
    const outage: Script = (agent) =>
      agent.on('session/resume', (frame) =>
        agent.fail(frame, -32603, 'Internal error', { errorName: 'ServerUnavailable' })
      )
    const chat = await antigravityChat({
      sessionId: SESSION,
      scripts: [answering, outage],
      onRequestFailure: (failure) =>
        escalations.push(
          escalateChatWorkerError(failure, deps, chatWorkerRestartFailure(THIS_ORCA))
        )
    })
    cleanup = async () => {
      await chat.dispose()
      database.close()
    }
    setStructuredAgentSessionHost(chat.rig.host)
    const first = chat.rig.send('First')
    await vi.waitFor(async () => {
      expect((await chat.rig.submission(first.id))?.dispatchState).toBe('accepted')
      const page = await chat.rig.host.history({ sessionId: SESSION, direction: 'tail' })
      expect(page.ok && JSON.stringify(page.page.items)).toContain('first answer')
      expect(chat.rig.host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe(
        'ready'
      )
    }, WAIT)
    expect(chat.rig.host.cameUpThisProcess(SESSION)).toBe(true)
    // The chat's permission choice changes while the next send is handed over: the ready child
    // was no outgrown child when that send was selected, but its admission must acquire again.
    let acquiring = false
    chat.router.permissionModeRequiresAcquisition = () => acquiring
    const dispatch = chat.router.dispatch.bind(chat.router)
    chat.router.dispatch = (input) => {
      acquiring = true
      return dispatch(input)
    }
    const second = chat.rig.send('Second')
    const admitted = await second.result
    expect(admitted).toMatchObject({ ok: true })
    const clientMessageId = admitted.ok ? admitted.value.clientMessageId : undefined
    await vi.waitFor(async () => {
      expect((await chat.rig.submission(second.id))?.dispatchState).toBe('rejected')
      expect(escalations).toHaveLength(1)
    }, WAIT)
    // The continuation's own start reopened and failed: a row keyed by the send it continued.
    expect(methods(chat.agents[2]).slice(0, 2)).toEqual(['initialize', 'session/resume'])
    expect(chat.logs.filter(({ fields }) => fields.scope === 'outgrown-child')).toEqual([])
    const history = await chat.rig.host.history({ sessionId: SESSION, direction: 'tail' })
    const rows = history.ok
      ? history.page.items.filter(({ itemId }) => itemId.startsWith('orca:start-failure'))
      : []
    expect(rows.map(({ itemId }) => itemId)).toEqual([
      `orca:start-failure%3A${encodeURIComponent(clientMessageId ?? '')}`
    ])
    // Rejected later, after its hand-over, and with no commit-scoped evidence to settle on.
    expect((await chat.rig.submission(second.id))?.handedOverAt).toEqual(expect.any(Number))
    const refused = chat.failures.filter(({ kind }) => kind === 'refused-send')
    expect(refused).toHaveLength(1)
    expect(refused[0]?.startFailure).toBeUndefined()
    await Promise.all(escalations)
    expect(database.getDispatchContextById(dispatchId)?.status).toBe('dispatched')
    expect(mailCount(database)).toBe(1)
  }
)
