/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The session owns the plugin's whole relationship with someone else's cloud,
 * so its mistakes are not local. Retrying a rejected password locks a user out
 * of their own account; presenting a stale reading as current lets an
 * automation fire on a number from yesterday; and ignoring the cloud's own
 * control lockout means hammering a channel that is already refusing.
 */

import { Command } from '../../src/api/protocol'
import { buildTopics } from '../../src/api/topics'
import { NaviLinkSession, type ControlSpec } from '../../src/session'
import { CONTROL_LOCKOUT_MS, MAX_UNITS } from '../../src/settings'
import type { ChannelObservation, RefreshReason, ResolvedDevice, SessionMetrics } from '../../src/types'
import { AuthenticationError, CircuitBreakerError, ControlRejectedError } from '../../src/utils'
import {
  DEVICE_ID,
  FakeConnection,
  fakeRest,
  IDENTITY,
  listedDevice,
  MAC,
  tokens,
  type FakeRest,
} from '../helpers/cloud'
import channelStatusFrame from '../fixtures/ncb-240e.channelstatus.json'
import { fakeLogger } from '../helpers/hap'

const NOW = 1_700_000_000_000

const device: ResolvedDevice = {
  id: DEVICE_ID,
  name: 'Boiler',
  channel: 1,
  dhw: true,
  heating: false,
  power: false,
  recirculation: false,
  fault: false,
  dhwSensors: false,
  heatingSensors: false,
  outdoorSensor: false,
}

interface Built {
  session: NaviLinkSession
  connection: FakeConnection
  rest: FakeRest
  log: ReturnType<typeof fakeLogger>
  observed: { deviceId: string; observation: ChannelObservation; reason: RefreshReason }[]
  unreachable: unknown[]
  stale: string[]
  authentication: ('accepted' | 'rejected')[]
  setNow(value: number): void
}

function build(overrides: {
  rest?: FakeRest
  devices?: readonly ResolvedDevice[]
  statusIntervalSec?: number
  metrics?: SessionMetrics
  /** Called with each connection as it is created, before it connects. */
  onConnection?: (connection: FakeConnection) => void
} = {}): Built {
  const log = fakeLogger()
  const rest = overrides.rest ?? fakeRest()
  let connection: FakeConnection | undefined
  let now = NOW
  const authentication: Built['authentication'] = []

  const session = new NaviLinkSession({
    log,
    account: { email: 'someone@example.com', password: 'hunter2' },
    devices: overrides.devices ?? [device],
    statusIntervalSec: overrides.statusIntervalSec ?? 60,
    rest: rest.rest,
    createConnection: (options) => {
      connection = new FakeConnection(options)
      overrides.onConnection?.(connection)
      return connection.asConnection()
    },
    now: () => now,
    random: () => 0.5,
    onAuthentication: (result) => {
      authentication.push(result)
    },
    ...(overrides.metrics === undefined ? {} : { metrics: overrides.metrics }),
  })

  const observed: Built['observed'] = []
  const unreachable: unknown[] = []
  const stale: string[] = []
  session.onObservation((deviceId, observation, reason) => {
    observed.push({ deviceId, observation, reason })
  })
  session.onUnreachable((error) => unreachable.push(error))
  session.onStale((deviceId) => stale.push(deviceId))

  return {
    session,
    get connection() {
      if (connection === undefined) {
        throw new Error('no connection was created')
      }
      return connection
    },
    rest,
    log,
    observed,
    unreachable,
    stale,
    authentication,
    setNow: (value) => {
      now = value
    },
  }
}

/** Start a session and let sign-in, connect and the first request settle. */
async function started(overrides: Parameters<typeof build>[0] = {}): Promise<Built> {
  const built = build(overrides)
  built.session.start()
  await drain()
  return built
}

/** Let the session's promise chain run to quiescence. */
async function drain(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve()
  }
}

afterEach(() => {
  jest.useRealTimers()
})

