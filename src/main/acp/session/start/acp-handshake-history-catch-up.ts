import { withStructuredHistoryInvocation } from '../../../native-chat/agent-session-wire/acquisition/structured-agent-session-history-invocation'
import type { StructuredAgentSessionAcquireInput } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { catchUpAcpHistory } from '../../history/acp-history-catch-up'
import type { AcpLoadHistoryFrame } from '../../history/acp-history-replay'
import type { AcpStructuredLaunch } from '../../launch/acp-structured-launch-resolution'
import type { AcpStructuredConnection } from '../../process/acp-structured-connection'
import type { AcpStructuredSessionAdapterDeps } from '../acp-structured-session-adapter-deps'
import type { AcpStructuredChild } from '../children/acp-structured-child'

/** Only a load that reopened the chat's own conversation catches up, and only from what that
 *  conversation replayed; a replacement session has no history of the chat's to add. */
export async function catchUpAcpReopenedHistory(
  input: {
    acquire: StructuredAgentSessionAcquireInput
    launch: AcpStructuredLaunch
    child: AcpStructuredChild
    signal: AbortSignal
    deps: Pick<AcpStructuredSessionAdapterDeps, 'logger'>
  },
  opened: {
    replayed: AcpLoadHistoryFrame[] | null
    started: Awaited<ReturnType<AcpStructuredConnection['start']>>
    takeover: unknown
    assertStarting: () => void
  }
): Promise<void> {
  const { spec, resume } = input.launch
  const { replayed, started, assertStarting } = opened
  const identity = spec.historyCatchUp
  const sink = input.acquire.events
  if (
    !replayed ||
    !identity ||
    opened.takeover ||
    started.kind === 'new' ||
    started.sessionId !== resume?.sessionId ||
    !sink
  ) {
    return
  }
  const logger = input.deps.logger
  await withStructuredHistoryInvocation(input.child, input.signal, (signal) =>
    catchUpAcpHistory({
      signal,
      frames: replayed,
      identity,
      sink,
      sessionId: input.acquire.identity.sessionId,
      agent: spec.agent,
      providerSessionId: started.sessionId,
      dialect: spec.dialect,
      assertCurrent: assertStarting,
      ...(logger ? { logger } : {})
    })
  )
  assertStarting()
}
