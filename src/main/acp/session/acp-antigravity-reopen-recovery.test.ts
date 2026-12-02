import { homedir, tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSessionProviderHandle } from '../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionProviderHandleKey } from '../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { ANTIGRAVITY_LAUNCH_SPEC } from '../../antigravity/antigravity-acp-launch-spec'
import { antigravityHostAccountHome } from '../../antigravity/antigravity-host-acp'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { HOST_TEST_SESSION as SESSION } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { StructuredAgentSessionRequestFailure } from '../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { StructuredAgentSessionAdapterRouter } from '../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-router'
import { StructuredAgentRegistry } from '../../native-chat/agent-session-wire/providers/structured-agent-registry'
import { STRUCTURED_AGENT_SESSION_STARTUP_EXIT_GRACE_MS } from '../../native-chat/agent-session-wire/startup/structured-agent-session-startup-attempt-contract'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import { AcpScriptedAgent } from '../process/testing/acp-scripted-agent.test-support'
import { acpStructuredAgentDefinition } from './acp-structured-agent-definitions'
import { AcpStructuredSessionAdapter } from './acp-structured-session-adapter'

// The breaker reads only the dialect, the conversation backend and `reopenRecovery`; the host's agy
// account preparation, its launch gate and its home selection need a real agy install.
const spec = {
  ...ANTIGRAVITY_LAUNCH_SPEC,
  account: { ...ANTIGRAVITY_LAUNCH_SPEC.account, prepare: undefined },
  hostBackend: undefined,
  launchAccount: undefined,
  launchGate: undefined,
  textTaskHome: undefined,
  minimumVersions: undefined,
  // agy reads full access only at launch, which this scripted launch never asks for.
  permissionModeConfig: undefined
}
const CURSOR = '{"v":1,"auth":"agy-login","model":"gemini-4-carbon"}'
const models = {
  currentModelId: 'gemini-4-carbon',
  availableModels: [{ modelId: 'gemini-4-carbon', name: 'Gemini' }]
}

// A loaded host stretches the real host's serialized writes; every wait shares one bound.
const WAIT = { timeout: 10_000 }

let cleanup = async () => {}
afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
  cleanup = async () => {}
})

type Script = (
  agent: AcpScriptedAgent,
  child: FakeAcpChild,
  host: () => StructuredAgentSessionHost
) => void

/** A real host and ACP adapter for one Antigravity chat, its attach's agent already gone;
 *  `scripts[i]` scripts the i-th agent a send starts. */