describe('establishing a session', () => {
  it('signs in, lists, connects and then asks what the appliance is', async () => {
    const built = await started()
    expect(built.authentication).toEqual(['accepted'])
    expect(built.rest.calls.signIn).toHaveLength(1)
    expect(built.rest.calls.listDevices).toBe(1)
    expect(built.connection.connectCalls).toBe(1)
    // Channel info before status, because the status frame cannot be decoded
    // until the appliance has said which temperature scale it speaks.
    expect(built.connection.published[0]?.topic).toBe(buildTopics(IDENTITY).start)
    expect(built.log.calls.some((line) => line.includes('Boiler firmware 4352'))).toBe(true)
    expect(built.log.calls.some((line) => line.includes('\u2026E5F6'))).toBe(false)
    await built.session.stop()
  })

  it('masks the account in the log rather than naming it', async () => {
    const built = await started()
    const line = built.log.calls.find((entry) => entry.includes('signed in as'))
    expect(line).toBe('debug signed in as s\u2026e@example.com')
    expect(built.log.calls.some((entry) => entry.startsWith('info ') && entry.includes('signed in')))
      .toBe(false)
    expect(line).not.toContain('someone@example.com')
    await built.session.stop()
  })

  it('never puts the password in the log, at any level', async () => {
    const built = await started()
    expect(built.log.calls.some((line) => line.includes('hunter2'))).toBe(false)
    await built.session.stop()
  })

  it('subscribes to the gateway prefix, which is where answers actually arrive', async () => {
    const built = await started()
    expect(built.connection.subscribed)
      .toContain(`cmd/1/navilink-${MAC}/res/channelstatus`)
    await built.session.stop()
  })

  it('ignores a gateway the user did not configure', async () => {
    const rest = fakeRest({
      devices: [listedDevice(), listedDevice({ macAddress: 'ffffffffffff' })],
    })
    const built = await started({ rest })
    expect(built.connection.subscribed.some((topic) => topic.includes('ffffffffffff')))
      .toBe(false)
    await built.session.stop()
  })

  it('says so when a configured appliance is not on the account any more', async () => {
    const rest = fakeRest({ devices: [listedDevice({ macAddress: 'ffffffffffff' })] })
    const built = build({ rest })
    built.session.start()
    await drain()
    expect(built.log.calls.some((line) => line.includes('not on this account')))
      .toBe(true)
    await built.session.stop()
  })

  it('carries on without a firmware version rather than failing the session', async () => {
    const rest = fakeRest({ firmware: undefined })
    const built = await started({ rest })
    expect(built.connection.isConnected).toBe(true)
    expect(built.session.firmwareFor(DEVICE_ID)).toBeUndefined()
    await built.session.stop()
  })

  it('does not treat a refused first signature as an outage', async () => {
    const connections: FakeConnection[] = []
    const log = fakeLogger()
    const rest = fakeRest()
    const unreachable: unknown[] = []
    const session = new NaviLinkSession({
      log,
      account: { email: 'someone@example.com', password: 'hunter2' },
      devices: [device],
      statusIntervalSec: 60,
      rest: rest.rest,
      createConnection: (options) => {
        const connection = new FakeConnection(options)
        if (options.signHostWithPort !== true) {
          connection.failConnect = new Error('upgrade rejected')
        }
        connections.push(connection)
        return connection.asConnection()
      },
      now: () => NOW,
      random: () => 0.5,
    })
    session.onUnreachable((error) => unreachable.push(error))
    session.start()
    await drain()

    expect(connections).toHaveLength(2)
    expect(unreachable).toEqual([])
    expect(log.calls.some((line) => line.includes('Publish-subscribe (mqtt) up'))).toBe(true)
    await session.stop()
  })
})

describe('a rejected credential', () => {
  it('stops for good rather than retrying until the account locks', async () => {
    const rest = fakeRest()
    rest.failSignIn(new AuthenticationError(
      'NaviLink rejected the email address or password',
      { credentialsRejected: true },
    ))
    const built = build({ rest })
    built.session.start()
    await drain()

    expect(built.session.health().mqttState).toBe('auth-failed')
    expect(built.authentication).toEqual(['rejected'])
    expect(rest.calls.signIn).toHaveLength(1)
  })

  it('says once what the user has to do about it', async () => {
    const rest = fakeRest()
    rest.failSignIn(new AuthenticationError('NaviLink rejected the email address or password', {
      credentialsRejected: true,
    }))
    const built = build({ rest })
    built.session.start()
    await drain()
    const errors = built.log.calls.filter((line) => line.startsWith('error '))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('sign-in stopped')
  })

  it('treats an unrecognised failure as transient, so a cloud blip recovers', async () => {
    const rest = fakeRest()
    rest.failNextSignIn(new Error('socket hang up'))
    const built = build({ rest })
    built.session.start()
    await drain()
    expect(built.session.health().mqttState).not.toBe('auth-failed')
    expect(built.authentication).not.toContain('rejected')
    expect(built.unreachable).toHaveLength(1)
    await built.session.stop()
  })
})

