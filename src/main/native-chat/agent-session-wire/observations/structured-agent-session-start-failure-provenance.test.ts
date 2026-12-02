import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { agentSessionFailureFact } from '../../../../shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '../../../../shared/agent-session/failures/agent-session-failure-words'
import type { JournalWriterCommit } from '../../agent-session-journal/journal-writer-changes'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { HOST_TEST_SESSION as SESSION } from '../host/testing/structured-agent-session-host-test-data.test-fixture'
import { recordStructuredAgentSessionStartFailure } from '../startup/structured-agent-session-start-failure-row'
import type { StructuredAgentSessionRequestFailure } from './structured-agent-session-request-failures'
import { startFailureProvenanceOf } from './structured-agent-session-start-failure-provenance'

let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  await rig?.dispose()
  rig = undefined
})

const words = agentSessionFailureWords(agentSessionFailureFact('startFailed'), {
  surface: 'rejection'
})

/** A chat with one send still queued behind its starting agent. */
async function queuedSend() {
  const failures: StructuredAgentSessionRequestFailure[] = []
  rig = await createQueuedMessageTestRig({
    starting: true,
    onRequestFailure: (failure) => failures.push(failure)
  })
  expect(await rig.send('hello').result).toMatchObject({ ok: true })
  const journal = (await rig.host.conversation(SESSION)).journal
  const [{ clientMessageId }] = await journal.reads.sendFingerprints()
  const fence = rig.store.getRecord(SESSION)!.lease.runtimeFence
  const commits: (JournalWriterCommit | undefined)[] = []
  // The production writer, seeing each acknowledged commit its hook sees.
  const observed = {
    settleStartFailure: (
      input: Parameters<typeof journal.settleStartFailure>[0],
      committed?: (commit: JournalWriterCommit) => void
    ) =>
      journal.settleStartFailure(input, (commit) => {
        commits.push(commit)
        committed?.(commit)
      })
  }
  const fail = (startKey: string, at: number, reopenFailed = true) =>
    recordStructuredAgentSessionStartFailure(
      { journal: observed, fence: at },
      { startKey, ...words },
      clientMessageId,
      { reopenFailed }
    )
  return { journal, clientMessageId, fence, commits, fail, failures }
}

it("binds the commit that wrote the start's row and rejected its send, and forwards it (T2(e+))", async () => {
  const { journal, clientMessageId, fence, commits, fail, failures } = await queuedSend()
  await fail(`start-${randomUUID()}`, fence)
  const provenance = startFailureProvenanceOf(commits[0])
  expect(provenance).toMatchObject({ fence, reopenFailed: true })
  expect((await journal.reads.submission(clientMessageId))?.dispatchState).toBe('rejected')
  const refused = failures.find((failure) => failure.kind === 'refused-send')
  expect(refused?.startFailure).toBe(provenance)
  expect(refused?.id).toBe(provenance?.requestId)
})

it('binds nothing for a write that settled nothing (T2(e))', async () => {
  const { fence, commits, fail } = await queuedSend()
  const startKey = `start-${randomUUID()}`
  await fail(startKey, fence)
  await fail(startKey, fence)
  expect(commits).toHaveLength(2)
  expect(startFailureProvenanceOf(commits[1])).toBeUndefined()
})

it('binds nothing without reopen evidence, even on a winning write', async () => {
  const { fence, commits, fail, failures } = await queuedSend()
  await fail(`start-${randomUUID()}`, fence, false)
  expect(startFailureProvenanceOf(commits[0])).toBeUndefined()
  expect(failures.find((failure) => failure.kind === 'refused-send')?.startFailure).toBeUndefined()
})

it('binds nothing at a stale fence and leaves the send queued (T2(e′))', async () => {
  const { journal, clientMessageId, fence, commits, fail } = await queuedSend()
  // A newer owner's row-only write raises the journal's fence past this writer's.
  await journal.settleStartFailure({
    startKey: `newer-owner-${randomUUID()}`,
    clientMessageId: null,
    fence: fence + 1,
    ...words
  })
  await expect(fail(`stale-fence-start-${randomUUID()}`, fence)).rejects.toThrow()
  expect(commits).toEqual([])
  expect((await journal.reads.submission(clientMessageId))?.dispatchState).toBe('pending')
  // The identical call at the current fence binds: the fence alone decided (T2(e′+)).
  await fail(`stale-fence-start-${randomUUID()}`, fence + 1)
  expect(startFailureProvenanceOf(commits.at(-1))).toMatchObject({ fence: fence + 1 })
})

it("isolates the journal's write from a hook that throws (T2(i))", async () => {
  const { journal, clientMessageId, fence } = await queuedSend()
  let called = 0
  await expect(
    journal.settleStartFailure(
      { startKey: `start-${randomUUID()}`, clientMessageId, fence, ...words },
      () => {
        called += 1
        throw new Error('observer failed')
      }
    )
  ).resolves.not.toThrow()
  expect(called).toBe(1)
  expect((await journal.reads.submission(clientMessageId))?.dispatchState).toBe('rejected')
})
