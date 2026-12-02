import { afterEach, describe, expect, it, vi } from 'vitest'
import { StructuredAgentSessionStartupAttempts } from './structured-agent-session-startup-attempt'
import {
  STRUCTURED_AGENT_SESSION_STARTUP_EXIT_GRACE_MS,
  type StructuredAgentSessionStartupAttempt
} from './structured-agent-session-startup-attempt-contract'

const SESSION = 'chat-1'
const CHILD = { generation: 'g1', fence: 1 }

afterEach(() => {
  vi.useRealTimers()
})

function attempts(options: { ending?: boolean; ceilingMs?: number } = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let now = 0
  const cameUp: string[] = []
  const breaches: string[] = []
  const expiries: string[] = []
  const settled: unknown[] = []
  let rootExit = () => {}
  const tracker = new StructuredAgentSessionStartupAttempts({
    now: () => now,
    limits: { ceilingMs: options.ceilingMs ?? 600_000 },
    expire: ({ sessionId }) => expiries.push(sessionId),
    settled: (measured) => settled.push(measured),
    breach: ({ sessionId }) => breaches.push(sessionId),
    becameReady: (sessionId) => cameUp.push(sessionId),
    ending: () => options.ending === true
  })
  const { ended } = tracker.begin(SESSION, 'attempt-1')
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tracking reads only the attempt id, its agent and its root-exit hook.
  const attempt = {
    attemptId: 'attempt-1',
    identity: { sessionId: SESSION, agent: 'antigravity' },
    events: {
      onRootExit: (listener: () => void) => {
        rootExit = listener
        return () => {}
      }
    }
  } as unknown as StructuredAgentSessionStartupAttempt
  tracker.track(SESSION, attempt)
  const advance = (ms: number) => {
    now += ms
    vi.advanceTimersByTime(ms)
  }
  return {
    tracker,
    ended,
    cameUp,
    breaches,
    expiries,
    settled,
    advance,
    exit: () => rootExit()
  }
}

describe('a start that came up in this process (T5)', () => {
  it('is noted once it settles ready, independent of measurement', async () => {
    const { tracker, ended, cameUp } = attempts()
    tracker.published(SESSION, 'attempt-1', { ...CHILD, phase: 'starting' })
    tracker.ready(SESSION, CHILD)
    expect(await ended).toBe('ready')
    expect(cameUp).toEqual([SESSION])
  })

  it('is noted even when no spawn was measured, so the start reports no timing', async () => {
    const { tracker, ended, cameUp, settled } = attempts()
    tracker.published(SESSION, 'attempt-1', { ...CHILD, phase: 'ready' })
    expect(await ended).toBe('ready')
    expect(cameUp).toEqual([SESSION])
    expect(settled).toEqual([])
  })

  it('is not noted for a start that ended or was released', async () => {
    const failed = attempts()
    failed.tracker.published(SESSION, 'attempt-1', { ...CHILD, phase: 'starting' })
    failed.tracker.released(SESSION, CHILD)
    expect(await failed.ended).toBe('ended')
    expect(failed.cameUp).toEqual([])
  })

  it('is not noted for an expired start whose child publishes ready', async () => {
    const { tracker, ended, cameUp, expiries, advance } = attempts({ ceilingMs: 1_000 })
    advance(1_000)
    expect(expiries).toEqual([SESSION])
    tracker.published(SESSION, 'attempt-1', { ...CHILD, phase: 'ready' })
    expect(await ended).toBe('ended')
    expect(cameUp).toEqual([])
  })
})

describe('the exit grace while the host still settles the start (H2)', () => {
  it('lets a recorded ending answer the grace, so only the ceiling still bounds the start', () => {
    const { tracker, breaches, expiries, advance, exit } = attempts({
      ending: true,
      ceilingMs: 60_000
    })
    tracker.published(SESSION, 'attempt-1', { ...CHILD, phase: 'starting' })
    exit()
    advance(STRUCTURED_AGENT_SESSION_STARTUP_EXIT_GRACE_MS + 1)
    expect(breaches).toEqual([])
    expect(tracker.isOpen(SESSION)).toBe(true)
    advance(60_000)
    expect(expiries).toEqual([SESSION])
  })

  it('breaches the contract when the adapter recorded nothing within the grace', async () => {
    const { tracker, ended, breaches, advance, exit } = attempts()
    tracker.published(SESSION, 'attempt-1', { ...CHILD, phase: 'starting' })
    exit()
    advance(STRUCTURED_AGENT_SESSION_STARTUP_EXIT_GRACE_MS)
    expect(breaches).toEqual([SESSION])
    expect(await ended).toBe('ended')
  })
})
