import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_LAUNCH_SPEC } from '../../../antigravity/antigravity-acp-launch-spec'
import { savedSessionReopenFailed } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-failure-text'
import { AgentSessionStartFailure } from '../../../native-chat/agent-session-wire/startup/structured-agent-session-start-failure'
import { AcpStructuredLane } from '../../journal/acp-structured-lane'
import type { AcpLaunchSpec } from '../../launch/acp-launch-contract'
import { AcpStructuredOptions } from '../../options/acp-structured-options'
import { FakeAcpChild } from '../../process/testing/acp-scripted-connection.test-fixture'
import { AcpScriptedAgent } from '../../process/testing/acp-scripted-agent.test-support'
import {
  AcpAgentError,
  AcpAgentExitedError,
  AcpRequestTimeoutError
} from '../../transport/acp-errors'
import {
  acpReopenFailureKey,
  acpReplacementFailed,
  createAcpReopenFailures,
  type AcpReopenFailureCause
} from './acp-reopen-recovery'
import { initializeAcpStructuredSession } from './acp-structured-handshake'

type BreakerFrame = Parameters<Parameters<AcpScriptedAgent['on']>[1]>[0]

/** An Antigravity start whose saved session `earlier-session` the breaker guards. */
async function openWithBreaker(
  input: {
    spec?: AcpLaunchSpec
    prior?: AcpReopenFailureCause
    failures?: ReturnType<typeof createAcpReopenFailures>
    resume?: (frame: BreakerFrame, agent: AcpScriptedAgent, connection: FakeAcpChild) => void
    newSession?: (frame: BreakerFrame, agent: AcpScriptedAgent, child: BreakerChild) => void
    kept?: boolean
    abandoned?: () => boolean
  } = {}
) {
  const spec = input.spec ?? ANTIGRAVITY_LAUNCH_SPEC
  const agent = new AcpScriptedAgent()
  const models = {
    currentModelId: 'gemini-4-carbon',
    availableModels: [{ modelId: 'gemini-4-carbon', name: 'c' }]
  }
  agent.on('initialize', (frame) =>
    agent.reply(frame, {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} } }
    })
  )
  const connection = new FakeAcpChild(
    { command: 'agy', args: [], cwd: tmpdir(), env: {} },
    {},
    agent
  )
  if (input.kept) {
    Object.defineProperty(connection, 'kept', { value: { agentExited: false } })
  }
  const child: BreakerChild = {
    ended: false,
    closeRequested: false,
    journalClosed: null,
    connection,
    spec
  }
  agent.on('session/resume', (frame) =>
    input.resume ? input.resume(frame, agent, connection) : agent.reply(frame, { models })
  )
  agent.on('session/new', (frame) =>
    input.newSession
      ? input.newSession(frame, agent, child)
      : agent.reply(frame, { sessionId: 'replacement-session', models })
  )
  const failures = input.failures ?? createAcpReopenFailures(() => 1_000)
  const key = acpReopenFailureKey('chat-1', 'earlier-key')
  if (input.prior) {
    failures.record(key, input.prior)
  }
  const logs: Record<string, unknown>[] = []
  let lane: AcpStructuredLane | undefined
  const clear = () => {
    lane?.dispose()
    lane = undefined
  }
  const start = {
    acquire: { identity: { sessionId: 'chat-1' }, fence: 2, permissionMode: 'own' },
    signal: new AbortController().signal,
    deps: {
      now: () => 42,
      logger: {
        warn: (_message: string, fields: Record<string, unknown>) => logs.push(fields),
        error: () => {}
      }
    },
    launch: {
      spec,
      cwd: tmpdir(),
      env: {},
      resume: {
        sessionId: 'earlier-session',
        key: 'earlier-key',
        cursor: '{"v":1,"auth":"agy-login","model":"gemini-4-carbon"}',
        mayBeUnsaved: async () => false,
        lossKeys: []
      }
    },
    connection,
    options: new AcpStructuredOptions(),
    prompts: { withdrawAll: () => {} },
    child,
    abandoned: input.abandoned ?? (() => false),
    lanes: {
      create: (id: string) =>
        (lane = new AcpStructuredLane({
          sessionId: 'chat-1',
          providerSessionId: id,
          agent: spec.agent,
          agentName: 'Antigravity',
          generation: 'generation-2',
          dialect: spec.dialect,
          sink: { tryAppendTransition: () => ({ accepted: true }) },
          logger: { warn: () => {}, error: () => {} },
          onFailed: () => {},
          onInputAccepted: () => {}
        })),
      clear,
      finishLoad: () => null
    },
    onSettled: () => {},
    onSessionLost: () => {},
    reopenFailures: failures
  }
  try {
    const outcome = await initializeAcpStructuredSession(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the unused launch and child fields are outside this in-memory handshake.
      start as unknown as Parameters<typeof initializeAcpStructuredSession>[0]
    ).then(
      (opened) => ({ opened, error: undefined }),
      (error: unknown) => ({ opened: undefined, error })
    )
    const recovery = logs.filter((fields) => fields.scope === 'acp-reopen-recovery')
    return {
      ...outcome,
      methods: agent.frames.map(({ method }) => method).filter(Boolean),
      frames: agent.frames,
      entry: failures.read(key),
      actions: recovery.map((fields) => fields.action),
      recovery
    }
  } finally {
    clear()
    agent.close()
  }
}

