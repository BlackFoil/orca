import { afterEach, expect, it } from 'vitest'
import { agentSessionFailureFact } from '../../../../shared/agent-session/failures/agent-session-failure'
import type { JournalWriterCommit } from '../../agent-session-journal/journal-writer-changes'
import type { StructuredAgentSessionEndedChild } from '../host/structured-agent-session-host-types'
import { HOST_TEST_SESSION } from '../host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../host/testing/structured-agent-session-queued-message-rig.test-fixture'
import type { StructuredAgentSessionRequestFailure } from '../observations/structured-agent-session-request-failures'
import { startFailureProvenanceOf } from '../observations/structured-agent-session-start-failure-provenance'
import { StructuredAgentSessionDeliveryLoop } from './structured-agent-session-delivery-loop'
import type { StructuredAgentSessionDeliveryLoopDeps } from './structured-agent-session-delivery-loop-deps'

const SESSION = 'chat-1'
const A = { generation: 'generation-a', fence: 3 }
const B = { generation: 'generation-b', fence: 3 }

let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  await rig?.dispose()
  rig = undefined
})

type Journal = { settleStartFailure: (...args: never[]) => Promise<unknown> }

/** The awaited child A failed its start and ended; `indexed` is whatever child the session holds
 *  when the waiter hands its send over. `real` hands over a real chat's send through its journal. */
async function handOverAfterAEnded(
  indexed: typeof B | null,
  real?: { journal: Journal; sessionId: string; fence: number; clientMessageId: string }
) {
  const id = real?.sessionId ?? SESSION
  const a = real ? { ...A, fence: real.fence } : A
  const writes: { input: unknown; hooked: boolean }[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the gone-child branch reads only the ended child's identity, cause and failure.
  const ended = {
    ...a,
    cause: 'exit',
    reason: null,
    duringStartup: true,
    failure: agentSessionFailureFact('providerStartFailed'),
    endedAt: { sequence: 1 }
  } as unknown as StructuredAgentSessionEndedChild
  const session = {
    child: indexed ? { ...indexed, phase: 'starting' } : null,
    lastEndedChild: ended,
    journal: real?.journal ?? {
      settleStartFailure: async (input: unknown, committed?: unknown) => {
        writes.push({ input, hooked: typeof committed === 'function' })
      }
    }
  }
  const reopenFailedStarts = new Set([`${id}\n${a.generation}\n${a.fence}`])
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: handOver's gone-child branch reads only these deps.
  const deps = {
    sessions: new Map([[id, session]]),
    conversationFence: () => a.fence,
    failureTextContext: async () => ({ agentName: 'Antigravity' }),
    reopenFailedStart: (sessionId: string, child: { generation: string | null; fence: number }) =>
      reopenFailedStarts.has(`${sessionId}\n${child.generation}\n${child.fence}`)
  } as unknown as StructuredAgentSessionDeliveryLoopDeps
  const loop = new StructuredAgentSessionDeliveryLoop(deps)
  // The gone-child branch of the real hand-over, reached directly.
  expect(await loop['handOver'](id, a, real?.clientMessageId ?? 'client-1', true)).toBe('continue')
  return writes
}

it("binds the reopen evidence when A's own end is all the session holds", async () => {
  const writes = await handOverAfterAEnded(null)
  expect(writes).toHaveLength(1)
  expect(writes[0]?.hooked).toBe(true)
})

it('rejects the send as before, with no evidence, once a newer child B is indexed', async () => {
  const [control] = await handOverAfterAEnded(null)
  const writes = await handOverAfterAEnded(B)
  expect(writes).toHaveLength(1)
  expect(writes[0]?.hooked).toBe(false)
  // The same row and fact as without B: only the evidence differs.
  expect(writes[0]?.input).toEqual(control?.input)
})

it("wins the commit for a send no open failure or queued start settled, and binds A's start", async () => {
  const failures: StructuredAgentSessionRequestFailure[] = []
  rig = await createQueuedMessageTestRig({
    starting: true,
    onRequestFailure: (failure) => failures.push(failure)
  })
  expect(await rig.send('hello').result).toMatchObject({ ok: true })
  const journal = (await rig.host.conversation(HOST_TEST_SESSION)).journal
  const [{ clientMessageId }] = await journal.reads.sendFingerprints()
  const fence = rig.store.getRecord(HOST_TEST_SESSION)!.lease.runtimeFence
  // Neither an open failure nor a queued start wrote for this send: it is still pending.
  expect((await journal.reads.submission(clientMessageId))?.dispatchState).toBe('pending')
  const commits: JournalWriterCommit[] = []
  const observed = {
    settleStartFailure: (
      input: Parameters<typeof journal.settleStartFailure>[0],
      committed?: (commit: JournalWriterCommit) => void
    ) =>
      journal.settleStartFailure(input, (commit) => {
        committed?.(commit)
        commits.push(commit)
      })
  }
  await handOverAfterAEnded(null, {
    journal: observed,
    sessionId: HOST_TEST_SESSION,
    fence,
    clientMessageId
  })
  expect(commits).toHaveLength(1)
  const provenance = startFailureProvenanceOf(commits[0])
  expect(provenance).toMatchObject({ startKey: A.generation, fence, reopenFailed: true })
  expect(provenance?.teardown).toBeUndefined()
  expect((await journal.reads.submission(clientMessageId))?.dispatchState).toBe('rejected')
  const refused = failures.filter(({ kind }) => kind === 'refused-send')
  expect(refused).toHaveLength(1)
  expect(refused[0]?.startFailure).toBe(provenance)
})
