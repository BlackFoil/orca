import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_LAUNCH_SPEC } from '../../../antigravity/antigravity-acp-launch-spec'
import { withLostProviderOutcome } from '../../../provider-process/provider-process-exit-status'
import { withProviderRequestTimeout } from '../../../provider-process/provider-request-timeout'
import { AgentSessionStartFailure } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-start-failure'
import {
  savedSessionReopenFailed,
  withSavedSessionReopenFailure,
  withoutSavedSessionReopenFailure
} from '../../../native-chat/agent-session-wire/startup/structured-agent-session-failure-text'
import {
  AcpAgentError,
  AcpAgentExitedError,
  AcpRequestTimeoutError
} from '../../transport/acp-errors'
import { AcpStructuredChildren } from '../children/acp-structured-child-lifecycle'
import {
  REOPEN_RECOVERY_TTL_MS,
  acpCallerEnded,
  acpReopenFailureKey,
  acpReopenRecovery,
  acpReopenFailureCause,
  acpReplacementFailed,
  acpReplacementFailureIsCaller,
  createAcpReopenFailures,
  markAcpReplacementFailure
} from './acp-reopen-recovery'
import { acpVerifyReplacementSession } from './acp-session-reopen-failure'
import { openAcpStart } from './acp-structured-start-open'

const dialect = ANTIGRAVITY_LAUNCH_SPEC.dialect
const outage = () => new AcpAgentError(-32603, 'Internal error', { errorName: 'ServerUnavailable' })

function callerInput(
  fields: {
    kept?: unknown
    exited?: boolean
    lostBeforeExit?: Error
    outcomeLost?: true
    aborted?: boolean
    abandoned?: boolean
    closeRequested?: boolean
    journalClosed?: unknown
  } = {}
) {
  const controller = new AbortController()
  if (fields.aborted) {
    controller.abort()
  }
  return {
    dialect,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the classifier reads only these connection fields.
    connection: {
      ...('kept' in fields ? { kept: fields.kept } : {}),
      exited: fields.exited ?? false,
      lostBeforeExit: fields.lostBeforeExit,
      exitStatus: fields.exited
        ? {
            code: 1,
            signal: null,
            processless: false,
            ...(fields.outcomeLost ? { outcomeLost: true } : {})
          }
        : null
    } as Parameters<typeof acpReopenFailureCause>[1]['connection'],
    child: {
      closeRequested: fields.closeRequested ?? false,
      journalClosed: fields.journalClosed ?? null
    },
    signal: controller.signal,
    abandoned: () => fields.abandoned ?? false
  }
}

describe('a caller-ended reopen (H1)', () => {
  it('reads a fresh connection whose kept session is null or absent as not caller-ended', () => {
    expect(acpCallerEnded(outage(), callerInput({ kept: null }))).toBe(false)
    expect(acpCallerEnded(outage(), callerInput({ kept: undefined }))).toBe(false)
    expect(acpCallerEnded(outage(), callerInput())).toBe(false)
    expect(acpReplacementFailureIsCaller(outage(), callerInput({ kept: null }))).toBe(false)
    expect(acpReplacementFailureIsCaller(outage(), callerInput({ kept: undefined }))).toBe(false)
  })

  it('reads a kept reattach as caller-ended', () => {
    const kept = { agentExited: false }
    expect(acpCallerEnded(outage(), callerInput({ kept }))).toBe(true)
    expect(acpReplacementFailureIsCaller(outage(), callerInput({ kept }))).toBe(true)
    expect(acpReopenFailureCause(outage(), callerInput({ kept }))).toBeNull()
  })

  it.each([
    ['an abort', { aborted: true }],
    ['an abandoned start', { abandoned: true }],
    ["Orca's close", { closeRequested: true }],
    ['a closed journal', { journalClosed: new Error('closed') }],
    ['a relay that lost the exit outcome', { exited: true, outcomeLost: true as const }]
  ])('reads %s as caller-ended', (_name, fields) => {
    expect(acpCallerEnded(new Error('x'), callerInput(fields))).toBe(true)
  })

  it('reads an outcome stamped on the error itself as caller-ended', () => {
    const error = withLostProviderOutcome(new AcpAgentExitedError('gone'), { outcomeLost: true })
    expect(acpCallerEnded(error, callerInput({ exited: true }))).toBe(true)
  })
})

