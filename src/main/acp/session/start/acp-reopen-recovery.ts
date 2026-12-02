// The reopen breaker: a saved session an agent failed to reopen in a way a resend repeats is, on the
// next start within a short window, reopened once more or replaced by a session carrying the chat's
// history, instead of failing every send the same way.

import type { StructuredAgentSessionLogger } from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { BoundedMap } from '../../../../shared/collections/bounded-map'
import { findInErrorChain } from '../../../provider-process/provider-error-chain'
import { providerOutcomeLost } from '../../../provider-process/provider-process-exit-status'
import type { AcpDialect } from '../../acp-dialects/acp-dialect'
import type { AcpStructuredConnection } from '../../process/acp-structured-connection'
import { providerRequestTimeoutOf } from '../../../provider-process/provider-request-timeout'
import {
  AcpAgentExitedError,
  acpProviderOutageAnswer,
  acpSessionBusyAnswer,
  isAcpAuthenticateFailure
} from '../../transport/acp-errors'
import { acpAuthenticationRequired } from '../../turns/acp-prompt-failure'
import { withSavedSessionReopenFailure } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-failure-text'

/** Why a reopen failed in a way the next send would repeat. */
export type AcpReopenFailureCause = 'outage' | 'timeout' | 'exited'

export type AcpReopenFailure = {
  cause: AcpReopenFailureCause
  failedAt: number
  /** Failed reopens and replacements so far; logged only, never decides. */
  count: number
}

/** A chat's saved sessions whose last reopen failed, keyed by `acpReopenFailureKey`. */
export type AcpReopenFailures = {
  read(key: string): AcpReopenFailure | undefined
  record(key: string, cause: AcpReopenFailureCause): void
  /** A replacement was chosen; keep the cause and refresh the window until it commits. `prior`
   *  is the entry the start read, kept even if the window closed while the start reopened. */
  replaced(key: string, prior?: AcpReopenFailure): void
  clear(key: string): void
}

export const REOPEN_RECOVERY_TTL_MS = 15 * 60_000

/** Failed reopens per chat and saved session; an entry older than the window says nothing. */
export function createAcpReopenFailures(
  now: () => number
): AcpReopenFailures & { clearAll(): void } {
  const failures = new BoundedMap<string, AcpReopenFailure>({ maxEntries: 256 })
  const read = (key: string): AcpReopenFailure | undefined => {
    const failure = failures.get(key)
    if (failure && now() - failure.failedAt >= REOPEN_RECOVERY_TTL_MS) {
      failures.delete(key)
      return undefined
    }
    return failure
  }
  return {
    read,
    record: (key, cause) => {
      failures.set(key, { cause, failedAt: now(), count: (read(key)?.count ?? 0) + 1 })
    },
    replaced: (key, prior) => {
      const failure = read(key) ?? prior
      if (failure) {
        failures.set(key, { ...failure, failedAt: now(), count: failure.count + 1 })
      }
    },
    clear: (key) => {
      failures.delete(key)
    },
    clearAll: () => failures.clear()
  }
}

export const ACP_REOPEN_RECOVERY = 'ACP agent could not reopen its saved session'

export type AcpReopenRecoveryAction =
  | 'counted'
  | 'retry-saved'
  | 'replace-in-place'
  | 'skip-reopen'
  | 'replacement-failed'

export function acpReopenFailureKey(chatSessionId: string, resumeKey: string): string {
  return `${chatSessionId}\n${resumeKey}`
}

type CallerInput = {
  connection: Pick<AcpStructuredConnection, 'kept' | 'exitStatus'>
  child: { closeRequested: boolean; journalClosed: unknown }
  signal: AbortSignal
  abandoned: () => boolean
}

/** Host cancellation, Orca's own close, a kept reattach, or a relay that lost the exit outcome:
 *  none says anything about the saved session. */
export function acpCallerEnded(failed: unknown, input: CallerInput): boolean {
  return (
    input.connection.kept != null ||
    input.signal.aborted ||
    input.abandoned() ||
    input.child.closeRequested ||
    input.child.journalClosed !== null ||
    providerOutcomeLost(failed) ||
    input.connection.exitStatus?.outcomeLost === true
  )
}

const ACP_REOPEN_METHODS = new Set(['session/resume', 'session/load'])

