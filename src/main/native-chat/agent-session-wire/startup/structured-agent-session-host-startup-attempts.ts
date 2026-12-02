import { recordAgentSessionStartup } from '../../../observability/agent-session-instrumentation'
import type { StructuredAgentSessionHostDeps } from '../host/structured-agent-session-host-types'
import type { StructuredAgentSessionAcquireAborts } from './structured-agent-session-acquire-aborts'
import { StructuredAgentSessionStartupAttempts } from './structured-agent-session-startup-attempt'
import {
  StructuredAgentSessionStartupContractError,
  StructuredAgentSessionStartupExpiredError
} from './structured-agent-session-startup-attempt-contract'
import type { StructuredAgentSessionExpiredStartup } from './structured-agent-session-startup-tracking'

/** The host's startup tracker: an expired or contract-breaching start aborts its acquisition, and
 *  a start that settles ready marks its chat as having come up in this process. */
export function createHostStartupAttempts(input: {
  deps: Pick<StructuredAgentSessionHostDeps, 'startupLimits' | 'logger' | 'adapter'>
  acquireAborts: Pick<StructuredAgentSessionAcquireAborts, 'abort'>
  cameUp: Set<string>
  onStartupExpired?: (expired: StructuredAgentSessionExpiredStartup) => void
}): StructuredAgentSessionStartupAttempts {
  const { deps, acquireAborts, cameUp, onStartupExpired } = input
  return new StructuredAgentSessionStartupAttempts({
    ...(deps.startupLimits ? { limits: deps.startupLimits } : {}),
    settled: recordAgentSessionStartup,
    becameReady: (sessionId) => cameUp.add(sessionId),
    ending: (sessionId, child) =>
      child.generation !== null &&
      deps.adapter.startupEnding?.(sessionId, child.generation) !== undefined,
    expire: (expired) => {
      acquireAborts.abort(expired.sessionId, new StructuredAgentSessionStartupExpiredError())
      if (expired.child !== null) {
        onStartupExpired?.(expired)
      }
    },
    // The exited child still ends through its own exit; only the start's waits are cancelled.
    breach: ({ sessionId, attemptId, agent }) => {
      deps.logger.warn('an agent adapter gave no startup outcome after its process exited', {
        scope: 'startup-contract',
        sessionId,
        attemptId,
        agent
      })
      acquireAborts.abort(sessionId, new StructuredAgentSessionStartupContractError(agent))
    }
  })
}
