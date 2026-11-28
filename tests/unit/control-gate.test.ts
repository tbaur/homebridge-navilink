/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The gate is what stands between a HomeKit scene and the cloud's control
 * lockout. A scene touches several tiles at once; if the gate lets two of
 * those commands leave together, the cloud refuses one and locks the gateway
 * for every command after it.
 */

import { ControlGate } from '../../src/control-gate'
import { ControlRejectedError } from '../../src/utils'

/** A gate on a clock the test moves by hand, recording when each send leaves. */
interface GateHarness {
  gate: ControlGate
  sent: number[]
  send(mac: string): Promise<void>
  advance(ms: number): Promise<void>
  /** Move the wall clock without any time passing for the timers. */
  stepClock(ms: number): void
}

function build(): GateHarness {
  let now = 1_000_000
  const sleepers: { until: number; resolve: () => void }[] = []
  const gate = new ControlGate({
    now: () => now,
    spacingMs: 1_000,
    lockoutMs: 30_000,
    sleep: (ms) => {
      let wake = (): void => {}
      const promise = new Promise<void>((resolve) => {
        wake = resolve
        sleepers.push({ until: now + ms, resolve })
      })
      return { promise, interrupt: () => wake() }
    },
  })
  const sent: number[] = []
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 10; index += 1) {
      await Promise.resolve()
    }
  }
  return {
    gate,
    sent,
    send: async (mac) => {
      await gate.acquire(mac)
      sent.push(now)
    },
    stepClock: (ms) => {
      now += ms
    },
    advance: async (ms) => {
      now += ms
      for (const sleeper of sleepers.filter((entry) => entry.until <= now)) {
        sleepers.splice(sleepers.indexOf(sleeper), 1)
        sleeper.resolve()
      }
      await flush()
    },
  }
}

describe('spacing', () => {
  it('lets the first command go at once', async () => {
    const built = build()
    await built.send('a1b2c3d4e5f6')
    expect(built.sent).toHaveLength(1)
  })

  it('queues commands that arrive together instead of sending them together', async () => {
    // The scene case: one command, then two more a moment later. Reading the
    // last send time and writing it only after the wait let the two queued
    // ones leave in the same instant.
    const built = build()
    await built.send('a1b2c3d4e5f6')
    await built.advance(100)
    const second = built.send('a1b2c3d4e5f6')
    const third = built.send('a1b2c3d4e5f6')
    await built.advance(900)
    await built.advance(1_000)
    await Promise.all([second, third])

    expect(built.sent).toHaveLength(3)

    const gaps = built.sent.slice(1).map((at, index) => at - (built.sent[index] ?? at))
    expect(gaps.every((gap) => gap >= 1_000)).toBe(true)
  })

  it('spaces each gateway on its own', async () => {
    const built = build()
    await built.send('a1b2c3d4e5f6')
    await built.send('f6e5d4c3b2a1')
    expect(built.sent).toHaveLength(2)
  })
})

describe('lockout', () => {
  it('refuses while the cloud has locked the gateway out, and says for how long', async () => {
    const built = build()
    built.gate.lock('a1b2c3d4e5f6')
    await expect(built.send('a1b2c3d4e5f6')).rejects.toThrow(ControlRejectedError)
    await expect(built.send('a1b2c3d4e5f6')).rejects.toThrow('retry in 30s')
  })

  it('refuses a queued command when the lockout arrives while it waits', async () => {
    const built = build()
    await built.send('a1b2c3d4e5f6')
    const queued = built.send('a1b2c3d4e5f6')
    built.gate.lock('a1b2c3d4e5f6')
    await built.advance(1_000)
    await expect(queued).rejects.toThrow(/rate limited/)
  })

  it('sends again once the lockout has passed', async () => {
    const built = build()
    built.gate.lock('a1b2c3d4e5f6')
    await built.advance(30_000)
    await built.send('a1b2c3d4e5f6')
    expect(built.sent).toHaveLength(1)
  })
})

describe('the clock stepping backwards', () => {
  it('does not make the next command wait for the size of the step', async () => {
    // Slots are wall-clock times. An NTP correction of an hour used to leave
    // the next slot an hour in the future, and the next command waited for it.
    const built = build()
    await built.send('a1b2c3d4e5f6')
    built.stepClock(-3_600_000)
    const next = built.send('a1b2c3d4e5f6')
    await built.advance(1_000)
    await next
    expect(built.sent).toHaveLength(2)
  })

  it('keeps a lockout running for the time it had left', async () => {
    const built = build()
    built.gate.lock('a1b2c3d4e5f6')
    built.stepClock(-3_600_000)
    await expect(built.send('a1b2c3d4e5f6')).rejects.toThrow('retry in 30s')
  })
})

describe('closing', () => {
  it('ends a queued command at once instead of letting it wait out its slot', async () => {
    const built = build()
    await built.send('a1b2c3d4e5f6')
    const queued = built.send('a1b2c3d4e5f6')
    built.gate.close()
    await expect(queued).rejects.toThrow('session stopped')
    expect(built.sent).toHaveLength(1)
  })

  it('refuses anything new', async () => {
    const built = build()
    built.gate.close()
    await expect(built.send('a1b2c3d4e5f6')).rejects.toThrow(ControlRejectedError)
  })
})
