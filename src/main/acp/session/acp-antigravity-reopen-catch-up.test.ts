import type * as TimersPromises from 'node:timers/promises'
import { claimOperationStart } from '../../native-chat/agent-session-wire/startup/structured-agent-session-agent-start'
import { homedir } from 'node:os'
import { antigravityHostAccountHome } from '../../antigravity/antigravity-host-acp'
import { QUEUED_RIG_CALLER } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import {
  hostTestAttachParams,
  hostTestOperationId
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { startFailureProvenanceOf } from '../../native-chat/agent-session-wire/observations/structured-agent-session-start-failure-provenance'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_RIG_WAIT as WAIT,
  agentMethods as methods,
  antigravityChat as openChat,
  promptTexts,
  type AntigravityChat,
  type AntigravityRigScript as Script,
  watchReadinessWaits
} from './testing/acp-antigravity-chat-rig.test-fixture'

// The reopen request's 250/500 ms retry backoffs and the start flight's 100 ms-doubling attempt
// backoff elapse at once; every other timer keeps its real delay.
vi.mock('node:timers/promises', async (importOriginal) => {
  const actual: typeof TimersPromises = await importOriginal()
  const backoffs = new Set([100, 200, 250, 400, 500, 800])
  return {
    ...actual,
    setTimeout: <T>(ms?: number, value?: T, options?: { signal?: AbortSignal }) =>
      ms !== undefined && backoffs.has(ms)
        ? actual.setTimeout(0, value, options)
        : actual.setTimeout(ms, value, options)
  }
})

let cleanup = async () => {}
/** Deferred agent answers and writes a test held; cleanup releases them even after a failed check. */
let releases: (() => void)[] = []
afterEach(async () => {
  releases.splice(0).forEach((release) => release())
  await cleanup()
  cleanup = async () => {}
})

async function antigravityChat(options: Parameters<typeof openChat>[0]) {
  const chat = await openChat(options)
  cleanup = chat.dispose
  return chat
}

const outage: Script = (agent) =>
  agent.on('session/resume', (frame) =>
    agent.fail(frame, -32603, 'Internal error', { errorName: 'ServerUnavailable' })
  )

/** The chat's journal items, oldest first. */
async function timeline(chat: AntigravityChat) {
  const page = await chat.rig.host.history({ sessionId: chat.sessionId, direction: 'tail' })
  if (!page.ok) {
    throw new Error('history refused')
  }
  return page.page.items
}

const startFailureRows = (items: Awaited<ReturnType<typeof timeline>>) =>
  items.filter(({ itemId }) => itemId.startsWith('orca:start-failure'))

const notRestoredRows = (items: Awaited<ReturnType<typeof timeline>>) =>
  items.filter(({ itemId }) => itemId.includes('session-not-restored'))

describe(
  'an Antigravity chat whose saved session stays unavailable (T4(a), T4(b))',
  // Drives a real host through a restart and several agent starts; waits share WAIT's bound.
  { timeout: 30_000 },
  () => {
    it('rejects the first send once, then replaces in place and carries the earlier turns', async () => {
      const chat = await antigravityChat({
        scripts: [outage, outage],
        earlierTurns: [
          { send: 'Summarize the build failures', answer: 'The lint step fails on main.' }
        ]
      })
      const first = chat.rig.send('Continue')
      expect(await first.result).toMatchObject({ ok: true })
      await vi.waitFor(
        async () => expect((await chat.rig.submission(first.id))?.dispatchState).toBe('rejected'),
        WAIT
      )
      expect(methods(chat.agents[1])).not.toContain('session/new')
      expect(startFailureRows(await timeline(chat))).toHaveLength(1)
      const refused = chat.failures.filter(({ kind }) => kind === 'refused-send')
      expect(refused).toHaveLength(1)
      expect(refused[0]?.startFailure).toMatchObject({ reopenFailed: true })

      const second = chat.rig.send('Try again')
      expect(await second.result).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(methods(chat.agents[2])).toContain('session/prompt'), WAIT)
      expect(methods(chat.agents[2]).filter((method) => method === 'session/resume')).toHaveLength(
        3
      )
      expect(chat.actions()).toEqual(['counted', 'retry-saved', 'replace-in-place'])
      const items = await timeline(chat)
      expect(startFailureRows(items)).toHaveLength(1)
      expect(notRestoredRows(items).map(({ body }) => body)).toEqual([
        expect.objectContaining({ failure: { kind: 'sessionRestoredWithHistory' } })
      ])
      expect(chat.rig.store.getRecord(chat.sessionId)?.providerHandleChain.at(-1)).toMatchObject({
        origin: 'created',
        replaces: { reason: 'restore-failed-catch-up' }
      })
      const prompt = promptTexts(chat.agents[2]).join('\n')
      expect(prompt).toContain('Summarize the build failures')
      expect(prompt).toContain('The lint step fails on main.')
      expect(prompt).toContain('Try again')
    })
  }
)