/** Response fields that replace some of the recorded status frame's channel fields. */
function statusChannel(channel: Record<string, unknown>): Record<string, unknown> {
  const recorded = channelStatusFrame.response.channelStatus
  return { channelStatus: { ...recorded, channel: { ...recorded.channel, ...channel } } }
}

/** Channel fields that replace some of the recorded unit's own readings. */
function unitWith(fields: Record<string, unknown>): Record<string, unknown> {
  const recorded = channelStatusFrame.response.channelStatus.channel.unitInfo
  const [first, ...rest] = recorded.unitStatusList
  return { unitInfo: { ...recorded, unitStatusList: [{ ...first, ...fields }, ...rest] } }
}

describe('a status frame whose channel averages send 32', () => {
  it('shows the unit\'s own readings from the first frame, with nothing to explain', async () => {
    // The shape a firing NCB-240E sent right after a restart. Each probe tile
    // reported No Response and logged that its probe was missing.
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus(statusChannel({
      avgOutletTemp: 32,
      avgInletTemp: 32,
      avgSupplyTemp: 32,
      avgReturnTemp: 32,
    }))
    await drain()

    const observation = built.observed[0]?.observation
    expect(observation?.dhwOutlet).toBe(88)
    expect(observation?.dhwInlet).toBe(84)
    expect(observation?.heatSupply).toBe(95)
    expect(observation?.heatReturn).toBe(97)
    const line = built.log.calls.find((entry) => entry.includes(': status '))
    expect(line).toContain('out 88°F, in 84°F, flow 95°F, return 97°F')
    expect(line).not.toContain('kept earlier')
    expect(line).not.toContain('no reading')
    await built.session.stop()
  })
})

describe('a status frame without a water reading', () => {
  it('keeps the last real hot water readings through a frame that sends 32 for them', async () => {
    // Both copies of each probe, the channel average and the unit's own
    // reading. Taken at its word, such a frame takes two working probes away.
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    built.connection.deliverChannelStatus(statusChannel({
      avgOutletTemp: 32,
      avgInletTemp: 32,
      ...unitWith({ currentOutletTemp: 32, currentInletTemp: 32 }),
    }))
    await drain()

    expect(built.observed).toHaveLength(2)
    expect(built.observed[1]?.observation.dhwOutlet).toBe(88)
    expect(built.observed[1]?.observation.dhwInlet).toBe(84)
    await built.session.stop()
  })

  it('lets a probe go absent once its last reading is too old to count as current', async () => {
    // A probe that has really stopped reporting must not show its last value
    // for ever. The window is the one a live observation gets.
    const built = await started({ statusIntervalSec: 60 })
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    built.setNow(NOW + 3 * 60 * 1_000 + 1)
    built.connection.deliverChannelStatus(statusChannel({
      avgOutletTemp: 0,
      ...unitWith({ currentOutletTemp: 0 }),
    }))
    await drain()

    expect(built.observed[1]?.observation.dhwOutlet).toBeUndefined()
    await built.session.stop()
  })

  it('logs each status frame at debug, with what it kept and what the frame sent instead', async () => {
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    built.connection.deliverChannelStatus(statusChannel({
      avgInletTemp: 32,
      ...unitWith({ currentInletTemp: 32 }),
    }))
    await drain()

    const lines = built.log.calls.filter((line) => line.includes(': status '))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('status startup: power on')
    expect(lines[0]).toContain('out 88°F, in 84°F')
    expect(lines[1]).toContain('status push')
    expect(lines[1]).toContain('; kept earlier in (frame sent average 32, unit 32)')
    await built.session.stop()
  })

  it('logs what the frame sent for a probe with no reading', async () => {
    // At startup there is nothing to keep, so the line has to show both wire
    // values: that is what tells a placeholder from a probe that is not there.
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus(statusChannel({
      avgSupplyTemp: 32,
      ...unitWith({ currentSupplyTemp: 0 }),
    }))
    await drain()

    const line = built.log.calls.find((entry) => entry.includes(': status '))
    expect(line).toContain('flow -')
    expect(line).toContain('; no reading for flow (frame sent average 32, unit 0)')
    await built.session.stop()
  })
})

