import type { AcpDialect } from '../../acp-dialects/acp-dialect'
import type { InitializeResponse } from '../../generated/acp-protocol.generated'
import type { AcpStructuredLaunch } from '../../launch/acp-structured-launch-resolution'
import type { AcpStructuredConnection } from '../../process/acp-structured-connection'
import { retryAcpRequest } from '../../protocol/acp-request-retry'
import { AcpAgentError, isAcpAuthenticateFailure } from '../../transport/acp-errors'
import { withSavedSessionReopenFailure } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-failure-text'
import {
  acpCallerEnded,
  acpReopenFailureCause,
  type AcpReopenRecovery
} from './acp-reopen-recovery'
import {
  AcpConversationBackendChanged,
  acpListedSessionFolder,
  acpReopenTakeover,
  acpReplacement,
  acpRestoreFailedReason,
  acpSessionOtherFolder
} from './acp-session-reopen-failure'
import { withAcpStartupDiagnostic } from './acp-startup-diagnostic'

// Reopens a start's saved session, following it to another folder, and under the reopen breaker
// replaces it once its failures prove it cannot reopen.

type AcpReopenInput<Opened> = {
  resume: NonNullable<AcpStructuredLaunch['resume']>
  dialect: AcpDialect
  cwd: string
  initialized: InitializeResponse
  connection: AcpStructuredConnection
  child: { closeRequested: boolean; journalClosed: unknown }
  assertStarting: () => void
  abandoned: () => boolean
  signal: AbortSignal
  now: () => number
  warn: Parameters<typeof acpReopenTakeover>[2]['warn']
  reopenIn: (cwd: string) => Promise<Opened>
  catchUpOnRestoreFailure?: boolean
  /** The reopen breaker for this start; null keeps every reopen on the shared path. */
  recovery?: AcpReopenRecovery | null
}

type AcpReopenOutcome<Opened> =
  | { reopened: Opened }
  | {
      takeover: Awaited<ReturnType<typeof acpReopenTakeover>>
      /** The breaker chose this replacement; its failure ends the start's flight. */
      recovered?: true
    }

export async function reopenAcpSession<Opened>(
  input: AcpReopenInput<Opened>
): Promise<AcpReopenOutcome<Opened>> {
  const { resume, dialect, cwd, connection, assertStarting, signal, reopenIn, recovery } = input
  const replace = (
    breaker: AcpReopenRecovery,
    action: 'replace-in-place' | 'skip-reopen'
  ): AcpReopenOutcome<Opened> => {
    breaker.replaced(action)
    return {
      takeover: acpReplacement(resume.key, acpRestoreFailedReason(true), input.now()),
      recovered: true
    }
  }
  const prior = recovery?.prior
  if (recovery && prior && prior.cause !== 'outage') {
    return replace(recovery, 'skip-reopen')
  }
  if (recovery && prior) {
    recovery.log('retry-saved')
  }
  const reopened = (opened: Opened): AcpReopenOutcome<Opened> => {
    recovery?.cleared()
    return { reopened: opened }
  }
  const retry = { signal, assertCurrent: assertStarting }
  // A failed listing says nothing about whether the session can reopen.
  const listedIn = dialect.reopenMovesSession
    ? await retryAcpRequest(() => acpListedSessionFolder(resume.sessionId, input), retry)
    : null
  try {
    return reopened(await reopenIn(listedIn ?? cwd))
  } catch (refused) {
    let error = refused
    // Only a reopen's own refusal speaks for the saved session; a failed folder probe does not.
    let probeFailed = false
    // The breaker reads its own refusal; a refusal that says nothing about the session keeps the
    // shared probe, whose start check turns an ended start into a plain failure.
    if (
      !recovery ||
      acpCallerEnded(refused, input) ||
      acpFolderProbeApplies(refused, resume.sessionId, cwd, input)
    ) {
      let movedTo: string | null = null
      try {
        movedTo = await retryAcpRequest(
          () => acpSessionOtherFolder(refused, resume.sessionId, cwd, input),
          retry
        )
      } catch (listFailed) {
        error = listFailed
        probeFailed = true
      }
      if (movedTo) {
        try {
          return reopened(await reopenIn(movedTo))
        } catch (followFailed) {
          error = followFailed
        }
      }
    }
    if (error instanceof AcpConversationBackendChanged) {
      assertStarting()
      return { takeover: acpReplacement(resume.key, 'backend-changed', input.now()) }
    }
    const callerEnded = acpCallerEnded(refused, input) || acpCallerEnded(error, input)
    const cause = callerEnded || probeFailed ? null : acpReopenFailureCause(error, input)
    // A start whose agent already ended cannot open the replacement either.
    const over = connection.closed || connection.exited || input.abandoned()
    if (recovery && !over && cause === 'outage' && prior?.cause === 'outage') {
      return replace(recovery, 'replace-in-place')
    }
    withAcpStartupDiagnostic(error, connection, dialect)
    try {
      return {
        takeover: await acpReopenTakeover(error, resume, {
          over,
          now: input.now(),
          warn: input.warn,
          ...(input.catchUpOnRestoreFailure ? { catchUp: true } : {})
        })
      }
    } catch (thrown) {
      if (cause) {
        recovery?.record(cause)
        withSavedSessionReopenFailure(error)
      }
      throw thrown
    }
  }
}

/** The shared probe's own precondition: the agent refused because the session lives elsewhere. */
export function acpFolderProbeApplies(
  error: unknown,
  sessionId: string,
  cwd: string,
  input: { dialect: AcpDialect; connection: Pick<AcpStructuredConnection, 'exited' | 'closed'> }
): boolean {
  const { dialect, connection } = input
  return (
    !connection.exited &&
    !connection.closed &&
    error instanceof AcpAgentError &&
    !isAcpAuthenticateFailure(error) &&
    dialect.sessionInOtherFolder?.(error, sessionId, cwd) === true
  )
}
