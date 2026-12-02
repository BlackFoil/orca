import { homedir, tmpdir } from 'node:os'
import { expect, vi } from 'vitest'
import type { AgentSessionProviderHandle } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionProviderHandleKey } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { ANTIGRAVITY_LAUNCH_SPEC } from '../../../antigravity/antigravity-acp-launch-spec'
import { antigravityHostAccountHome } from '../../../antigravity/antigravity-host-acp'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { HOST_TEST_SESSION } from '../../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import type { StructuredAgentSessionHostDeps } from '../../../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import type { StructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  createStructuredAgentSessionLogger,
  type StructuredAgentSessionLogFields
} from '../../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type { StructuredAgentSessionRequestFailure } from '../../../native-chat/agent-session-wire/observations/structured-agent-session-request-failures'
import { StructuredAgentSessionAdapterRouter } from '../../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-router'
import { StructuredAgentRegistry } from '../../../native-chat/agent-session-wire/providers/structured-agent-registry'
import { FakeAcpChild } from '../../process/testing/acp-scripted-connection.test-fixture'
import { AcpScriptedAgent } from '../../process/testing/acp-scripted-agent.test-support'
import { acpStructuredAgentDefinition } from '../acp-structured-agent-definitions'
import { AcpStructuredSessionAdapter } from '../acp-structured-session-adapter'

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

/** A bound on condition waits, never a sleep: backoffs and startup deadlines are test-driven, so
 *  only a loaded host's serialized writes stretch them. */
export const ANTIGRAVITY_RIG_WAIT = { timeout: 5_000 }

export type AntigravityRigScript = (
  agent: AcpScriptedAgent,
  child: FakeAcpChild,
  host: () => StructuredAgentSessionHost
) => void

export type AntigravityChat = Awaited<ReturnType<typeof antigravityChat>>

/** Answers each prompt with the next of `texts` (the last repeats), then ends the turn. */
export function answerPrompts(agent: AcpScriptedAgent, ...texts: [string, ...string[]]): void {
  let answered = 0
  agent.on('session/prompt', (frame) => {
    const text = texts[Math.min(answered++, texts.length - 1)]
    const params = frame.params
    agent.notify('session/update', {
      sessionId:
        typeof params === 'object' && params !== null && 'sessionId' in params
          ? params.sessionId
          : undefined,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
    })
    agent.reply(frame, { stopReason: 'end_turn' })
  })
}

/** The text of every prompt the agent was sent. */
export function promptTexts(agent: AcpScriptedAgent | undefined): string[] {
  return (agent?.frames ?? [])
    .filter(({ method }) => method === 'session/prompt')
    .map(({ params }) => JSON.stringify(params))
}

export const agentMethods = (agent: AcpScriptedAgent | undefined): string[] =>
  (agent?.frames ?? [])
    .map(({ method }) => method)
    .filter((method): method is string => method !== undefined)

/** A real host and ACP adapter for one Antigravity chat, restarted after its attach's agent ended;
 *  `scripts[i]` scripts the i-th agent started after the attach's. */