describe('observations', () => {
  it('decodes a status frame into an observation for the configured device', async () => {
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()

    expect(built.observed).toHaveLength(1)
    expect(built.observed[0]?.deviceId).toBe(DEVICE_ID)
    expect(built.observed[0]?.observation.family).toBe('NCB')
    expect(built.observed[0]?.reason).toBe('startup')
    await built.session.stop()
  })

  it('labels a later unsolicited frame as a push', async () => {
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    built.connection.deliverChannelStatus()
    await drain()

    expect(built.observed.map((entry) => entry.reason)).toEqual(['startup', 'push'])
    await built.session.stop()
  })

  it('says so when a configured channel is not on the gateway', async () => {
    const built = await started({
      devices: [{ ...device, id: `${MAC}:2`, channel: 2 }],
    })
    built.connection.deliverChannelInfo()
    await drain()

    expect(built.log.calls.some((line) => (
      line.includes('channel 2') && line.includes('not on gateway')
    ))).toBe(true)
    await built.session.stop()
  })

  it('logs family= once the gateway has described the channel', async () => {
    const built = await started()
    built.connection.deliverChannelInfo()
    await drain()

    const family = built.log.calls.find((line) => line.includes('family=NCB'))
    expect(family).toBe('info Boiler channel 1 family=NCB')
    built.log.calls.length = 0
    built.connection.deliverChannelInfo()
    await drain()
    expect(built.log.calls.filter((line) => line.startsWith('info ') && line.includes('family=')))
      .toEqual([])
    expect(built.log.calls.some((line) => line === 'debug Boiler channel 1 family=NCB')).toBe(true)
    await built.session.stop()
  })

  it('warns when the cloud says the gateway is offline', async () => {
    const rest = fakeRest({ devices: [listedDevice({ connected: 0 })] })
    const built = await started({ rest })

    expect(built.log.calls.some((line) => line.includes('cloud reports offline')))
      .toBe(true)
    await built.session.stop()
  })

  it('drops observations as soon as the session is unreachable', async () => {
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    expect(built.session.observationFor(DEVICE_ID)).toBeDefined()

    built.connection.drop()
    await drain()

    expect(built.session.observationFor(DEVICE_ID)).toBeUndefined()
    expect(built.unreachable.length).toBeGreaterThan(0)
    await built.session.stop()
  })

  it('asks for the channel description when a status frame arrives undescribed', async () => {
    const built = await started()
    built.connection.deliverChannelStatus()
    await drain()
    const starts = built.connection.published
      .filter((entry) => entry.topic === buildTopics(IDENTITY).start)
    // One at startup, one prompted by the orphan status frame.
    expect(starts).toHaveLength(2)
    expect(built.observed).toHaveLength(0)
    await built.session.stop()
  })

  it('stops presenting a reading once it is too old to be current', async () => {
    const built = await started({ statusIntervalSec: 60 })
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    expect(built.session.observationFor(DEVICE_ID)).toBeDefined()

    // Far enough past the poll interval that the last frame is history, not
    // state. An automation firing on it would be acting on yesterday.
    built.setNow(NOW + 60_000 * 20)
    expect(built.session.observationFor(DEVICE_ID)).toBeUndefined()
    await built.session.stop()
  })

  it('does not treat an optimistic write as a fresh reading', async () => {
    const built = await started({ statusIntervalSec: 60 })
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    built.session.applyOptimisticWrite(DEVICE_ID, { dhwSetpoint: 130 })
    built.setNow(NOW + 60_000 * 4)
    expect(built.session.observationFor(DEVICE_ID)).toBeUndefined()
    await built.session.stop()
  })

  it('notifies after a poll when the last frame is now too old', async () => {
    const polls: Array<() => void> = []
    const realSetInterval = global.setInterval.bind(global)
    jest.spyOn(global, 'setInterval').mockImplementation((handler, ms) => {
      if (ms === 60_000) {
        polls.push(handler as () => void)
        const handle = { unref() { return this } }
        return handle as unknown as ReturnType<typeof setInterval>
      }
      return realSetInterval(handler, ms as number)
    })
    const built = await started({ statusIntervalSec: 60 })
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    built.setNow(NOW + 60_000 * 4)
    expect(polls).toHaveLength(1)
    polls[0]!()
    await drain()
    expect(built.stale).toContain(DEVICE_ID)
    await built.session.stop()
    jest.restoreAllMocks()
  })

  it('counts a poll cycle as ok when every status request is sent', async () => {
    const polls: Array<() => void> = []
    const cycles: { ok: number; failed: number }[] = []
    const realSetInterval = global.setInterval.bind(global)
    jest.spyOn(global, 'setInterval').mockImplementation((handler, ms) => {
      if (ms === 60_000) {
        polls.push(handler as () => void)
        const handle = { unref() { return this } }
        return handle as unknown as ReturnType<typeof setInterval>
      }
      return realSetInterval(handler, ms as number)
    })
    const built = await started({
      statusIntervalSec: 60,
      metrics: {
        apiRequest() {},
        mqttReconnect() {},
        pollCycle(ok, failed) { cycles.push({ ok, failed }) },
        command() {},
        sessionRefresh() {},
        push() {},
      },
    })
    built.connection.deliverChannelInfo()
    await drain()
    polls[0]!()
    await drain()
    expect(cycles).toEqual([{ ok: 1, failed: 0 }])
    await built.session.stop()
    jest.restoreAllMocks()
  })

  it('counts a poll cycle as failed when a status request is refused', async () => {
    const polls: Array<() => void> = []
    const cycles: { ok: number; failed: number }[] = []
    const realSetInterval = global.setInterval.bind(global)
    jest.spyOn(global, 'setInterval').mockImplementation((handler, ms) => {
      if (ms === 60_000) {
        polls.push(handler as () => void)
        const handle = { unref() { return this } }
        return handle as unknown as ReturnType<typeof setInterval>
      }
      return realSetInterval(handler, ms as number)
    })
    const built = await started({
      statusIntervalSec: 60,
      metrics: {
        apiRequest() {},
        mqttReconnect() {},
        pollCycle(ok, failed) { cycles.push({ ok, failed }) },
        command() {},
        sessionRefresh() {},
        push() {},
      },
    })
    built.connection.deliverChannelInfo()
    await drain()
    built.connection.failPublish = new Error('publish refused')
    polls[0]!()
    await drain()
    expect(cycles).toEqual([{ ok: 0, failed: 1 }])
    await built.session.stop()
    jest.restoreAllMocks()
  })

  it('ignores a frame it does not recognise rather than logging a fault for it', async () => {
    const built = await started()
    // The gateway publishes several frame types nobody here has needed. One
    // arriving must not produce a warning on every push.
    built.connection.deliver(`cmd/1/navilink-${MAC}/res/somethingelse`, { hello: true })
    expect(built.log.calls.some((line) => line.startsWith('warn '))).toBe(false)
    expect(built.observed).toHaveLength(0)
    await built.session.stop()
  })

  it('reports an optimistic write so the tile settles before the appliance answers', async () => {
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    built.observed.length = 0

    const observedAt = built.session.observationFor(DEVICE_ID)?.observedAt
    built.setNow(NOW + 5_000)
    built.session.applyOptimisticWrite(DEVICE_ID, { dhwSetpoint: 130 })
    expect(built.observed).toHaveLength(1)
    expect(built.observed[0]?.reason).toBe('post-set')
    expect(built.observed[0]?.observation.dhwSetpoint).toBe(130)
    expect(built.observed[0]?.observation.observedAt).toBe(observedAt)
    await built.session.stop()
  })

  it('does not invent state when an optimistic write arrives before any frame', async () => {
    const built = await started()
    built.session.applyOptimisticWrite(DEVICE_ID, { dhwSetpoint: 130 })
    expect(built.observed).toHaveLength(0)
    await built.session.stop()
  })
})