type BreakerChild = {
  ended: boolean
  closeRequested: boolean
  journalClosed: unknown
  connection: FakeAcpChild
  spec: AcpLaunchSpec
}

const outageAnswer = (agent: AcpScriptedAgent, frame: BreakerFrame) =>
  agent.fail(frame, -32603, 'Internal error', { errorName: 'ServerUnavailable' })

describe('the Antigravity reopen breaker (T1)', () => {
  it("counts the agent's own exit while reopening, marks the failure and rethrows it", async () => {
    const run = await openWithBreaker({ resume: (_frame, _agent, connection) => connection.exit() })
    expect(run.error).toBeInstanceOf(AcpAgentExitedError)
    expect(savedSessionReopenFailed(run.error)).toBe(true)
    expect(run.entry).toMatchObject({ cause: 'exited', count: 1 })
    expect(run.actions).toEqual(['counted'])
    expect(run.methods).toEqual(['initialize', 'session/resume'])
  })

  it('skips the reopen after a prior exit and opens a replacement carrying history', async () => {
    const run = await openWithBreaker({ prior: 'exited' })
    expect(run.error).toBeUndefined()
    expect(run.methods).toEqual(['initialize', 'session/new'])
    expect(run.opened?.link).toMatchObject({
      replaces: { key: 'earlier-key', reason: 'restore-failed-catch-up', replacedAt: 42 }
    })
    expect(run.actions).toEqual(['skip-reopen'])
    expect(run.entry).toMatchObject({ cause: 'exited', count: 2 })
  })

  it('reopens once more after an outage and replaces in place when it persists', async () => {
    const run = await openWithBreaker({
      prior: 'outage',
      resume: (frame, agent) => outageAnswer(agent, frame)
    })
    expect(run.error).toBeUndefined()
    expect(run.methods.filter((method) => method === 'session/resume')).toHaveLength(3)
    expect(run.methods.at(-1)).toBe('session/new')
    expect(run.opened?.link?.replaces?.reason).toBe('restore-failed-catch-up')
    expect(run.actions).toEqual(['retry-saved', 'replace-in-place'])
  })

  it('clears the entry once the saved session reopens', async () => {
    const failures = createAcpReopenFailures(() => 1_000)
    const run = await openWithBreaker({ prior: 'outage', failures })
    expect(run.error).toBeUndefined()
    expect(run.methods).toEqual(['initialize', 'session/resume'])
    expect(run.entry).toBeUndefined()
  })

  it("counts a first outage and keeps the shared path's 'never' verdict", async () => {
    const run = await openWithBreaker({ resume: (frame, agent) => outageAnswer(agent, frame) })
    expect(run.error).toBeInstanceOf(AgentSessionStartFailure)
    expect(run.error).toMatchObject({ retry: 'never' })
    expect(savedSessionReopenFailed(run.error)).toBe(true)
    expect(run.entry).toMatchObject({ cause: 'outage', count: 1 })
  })

  it('bounds each reopen request, cancels it and never sends the deadline to the agent', async () => {
    const spec = { ...ANTIGRAVITY_LAUNCH_SPEC, reopenRecovery: { resumeTimeoutMs: 30 } }
    const run = await openWithBreaker({ spec, resume: () => {} })
    expect(run.error).toBeInstanceOf(AcpRequestTimeoutError)
    expect(run.entry).toMatchObject({ cause: 'timeout', count: 1 })
    expect(run.recovery).toEqual([
      expect.objectContaining({ action: 'counted', cause: 'timeout', timeoutMs: 30 })
    ])
    expect(run.methods).toContain('$/cancel_request')
    const resume = run.frames.find(({ method }) => method === 'session/resume')
    expect(JSON.stringify(resume?.params)).not.toContain('reopenTimeoutMs')
  })

  it('leaves a spec without the breaker on the shared path, adding only the mark', async () => {
    const spec = { ...ANTIGRAVITY_LAUNCH_SPEC, reopenRecovery: undefined }
    const outage = await openWithBreaker({
      spec,
      prior: 'timeout',
      resume: (frame, agent) => outageAnswer(agent, frame)
    })
    expect(outage.error).toMatchObject({ retry: 'never' })
    expect(savedSessionReopenFailed(outage.error)).toBe(true)
    expect(outage.methods.filter((method) => method === 'session/resume')).toHaveLength(3)
    expect(outage.actions).toEqual([])
    // The shared probe's start check still words an exit as a closed start, unmarked.
    const exited = await openWithBreaker({
      spec,
      resume: (_frame, _agent, connection) => connection.exit()
    })
    expect(exited.error).toBeInstanceOf(Error)
    expect(exited.error).not.toBeInstanceOf(AcpAgentExitedError)
    expect(savedSessionReopenFailed(exited.error)).toBe(false)
    expect(exited.entry).toBeUndefined()
  })

  it('never acts for a kept agent, even after a recorded failure', async () => {
    const run = await openWithBreaker({ prior: 'exited', kept: true })
    expect(run.methods).toEqual(['initialize', 'session/resume'])
    expect(run.actions).toEqual([])
  })

  it('records nothing when the start was abandoned while reopening', async () => {
    let abandoned = false
    const run = await openWithBreaker({
      abandoned: () => abandoned,
      resume: (_frame, _agent, connection) => {
        abandoned = true
        connection.exit()
      }
    })
    expect(run.error).toBeDefined()
    expect(savedSessionReopenFailed(run.error)).toBe(false)
    expect(run.entry).toBeUndefined()
  })

  it("tags and marks a breaker replacement's own failure and rethrows it untouched", async () => {
    const run = await openWithBreaker({
      prior: 'timeout',
      newSession: (frame, agent) => agent.fail(frame, -32603, 'replacement refused')
    })
    expect(run.error).toBeInstanceOf(AcpAgentError)
    expect(acpReplacementFailed(run.error)).toBe(true)
    expect(savedSessionReopenFailed(run.error)).toBe(true)
    expect(run.actions).toEqual(['skip-reopen', 'replacement-failed'])
  })

  it('never tags a replacement failure Orca caused', async () => {
    const run = await openWithBreaker({
      prior: 'timeout',
      newSession: (frame, agent, child) => {
        child.closeRequested = true
        agent.fail(frame, -32603, 'replacement refused')
      }
    })
    expect(acpReplacementFailed(run.error)).toBe(false)
    expect(savedSessionReopenFailed(run.error)).toBe(false)
    expect(run.actions).toEqual(['skip-reopen'])
  })

  // T6(a)/(a′): a relay that lost the outcome while reopening proves nothing about the saved session.
  for (const stamped of [true, false]) {
    it(`never counts a reopen whose relay lost the outcome (${stamped ? 'stamped on the error' : 'exit status only'})`, async () => {
      const run = await openWithBreaker({
        resume: (_frame, _agent, connection) => {
          connection.stampLostOutcome = stamped
          connection.exit({ code: null, signal: null, processless: false, outcomeLost: true })
        }
      })
      expect(run.error).toBeInstanceOf(Error)
      expect(savedSessionReopenFailed(run.error)).toBe(false)
      expect(acpReplacementFailed(run.error)).toBe(false)
      expect(run.entry).toBeUndefined()
      expect(run.actions).toEqual([])
      expect(run.methods).toEqual(['initialize', 'session/resume'])
    })
  }

  it('tags a replacement whose exit status alone records the lost outcome (T6(b′))', async () => {
    const run = await openWithBreaker({
      prior: 'timeout',
      newSession: (_frame, _agent, child) => {
        child.connection.stampLostOutcome = false
        child.connection.exit({ code: null, signal: null, processless: false, outcomeLost: true })
      }
    })
    expect(acpReplacementFailed(run.error)).toBe(true)
    expect(savedSessionReopenFailed(run.error)).toBe(false)
    expect(run.actions).toEqual(['skip-reopen'])
  })

  it('tags a replacement whose relay lost the outcome without marking or logging it', async () => {
    const run = await openWithBreaker({
      prior: 'timeout',
      newSession: (_frame, _agent, child) =>
        child.connection.exit({ code: null, signal: null, processless: false, outcomeLost: true })
    })
    expect(acpReplacementFailed(run.error)).toBe(true)
    expect(savedSessionReopenFailed(run.error)).toBe(false)
    expect(run.actions).toEqual(['skip-reopen'])
  })
})