/** Why a reopen failed in a way a resend repeats; null when it says nothing about the session. */
export function acpReopenFailureCause(
  failed: unknown,
  input: CallerInput & {
    dialect: AcpDialect
    connection: Pick<AcpStructuredConnection, 'kept' | 'exitStatus' | 'exited' | 'lostBeforeExit'>
  }
): AcpReopenFailureCause | null {
  if (acpCallerEnded(failed, input)) {
    return null
  }
  if (acpAuthenticationRequired(input.dialect, failed) || isAcpAuthenticateFailure(failed)) {
    return null
  }
  if (acpSessionBusyAnswer(failed)) {
    return null
  }
  if (acpProviderOutageAnswer(failed)) {
    return 'outage'
  }
  const timedOut = providerRequestTimeoutOf(failed)
  if (timedOut && ACP_REOPEN_METHODS.has(timedOut.method)) {
    return 'timeout'
  }
  const exited = findInErrorChain(failed, (e) =>
    e instanceof AcpAgentExitedError ? true : undefined
  )
  return exited && input.connection.exited && input.connection.lostBeforeExit === undefined
    ? 'exited'
    : null
}

/** Failures the user or Orca caused; a replacement's failure keeps its own handling then. */
export function acpReplacementFailureIsCaller(
  error: unknown,
  input: CallerInput & { dialect: AcpDialect }
): boolean {
  return (
    input.connection.kept != null ||
    input.signal.aborted ||
    input.abandoned() ||
    input.child.closeRequested ||
    input.child.journalClosed !== null ||
    acpAuthenticationRequired(input.dialect, error) ||
    isAcpAuthenticateFailure(error)
  )
}

const replacementFailures = new WeakSet<Error>()

/** Tags the failure of a replacement the breaker chose, so the start's verdict ends its flight. */
export function markAcpReplacementFailure<T>(error: T): T {
  if (error instanceof Error) {
    replacementFailures.add(error)
  }
  return error
}

export function acpReplacementFailed(error: unknown): boolean {
  return findInErrorChain(error, (e) => (replacementFailures.has(e) ? true : undefined)) === true
}

/** A breaker replacement that failed ends its flight unless the user or Orca ended it. A lost relay
 *  outcome says nothing about the session: it is tagged so the flight ends, but never counted. */
export function tagAcpReplacementFailure<T>(
  error: T,
  recovery: AcpReopenRecovery | null,
  input: CallerInput & { dialect: AcpDialect }
): T {
  if (!recovery || acpReplacementFailureIsCaller(error, input)) {
    return error
  }
  markAcpReplacementFailure(error)
  if (providerOutcomeLost(error) || input.connection.exitStatus?.outcomeLost === true) {
    return error
  }
  withSavedSessionReopenFailure(error)
  recovery.log('replacement-failed')
  return error
}

/** One start's view of the breaker for its saved session. */
export type AcpReopenRecovery = {
  /** The last failed reopen, read once when the start began. */
  readonly prior: AcpReopenFailure | undefined
  readonly timeoutMs: number
  record(cause: AcpReopenFailureCause): void
  /** A replacement was chosen; logs `action` with the refreshed entry. */
  replaced(action: 'replace-in-place' | 'skip-reopen'): void
  cleared(): void
  log(action: AcpReopenRecoveryAction): void
}

/** Null unless the spec opts in, the conversation lives in the agent, and this is a fresh process. */
export function acpReopenRecovery(input: {
  spec: {
    reopenRecovery?: { resumeTimeoutMs: number }
    conversationBackend?: unknown
  }
  connection: Pick<AcpStructuredConnection, 'kept'>
  failures: AcpReopenFailures | undefined
  sessionId: string
  resumeKey: string
  logger: StructuredAgentSessionLogger | undefined
}): AcpReopenRecovery | null {
  const { spec, failures } = input
  if (!spec.reopenRecovery || !spec.conversationBackend || input.connection.kept || !failures) {
    return null
  }
  const timeoutMs = spec.reopenRecovery.resumeTimeoutMs
  const key = acpReopenFailureKey(input.sessionId, input.resumeKey)
  const prior = failures.read(key)
  // The entry the start read speaks for it even if its window closed before this start ended.
  const log = (action: AcpReopenRecoveryAction): void => {
    const failure = failures.read(key) ?? prior
    input.logger?.warn(ACP_REOPEN_RECOVERY, {
      scope: 'acp-reopen-recovery',
      sessionId: input.sessionId,
      cause: failure?.cause,
      count: failure?.count ?? 0,
      action,
      ...(failure?.cause === 'timeout' ? { timeoutMs } : {})
    })
  }
  return {
    prior,
    timeoutMs,
    record: (cause) => {
      failures.record(key, cause)
      log('counted')
    },
    replaced: (action) => {
      failures.replaced(key, prior)
      log(action)
    },
    cleared: () => failures.clear(key),
    log
  }
}