describe('publishing control', () => {
  const powerSpec: ControlSpec = {
    command: Command.POWER,
    what: 'a power change',
    build: (input) => ({
      topic: input.topics.control,
      payload: JSON.stringify({ request: { control: { mode: 'power' } } }),
    }),
  }

  async function ready(): Promise<Built> {
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    return built
  }

  it('publishes to the control topic and then asks for the new state', async () => {
    const built = await ready()
    const before = built.connection.published.length
    await built.session.publishControl(DEVICE_ID, powerSpec)

    const after = built.connection.published.slice(before)
    expect(after[0]?.topic).toBe(buildTopics(IDENTITY).control)
    // A PUBACK only means the broker has it. Asking closes the loop in a
    // second rather than at the next poll.
    expect(after[1]?.topic).toBe(buildTopics(IDENTITY).statusRequest)
    await built.session.stop()
  })

  it('does not fail the write when the follow-up status request fails', async () => {
    const built = await ready()
    const original = built.connection.publish.bind(built.connection)
    built.connection.publish = (topic: string, payload: string): Promise<void> => {
      if (topic === buildTopics(IDENTITY).statusRequest) {
        return Promise.reject(new Error('status ask failed'))
      }
      return original(topic, payload)
    }

    await expect(built.session.publishControl(DEVICE_ID, powerSpec)).resolves.toBeUndefined()
    await built.session.stop()
  })

  it('refuses a command for a device that is not connected', async () => {
    const built = build()
    await expect(built.session.publishControl(DEVICE_ID, powerSpec))
      .rejects.toThrow(ControlRejectedError)
  })

  it('refuses a device id that is not one of ours', async () => {
    const built = await ready()
    await expect(built.session.publishControl('nonsense', powerSpec))
      .rejects.toThrow(ControlRejectedError)
    await built.session.stop()
  })

})

