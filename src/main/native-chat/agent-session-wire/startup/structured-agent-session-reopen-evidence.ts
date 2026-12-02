// Whether a failed start proves the chat's saved session failed to reopen in a way a resend
// repeats; anything the user, Orca or the installation decided says nothing about the session.

import { BoundedMap } from '../../../../shared/collections/bounded-map'
import type { SubmissionRejectionFact } from '../../../../shared/agent-session/failures/agent-session-failure'
import type { AgentSessionWireRefusal } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { agentSessionRefusalNamesTooOldCli } from '../../../../shared/agent-session/failures/agent-session-write-failure'
import { agentCliInstallationProblemOf } from '../../agent-launch/agent-cli-installation-error'
import type { AgentSessionStartFailure } from './structured-agent-session-start-failure'
import { savedSessionReopenFailed } from './structured-agent-session-failure-text'

const REOPEN_FAILURE_KINDS: ReadonlySet<string> = new Set([
  'restartFailed',
  'startFailed',
  'providerStartFailed'
])

export function structuredAgentSessionReopenEvidence(input: {
  reopenFailed?: boolean
  aborted?: boolean
  expired?: boolean
  argumentProblem?: unknown
  refusal?: AgentSessionWireRefusal
  failure?: SubmissionRejectionFact
  cause?: unknown
}): boolean {
  const { failure } = input
  if (
    !input.reopenFailed ||
    input.aborted ||
    input.expired ||
    input.argumentProblem ||
    failure?.argumentProblem ||
    agentSessionRefusalNamesTooOldCli(input.refusal) ||
    agentSessionRefusalNamesTooOldCli(failure?.refusal) ||
    agentCliInstallationProblemOf(input.cause)
  ) {
    return false
  }
  return failure === undefined || REOPEN_FAILURE_KINDS.has(failure.kind)
}

/** The same reading for an adapter's verdict: the identity mark and the direct-attach writer. */
export function structuredAgentSessionVerdictReopenEvidence(
  verdict: AgentSessionStartFailure
): boolean {
  return structuredAgentSessionReopenEvidence({
    reopenFailed: savedSessionReopenFailed(verdict),
    failure: verdict.fact,
    cause: verdict.cause
  })
}

type StartIdentity = { generation: string | null; fence: number }

/** Failed starts whose adapter proved a failed reopen of the saved session, by child identity: a
 *  send that waited on one reads it after the start's own writer has gone. */
export class StructuredAgentSessionReopenFailedStarts {
  private readonly starts = new BoundedMap<string, true>({ maxEntries: 256 })

  mark(sessionId: string, child: StartIdentity): void {
    const key = reopenFailedStartKey(sessionId, child)
    if (key !== null) {
      this.starts.set(key, true)
    }
  }

  has(sessionId: string, child: StartIdentity): boolean {
    const key = reopenFailedStartKey(sessionId, child)
    return key !== null && this.starts.has(key)
  }
}

function reopenFailedStartKey(sessionId: string, child: StartIdentity): string | null {
  return child.generation === null ? null : `${sessionId}\n${child.generation}\n${child.fence}`
}
