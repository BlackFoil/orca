import type * as TimersPromises from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOST_TEST_SESSION as SESSION } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  STRUCTURED_AGENT_SESSION_STARTUP_CEILING_MS,
  STRUCTURED_AGENT_SESSION_STARTUP_EXIT_GRACE_MS
} from '../../native-chat/agent-session-wire/startup/structured-agent-session-startup-attempt-contract'
import { setActiveSink } from '../../observability/tracer'
import {
  ANTIGRAVITY_RIG_WAIT as WAIT,
  agentMethods as methods,
  antigravityChat as openChat,
  controlStartupClock,
  type AntigravityRigScript as Script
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
/** Writes a test held; cleanup releases them even after a failed check. */
let releases: (() => void)[] = []
afterEach(async () => {
  vi.useRealTimers()
  setActiveSink(null)
  releases.splice(0).forEach((release) => release())
  await cleanup()
  cleanup = async () => {}
})

async function antigravityChat(options: Parameters<typeof openChat>[0]) {
  const chat = await openChat(options)
  cleanup = chat.dispose
  return chat
}

/** The attributes of each traced span named `name`. */
function spanAttributes(records: unknown[], name: string): Record<string, unknown>[] {
  return records.flatMap((record) =>
    typeof record === 'object' &&
    record !== null &&
    'name' in record &&
    record.name === name &&
    'attributes' in record &&
    typeof record.attributes === 'object' &&
    record.attributes !== null
      ? [Object.fromEntries(Object.entries(record.attributes))]
      : []
  )
}

/** The i-th agent exits on its own once it is asked to reopen, from inside a start flight. */
const exitOnResume: Script = (agent, child, host) =>
  agent.on('session/resume', () => {
    expect(host().collaboratorsForTests().runtimeState.startFlights.has(SESSION)).toBe(true)
    child.exit({ code: 1, signal: null, processless: false })
  })

describe(
  'an Antigravity chat whose saved session fails to reopen (T4)',
  // Each case drives a real host through a restart and two agent starts; waits share WAIT's bound.
  { timeout: 30_000 },
  () => {
    it("retries in the same flight without the reopen once the agent's own exit is counted", async () => {
      const startedFor: (string | undefined)[] = []
      const recordingExit: Script = (agent, child, host) =>
        agent.on('session/resume', () => {
          startedFor.push(host().collaboratorsForTests().sessions.get(SESSION)?.child?.startedFor)
          expect(host().collaboratorsForTests().runtimeState.startFlights.has(SESSION)).toBe(true)
          child.exit({ code: 1, signal: null, processless: false })
        })
      const chat = await antigravityChat({ scripts: [recordingExit, () => {}] })
      const sent = chat.rig.send('Continue')
      const admitted = await sent.result
      expect(admitted).toMatchObject({ ok: true })
      // The flight's own child was started for exactly the send the host admitted.
      const clientMessageId = admitted.ok ? admitted.value.clientMessageId : undefined
      expect(clientMessageId).toEqual(expect.any(String))
      await vi.waitFor(() => expect(methods(chat.agents[2])).toContain('session/prompt'), WAIT)
      expect(methods(chat.agents[1])).toEqual(['initialize', 'session/resume'])
      expect(methods(chat.agents[2]).slice(0, 2)).toEqual(['initialize', 'session/new'])
      expect(chat.actions()).toEqual(['counted', 'skip-reopen'])
      const recovery = chat.logs.find(({ fields }) => fields.action === 'skip-reopen')
      expect(recovery).toBeDefined()
      expect(recovery?.fields).toEqual({
        scope: 'acp-reopen-recovery',
        sessionId: SESSION,
        cause: 'exited',
        count: 2,
        action: 'skip-reopen'
      })
      expect(chat.failures.filter(({ kind }) => kind === 'refused-send')).toEqual([])
      expect(startedFor).toEqual([clientMessageId])
    })

    it('rejects the send once, with commit provenance, when the replacement fails too', async () => {
      const failNew: Script = (agent) =>
        agent.on('session/new', (frame) =>
          agent.fail(frame, -32603, 'Internal error', { errorName: 'ServerUnavailable' })
        )
      const chat = await antigravityChat({ scripts: [exitOnResume, failNew] })
      const sent = chat.rig.send('Continue')
      expect(await sent.result).toMatchObject({ ok: true })
      await vi.waitFor(
        () => expect(chat.failures.find(({ kind }) => kind === 'refused-send')).toBeDefined(),
        WAIT
      )
      const refused = chat.failures.filter(({ kind }) => kind === 'refused-send')
      expect(refused).toHaveLength(1)
      expect(refused[0]?.startFailure).toMatchObject({ reopenFailed: true })
      expect(refused[0]?.startFailure?.teardown).toBeUndefined()
      expect(chat.agents).toHaveLength(3)
      expect(chat.actions()).toEqual(['counted', 'skip-reopen', 'replacement-failed'])
      expect(await chat.rig.submission(sent.id)).toMatchObject({ dispatchState: 'rejected' })
      expect(chat.rig.host.cameUpThisProcess(SESSION)).toBe(false)
      // T6(b+): the reopen's own exit stays retryable; the replacement's failure ends the flight.
      const opens = chat.logs.filter(({ fields }) => fields.scope === 'provider-open-failed')
      expect(opens.map(({ fields }) => [fields.failure, fields.retry])).toEqual([
        ['providerStartFailed', 'safe'],
        ['startFailed', 'never']
      ])
    })

    it("keeps each source's secret out of the breaker's log and redacted in Details and spans (T4(e), G8)", async () => {
      // `ghp_` and 36 alphanumerics, which the redactor names a GitHub token; one per source.
      const token = (source: string) => `ghp_${source}${'7f3a'.repeat(9)}`.slice(0, 40)
      // Each source's nonsecret words, beside its token, show which source a text kept.
      const expectSourcesRedacted = (text: string) => {
        // stderr: its words stay, its token redacted in place.
        expect(text).toContain('stderr-context-charlie token [redacted:github-token] refused')
        // The error's data: its words stay; its token field is left out whole.
        expect(text).toContain('"context":"data-context-bravo"')
        expect(text).not.toContain('"token"')
        // The error's message is not part of the detail at all.
        expect(text).not.toContain('msg-context-alpha')
        expect(text).not.toContain('ghp_')
      }
      const spans: unknown[] = []
      setActiveSink({
        push: (record) => spans.push(record),
        flush: () => {},
        close: () => {}
      })
      const failNew: Script = (agent, child) =>
        agent.on('session/new', (frame) => {
          child.stderr = `agy: stderr-context-charlie token ${token('STDERR')} refused`
          agent.fail(frame, -32603, `Internal error msg-context-alpha ${token('MSG')}`, {
            errorName: 'ServerUnavailable',
            context: 'data-context-bravo',
            token: token('DATA')
          })
        })
      const chat = await antigravityChat({
        scripts: [exitOnResume, failNew],
        productionLogger: true
      })
      const sent = chat.rig.send('Continue')
      expect(await sent.result).toMatchObject({ ok: true })
      await vi.waitFor(
        () => expect(chat.failures.find(({ kind }) => kind === 'refused-send')).toBeDefined(),
        WAIT
      )
      const recovery = chat.logs.filter(({ fields }) => fields.scope === 'acp-reopen-recovery')
      expect(recovery.map(({ fields }) => fields.action)).toEqual([
        'counted',
        'skip-reopen',
        'replacement-failed'
      ])
      for (const { fields } of recovery) {
        expect(Object.keys(fields).sort()).toEqual([
          'action',
          'cause',
          'count',
          'scope',
          'sessionId'
        ])
        expect(JSON.stringify(fields)).not.toContain('ghp_')
        expect(JSON.stringify(fields)).not.toContain('[redacted')
      }
      const rejection = (await chat.rig.submission(sent.id))?.rejection
      expect(JSON.stringify(rejection)).not.toContain('ghp_')
      const detail =
        rejection &&
        'detail' in rejection &&
        typeof rejection.detail === 'object' &&
        rejection.detail !== null &&
        'text' in rejection.detail
          ? rejection.detail.text
          : undefined
      expect(typeof detail).toBe('string')
      expectSourcesRedacted(String(detail))
      const opened = spanAttributes(spans, 'agentSession.provider-open-failed')
      expect(opened.map((attributes) => attributes.retry)).toEqual(['safe', 'never'])
      const { retry, openMs, ...projection } = opened[1]!
      expect(retry).toBe('never')
      expect(typeof openMs).toBe('number')
      expect(openMs).toBeGreaterThanOrEqual(0)
      expect(typeof projection.providerDetail).toBe('string')
      expectSourcesRedacted(String(projection.providerDetail))
      // The span's failure names the fact alone, never a source's words.
      expect(projection.failure).toBe('startFailed')
      expect(projection).toEqual({
        level: 'warn',
        message: 'a provider could not finish starting',
        sessionId: SESSION,
        failure: 'startFailed',
        providerDetail: projection.providerDetail,
        errorCode: -32603
      })
      expect(JSON.stringify(spans)).not.toContain('ghp_')
    })
  }
)

describe(
  'an agent that ends while its start settles unheld turns (T5(j), G1, H2, H5)',
  // Each case drives a real host through a restart and a held start; waits share WAIT's bound.
  { timeout: 30_000 },
  () => {
    /** Holds the real unheld-turn write of the first start, and reports when it was entered. */
    async function heldWrite(chat: Awaited<ReturnType<typeof antigravityChat>>) {
      chat.router.liveTurnId = () => null
      const journal = (await chat.rig.host.conversation(SESSION)).journal
      const settle = journal.settleUnheldTurns.bind(journal)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let holds = 1
      journal.settleUnheldTurns = async (input) => {
        if (holds-- > 0) {
          entered.resolve()
          await release.promise
        }
        return settle(input)
      }
      releases.push(() => release.resolve())
      return { entered: entered.promise, release: () => release.resolve() }
    }

    it("ends the start with the agent's recorded exit, past the grace, and never marks it came up", async () => {
      const exitOnInitialize: Script = (agent, child) =>
        agent.on('initialize', () => child.exit({ code: 1, signal: null, processless: false }))
      const chat = await antigravityChat({ scripts: [() => {}, exitOnInitialize] })
      const clock = controlStartupClock(chat)
      const held = await heldWrite(chat)
      const sent = chat.rig.send('Continue')
      expect(await sent.result).toMatchObject({ ok: true })
      await held.entered
      const first = chat.children[1]!
      const generation = chat.rig.host.collaboratorsForTests().sessions.get(SESSION)
        ?.child?.generation
      expect(chat.rig.host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe(
        'starting'
      )
      first.exit({ code: 1, signal: null, processless: false })
      await vi.waitFor(
        () => expect(chat.router.startupEnding(SESSION, generation!)).toBeInstanceOf(Error),
        WAIT
      )
      const recorded = chat.router.startupEnding(SESSION, generation!)
      // The tracker's own check, past the exit grace, finds the recorded ending: no breach.
      clock.advance(STRUCTURED_AGENT_SESSION_STARTUP_EXIT_GRACE_MS + 1)
      const { startupAttempts } = chat.rig.host.collaboratorsForTests().runtimeState
      expect(startupAttempts['open'].get(SESSION)?.exitAnswered).toBe(true)
      expect(chat.logs.filter(({ fields }) => fields.scope === 'startup-contract')).toEqual([])
      expect(chat.rig.host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe(
        'starting'
      )
      held.release()
      await vi.waitFor(
        () => expect(chat.failures.find(({ kind }) => kind === 'refused-send')).toBeDefined(),
        WAIT
      )
      // The recorded exit's own verdict, not the contract breach's synthetic 'never'.
      const opened = chat.logs.find(({ fields }) => fields.scope === 'provider-open-failed')
      expect(opened?.fields).toMatchObject({ retry: recorded?.retry, failure: recorded?.fact.kind })
      expect(opened?.fields.retry).toBe('safe')
      expect(chat.rig.host.cameUpThisProcess(SESSION)).toBe(false)
    })

    // Stop, close and the start's deadline each end the start while its write still holds; none
    // proves anything about the saved session, and the child never counts as having come up.
    for (const ending of ['Stop', 'close', 'expiry'] as const) {
      it(`ends the start without evidence or came-up on ${ending} during the held write`, async () => {
        const chat = await antigravityChat({ scripts: [() => {}] })
        const clock = controlStartupClock(chat)
        const held = await heldWrite(chat)
        const sent = chat.rig.send('Continue')
        expect(await sent.result).toMatchObject({ ok: true })
        await held.entered
        const sessions = chat.rig.host.collaboratorsForTests().sessions
        expect(sessions.get(SESSION)?.child?.phase).toBe('starting')
        // Both wait on the session's serialized work, which the held write is part of.
        const ended =
          ending === 'Stop'
            ? chat.rig.stop()
            : ending === 'close'
              ? chat.rig.host.close(SESSION, 'evict')
              : Promise.resolve()
        if (ending === 'expiry') {
          // Only this start's own ceiling passes; the tracker's check expires it.
          clock.advance(STRUCTURED_AGENT_SESSION_STARTUP_CEILING_MS)
          await vi.waitFor(
            () =>
              expect(
                chat.rig.host.collaboratorsForTests().runtimeState.startFlights.get(SESSION)
              ).toBeUndefined(),
            WAIT
          )
        }
        held.release()
        await ended
        await vi.waitFor(
          async () => expect((await chat.rig.submission(sent.id))?.dispatchState).toBe('rejected'),
          WAIT
        )
        expect((await chat.rig.submission(sent.id))?.rejection).toEqual(
          {
            Stop: { kind: 'cancelled', neverReachedAgent: true },
            close: { kind: 'chatClosed' },
            expiry: { kind: 'hostStopped' }
          }[ending]
        )
        expect(sessions.get(SESSION)?.child ?? null).toBeNull()
        expect(chat.rig.host.cameUpThisProcess(SESSION)).toBe(false)
        expect(chat.failures.filter(({ startFailure }) => startFailure)).toEqual([])
      })
    }

    it('marks a live child that outlasts the same held write as came up', async () => {
      const chat = await antigravityChat({ scripts: [() => {}] })
      const held = await heldWrite(chat)
      const sent = chat.rig.send('Continue')
      expect(await sent.result).toMatchObject({ ok: true })
      await held.entered
      expect(chat.rig.host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe(
        'starting'
      )
      expect(chat.rig.host.cameUpThisProcess(SESSION)).toBe(false)
      held.release()
      await vi.waitFor(() => expect(chat.rig.host.cameUpThisProcess(SESSION)).toBe(true), WAIT)
      expect(chat.rig.host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe(
        'ready'
      )
    })
  }
)