async function antigravityChat(options: { scripts: Script[] }) {
  const agents: AcpScriptedAgent[] = []
  const children: FakeAcpChild[] = []
  const logs: { message: string; fields: Record<string, unknown> }[] = []
  const failures: StructuredAgentSessionRequestFailure[] = []
  let rig: QueuedMessageTestRig | undefined
  const host = () => rig!.host
  const logger = {
    warn: (message: string, fields: Record<string, unknown>) => logs.push({ message, fields }),
    error: (message: string, fields: Record<string, unknown>) => logs.push({ message, fields })
  }
  const launch = async (providerHandle?: AgentSessionProviderHandle | null) => ({
    spec,
    command: spec.command,
    prefixArgs: [],
    args: [],
    cwd: tmpdir(),
    env: {},
    envToDelete: [],
    fullAccess: false,
    resume: providerHandle
      ? {
          sessionId: providerHandle.nativeId,
          key: agentSessionProviderHandleKey(providerHandle),
          cursor: CURSOR,
          mayBeUnsaved: async () => false,
          lossKeys: []
        }
      : null
  })
  const adapter = new AcpStructuredSessionAdapter({
    spec,
    resolveLaunch: ({ identity }) => launch(identity.providerHandle),
    readLaunch: (identity) => launch(identity.providerHandle),
    dataDirectory: tmpdir(),
    readProcessStartTime: async () => 1,
    stopGraceMs: 1,
    logger,
    connect: (input, connectOptions) => {
      const agent = new AcpScriptedAgent()
      const child = new FakeAcpChild(input, connectOptions, agent)
      agent.on('initialize', (frame) =>
        agent.reply(frame, {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {} } }
        })
      )
      agent.confirmConfigOptions([])
      agent.on('session/resume', (frame) => agent.reply(frame, { models }))
      agent.on('session/new', (frame) =>
        agent.reply(frame, { sessionId: `replacement-${agents.length}`, models })
      )
      // The attach's own child comes up healthy; `scripts` script the children sends start.
      const script =
        agents.length === 0
          ? undefined
          : (options.scripts[agents.length - 1] ?? options.scripts.at(-1))
      agents.push(agent)
      children.push(child)
      script?.(agent, child, host)
      return child
    },
    onDispatchSettledLate: (settlement) => rig?.host.settleLateDispatch(settlement),
    onEvent: (event) => rig?.host.handleAdapterEvent(event)
  })
  const registry = new StructuredAgentRegistry([
    { definition: acpStructuredAgentDefinition(spec), adapter }
  ])
  const router = new StructuredAgentSessionAdapterRouter(registry, () => adapter.closeAll())
  rig = await createQueuedMessageTestRig({
    attach: {
      provider: 'antigravity',
      agent: 'antigravity',
      // Its first agent's own session becomes the saved one the restarted host reopens.
      providerHandle: undefined,
      // The home the spec resolves for the host's agy: only compared, never written (no `prepare`).
      accountHome: antigravityHostAccountHome(homedir())
    },
    onRequestFailure: (failure) => failures.push(failure),
    hostDeps: { agents: registry, adapter: router, logger }
  })
  const opened = rig
  cleanup = async () => {
    await router.closeAll()
    await opened.dispose()
    agents.forEach((agent) => agent.close())
  }
  // The attach's child exits on its own while idle, so the next send starts a fresh flight.
  const sessions = opened.host.collaboratorsForTests().sessions
  await vi.waitFor(() => expect(sessions.get(SESSION)?.child?.phase).toBe('ready'), WAIT)
  children[0]!.exit({ code: 0, signal: null, processless: false })
  await vi.waitFor(() => expect(sessions.get(SESSION)?.child ?? null).toBeNull(), WAIT)
  // A new Orca process: this chat's agent never came up in it.
  await opened.quitRestartHostProcess()
  logs.splice(0)
  const actions = () =>
    logs
      .filter(({ fields }) => fields.scope === 'acp-reopen-recovery')
      .map(({ fields }) => fields.action)
  return { rig: opened, router, agents, children, logs, failures, actions }
}

const methods = (agent: AcpScriptedAgent | undefined) =>
  (agent?.frames ?? []).map(({ method }) => method).filter(Boolean)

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
      const chat = await antigravityChat({ scripts: [exitOnResume, () => {}] })
      const sent = chat.rig.send('Continue')
      expect(await sent.result).toMatchObject({ ok: true })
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

    it("keeps a replacement's secret out of the breaker's log and redacted in the user's Details (T4(e))", async () => {
      const SENTINEL = 'ghp_SENTINEL7f3aSENTINEL7f3aSENTINEL7f3a'
      const failNew: Script = (agent, child) =>
        agent.on('session/new', (frame) => {
          child.stderr = `agy: token ${SENTINEL} refused`
          agent.fail(frame, -32603, `Internal error ${SENTINEL}`, {
            errorName: 'ServerUnavailable',
            token: SENTINEL
          })
        })
      const chat = await antigravityChat({ scripts: [exitOnResume, failNew] })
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
        expect(JSON.stringify(fields)).not.toContain('ghp_SENTINEL')
        expect(JSON.stringify(fields)).not.toContain('[redacted:github-token]')
      }
      const submission = await chat.rig.submission(sent.id)
      const detail = JSON.stringify(submission?.rejection)
      expect(detail).toContain('[redacted:github-token]')
      expect(detail).not.toContain('ghp_SENTINEL')
    })
  }
)

describe(
  'an agent that ends while its start settles unheld turns (T5(j), G1, H2, H5)',
  // The held-write case outlasts the real 5 s exit grace before its own WAIT-bounded waits.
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
      return { entered: entered.promise, release: () => release.resolve() }
    }

    it("ends the start with the agent's recorded exit, past the grace, and never marks it came up", async () => {
      const exitOnInitialize: Script = (agent, child) =>
        agent.on('initialize', () => child.exit({ code: 1, signal: null, processless: false }))
      const chat = await antigravityChat({ scripts: [() => {}, exitOnInitialize] })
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
      const graceSpent = STRUCTURED_AGENT_SESSION_STARTUP_EXIT_GRACE_MS + 200
      // ast-grep-ignore: test-no-real-time-wait -- the host's real startup tracker must outlast its exit grace while the write holds; no event marks the answered grace.
      await new Promise((resolve) => setTimeout(resolve, graceSpent))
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
