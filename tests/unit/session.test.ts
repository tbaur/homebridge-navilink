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
import { buildTopics, responseTopic } from '../../src/api/topics'
import { NaviLinkSession, type ControlSpec } from '../../src/session'
import {
  CONTROL_LOCKOUT_MS,
  CONTROL_RATE_LIMIT_MS,
  FOREIGN_COMMAND_RECHECK_MS,
  FOREIGN_COMMAND_REFRESH_MS,
  MAX_UNITS,
  SCHEDULE_WRITE_RECHECK_MS,
} from '../../src/settings'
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
import channelInfoFrame from '../fixtures/ncb-240e.channelinfo.json'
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
  recirculationSchedule: false,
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
    // The status poll, and the check for an appliance that has not described itself.
    expect(polls).toHaveLength(2)
    for (const poll of polls) {
      poll()
    }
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
})

describe('an appliance that has not described itself', () => {
  /** How many times the session has asked for a channel description. */
  const asks = (built: Built): number => (
    built.connection.published.filter((entry) => entry.topic === buildTopics(IDENTITY).start).length
  )

  /** The recorded description, with every channel reporting this temperature type. */
  function withScale(temperatureType: number): Record<string, unknown> {
    const { channelInfo } = channelInfoFrame.response
    return {
      channelInfo: {
        ...channelInfo,
        channelList: channelInfo.channelList.map((entry) => ({
          ...entry,
          channel: { ...entry.channel, temperatureType },
        })),
      },
    }
  }

  async function waiting(overrides: Parameters<typeof build>[0] = {}): Promise<Built> {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    return started({ statusIntervalSec: 120, ...overrides })
  }

  async function pass(ms: number): Promise<void> {
    jest.advanceTimersByTime(ms)
    await drain()
  }

  /** Stopping waits on a timer, which only moves when it is told to. */
  async function stop(built: Built): Promise<void> {
    const stopping = built.session.stop()
    jest.advanceTimersByTime(100)
    await stopping
  }

  it('is asked again until it answers, as after a power cut that Homebridge comes back from first', async () => {
    const built = await waiting()
    expect(asks(built)).toBe(1)

    await pass(120_000)
    await pass(120_000)
    expect(asks(built)).toBe(3)

    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    expect(built.session.observationFor(DEVICE_ID)).toBeDefined()
    await pass(120_000)
    expect(asks(built)).toBe(3)
    await stop(built)
  })

  it('is asked again when it answered before it knew its own temperature scale', async () => {
    const built = await waiting()
    built.connection.deliverChannelInfo(withScale(0))
    built.connection.deliverChannelStatus()
    await drain()
    expect(built.session.observationFor(DEVICE_ID)).toBeUndefined()

    await pass(120_000)
    expect(asks(built)).toBe(2)
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    expect(built.session.observationFor(DEVICE_ID)).toBeDefined()
    await stop(built)
  })

  it('does not wait an hour because status is polled hourly', async () => {
    const built = await waiting({ statusIntervalSec: 3_600 })
    await pass(120_000)
    expect(asks(built)).toBe(2)
    await stop(built)
  })

  it('says why the tiles are not working, once', async () => {
    const built = await waiting()
    await pass(120_000)
    await pass(120_000)
    const said = built.log.calls.filter((line) => line.startsWith('warn ') && line.includes('has not described itself'))
    expect(said).toEqual(['warn Boiler: has not described itself yet; asking again every 120s'])
    await stop(built)
  })

  it('leaves no timer behind when the session stops', async () => {
    const built = await waiting()
    await stop(built)
    expect(jest.getTimerCount()).toBe(0)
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

describe('a change made by another client', () => {
  const topics = buildTopics(IDENTITY)
  const appCommand = {
    clientID: 'NAVILINK-APP',
    request: { command: Command.DHW_TEMPERATURE, control: { channelNumber: 1, mode: 'DHWTemperature', param: [120] } },
  }

  async function ready(overrides: Parameters<typeof build>[0] = {}): Promise<Built> {
    const built = await started(overrides)
    built.connection.deliverChannelInfo()
    built.connection.deliverChannelStatus()
    await drain()
    return built
  }

  const statusRequests = (built: Built): number => built.connection.published
    .filter((entry) => entry.topic === topics.statusRequest).length

  async function stopWithFakeTimers(built: Built): Promise<void> {
    const stopping = built.session.stop()
    await jest.advanceTimersByTimeAsync(100)
    await stopping
  }

  it('watches every status answer sent to this account, in its own subscription', async () => {
    const built = await ready()
    expect(built.connection.subscribed).toContain(accountStatus)
    expect(topics.subscriptions).not.toContain(accountStatus)
    await built.session.stop()
  })

  it("reads the gateway's answer to the app on the app's own topic, as an NPE-240A2 sends it, and confirms it once", async () => {
    // Recorded on an NPE-240A2: the gateway answers only the client that
    // asked, so the app's answer arrives on its session topic, two to four
    // seconds after its command, through the account-wide subscription.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)
    const observed = built.observed.length

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(3_000)
    built.connection.deliver(appAnswer, channelStatusFrame)
    await drain()
    expect(built.observed.length).toBe(observed + 1)
    // Not asked at once, as it would be with no answer seen: one request,
    // later, in case that answer was to a poll sent before the change.
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_RECHECK_MS - 1)
    expect(statusRequests(built)).toBe(before)
    await jest.advanceTimersByTimeAsync(30_000)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('does not let a stale answer to the app stand: the confirming ask still goes out', async () => {
    // The app polls every twenty seconds. The answer to a poll sent just
    // before the change lands just after it, still showing the old value.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)
    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(1_000)
    built.connection.deliver(appAnswer, channelStatusFrame)
    // And the real answer, two seconds later, does not cancel it either.
    await jest.advanceTimersByTimeAsync(2_000)
    built.connection.deliver(appAnswer, channelStatusFrame)
    await jest.advanceTimersByTimeAsync(30_000)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('still asks at once for a channel the answer was not about', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    // A gateway with two channels.
    const info = structuredClone(require('../fixtures/ncb-240e.channelinfo.json')) as {
      response: { channelInfo: { channelList: { channelNumber: number }[] } }
    }
    const second = structuredClone(info.response.channelInfo.channelList[0]!)
    second.channelNumber = 2
    info.response.channelInfo.channelList.push(second)
    built.connection.deliver(`cmd/1/navilink-${MAC}/res/channelinfo`, info)
    await drain()
    const asked = (): number[] => built.connection.published
      .filter((entry) => entry.topic === topics.statusRequest)
      .map((entry) => (JSON.parse(entry.payload) as { request: { status: { channelNumber: number } } }).request.status.channelNumber)
    const before = asked().length
    built.connection.deliver(topics.control, appCommand)
    built.connection.deliver(topics.control, {
      ...appCommand,
      request: { ...appCommand.request, control: { ...appCommand.request.control, channelNumber: 2 } },
    })
    await jest.advanceTimersByTimeAsync(1_000)
    // The gateway answers about channel 1 only.
    built.connection.deliver(topics.prefixStatus, channelStatusFrame)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS)
    expect(asked().slice(before)).toEqual([2])
    await stopWithFakeTimers(built)
  })

  it("reads the app's answers even with no command seen, such as its own polls", async () => {
    const built = await ready()
    const observed = built.observed.length
    built.connection.deliver(appAnswer, channelStatusFrame)
    await drain()
    expect(built.observed.length).toBe(observed + 1)
    await built.session.stop()
  })

  it("does not take a client id that contains a gateway's name for that gateway", async () => {
    // Only a gateway's own topics name it, as their third segment. Matched
    // anywhere in the topic, a client that picked this id would have its
    // frames about another appliance shown on this gateway's tiles.
    const built = await ready()
    const observed = built.observed.length
    const other = structuredClone(channelStatusFrame) as typeof channelStatusFrame
    other.response.macAddress = '020000000001'
    built.connection.deliver(responseTopic({ ...IDENTITY, clientId: `navilink-${MAC}` }, 'channelstatus'), other)
    await drain()
    expect(built.observed.length).toBe(observed)
    await built.session.stop()
  })

  it('drops an answer to another client that names no appliance, though only one gateway is configured', async () => {
    // Through the account-wide subscription it could be about any gateway of
    // this type in the home, configured here or not.
    const built = await ready()
    const observed = built.observed.length
    const anonymous = structuredClone(channelStatusFrame) as { response: { macAddress?: string } }
    delete anonymous.response.macAddress
    built.connection.deliver(appAnswer, anonymous)
    await drain()
    expect(built.observed.length).toBe(observed)

    // On this session's own topic it answers this session's request, so with
    // one gateway it is about that one.
    built.connection.deliver(responseTopic({ ...IDENTITY, clientId: built.connection.options.clientId }, 'channelstatus'), anonymous)
    await drain()
    expect(built.observed.length).toBe(observed + 1)
    await built.session.stop()
  })

  it("ignores the app's answer for another gateway on the account, which this plugin does not drive", async () => {
    // The account-wide subscription receives the app's answers for every
    // gateway of this type in the home, on session topics that carry no MAC.
    // The frame names its appliance, and this one is not configured here.
    const built = await ready()
    const observed = built.observed.length
    const other = structuredClone(channelStatusFrame) as typeof channelStatusFrame
    other.response.macAddress = 'f0e1d2c3b4a5'
    other.response.channelStatus.channel.DHWSettingTemp = 100
    built.connection.deliver(appAnswer, other)
    await drain()
    expect(built.observed.length).toBe(observed)
    expect(built.log.calls.some((line) => line.startsWith('warn'))).toBe(false)

    // The app's answer for this gateway still counts.
    built.connection.deliver(appAnswer, channelStatusFrame)
    await drain()
    expect(built.observed.length).toBe(observed + 1)
    await built.session.stop()
  })

  it('reads its own answer once, though it matches two subscriptions', async () => {
    const built = await ready()
    const observed = built.observed.length
    const own = responseTopic({ ...IDENTITY, clientId: built.connection.options.clientId }, 'channelstatus')
    built.connection.deliver(own, channelStatusFrame)
    built.connection.deliver(own, channelStatusFrame)
    await drain()
    expect(built.observed.length).toBe(observed + 1)
    await built.session.stop()
  })

  it('still asks when the broker refuses the account-wide subscription', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready({
      onConnection: (connection) => {
        connection.refuseSubscriptions = [accountStatus]
      },
    })
    expect(built.log.calls.filter((line) => line.startsWith('warn')
      && line.includes('a change made in the NaviLink app will cost a status request'))).toHaveLength(1)
    expect(built.connection.subscribed).toContain(`cmd/1/navilink-${MAC}/control`)
    const before = statusRequests(built)
    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS + 500)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('watches every command sent to the gateway, in its own subscription', async () => {
    const built = await ready()
    expect(built.connection.subscribed).toContain(`cmd/1/navilink-${MAC}/control`)
    expect(built.connection.subscribed).toContain(`cmd/1/navilink-${MAC}/control/#`)
    expect(topics.subscriptions).not.toContain(`cmd/1/navilink-${MAC}/control/#`)
    await built.session.stop()
  })

  it('asks for status shortly after the app sends a command, not at once', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS - 1_000)
    expect(statusRequests(built)).toBe(before)

    await jest.advanceTimersByTimeAsync(1_500)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('answers a burst of commands with one status request', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    for (let press = 0; press < 3; press += 1) {
      built.connection.deliver(topics.control, appCommand)
      await jest.advanceTimersByTimeAsync(1_000)
    }
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS + 1_000)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('also refreshes after a command on a topic below control', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)
    built.connection.deliver(`${topics.control}/weeklyschedule`, {
      clientID: 'NAVILINK-APP',
      request: { command: 0x0200_0006, control: { channelNumber: 1, weeklyControl: 2, weeklyScheduleList: [] } },
    })
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS + 1_000)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('asks again a few seconds later, in case the first answer was the stale one', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS + 500)
    expect(statusRequests(built)).toBe(before + 1)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_RECHECK_MS - 1_000)
    expect(statusRequests(built)).toBe(before + 1)
    await jest.advanceTimersByTimeAsync(1_500)
    expect(statusRequests(built)).toBe(before + 2)
    // Twice, and then no more.
    await jest.advanceTimersByTimeAsync(30_000)
    expect(statusRequests(built)).toBe(before + 2)
    await stopWithFakeTimers(built)
  })

  it('asks within ten seconds of the first command, however long the app keeps sending', async () => {
    // A slider dragged in the app sends a stream of commands. Each one would
    // otherwise put the ask off again.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    // A command every two seconds, at 0, 2, 4, 6 and 8 s: each would put a
    // five-second wait off again.
    for (let sent = 0; sent < 5; sent += 1) {
      built.connection.deliver(topics.control, appCommand)
      await jest.advanceTimersByTimeAsync(sent < 4 ? 2_000 : 1_900)
    }
    expect(statusRequests(built)).toBe(before)
    // Ten seconds after the first command, while the app is still sending.
    await jest.advanceTimersByTimeAsync(200)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('lets a new change replace the recheck of the one before it', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS + 500)
    expect(statusRequests(built)).toBe(before + 1)

    // A second change before the first one's recheck: its own cycle asks
    // twice, and the first one's recheck is not sent as well.
    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(30_000)
    expect(statusRequests(built)).toBe(before + 3)
    await stopWithFakeTimers(built)
  })

  it('sends no recheck after shutdown', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS + 500)
    const before = built.connection.published.length
    await stopWithFakeTimers(built)
    await jest.advanceTimersByTimeAsync(30_000)
    expect(built.connection.published).toHaveLength(before)
  })

  it('ignores its own commands coming back, which already ask for status themselves', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)
    built.connection.deliver(topics.control, { ...appCommand, clientID: built.connection.options.clientId })
    await jest.advanceTimersByTimeAsync(10_000)
    expect(statusRequests(built)).toBe(before)
    await stopWithFakeTimers(built)
  })

  it('sends nothing after shutdown, even with a refresh pending', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    built.connection.deliver(topics.control, appCommand)
    const before = built.connection.published.length
    await stopWithFakeTimers(built)
    await jest.advanceTimersByTimeAsync(10_000)
    expect(built.connection.published).toHaveLength(before)
  })

  const refusalWarnings = (built: Built): string[] => built.log.calls.filter((line) => line.startsWith('warn')
    && line.includes('changes made in the NaviLink app may wait for the next status poll'))
  const accountStatus = `cmd/1/200000/100000/+/res/channelstatus`
  const appAnswer = responseTopic({ ...IDENTITY, clientId: 'NAVILINK-APP' }, 'channelstatus')

  it('carries on without it when the broker refuses the command topics', async () => {
    const built = await ready({
      onConnection: (connection) => {
        connection.refuseSubscriptions = [`cmd/1/navilink-${MAC}/control/#`]
      },
    })
    expect(built.observed.length).toBeGreaterThan(0)
    expect(refusalWarnings(built)).toHaveLength(1)
    await built.session.stop()
  })

  it('does not ask again, or warn again, on the next connect after a refusal', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const connections: FakeConnection[] = []
    const built = await ready({
      onConnection: (connection) => {
        connection.refuseSubscriptions = [`cmd/1/navilink-${MAC}/control/#`]
        connections.push(connection)
      },
    })
    built.connection.drop()
    await drain()
    await jest.advanceTimersByTimeAsync(600_000)
    expect(connections.length).toBeGreaterThan(1)
    expect(built.connection.isConnected).toBe(true)
    expect(built.connection.subscribed).not.toContain(`cmd/1/navilink-${MAC}/control`)
    expect(refusalWarnings(built)).toHaveLength(1)
    await stopWithFakeTimers(built)
  })

  it('asks again on the next connect after a SUBSCRIBE that went unanswered', async () => {
    // A timeout is not the broker's policy. Taking it for a refusal would
    // turn the feature off until Homebridge restarts.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const connections: FakeConnection[] = []
    const built = await ready({
      onConnection: (connection) => {
        if (connections.length === 0) {
          connection.unansweredSubscriptions = [accountStatus]
        }
        connections.push(connection)
      },
    })
    const timeoutWarnings = (): string[] => built.log.calls.filter((line) => line.startsWith('warn')
      && line.includes('a change made in the NaviLink app will cost a status request until the next connect'))
    expect(timeoutWarnings()).toHaveLength(1)
    expect(built.connection.subscribed).not.toContain(accountStatus)
    // The command topics, asked for after it, are still subscribed.
    expect(built.connection.subscribed).toContain(`cmd/1/navilink-${MAC}/control`)

    built.connection.drop()
    await drain()
    await jest.advanceTimersByTimeAsync(600_000)
    expect(connections.length).toBeGreaterThan(1)
    expect(built.connection.isConnected).toBe(true)
    expect(built.connection.subscribed).toContain(accountStatus)
    expect(timeoutWarnings()).toHaveLength(1)
    await stopWithFakeTimers(built)
  })

  /**
   * Connections that behave like the real endpoint, which rejects the
   * `host:443` signature, and drop the connection over the command topics
   * while `dropping` says so.
   */
  function droppingOverCommands(connections: FakeConnection[], dropping: () => boolean) {
    return (connection: FakeConnection): void => {
      if (connection.options.signHostWithPort === true) {
        connection.failConnect = new Error('upgrade rejected')
      } else if (dropping()) {
        connection.dropOnSubscriptions = [`cmd/1/navilink-${MAC}/control`]
      }
      connections.push(connection)
    }
  }

  it('connects again at once without the command topics when the broker drops the connection over them', async () => {
    // Connected means the signature was right, so the other one is not tried,
    // and a connection that is up a moment later is not an outage.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const connections: FakeConnection[] = []
    const built = await ready({ onConnection: droppingOverCommands(connections, () => true) })
    expect(connections).toHaveLength(2)
    expect(connections.every((connection) => connection.options.signHostWithPort !== true)).toBe(true)
    expect(built.connection.isConnected).toBe(true)
    expect(built.connection.subscribed).toContain(topics.prefixStatus)
    expect(built.connection.subscribed).not.toContain(`cmd/1/navilink-${MAC}/control`)
    expect(built.observed.length).toBeGreaterThan(0)
    expect(built.unreachable).toEqual([])
    expect(built.log.calls.some((line) => line.includes('session failed'))).toBe(false)
    expect(refusalWarnings(built)).toHaveLength(1)

    // The next connect asks again. Dropped a second time, they are taken as
    // refused, and every connect after that leaves them out.
    for (let reconnect = 0; reconnect < 2; reconnect += 1) {
      built.connection.drop()
      await drain()
      await jest.advanceTimersByTimeAsync(600_000)
      expect(built.connection.isConnected).toBe(true)
      expect(built.connection.subscribed).not.toContain(`cmd/1/navilink-${MAC}/control`)
    }
    expect(connections).toHaveLength(5)
    expect(refusalWarnings(built)).toHaveLength(2)
    await stopWithFakeTimers(built)
  })

  it('does not connect again, or report an outage, when stopped as the broker drops the connection', async () => {
    const connections: FakeConnection[] = []
    let stopping: Promise<void> | undefined
    const built = build({
      onConnection: (connection) => {
        connection.dropOnSubscriptions = [`cmd/1/navilink-${MAC}/control`]
        const subscribe = connection.subscribe.bind(connection)
        connection.subscribe = (subscriptions) => {
          const answer = subscribe(subscriptions)
          if (connection.dropOnSubscriptions.some((topic) => subscriptions.some((entry) => entry.topic === topic))) {
            stopping = built.session.stop()
          }
          return answer
        }
        connections.push(connection)
      },
    })
    built.session.start()
    await drain()
    await stopping
    expect(connections).toHaveLength(1)
    expect(built.unreachable).toEqual([])
  })

  it('asks for the command topics again after one drop that was chance', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const connections: FakeConnection[] = []
    const built = await ready({ onConnection: droppingOverCommands(connections, () => connections.length === 0) })
    expect(built.connection.subscribed).not.toContain(`cmd/1/navilink-${MAC}/control`)

    built.connection.drop()
    await drain()
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.connection.isConnected).toBe(true)
    expect(built.connection.subscribed).toContain(`cmd/1/navilink-${MAC}/control`)
    expect(refusalWarnings(built)).toHaveLength(1)
    await stopWithFakeTimers(built)
  })

  it('says once, not at every reconnect, that a SUBSCRIBE keeps going unanswered', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const connections: FakeConnection[] = []
    const built = await ready({
      onConnection: (connection) => {
        connection.unansweredSubscriptions = [accountStatus]
        connections.push(connection)
      },
    })
    for (let reconnect = 0; reconnect < 3; reconnect += 1) {
      built.connection.drop()
      await drain()
      await jest.advanceTimersByTimeAsync(600_000)
    }
    expect(connections.length).toBeGreaterThanOrEqual(4)
    const timeouts = built.log.calls.filter((line) => line.includes('did not acknowledge SUBSCRIBE'))
    expect(timeouts.filter((line) => line.startsWith('warn'))).toHaveLength(1)
    expect(timeouts.length).toBeGreaterThanOrEqual(4)
    await stopWithFakeTimers(built)
  })

  it('closes a connection that finishes opening after the session was stopped', async () => {
    // `stop` closes the connection it finds. One still subscribing then is
    // not there yet, and would otherwise stay open behind it, polling, until
    // its credentials ran out an hour later.
    const built = build({
      onConnection: (connection) => {
        connection.holdSubscriptions = [accountStatus]
      },
    })
    built.session.start()
    await drain()
    const stopping = built.session.stop()
    built.connection.releaseHeld()
    await stopping
    await drain()
    expect(built.connection.isConnected).toBe(false)
    expect(built.connection.published.filter((entry) => entry.topic === topics.start)).toHaveLength(0)
  })

  it('sends one request, not two, where the gateway answers the app on its prefix, as the NCB-240E does', async () => {
    // The fake connection's frames are the NCB-240E fixtures. On that
    // gateway the answer to the app's command reaches every client on the
    // gateway prefix. It is shown at once and confirmed once, where seeing
    // no answer would cost an ask and a recheck.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(1_000)
    built.connection.deliverChannelStatus()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('keeps the recheck when the gateway answers on its prefix after the ask', async () => {
    // That answer could be the stale one the recheck is there for.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS + 500)
    expect(statusRequests(built)).toBe(before + 1)
    built.connection.deliverChannelStatus()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(statusRequests(built)).toBe(before + 2)
    await stopWithFakeTimers(built)
  })

  it('still asks when the only answer came on its own session topic', async () => {
    // An answer to this plugin's own request says nothing about whether the
    // gateway answers other clients, so it must not cancel the ask.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(1_000)
    built.connection.deliver(responseTopic({ ...IDENTITY, clientId: built.connection.options.clientId }, 'channelstatus'), channelStatusFrame)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it('still asks when the prefix answer is for another channel', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)

    built.connection.deliver(topics.control, appCommand)
    await jest.advanceTimersByTimeAsync(1_000)
    const channelTwo = structuredClone(channelStatusFrame) as { response: { channelStatus: { channelNumber: number } } }
    channelTwo.response.channelStatus.channelNumber = 2
    built.connection.deliver(topics.prefixStatus, channelTwo)
    await jest.advanceTimersByTimeAsync(FOREIGN_COMMAND_REFRESH_MS)
    // It was read as channel 2's status: the session asked what channel 2 is.
    expect(built.log.calls.some((line) => line.includes('status before channelinfo'))).toBe(true)
    expect(statusRequests(built)).toBe(before + 1)
    await stopWithFakeTimers(built)
  })

  it.each([
    ['null', null],
    ['an array', [1, 2]],
    ['a string', 'control'],
  ])('ignores a command frame that is %s', async (_name, payload) => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const before = statusRequests(built)
    expect(() => built.connection.deliver(topics.control, payload)).not.toThrow()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(statusRequests(built)).toBe(before)
    await stopWithFakeTimers(built)
  })
})