export async function antigravityChat(options: {
  scripts: AntigravityRigScript[]
  sessionId?: string
  /** Sends the attach's agent answers before the restart, as the chat's earlier history. */
  earlierTurns?: { send: string; answer: string }[]
  /** Also writes every log through the production logger, so its spans can be read. */
  productionLogger?: true
  onRequestFailure?: (failure: StructuredAgentSessionRequestFailure) => void
  startupLimits?: StructuredAgentSessionHostDeps['startupLimits']
}) {
  const sessionId = options.sessionId ?? HOST_TEST_SESSION
  const agents: AcpScriptedAgent[] = []
  const children: FakeAcpChild[] = []
  const logs: { message: string; fields: Record<string, unknown> }[] = []
  const failures: StructuredAgentSessionRequestFailure[] = []
  let rig: QueuedMessageTestRig | undefined
  const host = () => rig!.host
  const production = options.productionLogger ? createStructuredAgentSessionLogger() : undefined
  const logger = {
    warn: (message: string, fields: StructuredAgentSessionLogFields) => {
      logs.push({ message, fields })
      production?.warn(message, fields)
    },
    error: (message: string, fields: StructuredAgentSessionLogFields) => {
      logs.push({ message, fields })
      production?.error(message, fields)
    }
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
      // The attach's own child comes up healthy; `scripts` script the children started later.
      const first = agents.length === 0
      const script = first
        ? undefined
        : (options.scripts[agents.length - 1] ?? options.scripts.at(-1))
      if (first) {
        const [answer = 'done', ...later] = (options.earlierTurns ?? []).map(({ answer }) => answer)
        answerPrompts(agent, answer, ...later)
      }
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
    sessionId,
    attach: {
      provider: 'antigravity',
      agent: 'antigravity',
      // Its first agent's own session becomes the saved one the restarted host reopens.
      providerHandle: undefined,
      // The home the spec resolves for the host's agy: only compared, never written (no `prepare`).
      accountHome: antigravityHostAccountHome(homedir())
    },
    onRequestFailure: (failure) => {
      failures.push(failure)
      options.onRequestFailure?.(failure)
    },
    hostDeps: {
      agents: registry,
      adapter: router,
      logger,
      ...(options.startupLimits ? { startupLimits: options.startupLimits } : {})
    }
  })
  const opened = rig
  const dispose = async () => {
    await router.closeAll()
    await opened.dispose()
    agents.forEach((agent) => agent.close())
  }
  const sessions = opened.host.collaboratorsForTests().sessions
  await vi.waitFor(
    () => expect(sessions.get(sessionId)?.child?.phase).toBe('ready'),
    ANTIGRAVITY_RIG_WAIT
  )
  for (const turn of options.earlierTurns ?? []) {
    const sent = opened.send(turn.send)
    expect(await sent.result).toMatchObject({ ok: true })
    await vi.waitFor(
      async () => expect((await opened.submission(sent.id))?.dispatchState).toBe('accepted'),
      ANTIGRAVITY_RIG_WAIT
    )
    // The turn's answer is in the chat's history before anything ends its agent.
    await vi.waitFor(async () => {
      const page = await opened.host.history({ sessionId, direction: 'tail' })
      expect(page.ok && JSON.stringify(page.page.items)).toContain(turn.answer)
    }, ANTIGRAVITY_RIG_WAIT)
  }
  // The attach's child exits on its own while idle, so the next send starts a fresh flight.
  children[0]!.exit({ code: 0, signal: null, processless: false })
  await vi.waitFor(
    () => expect(sessions.get(sessionId)?.child ?? null).toBeNull(),
    ANTIGRAVITY_RIG_WAIT
  )
  // A new Orca process: this chat's agent never came up in it.
  await opened.quitRestartHostProcess()
  logs.splice(0)
  const actions = () =>
    logs
      .filter(({ fields }) => fields.scope === 'acp-reopen-recovery')
      .map(({ fields }) => fields.action)
  return { sessionId, rig: opened, router, agents, children, logs, failures, actions, dispose }
}

/** The readiness waits the host's delivery entered, by the awaited child's generation. */
export function watchReadinessWaits(chat: AntigravityChat): (string | null)[] {
  const waits: (string | null)[] = []
  const { startupAttempts } = chat.rig.host.collaboratorsForTests().runtimeState
  const readiness = startupAttempts.readiness.bind(startupAttempts)
  startupAttempts.readiness = (sessionId, child) => {
    const ready = readiness(sessionId, child)
    if (!ready) {
      return null
    }
    return {
      wait: (budgetMs) => {
        waits.push(child.generation)
        return ready.wait(budgetMs)
      }
    }
  }
  return waits
}

/** Puts the host's startup tracker on a test clock, from before the start under test registers.
 *  `advance` moves that clock and runs the subject start's own due check at once, so neither the
 *  exit grace nor the ceiling waits on wall time; real timers it armed only re-check and re-arm. */
export function controlStartupClock(chat: AntigravityChat): { advance: (ms: number) => void } {
  const { startupAttempts } = chat.rig.host.collaboratorsForTests().runtimeState
  let now = 1_000_000
  Object.defineProperty(startupAttempts, 'now', { value: () => now })
  return {
    advance: (ms) => {
      now += ms
      const tracked = startupAttempts['open'].get(chat.sessionId)
      if (tracked) {
        startupAttempts['check'](chat.sessionId, tracked)
      }
    }
  }
}
