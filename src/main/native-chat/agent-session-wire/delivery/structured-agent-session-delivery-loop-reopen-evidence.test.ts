import { expect, it } from 'vitest'
import { agentSessionFailureFact } from '../../../../shared/agent-session/failures/agent-session-failure'
import type { StructuredAgentSessionEndedChild } from '../host/structured-agent-session-host-types'
import { StructuredAgentSessionDeliveryLoop } from './structured-agent-session-delivery-loop'
import type { StructuredAgentSessionDeliveryLoopDeps } from './structured-agent-session-delivery-loop-deps'

const SESSION = 'chat-1'
const A = { generation: 'generation-a', fence: 3 }
const B = { generation: 'generation-b', fence: 3 }

/** The awaited child A failed its start and ended; `indexed` is whatever child the session holds
 *  when the waiter hands its send over. */
async function handOverAfterAEnded(indexed: typeof B | null) {
  const writes: { input: unknown; hooked: boolean }[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the gone-child branch reads only the ended child's identity, cause and failure.
  const ended = {
    ...A,
    cause: 'exit',
    reason: null,
    duringStartup: true,
    failure: agentSessionFailureFact('providerStartFailed'),
    endedAt: { sequence: 1 }
  } as unknown as StructuredAgentSessionEndedChild
  const session = {
    child: indexed ? { ...indexed, phase: 'starting' } : null,
    lastEndedChild: ended,
    journal: {
      settleStartFailure: async (input: unknown, committed?: unknown) => {
        writes.push({ input, hooked: typeof committed === 'function' })
      }
    }
  }
  const reopenFailedStarts = new Set([`${SESSION}\n${A.generation}\n${A.fence}`])
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: handOver's gone-child branch reads only these deps.
  const deps = {
    sessions: new Map([[SESSION, session]]),
    conversationFence: () => A.fence,
    failureTextContext: async () => ({ agentName: 'Antigravity' }),
    reopenFailedStart: (id: string, child: { generation: string | null; fence: number }) =>
      reopenFailedStarts.has(`${id}\n${child.generation}\n${child.fence}`)
  } as unknown as StructuredAgentSessionDeliveryLoopDeps
  const loop = new StructuredAgentSessionDeliveryLoop(deps)
  // The gone-child branch of the real hand-over, reached directly.
  expect(await loop['handOver'](SESSION, A, 'client-1', true)).toBe('continue')
  return writes
}

it("binds the reopen evidence when A's own end is all the session holds (T4(h1))", async () => {
  const writes = await handOverAfterAEnded(null)
  expect(writes).toHaveLength(1)
  expect(writes[0]?.hooked).toBe(true)
})

it('rejects the send as before, with no evidence, once a newer child B is indexed (T4(h2))', async () => {
  const [control] = await handOverAfterAEnded(null)
  const writes = await handOverAfterAEnded(B)
  expect(writes).toHaveLength(1)
  expect(writes[0]?.hooked).toBe(false)
  // The same row and fact as without B: only the evidence differs.
  expect(writes[0]?.input).toEqual(control?.input)
})
