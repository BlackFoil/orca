import { describe, expect, it } from 'vitest'
import {
  agentSessionFailureFact,
  type SubmissionRejectionFact
} from '../../../../shared/agent-session/failures/agent-session-failure'
import { AgentCliInstallationError } from '../../agent-launch/agent-cli-installation-error'
import { withSavedSessionReopenFailure } from './structured-agent-session-failure-text'
import {
  structuredAgentSessionReopenEvidence,
  structuredAgentSessionVerdictReopenEvidence
} from './structured-agent-session-reopen-evidence'
import { AgentSessionStartFailure } from './structured-agent-session-start-failure'

const installation = {
  agent: 'hermes',
  installedVersion: '0.20.5',
  minimumVersion: '0.23.0'
} as const
const argumentProblem = { agent: 'Codex', option: '--model', problem: 'missingValue' } as const
const tooOldAgent = {
  code: 'structured_agent_session_unsupported',
  details: { reason: 'hostUnsupported', agentInstallation: installation }
} as const
const tooOldCodex = {
  code: 'agent_session_operation_invalid',
  details: { codexInstallation: { installedVersion: '0.1.0', minimumVersion: '0.2.0' } }
} as const

/** A verdict whose cause carries the saved-session reopen mark. */
const marked = (
  fact: SubmissionRejectionFact = agentSessionFailureFact('startFailed'),
  cause?: Error
) =>
  new AgentSessionStartFailure(
    withSavedSessionReopenFailure(cause ?? new Error('reopen')),
    'never',
    fact
  )

describe("a verdict's reopen evidence", () => {
  it('holds for a marked restart, start or provider-start failure', () => {
    for (const kind of ['restartFailed', 'startFailed', 'providerStartFailed'] as const) {
      expect(
        structuredAgentSessionVerdictReopenEvidence(marked(agentSessionFailureFact(kind)))
      ).toBe(true)
    }
  })

  it('never holds without the mark', () => {
    const verdict = new AgentSessionStartFailure(
      new Error('reopen'),
      'never',
      agentSessionFailureFact('startFailed')
    )
    expect(structuredAgentSessionVerdictReopenEvidence(verdict)).toBe(false)
  })

  it('never holds for what the user, Orca or the installation decided', () => {
    const negatives = {
      notSignedIn: marked(agentSessionFailureFact('notSignedIn')),
      argumentProblem: marked(agentSessionFailureFact('startFailed', { argumentProblem })),
      agentInstallation: marked(agentSessionFailureFact('startFailed', { refusal: tooOldAgent })),
      codexInstallation: marked(agentSessionFailureFact('startFailed', { refusal: tooOldCodex })),
      installationCause: marked(
        agentSessionFailureFact('startFailed'),
        new AgentCliInstallationError(installation)
      ),
      disallowedKind: marked(agentSessionFailureFact('hostFault'))
    }
    for (const [name, verdict] of Object.entries(negatives)) {
      expect({ name, evidence: structuredAgentSessionVerdictReopenEvidence(verdict) }).toEqual({
        name,
        evidence: false
      })
    }
  })
})

type StartOutcome = Parameters<typeof structuredAgentSessionReopenEvidence>[0]

describe('reopen evidence read from a start outcome', () => {
  const failure = agentSessionFailureFact('startFailed')

  it('holds for a marked failure, or a marked outcome with no fact', () => {
    expect(structuredAgentSessionReopenEvidence({ reopenFailed: true, failure })).toBe(true)
    expect(structuredAgentSessionReopenEvidence({ reopenFailed: true })).toBe(true)
  })

  it('never holds for an aborted, expired or refused start', () => {
    const negatives = {
      unmarked: { reopenFailed: false, failure },
      aborted: { reopenFailed: true, failure, aborted: true },
      expired: { reopenFailed: true, failure, expired: true },
      argumentProblem: { reopenFailed: true, failure, argumentProblem },
      agentInstallation: { reopenFailed: true, refusal: tooOldAgent },
      codexInstallation: { reopenFailed: true, refusal: tooOldCodex },
      installationCause: { reopenFailed: true, cause: new AgentCliInstallationError(installation) },
      notSignedIn: { reopenFailed: true, failure: agentSessionFailureFact('notSignedIn') },
      disallowedKind: { reopenFailed: true, failure: agentSessionFailureFact('providerRejected') }
    }
    for (const [name, input] of Object.entries(negatives)) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the refusal literals are durable refusal references; the evidence reads only their code and details.
      const outcome = input as StartOutcome
      const evidence = structuredAgentSessionReopenEvidence(outcome)
      expect({ name, evidence }).toEqual({ name, evidence: false })
    }
  })
})