describe('the reopen failure classifier', () => {
  it('counts an outage answer', () => {
    expect(acpReopenFailureCause(outage(), callerInput())).toBe('outage')
  })

  it('never counts a busy answer, a sign-in answer or an unrelated refusal', () => {
    expect(
      acpReopenFailureCause(new AcpAgentError(-32603, 'session_busy'), callerInput())
    ).toBeNull()
    expect(
      acpReopenFailureCause(new AcpAgentError(-32000, 'Authentication required'), callerInput())
    ).toBeNull()
    expect(acpReopenFailureCause(new AcpAgentError(-32002, 'not found'), callerInput())).toBeNull()
  })

  it('counts a missed reopen deadline, even through a wrapper, and no other deadline', () => {
    expect(
      acpReopenFailureCause(new AcpRequestTimeoutError('session/resume', 50), callerInput())
    ).toBe('timeout')
    const wrapped = new Error('open failed', {
      cause: new AcpRequestTimeoutError('session/load', 50)
    })
    expect(acpReopenFailureCause(wrapped, callerInput())).toBe('timeout')
    expect(
      acpReopenFailureCause(new AcpRequestTimeoutError('initialize', 50), callerInput())
    ).toBeNull()
    const other = withProviderRequestTimeout(new Error('slow'), {
      method: 'session/new',
      timeoutMs: 50
    })
    expect(acpReopenFailureCause(other, callerInput())).toBeNull()
  })

  it("counts the agent's own exit only once its process exited with nothing lost before", () => {
    const exited = new AcpAgentExitedError('agy exited')
    expect(acpReopenFailureCause(exited, callerInput({ exited: true }))).toBe('exited')
    expect(acpReopenFailureCause(exited, callerInput())).toBeNull()
    expect(
      acpReopenFailureCause(
        exited,
        callerInput({ exited: true, lostBeforeExit: new Error('Orca refused a frame') })
      )
    ).toBeNull()
  })
})

describe('the reopen failure store', () => {
  it('counts failures, keeps the cause on a replacement and forgets after its window', () => {
    let now = 1_000
    const failures = createAcpReopenFailures(() => now)
    failures.record('k', 'outage')
    failures.record('k', 'timeout')
    expect(failures.read('k')).toEqual({ cause: 'timeout', failedAt: 1_000, count: 2 })
    now += 10
    failures.replaced('k')
    expect(failures.read('k')).toEqual({ cause: 'timeout', failedAt: 1_010, count: 3 })
    now += REOPEN_RECOVERY_TTL_MS
    expect(failures.read('k')).toBeUndefined()
    failures.replaced('k')
    expect(failures.read('k')).toBeUndefined()
    failures.record('k', 'exited')
    failures.clear('k')
    expect(failures.read('k')).toBeUndefined()
  })

  it('keeps an entry for exactly its 15-minute window', () => {
    let now = 0
    const failures = createAcpReopenFailures(() => now)
    failures.record('k', 'exited')
    now = REOPEN_RECOVERY_TTL_MS - 1
    expect(failures.read('k')).toMatchObject({ cause: 'exited', count: 1 })
    now = REOPEN_RECOVERY_TTL_MS
    expect(failures.read('k')).toBeUndefined()
  })

  it('logs a replacement with the entry its start read, even once the window closed (C1-F)', () => {
    let now = 0
    const failures = createAcpReopenFailures(() => now)
    const logs: Record<string, unknown>[] = []
    const breaker = (failures: ReturnType<typeof createAcpReopenFailures>) =>
      acpReopenRecovery({
        spec: ANTIGRAVITY_LAUNCH_SPEC,
        connection: { kept: null },
        failures,
        sessionId: 'chat-1',
        resumeKey: 'saved',
        logger: { warn: (_message, fields) => logs.push(fields), error: () => {} }
      })
    failures.record(acpReopenFailureKey('chat-1', 'saved'), 'exited')
    now = REOPEN_RECOVERY_TTL_MS - 1
    const recovery = breaker(failures)
    expect(recovery?.prior).toMatchObject({ cause: 'exited', count: 1 })
    // The reopen ran across the window's end.
    now = REOPEN_RECOVERY_TTL_MS + 1
    recovery?.replaced('skip-reopen')
    expect(logs).toEqual([
      {
        scope: 'acp-reopen-recovery',
        sessionId: 'chat-1',
        cause: 'exited',
        count: 2,
        action: 'skip-reopen'
      }
    ])
    expect(failures.read(acpReopenFailureKey('chat-1', 'saved'))).toMatchObject({
      cause: 'exited',
      count: 2,
      failedAt: REOPEN_RECOVERY_TTL_MS + 1
    })
  })
})