// Drives a real host through a restart and several agent starts; waits share WAIT's bound.
describe('a replacement whose link fails to commit (T4(d))', { timeout: 30_000 }, () => {
  it('rejects that send, then replaces again on the resend and still tells the chat once', async () => {
    const exitOnResume: Script = (agent, child) =>
      agent.on('session/resume', () => child.exit({ code: 1, signal: null, processless: false }))
    const chat = await antigravityChat({ scripts: [exitOnResume, () => {}, () => {}] })
    const store = chat.rig.store
    const update = store.updateRecord.bind(store)
    let refusals = 1
    store.updateRecord = async (...args) => {
      if (args[1].kind === 'provider-handle' && refusals-- > 0) {
        throw new Error('disk full')
      }
      return update(...args)
    }
    const first = chat.rig.send('Continue')
    expect(await first.result).toMatchObject({ ok: true })
    await vi.waitFor(
      async () => expect((await chat.rig.submission(first.id))?.dispatchState).toBe('rejected'),
      WAIT
    )
    expect(refusals).toBe(0)
    expect(chat.actions()).toEqual(['counted', 'skip-reopen'])

    const second = chat.rig.send('Again')
    expect(await second.result).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(methods(chat.agents[3])).toContain('session/prompt'), WAIT)
    expect(methods(chat.agents[3])).not.toContain('session/resume')
    expect(chat.actions()).toEqual(['counted', 'skip-reopen', 'skip-reopen'])
    // The row is keyed by the replaced handle, so the resend's replacement writes no second one.
    expect(notRestoredRows(await timeline(chat))).toHaveLength(1)
    const chain = store.getRecord(chat.sessionId)?.providerHandleChain ?? []
    expect(chain).toHaveLength(2)
    expect(chain.at(-1)?.replaces).toMatchObject({ reason: 'restore-failed-catch-up' })
  })
})

// Drives a real host through a restart and several agent starts; waits share WAIT's bound.
describe('an operation flight a send joins', { timeout: 30_000 }, () => {
  it("records a row-only failure and leaves the joined send to its own start's replacement", async () => {
    const held: (() => void)[] = []
    // The operation's start holds its first reopen until the send has joined it.
    const heldOutage: Script = (agent) => {
      agent.on('session/resume', (frame) => {
        let failed = false
        const fail = () => {
          if (!failed) {
            failed = true
            agent.fail(frame, -32603, 'Internal error', { errorName: 'ServerUnavailable' })
          }
        }
        if (held.length === 0) {
          held.push(fail)
        } else {
          fail()
        }
      })
    }
    const silent: Script = (agent) => agent.on('session/prompt', () => {})
    const chat = await antigravityChat({
      scripts: [
        heldOutage,
        (agent, child, host) => (outage(agent, child, host), silent(agent, child, host))
      ]
    })
    // The host's own attach context, the one its operation mutations claim a start with.
    const claim = await claimOperationStart(chat.rig.host['attachContext'](), chat.sessionId)
    await vi.waitFor(() => expect(held).toHaveLength(1), WAIT)
    releases.push(() => held[0]?.())
    const { startFlights } = chat.rig.host.collaboratorsForTests().runtimeState
    const operation = startFlights.get(chat.sessionId)
    expect(operation).toBeDefined()
    // Every flight the host's start claims look up from here on.
    const lookedUp: unknown[] = []
    const get = startFlights.get.bind(startFlights)
    startFlights.get = (sessionId) => {
      const flight = get(sessionId)
      lookedUp.push(flight)
      return flight
    }
    const joined = chat.rig.send('First')
    expect(await joined.result).toMatchObject({ ok: true })
    // The send's start claim found the operation's own flight, and no other flight began.
    await vi.waitFor(() => expect(lookedUp).toContain(operation), WAIT)
    expect(get(chat.sessionId)).toBe(operation)
    expect(chat.agents).toHaveLength(2)
    expect((await chat.rig.submission(joined.id))?.dispatchState).toBe('pending')
    held[0]?.()
    // The operation's own start proved the reopen failed, but it was started for no send.
    expect(await claim.outcome).toMatchObject({ ok: false, reopenFailed: true })
    await vi.waitFor(
      async () => expect((await chat.rig.submission(joined.id))?.dispatchState).toBe('accepted'),
      WAIT
    )
    expect(startFailureRows(await timeline(chat))).toHaveLength(1)
    expect(chat.failures).toEqual([])
    expect(methods(chat.agents[2])).toContain('session/prompt')
    expect(chat.actions()).toEqual(['counted', 'retry-saved', 'replace-in-place'])
  })
})