describe('the cloud control lockout', () => {
  const spec: ControlSpec = {
    command: Command.POWER,
    what: 'a power change',
    build: (input) => ({ topic: input.topics.control, payload: '{}' }),
  }

  async function ready(): Promise<Built> {
    const built = await started()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    return built
  }

  it('stops sending after the appliance refuses one for arriving too soon', async () => {
    const built = await ready()
    built.connection.deliverControlFailure(2)
    await expect(built.session.publishControl(DEVICE_ID, spec))
      .rejects.toThrow(/rate limited/)
    await built.session.stop()
  })

  it('warns, because a control that silently did nothing is undiagnosable', async () => {
    const built = await ready()
    built.connection.deliverControlFailure(2)
    expect(built.log.calls.some((line) => line.includes('rate limited'))).toBe(true)
    await built.session.stop()
  })

  it('starts sending again once the lockout has passed', async () => {
    const built = await ready()
    built.connection.deliverControlFailure(2)
    built.setNow(NOW + CONTROL_LOCKOUT_MS + 1)
    await expect(built.session.publishControl(DEVICE_ID, spec)).resolves.toBeUndefined()
    await built.session.stop()
  })

  it('reports an unfamiliar refusal with its number rather than guessing', async () => {
    const built = await ready()
    built.connection.deliverControlFailure(7)
    expect(built.log.calls.some((line) => line.includes('failCode 7'))).toBe(true)
    // Not a lockout: only code 2 has an established meaning, and pausing on a
    // code we cannot read would be inventing a rule.
    await expect(built.session.publishControl(DEVICE_ID, spec)).resolves.toBeUndefined()
    await built.session.stop()
  })
})

describe('shutting down', () => {
  it('closes the connection and stops the timers', async () => {
    const built = await started()
    await built.session.stop()
    expect(built.connection.closeCalls).toBeGreaterThanOrEqual(1)
    expect(built.connection.isConnected).toBe(false)
  })

  it('does nothing on a second start', async () => {
    const built = await started()
    built.session.start()
    await drain()
    expect(built.rest.calls.signIn).toHaveLength(1)
    await built.session.stop()
  })
})

describe('credential lifetime', () => {
  it('re-establishes before the credentials expire rather than after', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const rest = fakeRest({ tokens: tokens({ expiresAt: NOW + 3_600_000 }) })
    const built = build({ rest })
    built.session.start()
    await drain()
    expect(rest.calls.signIn).toHaveLength(1)

    // Past the refresh margin but well inside the credential lifetime, which
    // is the whole point: an expiry we do not control would drop the
    // connection in the middle of the night.
    jest.advanceTimersByTime(3_600_000)
    await drain()

    expect(rest.calls.signIn.length).toBeGreaterThan(1)
    // A close this session asked for is not an outage: no backoff, no
    // unreachable, no second boot log.
    expect(built.unreachable).toEqual([])
    expect(built.log.calls.filter((line) => line.startsWith('info ') && line.includes('firmware')))
      .toHaveLength(1)
    expect(built.log.calls.filter((line) => (
      line.startsWith('info ') && line.includes('Publish-subscribe (mqtt) up')
    ))).toHaveLength(1)
    expect(built.log.calls.some((line) => line.includes('reconnect in'))).toBe(false)

    // `stop` waits a beat for the DISCONNECT to reach the broker, and under
    // fake timers that beat has to be granted explicitly or the test hangs.
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })
})