describe('the recirculation schedule', () => {
  // Built on the NPE-240A2 fixtures: the only family the write is sent to.
  const scheduleFrame = require('../fixtures/npe-240a2.weeklyschedule.json') as ScheduleFrame
  const npeWeekly = require('../fixtures/npe-240a2.channelinfo.external-weekly.json') as unknown
  const npeNone = require('../fixtures/npe-240a2.channelinfo.none.json') as unknown
  const npeHotButton = require('../fixtures/npe-240a2.channelinfo.external-hotbutton.json') as unknown
  const ncbInfo = require('../fixtures/ncb-240e.channelinfo.json') as {
    response: { channelInfo: { channelList: { channel: Record<string, unknown> }[] } }
  }
  const topics = buildTopics(IDENTITY)
  const scheduled: ResolvedDevice = { ...device, recirculationSchedule: true }
  const INFO = `cmd/1/navilink-${MAC}/res/channelinfo`

  /** This session's own schedule answer topic, the only one subscribed. */
  const scheduleAnswers = (connection: FakeConnection): string => responseTopic(
    { ...IDENTITY, clientId: connection.options.clientId },
    'weeklyschedule',
  )

  interface ScheduleFrame {
    sessionID: string
    clientID: string
    response: {
      macAddress: string
      weeklySchedule: { channelNumber: number; channel: { weeklyControl: number; weeklySchdList: unknown[] } }
    }
  }

  /** The NCB-240E combi, claiming a self-running pump: a family never written to. */
  function ncbClaimingAPump(): unknown {
    const frame = structuredClone(ncbInfo)
    frame.response.channelInfo.channelList[0]!.channel.onDemandUse = 3
    return frame
  }

  /** A session whose appliance is an NPE-240A2 set to External: Weekly. */
  async function ready(devices: readonly ResolvedDevice[] = [scheduled]): Promise<Built> {
    const built = await started({ devices })
    built.connection.deliver(INFO, npeWeekly)
    built.connection.deliverChannelStatus()
    await drain()
    return built
  }

  const published = (built: Built, topic: string): Record<string, unknown>[] => built.connection.published
    .filter((entry) => entry.topic === topic)
    .map((entry) => JSON.parse(entry.payload) as Record<string, unknown>)

  const flagsWritten = (built: Built): number[] => published(built, topics.scheduleControl)
    .map((frame) => (frame.request as { control: { weeklyControl: number } }).control.weeklyControl)

  /** The sessionID of the newest schedule read, as the cloud echoes it: seconds. */
  function echoOfLastRead(built: Built): string {
    const reads = published(built, topics.scheduleRequest)
    return String(reads.at(-1)?.sessionID).slice(0, 10)
  }

  /** The schedule answer, on the session topic this client nominated, echoing the newest read. */
  function answer(
    built: Built,
    change: (frame: ScheduleFrame) => void = () => undefined,
    topic?: string,
  ): void {
    const frame = structuredClone(scheduleFrame)
    frame.sessionID = echoOfLastRead(built)
    change(frame)
    const clientId = built.connection.options.clientId
    built.connection.deliver(
      topic ?? `cmd/1/${IDENTITY.homeSeq}/${IDENTITY.userSeq}/${clientId}/res/weeklyschedule`,
      frame,
    )
  }

  /** Answer the description request a press starts with, then let the read go out. */
  async function describe_(built: Built, info: unknown = npeWeekly): Promise<void> {
    await drain()
    built.connection.deliver(INFO, info)
    await drain()
  }

  /** Stop under fake timers: `stop` waits a beat for the DISCONNECT. */
  async function stopWithFakeTimers(built: Built): Promise<void> {
    const stopping = built.session.stop()
    await jest.advanceTimersByTimeAsync(100)
    await stopping
  }

  /** A scene's power command, sent alongside a press. */
  const powerCommand: ControlSpec = {
    command: Command.POWER,
    what: 'a power change',
    build: (input) => ({
      topic: input.topics.control,
      payload: JSON.stringify({ request: { control: { mode: 'power' } } }),
    }),
  }

  const appWrite = require('../fixtures/npe-240a2.weeklyschedule-control.app.json') as unknown

  /** The NaviLink app writing the schedule, as recorded, seen on this gateway's control topic. */
  function appWritesSchedule(built: Built): void {
    built.connection.deliver(topics.scheduleControl, appWrite)
  }

  /** One whole press: describe, read, answer with the given flag. */
  async function press(built: Built, on: boolean, flag = 1): Promise<void> {
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, on)
    await describe_(built)
    answer(built, (frame) => {
      frame.response.weeklySchedule.channel.weeklyControl = flag
    })
    await writing
  }

  it('reads the schedule, then writes it back unchanged with only the flag changed', async () => {
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await drain()
    // First a fresh description, and nothing else yet.
    expect(built.connection.published.at(-1)?.topic).toBe(topics.start)
    expect(published(built, topics.scheduleRequest)).toHaveLength(0)

    await describe_(built)
    expect(published(built, topics.scheduleRequest)).toHaveLength(1)
    expect(published(built, topics.scheduleControl)).toHaveLength(0)

    answer(built)
    await writing

    const writes = published(built, topics.scheduleControl)
    expect(writes).toHaveLength(1)
    const control = (writes[0]!.request as { control: { weeklyControl: number; weeklyScheduleList: { day: number }[] } }).control
    expect(control.weeklyControl).toBe(2)
    // The same seven days that were read, in the app's 7..1 order.
    const recorded = scheduleFrame.response.weeklySchedule.channel.weeklySchdList
    expect(control.weeklyScheduleList).toEqual([...recorded].reverse())
    // And then asks for status, as every control does.
    expect(built.connection.published.at(-1)?.topic).toBe(topics.statusRequest)
    await built.session.stop()
  })

  it.each([
    ['None', npeNone],
    ['HotButton', npeHotButton],
  ])('reads nothing and writes nothing when the heater is set to %s', async (_label, info) => {
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not in a scheduled pump mode; nothing sent/)
    await describe_(built, info)
    await outcome
    expect(published(built, topics.scheduleRequest)).toHaveLength(0)
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await built.session.stop()
  })

  it('reads nothing and writes nothing on a family the write has not been tested on', async () => {
    // The NCB-240E combi, even with onDemandUse 3: what 0x02000006 does there
    // is unknown, so it is never sent.
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not been tested on NCB appliances; nothing sent/)
    await describe_(built, ncbClaimingAPump())
    await outcome
    expect(published(built, topics.scheduleRequest)).toHaveLength(0)
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await built.session.stop()
  })

  it('checks the description fetched for the press, not the one from connect', async () => {
    // Connected while set to Weekly, then set to None at the heater.
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not in a scheduled pump mode/)
    await describe_(built, npeNone)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await built.session.stop()
  })

  it('does not sweep every channel for status when a press asks for the description', async () => {
    const built = await ready()
    const before = published(built, topics.statusRequest).length
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await describe_(built)
    expect(published(built, topics.statusRequest)).toHaveLength(before)
    answer(built)
    await writing
    await built.session.stop()
  })

  it('writes nothing when the schedule already has the wanted flag, and still asks for status', async () => {
    const built = await ready()
    // The recorded schedule is on (weeklyControl 1).
    await press(built, true, 1)
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    expect(built.connection.published.at(-1)?.topic).toBe(topics.statusRequest)
    await built.session.stop()
  })

  it('subscribes to the schedule answers only for a gateway with the switch', async () => {
    const without = await ready([device])
    expect(without.connection.subscribed.some((topic) => topic.endsWith('weeklyschedule'))).toBe(false)
    await without.session.stop()

    const withSwitch = await ready()
    // This session's own answer topic only: the answer has never been seen on
    // the gateway prefix.
    expect(withSwitch.connection.subscribed.filter((topic) => topic.endsWith('/weeklyschedule')))
      .toEqual([responseTopic({ ...IDENTITY, clientId: withSwitch.connection.options.clientId }, 'weeklyschedule')])
    await withSwitch.session.stop()
  })

  it('refuses, sending nothing, when the schedule topics were never subscribed', async () => {
    const built = await ready([device])
    const before = built.connection.published.length
    await expect(built.session.publishRecirculationSchedule(DEVICE_ID, false))
      .rejects.toThrow(/schedule topics unavailable/)
    expect(built.connection.published).toHaveLength(before)
    await built.session.stop()
  })

  it('asks for the schedule topics again on the next connect after a SUBSCRIBE that went unanswered', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const connections: FakeConnection[] = []
    const built = await started({
      devices: [scheduled],
      onConnection: (connection) => {
        if (connections.length === 0) {
          connection.unansweredSubscriptions = [scheduleAnswers(connection)]
        }
        connections.push(connection)
      },
    })
    await jest.advanceTimersByTimeAsync(0)
    expect(built.connection.subscribed).not.toContain(scheduleAnswers(built.connection))
    await expect(built.session.publishRecirculationSchedule(DEVICE_ID, false))
      .rejects.toThrow(/schedule topics unavailable/)

    built.connection.drop()
    await jest.advanceTimersByTimeAsync(600_000)
    expect(connections.length).toBeGreaterThan(1)
    expect(built.connection.isConnected).toBe(true)
    expect(built.connection.subscribed).toContain(scheduleAnswers(built.connection))
    expect(built.log.calls.filter((line) => line.startsWith('warn') && line.includes('recirculation schedule switch is unavailable')))
      .toHaveLength(1)
    const stopping = built.session.stop()
    await jest.advanceTimersByTimeAsync(100)
    await stopping
  })

  it('ignores a schedule answer on the gateway prefix, where none has been seen', async () => {
    // Its week would be written back, and the prefix is one more place
    // another client could put a frame.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/did not arrive; nothing sent/)
    await describe_(built)
    answer(built, undefined, `cmd/1/navilink-${MAC}/res/weeklyschedule`)
    await jest.advanceTimersByTimeAsync(30_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('sends no write when the schedule answer does not validate', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not trusted.*nothing sent/)
    await describe_(built)
    answer(built, (frame) => {
      frame.response.weeklySchedule.channel.weeklySchdList.pop()
    })
    await jest.advanceTimersByTimeAsync(30_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('sends no write when no schedule answer arrives', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/did not arrive; nothing sent/)
    await describe_(built)
    await jest.advanceTimersByTimeAsync(60_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('ignores an answer for another channel', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/did not arrive/)
    await describe_(built)
    answer(built, (frame) => {
      frame.response.weeklySchedule.channelNumber = 2
    })
    await jest.advanceTimersByTimeAsync(60_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('does not let a refused answer end the read: the real one, a moment later, is still taken', async () => {
    // The echo is only the current second, so a frame that matches it proves
    // little. One that fails a check must not stop the real answer.
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await describe_(built)
    answer(built, (frame) => {
      frame.response.weeklySchedule.channel.weeklySchdList.pop()
    })
    await drain()
    answer(built)
    await writing
    expect(published(built, topics.scheduleControl)).toHaveLength(1)
    await built.session.stop()
  })

  it("warns once when a press goes ahead without the command topics, which show the app's schedule edits", async () => {
    const refused = await started({
      devices: [scheduled],
      onConnection: (connection) => {
        connection.refuseSubscriptions = [`cmd/1/navilink-${MAC}/control`]
      },
    })
    refused.connection.deliver(INFO, npeWeekly)
    refused.connection.deliverChannelStatus()
    await drain()
    // Off, then on again: two writes, one warning.
    await press(refused, false, 1)
    await press(refused, true, 2)
    const warnings = refused.log.calls.filter((line) => line.startsWith('warn') && line.includes('command topics are not subscribed'))
    expect(warnings).toHaveLength(1)
    expect(published(refused, topics.scheduleControl)).toHaveLength(2)
    await refused.session.stop()
  })

  it('sends no write from an answer shaped as a write, whatever topic it came on', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    // The app's write carries a whole week too. Only the gateway's answer is
    // read, and it is shaped differently.
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not shaped as a weekly schedule answer/)
    await describe_(built)
    const writeShaped = structuredClone(appWrite) as Record<string, unknown>
    writeShaped.sessionID = echoOfLastRead(built)
    writeShaped.clientID = `navilink-${MAC}`
    const clientId = built.connection.options.clientId
    built.connection.deliver(`cmd/1/${IDENTITY.homeSeq}/${IDENTITY.userSeq}/${clientId}/res/weeklyschedule`, writeShaped)
    await jest.advanceTimersByTimeAsync(30_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('sends no write from an answer that names no appliance, though it came on its own topic', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/macAddress missing or names another appliance/)
    await describe_(built)
    answer(built, (frame) => {
      delete (frame.response as { macAddress?: string }).macAddress
    })
    await jest.advanceTimersByTimeAsync(30_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('lists only the first few reasons when an answer is refused for many', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/; and \d+ more\); nothing sent$/)
    await describe_(built)
    answer(built, (frame) => {
      Object.assign(frame.response.weeklySchedule.channel, Object.fromEntries(
        Array.from({ length: 50 }, (_unused, index) => [`extra${index}`, index]),
      ))
    })
    await jest.advanceTimersByTimeAsync(30_000)
    await outcome
    jest.useRealTimers()
    await built.session.stop()
  })

  it('sends no write when the answer does not say which channel it is for', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    // Taken for any channel's read, it could put one channel's week on another.
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not trusted \(channelNumber missing or not a positive integer\); nothing sent/)
    await describe_(built)
    answer(built, (frame) => {
      delete (frame.response.weeklySchedule as { channelNumber?: number }).channelNumber
    })
    await jest.advanceTimersByTimeAsync(30_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('ignores an answer that echoes no sessionID, or another one', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/did not arrive/)
    await describe_(built)
    answer(built, (frame) => {
      frame.sessionID = ''
    })
    answer(built, (frame) => {
      frame.sessionID = '1000000000'
    })
    await jest.advanceTimersByTimeAsync(60_000)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('never writes back a late answer to an earlier read', async () => {
    // The earlier read timed out. Its answer, arriving during the next press,
    // may predate an edit made in the app since, and writing it back would
    // undo that edit.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const first = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const firstOutcome = expect(first).rejects.toThrow(/did not arrive/)
    await describe_(built)
    const earlierEcho = echoOfLastRead(built)
    await jest.advanceTimersByTimeAsync(30_000)
    await firstOutcome

    built.setNow(NOW + 60_000)
    jest.setSystemTime(NOW + 60_000)
    const second = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await jest.advanceTimersByTimeAsync(10_000)
    await describe_(built)
    expect(echoOfLastRead(built)).not.toBe(earlierEcho)
    answer(built, (frame) => {
      frame.sessionID = earlierEcho
    })
    await drain()
    expect(published(built, topics.scheduleControl)).toHaveLength(0)

    // The answer to this read is taken.
    answer(built)
    await second
    expect(published(built, topics.scheduleControl)).toHaveLength(1)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('lets the last of two opposite presses win, writing each in turn', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    // Off, then on a second later, while the off press is still reading.
    const off = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await describe_(built)
    await jest.advanceTimersByTimeAsync(1_000)
    const on = built.session.publishRecirculationSchedule(DEVICE_ID, true)
    answer(built)
    await off
    expect(flagsWritten(built)).toEqual([2])

    // The on press reads what off wrote, then waits its turn at the gate to write.
    await describe_(built)
    answer(built, (frame) => {
      frame.response.weeklySchedule.channel.weeklyControl = 2
    })
    await drain()
    expect(flagsWritten(built)).toEqual([2])
    await jest.advanceTimersByTimeAsync(CONTROL_RATE_LIMIT_MS)
    await on
    expect(flagsWritten(built)).toEqual([2, 1])
    jest.useRealTimers()
    await built.session.stop()
  })

  it('replaces a press still waiting with a newer one for the same channel', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const off = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await describe_(built)
    const on = built.session.publishRecirculationSchedule(DEVICE_ID, true)
    const offAgain = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    answer(built)
    await off
    expect(flagsWritten(built)).toEqual([2])

    // The waiting on press was replaced by off again, which finds off
    // already written and writes nothing. Both callers are settled.
    await jest.advanceTimersByTimeAsync(10_000)
    await describe_(built)
    answer(built, (frame) => {
      frame.response.weeklySchedule.channel.weeklyControl = 2
    })
    await expect(on).resolves.toBeUndefined()
    await expect(offAgain).resolves.toBeUndefined()
    expect(flagsWritten(built)).toEqual([2])
    jest.useRealTimers()
    await built.session.stop()
  })

  it('spaces the write from a command that went out during the read', async () => {
    // The describe and the read are not control commands, so a scene's power
    // command is not held up by them. The write is, and waits out the gap
    // after it, as any command would: two commands too close together lock
    // the gateway out.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await describe_(built)
    await built.session.publishControl(DEVICE_ID, powerCommand)
    expect(published(built, topics.control)).toHaveLength(1)

    answer(built)
    await drain()
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await jest.advanceTimersByTimeAsync(CONTROL_RATE_LIMIT_MS)
    await writing
    const order = built.connection.published
      .filter((entry) => entry.topic === topics.scheduleControl || entry.topic === topics.control)
      .map((entry) => entry.topic)
    expect(order).toEqual([topics.control, topics.scheduleControl])
    jest.useRealTimers()
    await built.session.stop()
  })

  it('does not hold up other commands when a press is refused', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not in a scheduled pump mode/)
    await describe_(built, npeNone)
    await outcome
    // No slot was taken, so a command right after the refusal goes out at once.
    await built.session.publishControl(DEVICE_ID, powerCommand)
    expect(published(built, topics.control)).toHaveLength(1)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('does not write back the week it read when the app writes the schedule during the press', async () => {
    // The app's write may have replaced the week after it was read. Writing
    // the read week back would silently undo the user's edit.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/another client wrote the schedule during this press; nothing sent/)
    await describe_(built)
    appWritesSchedule(built)
    answer(built)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    // Refused before it took a slot, so a command right after is not held up.
    await built.session.publishControl(DEVICE_ID, powerCommand)
    expect(published(built, topics.control)).toHaveLength(1)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('still writes after an app schedule write seen before the press began, or its own echoed back', async () => {
    const built = await ready()
    appWritesSchedule(built)
    await drain()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await describe_(built)
    built.connection.deliver(topics.scheduleControl, {
      clientID: built.connection.options.clientId,
      request: { command: Command.WEEKLY_SCHEDULE_CONTROL, control: { channelNumber: 1, weeklyControl: 2 } },
    })
    answer(built)
    await writing
    expect(published(built, topics.scheduleControl)).toHaveLength(1)
    await built.session.stop()
  })

  it('does not write when the connection drops between the read and the write', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/not connected|connection changed during this press; nothing sent/)
    await describe_(built)
    // A power command first, so the write has to wait its turn at the gate.
    await built.session.publishControl(DEVICE_ID, powerCommand)
    answer(built)
    await drain()
    const first = built.connection
    first.drop()
    await jest.advanceTimersByTimeAsync(60_000)
    await outcome
    expect(first.published.filter((entry) => entry.topic === topics.scheduleControl)).toHaveLength(0)
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await stopWithFakeTimers(built)
  })

  it('asks for status once more a few seconds after the write', async () => {
    // The write is answered on res/weeklyschedule, not with a status frame,
    // and the first status after a change can still carry the old flag.
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    await press(built, false)
    const asked = published(built, topics.statusRequest).length
    await jest.advanceTimersByTimeAsync(SCHEDULE_WRITE_RECHECK_MS - 1)
    expect(published(built, topics.statusRequest)).toHaveLength(asked)
    await jest.advanceTimersByTimeAsync(1)
    expect(published(built, topics.statusRequest)).toHaveLength(asked + 1)
    jest.useRealTimers()
    await built.session.stop()
  })

  it('leaves no timer behind for the status ask after a write when the session stops', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const built = await ready()
    await press(built, false)
    await stopWithFakeTimers(built)
    expect(jest.getTimerCount()).toBe(0)
    jest.useRealTimers()
  })

  it('respects the cloud control lockout, before even describing', async () => {
    const built = await ready()
    built.connection.deliverControlFailure(2)
    const before = built.connection.published.length
    await expect(built.session.publishRecirculationSchedule(DEVICE_ID, false))
      .rejects.toThrow(/rate limited/)
    expect(built.connection.published).toHaveLength(before)
    await built.session.stop()
  })

  it('refuses, reading nothing, when the fresh description leaves the channel out', async () => {
    // Channels kept from earlier descriptions are never removed, so the
    // check must be made on this answer, not on what is remembered.
    const built = await ready()
    const without = structuredClone(npeWeekly) as {
      response: { channelInfo: { channelList: { channelNumber: number }[] } }
    }
    without.response.channelInfo.channelList[0]!.channelNumber = 2
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/channel 1 not in the fresh description; nothing sent/)
    await describe_(built, without)
    await outcome
    expect(published(built, topics.scheduleRequest)).toHaveLength(0)
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await built.session.stop()
  })

  it('does not write when a lockout arrives during the read', async () => {
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/rate limited/)
    await describe_(built)
    built.connection.deliverControlFailure(2)
    answer(built)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await built.session.stop()
  })

  it('ends a press waiting on the read when the session stops', async () => {
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/closed during the schedule read; nothing sent/)
    await describe_(built)
    await built.session.stop()
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
  })

  it('ends a press waiting on the read when the connection drops', async () => {
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    const outcome = expect(writing).rejects.toThrow(/closed during the schedule read/)
    await describe_(built)
    built.connection.drop()
    await outcome
    await built.session.stop()
  })

  it('ignores a schedule answer nobody asked for', async () => {
    const built = await ready()
    expect(() => answer(built)).not.toThrow()
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await built.session.stop()
  })

  it("never takes the app's schedule write for the appliance's schedule answer", async () => {
    // The app writes to control/weeklyschedule; the answer is res/weeklyschedule.
    // Read by the last segment alone, the app's write, which is itself a
    // valid-looking schedule, would satisfy our read and become our write.
    const built = await ready()
    const writing = built.session.publishRecirculationSchedule(DEVICE_ID, false)
    await describe_(built)

    const appsOwnWrite = {
      clientID: 'NAVILINK-APP',
      sessionID: echoOfLastRead(built),
      request: { command: Command.WEEKLY_SCHEDULE_CONTROL, control: { channelNumber: 1, weeklyControl: 1, weeklyScheduleList: [] } },
    }
    // Taken for the answer, its empty week would fail the read as "not
    // trusted". As a command, it stops the press instead.
    const outcome = expect(writing).rejects.toThrow(/another client wrote the schedule/)
    built.connection.deliver(topics.scheduleControl, appsOwnWrite)
    await drain()
    expect(published(built, topics.scheduleControl)).toHaveLength(0)

    answer(built)
    await outcome
    expect(published(built, topics.scheduleControl)).toHaveLength(0)
    await built.session.stop()
  })

  describe('on an account with two gateways', () => {
    const OTHER = 'f6e5d4c3b2a1'
    const otherId = `${OTHER}:1`

    async function twoGateways(): Promise<Built> {
      const rest = fakeRest({ devices: [listedDevice(), listedDevice({ macAddress: OTHER, deviceName: 'Garage' })] })
      const built = await started({
        rest,
        devices: [scheduled, { ...scheduled, id: otherId, name: 'Garage' }],
      })
      built.connection.deliver(INFO, npeWeekly)
      built.connection.deliver(`cmd/1/navilink-${OTHER}/res/channelinfo`, npeWeekly)
      await drain()
      return built
    }

    it('attributes the schedule answer by the MAC it names, on the session topic that has none', async () => {
      const built = await twoGateways()
      const otherTopics = buildTopics({ ...IDENTITY, macAddress: OTHER })
      const writing = built.session.publishRecirculationSchedule(otherId, false)
      await drain()
      built.connection.deliver(`cmd/1/navilink-${OTHER}/res/channelinfo`, npeWeekly)
      await drain()
      answer(built, (frame) => {
        frame.sessionID = String(published(built, otherTopics.scheduleRequest).at(-1)?.sessionID).slice(0, 10)
        frame.response.macAddress = OTHER
        frame.clientID = `navilink-${OTHER}`
      })
      await writing
      expect(published(built, otherTopics.scheduleControl)).toHaveLength(1)
      expect(published(built, topics.scheduleControl)).toHaveLength(0)
      await built.session.stop()
    })

    it("does not write one gateway's week from an answer that names the other as its sender", async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick'] })
      // The MAC routes the answer to the right read; the sender must agree.
      const built = await twoGateways()
      const otherTopics = buildTopics({ ...IDENTITY, macAddress: OTHER })
      const writing = built.session.publishRecirculationSchedule(otherId, false)
      const outcome = expect(writing).rejects.toThrow(/clientID missing or not this gateway\); nothing sent/)
      await drain()
      built.connection.deliver(`cmd/1/navilink-${OTHER}/res/channelinfo`, npeWeekly)
      await drain()
      answer(built, (frame) => {
        frame.sessionID = String(published(built, otherTopics.scheduleRequest).at(-1)?.sessionID).slice(0, 10)
        frame.response.macAddress = OTHER
      })
      await jest.advanceTimersByTimeAsync(30_000)
      await outcome
      expect(published(built, otherTopics.scheduleControl)).toHaveLength(0)
      jest.useRealTimers()
      await built.session.stop()
    })

    it('subscribes the one schedule answer topic once for both gateways', async () => {
      // The answer topic is this session's own and names no gateway; the
      // answers are told apart by the MAC they name.
      const built = await twoGateways()
      expect(built.connection.subscribed.filter((topic) => topic.endsWith('/weeklyschedule')))
        .toEqual([scheduleAnswers(built.connection)])
      await built.session.stop()
    })

    it('refuses presses on both gateways when that topic is refused, with one warning', async () => {
      const rest = fakeRest({ devices: [listedDevice(), listedDevice({ macAddress: OTHER, deviceName: 'Garage' })] })
      const built = await started({
        rest,
        devices: [scheduled, { ...scheduled, id: otherId, name: 'Garage' }],
        onConnection: (connection) => {
          connection.refuseSubscriptions = [scheduleAnswers(connection)]
        },
      })
      await drain()
      for (const id of [DEVICE_ID, otherId]) {
        await expect(built.session.publishRecirculationSchedule(id, false))
          .rejects.toThrow(/schedule topics unavailable/)
      }
      expect(built.log.calls.filter((line) => line.startsWith('warn') && line.includes('recirculation schedule switch is unavailable')))
        .toHaveLength(1)
      await built.session.stop()
    })

    it('drops a session-topic frame that names an appliance this plugin does not drive', async () => {
      const built = await twoGateways()
      const before = built.observed.length
      const stranger = structuredClone(channelStatusFrame) as { response: { macAddress: string } }
      stranger.response.macAddress = '00aa00aa00aa'
      built.connection.deliver(`cmd/1/${IDENTITY.homeSeq}/${IDENTITY.userSeq}/someone/res/channelstatus`, stranger)
      await drain()
      expect(built.observed).toHaveLength(before)
      await built.session.stop()
    })
  })
})