describe("a direct attach's child that ends while a send waits on it (W2 then W4)", () => {
  it('settles the send once, by the open failure, and the hand-over writes nothing more', async () => {
    const exits: (() => void)[] = []
    const exitHeld: Script = (agent, child) =>
      agent.on('session/resume', () =>
        exits.push(() => child.exit({ code: 1, signal: null, processless: false }))
      )
    const chat = await antigravityChat({ scripts: [exitHeld] })
    const journal = (await chat.rig.host.conversation(chat.sessionId)).journal
    const settle = journal.settleStartFailure.bind(journal)
    const writes: { startKey: string; clientMessageId: string | null; bound: boolean }[] = []
    journal.settleStartFailure = (input, committed) =>
      settle(input, (commit) => {
        committed?.(commit)
        writes.push({
          startKey: input.startKey,
          clientMessageId: input.clientMessageId,
          bound: startFailureProvenanceOf(commit) !== undefined
        })
      })
    const fence = chat.rig.store.getRecord(chat.sessionId)!.lease.runtimeFence
    const attached = await chat.rig.host.attach(
      QUEUED_RIG_CALLER,
      hostTestAttachParams(fence, {
        envelope: {
          sessionId: chat.sessionId,
          clientOperationId: hostTestOperationId(),
          expectedRuntimeFence: fence,
          payloadFingerprint: ''
        },
        provider: 'antigravity',
        agent: 'antigravity',
        providerHandle: undefined,
        accountHome: antigravityHostAccountHome(homedir())
      })
    )
    expect(attached).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(exits).toHaveLength(1), WAIT)
    let exited = false
    releases.push(() => exited || exits[0]?.())
    const waits = watchReadinessWaits(chat)
    const attachChild = chat.rig.host.collaboratorsForTests().sessions.get(chat.sessionId)?.child
    expect(attachChild?.phase).toBe('starting')
    const current = chat.rig.store.getRecord(chat.sessionId)!.lease.runtimeFence
    const sent = chat.rig.send('Continue', undefined, { fence: current })
    expect(await sent.result).toMatchObject({ ok: true, fence: current })
    // The send's delivery waits on the attach's own child before that child ends.
    await vi.waitFor(() => expect(waits).toContain(attachChild?.generation), WAIT)
    exited = true
    exits[0]?.()
    await vi.waitFor(() => expect(writes).toHaveLength(2), WAIT)
    // The open failure's write (W2) won; the hand-over's (W4) of the same start bound nothing.
    expect(writes.map(({ bound }) => bound)).toEqual([true, false])
    expect(new Set(writes.map(({ startKey }) => startKey)).size).toBe(1)
    expect(
      writes.every(({ clientMessageId }) => clientMessageId === writes[0]?.clientMessageId)
    ).toBe(true)
    const refused = chat.failures.filter(({ kind }) => kind === 'refused-send')
    expect(refused).toHaveLength(1)
    expect(refused[0]?.startFailure?.teardown).toBeInstanceOf(Promise)
    expect((await chat.rig.submission(sent.id))?.dispatchState).toBe('rejected')
  })
})