describe('an unexpected drop', () => {
  it('treats a broker close as an outage and says it is reconnecting', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = build()
    built.session.start()
    await drain()
    built.log.calls.length = 0

    built.connection.drop()
    await drain()

    expect(built.unreachable).toHaveLength(1)
    // Full jitter above a one-second floor: with the random draw pinned at
    // 0.5, the first retry waits 1.5s, which the log rounds to 2s.
    expect(built.log.calls.some((line) => line === 'info reconnect in 2s')).toBe(true)

    jest.advanceTimersByTime(1_500)
    await drain()

    expect(built.log.calls.some((line) => line === 'info Publish-subscribe (mqtt) up')).toBe(true)

    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })

  it('waits out a REST circuit-breaker cooldown without a session-failed line', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const rest = fakeRest()
    rest.failNextSignIn(new CircuitBreakerError(2_000))
    const built = build({ rest })
    built.session.start()
    await drain()

    expect(built.unreachable).toHaveLength(1)
    expect(built.log.calls.some((line) => line.includes('session failed'))).toBe(false)
    expect(built.log.calls.some((line) => line === 'info reconnect in 2s')).toBe(true)

    jest.advanceTimersByTime(2_000)
    await drain()
    expect(rest.calls.signIn.length).toBeGreaterThan(1)

    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })
})

describe('reconnect backoff', () => {
  /** Drop the live connection and return the reconnect line it produced. */
  async function dropAndRead(built: Built): Promise<string | undefined> {
    built.log.calls.length = 0
    built.connection.drop()
    await drain()
    const line = built.log.calls.find((entry) => entry.startsWith('info reconnect in'))
    jest.advanceTimersByTime(600_000)
    await drain()
    return line
  }

  it('keeps backing off when the broker drops every session straight after accepting it', async () => {
    // The clock does not move, so every session ends the instant it began.
    // Resetting the backoff on each connect made this a full sign-in every
    // second or two, forever, and every one of those sign-ins succeeded.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = build()
    built.session.start()
    await drain()

    const lines: (string | undefined)[] = []
    for (let index = 0; index < 4; index += 1) {
      lines.push(await dropAndRead(built))
    }

    expect(lines).toEqual([
      'info reconnect in 2s',
      'info reconnect in 3s',
      'info reconnect in 5s',
      'info reconnect in 9s',
    ])
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })

  it('starts from the shortest delay again once a session has stayed up', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = build()
    built.session.start()
    await drain()

    built.setNow(NOW + 120_000)
    const first = await dropAndRead(built)
    built.setNow(NOW + 240_000)
    const second = await dropAndRead(built)

    expect([first, second]).toEqual(['info reconnect in 2s', 'info reconnect in 2s'])
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })
})

describe('a status frame that arrives before its description', () => {
  it('catches a failed request for the description instead of leaving it unhandled', async () => {
    // This runs from a socket event with nothing awaiting it. An unhandled
    // rejection here ends the Homebridge process; Jest fails the test on one.
    const built = await started()
    built.connection.failPublish = new Error('broker went away')
    built.connection.deliverChannelStatus()
    await drain()
    await new Promise((resolve) => setImmediate(resolve))

    expect(built.log.calls).toContain('debug channelinfo request failed: broker went away')
    built.connection.failPublish = undefined
    await built.session.stop()
  })
})

describe('control commands that arrive together', () => {
  const spec: ControlSpec = {
    command: Command.POWER,
    what: 'a power change',
    build: (input) => ({ topic: input.topics.control, payload: '{}' }),
  }

  async function ready(): Promise<Built> {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = build()
    built.session.start()
    await drain()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    return built
  }

  it('sends them a second apart, not two in the same instant', async () => {
    const built = await ready()
    const sends = [1, 2, 3].map(() => built.session.publishControl(DEVICE_ID, spec))
    await drain()
    expect(built.connection.controlFrames).toHaveLength(1)

    jest.advanceTimersByTime(1_000)
    await drain()
    expect(built.connection.controlFrames).toHaveLength(2)

    jest.advanceTimersByTime(1_000)
    await drain()
    expect(built.connection.controlFrames).toHaveLength(3)

    await Promise.all(sends)
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })

  it('remembers a lockout across a credential refresh', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const rest = fakeRest({ tokens: tokens({ expiresAt: NOW + 3_600_000 }) })
    const built = build({ rest })
    built.session.start()
    await drain()
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()

    built.connection.deliverControlFailure(2)
    jest.advanceTimersByTime(3_600_000)
    await drain()
    expect(rest.calls.signIn.length).toBeGreaterThan(1)
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()

    await expect(built.session.publishControl(DEVICE_ID, spec)).rejects.toThrow(/rate limited/)
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })
})