describe("the adapter's reopen failures", () => {
  it('are forgotten when every child closes with the host', async () => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: with no child open, closeAll reads no deps.
    const children = new AcpStructuredChildren({ now: () => 1_000 } as never)
    children.reopenFailures.record('chat-1\nsaved', 'exited')
    expect(children.reopenFailures.read('chat-1\nsaved')).toMatchObject({ cause: 'exited' })
    await children.closeAll([])
    expect(children.reopenFailures.read('chat-1\nsaved')).toBeUndefined()
  })
})

describe('the saved-session reopen mark (G3)', () => {
  it('is found through a verdict and an aggregate, and removed from every link', () => {
    const raw = withSavedSessionReopenFailure(new Error('resume failed'))
    const verdict = new AgentSessionStartFailure(raw, 'never')
    const aggregate = new AggregateError([new Error('cleanup'), raw], 'reopen and cleanup failed')
    expect(savedSessionReopenFailed(verdict)).toBe(true)
    expect(savedSessionReopenFailed(aggregate)).toBe(true)
    withoutSavedSessionReopenFailure(verdict)
    expect(savedSessionReopenFailed(raw)).toBe(false)
    withSavedSessionReopenFailure(raw)
    withoutSavedSessionReopenFailure(aggregate)
    expect(savedSessionReopenFailed(raw)).toBe(false)
  })

  it('is distinct from the replacement tag (H3)', () => {
    const tagged = markAcpReplacementFailure(new Error('session/new failed'))
    expect(acpReplacementFailed(tagged)).toBe(true)
    expect(savedSessionReopenFailed(tagged)).toBe(false)
    const marked = withSavedSessionReopenFailure(new Error('resume failed'))
    expect(savedSessionReopenFailed(marked)).toBe(true)
    expect(acpReplacementFailed(marked)).toBe(false)
  })
})

