import {
  agentSessionAcquireFailure,
  agentSessionStartFailure,
  AgentSessionStartFailure,
  type AgentSessionStartAnswer
} from '../../../native-chat/agent-session-wire/startup/structured-agent-session-start-failure'
import {
  temporaryAcpProviderAnswer,
  AcpAgentExitedError,
  AcpFrameTooLargeError,
  AcpRpcError
} from '../../transport/acp-errors'
import {
  agentSessionFailureFact,
  providerDiagnostic,
  type SubmissionRejectionFact
} from '../../../../shared/agent-session/failures/agent-session-failure'
import { withProviderSpawnAbsence } from '../../../provider-process/provider-executable-missing'
import { providerStartupFailureFact } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-failure-text'
import type { AcpStructuredChild } from '../children/acp-structured-child'

/** An agent's answer, sign-in included, is final unless it declared a temporary one; a frame
 *  Orca could not read is final too. Only the process's own drained exit is unanswered: a closed
 *  connection alone may be Orca refusing what the agent wrote. */
export const acpStartupAnswer: AgentSessionStartAnswer = (cause) => {
  if (cause instanceof AcpRpcError) {
    return temporaryAcpProviderAnswer(cause) ? 'temporary' : 'final'
  }
  if (cause instanceof AcpFrameTooLargeError) {
    return 'final'
  }
  return cause instanceof AcpAgentExitedError ? 'exited' : undefined
}

export function acpStartFailure(error: unknown, exited = false): AgentSessionStartFailure {
  return agentSessionStartFailure(error, acpStartupAnswer, exited)
}

/** Orca closed the connection before the agent exited, refusing what it wrote: final. */
export function acpRefusedStart(lost: Error): AgentSessionStartFailure {
  return new AgentSessionStartFailure(lost, 'never')
}

export function acpAcquireFailure(error: unknown): unknown {
  return agentSessionAcquireFailure(error, acpStartupAnswer)
}

/** An agent that never ran names its missing CLI or folder; any other end while starting is its exit. */
export function acpStartupEndFailure(session: AcpStructuredChild): SubmissionRejectionFact {
  const stderr = session.connection.stderrTail()
  if (session.closeRequested) {
    return agentSessionFailureFact('hostStopped', { detail: providerDiagnostic(stderr, 'person') })
  }
  const absence = session.connection.spawnAbsence
  if (session.connection.exitStatus?.outcomeLost) {
    return agentSessionFailureFact('hostFault')
  }
  return absence
    ? providerStartupFailureFact(withProviderSpawnAbsence(new Error(stderr), absence))
    : agentSessionFailureFact('providerExited', { detail: providerDiagnostic(stderr, 'person') })
}
