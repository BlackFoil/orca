// Evidence a failed start rejected its send, read from the winning commit itself: only the write
// that both wrote the start's row and refused that exact send carries it.

import { agentJournalItemKey } from '../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { structuredAgentSessionStartFailureRowIdentity } from '../../../../shared/agent-session/failures/structured-agent-session-start-failure-row-key'
import type { JournalWriterCommit } from '../../agent-session-journal/journal-writer-changes'

/** How a failed start's child teardown ended; `stopped` is false when its stop could not finish. */
export type StructuredAgentSessionStartTeardown = { stopped: boolean }

export type StructuredAgentSessionStartFailureProvenance = {
  /** The refused-send outcome's own id: the same string the request failure publishes. */
  readonly requestId: string
  readonly startKey: string
  readonly fence: number
  readonly reopenFailed: true
  /** Settles once the failed start's child is torn down; absent when it already was. */
  readonly teardown?: Promise<StructuredAgentSessionStartTeardown>
}

const byCommit = new WeakMap<JournalWriterCommit, StructuredAgentSessionStartFailureProvenance>()

export function startFailureProvenanceOf(
  commit: JournalWriterCommit | undefined
): StructuredAgentSessionStartFailureProvenance | undefined {
  return commit && byCommit.get(commit)
}

/** Binds only a commit that wrote this start's row and refused exactly this send. */
export function noteStartFailureProvenance(
  commit: JournalWriterCommit,
  input: {
    startKey: string
    clientMessageId: string
    fence: number
    teardown?: Promise<StructuredAgentSessionStartTeardown>
  }
): void {
  const rowId = agentJournalItemKey(structuredAgentSessionStartFailureRowIdentity(input.startKey))
  const wroteRow = commit.items.some((item) => item.itemId === rowId && !item.deleted)
  const refused = (commit.requestEvents ?? [])
    .flatMap((event) => event.outcomes)
    .filter(
      (outcome) =>
        outcome.kind === 'refused-send' &&
        outcome.outcome === 'failure' &&
        outcome.clientMessageId === input.clientMessageId
    )
  if (!wroteRow || refused.length !== 1) {
    return
  }
  byCommit.set(commit, {
    requestId: refused[0].id,
    startKey: input.startKey,
    fence: input.fence,
    reopenFailed: true,
    ...(input.teardown ? { teardown: input.teardown } : {})
  })
}