describe('a sign-in that fails after the socket opened', () => {
  it('closes that socket rather than leaving it running through the backoff', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = build({
      onConnection: (connection) => {
        connection.failPublish = new Error('the channelinfo request timed out')
      },
    })
    built.session.start()
    await drain()

    expect(built.log.calls.some((line) => line.startsWith('warn session failed'))).toBe(true)
    expect(built.connection.closeCalls).toBe(1)
    expect(built.connection.isConnected).toBe(false)
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })
})

describe('stopping', () => {
  it('wakes the loop that is waiting on the session, so it can end', async () => {
    const built = await started()
    await built.session.stop()
    // White-box on purpose: the loop's wait is the one thing stop has to
    // release, and nothing outside the session can see it.
    expect((built.session as unknown as { sessionEnded?: unknown }).sessionEnded).toBeUndefined()
  })
})

describe('a configuration that names no gateway on the account', () => {
  const elsewhere = (): FakeRest => fakeRest({ devices: [listedDevice({ macAddress: 'f6e5d4c3b2a1' })] })

  it('says so once, not on every retry, and keeps trying', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const rest = elsewhere()
    const built = build({ rest })
    built.session.start()
    await drain()
    for (let index = 0; index < 3; index += 1) {
      jest.advanceTimersByTime(3_600_000)
      await drain()
    }

    const warned = built.log.calls.filter((line) => (
      line.startsWith('warn ') && line.includes('no gateway matching')
    ))
    expect(warned).toHaveLength(1)
    expect(built.log.calls.filter((line) => line === 'warn Boiler: not on this account'))
      .toHaveLength(1)
    expect(rest.calls.signIn.length).toBeGreaterThan(3)
    // Reported to the platform once too, or its hourly outage warning would
    // repeat for as long as the configuration stays wrong.
    expect(built.unreachable).toHaveLength(1)
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })

  it('backs off further than it would for an outage', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = build({ rest: elsewhere() })
    built.session.start()
    await drain()
    for (let index = 0; index < 12; index += 1) {
      jest.advanceTimersByTime(3_600_000)
      await drain()
    }

    const seconds = built.log.calls
      .filter((line) => line.startsWith('info reconnect in'))
      .map((line) => Number(/(\d+)s$/.exec(line)?.[1]))
    expect(Math.max(...seconds)).toBeGreaterThan(300)
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })
})

describe('a gateway the cloud lists as offline', () => {
  it('warns once while it stays offline across credential refreshes', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const rest = fakeRest({
      devices: [listedDevice({ connected: 1 })],
      tokens: tokens({ expiresAt: NOW + 3_600_000 }),
    })
    const built = build({ rest })
    built.session.start()
    await drain()
    for (let index = 0; index < 2; index += 1) {
      jest.advanceTimersByTime(3_600_000)
      await drain()
    }

    expect(rest.calls.signIn.length).toBeGreaterThan(2)
    expect(built.log.calls.filter((line) => line.startsWith('warn ') && line.includes('cloud reports offline')))
      .toHaveLength(1)
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  })
})

describe('frames that are not the expected shape', () => {
  it('reads a refusal frame that is not an object without throwing', async () => {
    const built = await started()
    expect(() => built.connection.deliver(`cmd/1/navilink-${MAC}/res/controlfail`, null)).not.toThrow()
    expect(built.log.calls).toContain('warn Boiler: control refused')
    await built.session.stop()
  })

  it('never asks for more units than the cap, whatever the description claims', async () => {
    const built = await started()
    built.connection.deliver(`cmd/1/navilink-${MAC}/res/channelinfo`, {
      response: {
        channelInfo: {
          channelList: [{ channelNumber: 1, channel: { unitCount: 1_000_000, temperatureType: 2, unitType: 2 } }],
        },
      },
    })
    await drain()

    const statusRequests = built.connection.published
      .filter((entry) => entry.topic === buildTopics(IDENTITY).statusRequest)
      .map((entry) => JSON.parse(entry.payload) as { request: { status: { unitNumberEnd: number } } })
    expect(statusRequests.length).toBeGreaterThan(0)
    for (const request of statusRequests) {
      expect(request.request.status.unitNumberEnd).toBeLessThanOrEqual(MAX_UNITS)
    }
    await built.session.stop()
  })
})