/** One indexed child whose open fails with `error`. */
function failingStart(
  error: unknown,
  connection: { exited?: boolean; outcomeLost?: boolean } = {},
  child: { closeRequested?: boolean; journalClosed?: unknown } = {}
) {
  const fake = {
    fence: 1,
    acquisitionGeneration: 'g1',
    ended: false,
    closeRequested: child.closeRequested ?? false,
    journalClosed: child.journalClosed ?? null,
    spec: ANTIGRAVITY_LAUNCH_SPEC,
    connection: {
      exited: connection.exited ?? false,
      exitStatus: connection.exited
        ? {
            code: 1,
            signal: null,
            processless: false,
            ...(connection.outcomeLost === undefined ? {} : { outcomeLost: connection.outcomeLost })
          }
        : null,
      stderrTail: () => ''
    },
    open: () => Promise.reject(error)
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: openAcpStart reads only the indexed child and its endings on this path.
  const children = { sessions: new Map([['chat-1', fake]]) } as unknown as AcpStructuredChildren
  return openAcpStart(children, {
    sessionId: 'chat-1',
    fence: 1,
    acquisitionGeneration: 'g1',
    signal: new AbortController().signal,
    permissionMode: () => null
  }).then(
    () => {
      throw new Error('the open succeeded')
    },
    (verdict: unknown) => verdict
  )
}

function verdictOf(value: unknown): AgentSessionStartFailure {
  expect(value).toBeInstanceOf(AgentSessionStartFailure)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: asserted just above.
  return value as AgentSessionStartFailure
}

describe('the start seam for a breaker replacement', () => {
  it("throws the same 'never' verdict for a reused session ID, tag and mark intact (T3(l))", async () => {
    let reuse: unknown
    try {
      acpVerifyReplacementSession({ replacedBackend: false }, 'old', 'old', {
        replaces: { reason: 'x' }
      })
    } catch (error) {
      reuse = error
    }
    markAcpReplacementFailure(reuse)
    withSavedSessionReopenFailure(reuse)
    const verdict = verdictOf(await failingStart(reuse))
    expect(verdict).toBe(reuse)
    expect(verdict.retry).toBe('never')
    expect(savedSessionReopenFailed(verdict)).toBe(true)
  })

  it("rebuilds a 'safe' verdict as 'never', keeping its fact and its mark", async () => {
    const exited = new AcpAgentExitedError('agy exited', 'stderr words')
    markAcpReplacementFailure(exited)
    withSavedSessionReopenFailure(exited)
    const verdict = verdictOf(await failingStart(exited, { exited: true }))
    expect(verdict.retry).toBe('never')
    expect(verdict.fact.kind).toBe('providerStartFailed')
    expect(savedSessionReopenFailed(verdict)).toBe(true)
    expect(acpReplacementFailed(verdict)).toBe(true)
  })

  it("ends a tagged failure whose relay lost the outcome as hostFault, 'never', with no marks", async () => {
    // Either source alone: the error's own stamp with a recorded, not-lost exit, or the
    // connection's lost exit with an unstamped error.
    for (const stamped of [true, false]) {
      const exited = new AcpAgentExitedError('agy exited')
      if (stamped) {
        withLostProviderOutcome(exited, { outcomeLost: true })
      }
      markAcpReplacementFailure(exited)
      const verdict = verdictOf(await failingStart(exited, { exited: true, outcomeLost: !stamped }))
      expect(verdict.retry).toBe('never')
      expect(verdict.fact.kind).toBe('hostFault')
      expect(savedSessionReopenFailed(verdict)).toBe(false)
    }
  })

  /** A breaker replacement's reused-session verdict, tagged and marked as the start throws it. */
  const reuseVerdict = (): unknown => {
    let reuse: unknown
    try {
      acpVerifyReplacementSession({ replacedBackend: false }, 'old', 'old', {
        replaces: { reason: 'x' }
      })
    } catch (error) {
      reuse = error
    }
    expect(reuse).toBeInstanceOf(AgentSessionStartFailure)
    return reuse
  }

  it('keeps a precomputed reuse verdict whose exit kept its outcome (H3 control)', async () => {
    const reuse = reuseVerdict()
    markAcpReplacementFailure(reuse)
    withSavedSessionReopenFailure(reuse)
    const verdict = verdictOf(await failingStart(reuse, { exited: true, outcomeLost: false }))
    expect(verdict).toBe(reuse)
    expect(savedSessionReopenFailed(verdict)).toBe(true)
  })

  it('ends a precomputed reuse verdict whose relay lost the outcome as hostFault, no marks (H3)', async () => {
    // The error's own stamp alone, then the connection's lost exit alone.
    for (const stamped of [true, false]) {
      const reuse = reuseVerdict()
      if (stamped && reuse instanceof Error) {
        withLostProviderOutcome(reuse, { outcomeLost: true })
      }
      markAcpReplacementFailure(reuse)
      withSavedSessionReopenFailure(reuse)
      const verdict = verdictOf(await failingStart(reuse, { exited: true, outcomeLost: !stamped }))
      expect(verdict).not.toBe(reuse)
      expect(verdict.retry).toBe('never')
      expect(verdict.fact.kind).toBe('hostFault')
      expect(savedSessionReopenFailed(verdict)).toBe(false)
      expect(savedSessionReopenFailed(reuse)).toBe(false)
    }
  })

  it("keeps a closed journal's end as its verdict and strips any mark (T6(c))", async () => {
    const exited = withSavedSessionReopenFailure(new AcpAgentExitedError('agy exited'))
    markAcpReplacementFailure(exited)
    const verdict = verdictOf(await failingStart(exited, { exited: true }, { journalClosed: {} }))
    expect(verdict.retry).toBe('safe')
    expect(savedSessionReopenFailed(verdict)).toBe(false)
  })

  it("keeps Orca's own end as its verdict and strips any mark", async () => {
    const exited = withSavedSessionReopenFailure(new AcpAgentExitedError('agy exited'))
    markAcpReplacementFailure(exited)
    const verdict = verdictOf(
      await failingStart(exited, { exited: true }, { closeRequested: true })
    )
    expect(verdict.retry).toBe('safe')
    expect(savedSessionReopenFailed(verdict)).toBe(false)
  })

  it("leaves an untagged failure's verdict as the shared path words it", async () => {
    const exited = new AcpAgentExitedError('agy exited')
    const verdict = verdictOf(await failingStart(exited, { exited: true }))
    expect(verdict.retry).toBe('safe')
    expect(acpReplacementFailed(verdict)).toBe(false)
  })
})
