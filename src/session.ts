/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview One cloud session for the whole account.
 *
 * The LAN plugins in this family poll each device independently, so a device
 * that goes away affects only itself. Here there is exactly one session: one
 * sign-in, one MQTT connection, one set of credentials, shared by every
 * accessory. That is not a simplification. It is what the service is.
 * Signing in twice would mean two AWS credential sets and two clients
 * competing for the same topics.
 *
 * It follows that this object owns the plugin's whole relationship with the
 * cloud, and that its failure modes are the plugin's failure modes:
 *
 * **A rejected password must not be retried.** Repeating a wrong password
 * every thirty seconds is how an account gets locked. `AuthenticationError`
 * with `credentialsRejected` stops the loop for good and says so once; every
 * other failure is transient and is retried with backoff.
 *
 * **Credentials expire on a clock, not on an error.** The AWS credentials
 * behind the MQTT connection are temporary. Waiting for the connection to
 * fail would mean a window of silence in the middle of a winter night, so the
 * session re-establishes itself a few minutes before the deadline instead.
 * That close is expected: it is not logged as an outage and the tiles stay
 * current, the same way the sibling plugins reconnect after a token refresh.
 *
 * **A connected socket does not mean a live appliance.** The broker will
 * happily hold a connection open for a gateway that has gone offline. So
 * observations carry the time they were taken, and one that has gone stale
 * stops being reported as current. The accessories go to No Response instead
 * of showing yesterday's setpoint.
 */

import { randomUUID } from 'node:crypto'

import {
  decodeChannel,
  familyOf,
  hasRecirculationPumpMode,
  isScheduleFamily,
  parseChannelInfo,
  parseChannelStatus,
  scaleOf,
  unitCountOf,
  WATER_PROBES,
  waterProbeWireValues,
  type ChannelInfo,
  type WaterProbe,
  type WaterProbeWire,
} from './api/channel'
import { makeDeviceId, parseDeviceId } from './api/identity'
import { openIotConnection } from './api/iot-connection'
import type { MqttConnection, MqttConnectionOptions } from './api/mqtt'
import {
  appDisconnectWill,
  channelInfoRequest,
  channelStatusRequest,
  Command,
  requestContextFor,
  weeklyScheduleControl,
  weeklyScheduleRequest,
  type ControlInput,
  type OutboundFrame,
  type RequestContext,
} from './api/protocol'
import {
  NaviLinkRest,
  readFirmwareFor,
  type ListedDevice,
  type NaviLinkSessionTokens,
} from './api/rest'
import { parseScheduleAnswer, type ScheduleDay } from './api/schedule'
import {
  buildTopics,
  classifyTopic,
  isAnswerToAnotherClient,
  responseTopic,
  type GatewayTopics,
} from './api/topics'
import { ControlGate } from './control-gate'
import {
  CONTROL_INTERVAL_FAIL_CODE,
  CONTROL_LOCKOUT_MS,
  CONTROL_RATE_LIMIT_MS,
  DESCRIBE_RETRY_SEC,
  FOREIGN_COMMAND_MAX_WAIT_MS,
  FOREIGN_COMMAND_RECHECK_MS,
  FOREIGN_COMMAND_REFRESH_MS,
  CREDENTIAL_REFRESH_MARGIN_MS,
  GATEWAY_NOT_FOUND_BACKOFF_MAX_MS,
  maxObservationAgeMs,
  MIN_REFRESH_DELAY_MS,
  RECONNECT_BACKOFF_BASE_MS,
  RECONNECT_BACKOFF_FLOOR_MS,
  RECONNECT_BACKOFF_MAX_MS,
  RECONNECT_STABLE_SESSION_MS,
  SCHEDULE_WRITE_RECHECK_MS,
  STATUS_RESPONSE_TIMEOUT_MS,
} from './settings'
import type {
  ChannelObservation,
  PluginLogger,
  RefreshReason,
  ResolvedDevice,
  SessionHealth,
  SessionMetrics,
} from './types'
import {
  asNonEmptyString,
  asRecord,
  AuthenticationError,
  backoffDelayMs,
  CircuitBreakerError,
  ConnectionError,
  ControlRejectedError,
  describeError,
  forLog,
  formatNative,
  GatewayNotFoundError,
  interruptibleSleep,
  labelAppliance,
  maskEmail,
  MQTT_CHANNEL,
  ProtocolError,
  raceTimeout,
  sleep,
  TIMED_OUT,
  type ResolvedAccount,
} from './utils'

/**
 * One control command, with enough about it to log and to gate.
 *
 * The command code travels alongside the builder rather than being dug out
 * of the frame, so a log line does not have to re-parse JSON this module
 * just produced.
 */
export interface ControlSpec {
  /** The numeric command. */
  command: number
  /** What this does, in words, for the log. */
  what: string
  build(input: ControlInput & { channelNumber: number }): OutboundFrame
}

/** What the session tells the platform when state arrives. */
export type ObservationListener = (
  deviceId: string,
  observation: ChannelObservation,
  reason: RefreshReason,
) => void

/** What the session tells the platform when the cloud is not answering. */
export type UnreachableListener = (error: unknown) => void

/** What the session tells the platform when one appliance has gone quiet. */
export type StaleListener = (deviceId: string) => void

/** Collaborators, all injectable so tests need no network and no real clock. */
export interface NaviLinkSessionOptions {
  log: PluginLogger
  account: ResolvedAccount
  devices: readonly ResolvedDevice[]
  statusIntervalSec: number
  rest?: NaviLinkRest
  createConnection?: (options: MqttConnectionOptions) => MqttConnection
  now?: () => number
  random?: () => number
  metrics?: SessionMetrics
  /** Fired when REST trips OPEN, so diagnostics can count a trip. */
  onCircuitOpen?: () => void
  /**
   * Sign-in finished one way or the other.
   *
   * `accepted` means the account was taken. A later network failure or a
   * rejected session token is not this. `rejected` means NaviLink refused
   * the email or password and sign-in has stopped.
   */
  onAuthentication?: (result: 'accepted' | 'rejected') => void
}

/** Everything the session tracks for one gateway. */
interface GatewayState {
  listed: ListedDevice
  topics: GatewayTopics
  context: RequestContext
  /** Channel descriptions, once `channelinfo` has answered. */
  infoByChannel: Map<number, ChannelInfo>
  /**
   * The status ask pending after another client's commands: `debounce` fires
   * {@link FOREIGN_COMMAND_REFRESH_MS} after the last one, `deadline`
   * {@link FOREIGN_COMMAND_MAX_WAIT_MS} after the first, whichever is sooner.
   */
  foreignRefresh: {
    debounce: ReturnType<typeof setTimeout>
    deadline: ReturnType<typeof setTimeout>
    channels: Set<number> | 'all'
  } | undefined
  /** The second ask, {@link FOREIGN_COMMAND_RECHECK_MS} after the first. */
  foreignRecheck: {
    timer: ReturnType<typeof setTimeout>
    channels: Set<number> | 'all'
  } | undefined
  /** The status ask {@link SCHEDULE_WRITE_RECHECK_MS} after a schedule write, per channel. */
  scheduleRechecks: Map<number, ReturnType<typeof setTimeout>>
}

/** One channel's newest schedule press, and every caller waiting on it. */
interface ScheduleWish {
  on: boolean
  settle: { resolve: () => void; reject: (error: unknown) => void }[]
}

/** The schedule presses for one gateway. */
interface ScheduleQueue {
  running: boolean
  /** By channel number; a newer press for a channel replaces its wish. */
  pending: Map<number, ScheduleWish>
}

/** A schedule read waiting for its answer. */
interface ScheduleWaiter {
  channelNumber: number
  /** The `sessionID` the read was sent with. The answer echoes it, truncated. */
  sessionId: string
  resolve: (frame: unknown) => void
  /** Why the last answer to this read was refused, if one was. */
  refused: string[] | undefined
}

/** What a schedule read found. */
interface ReadSchedule {
  days: ScheduleDay[]
  weeklyControl: number | undefined
}

/** Settles a schedule read whose connection went away. */
const SCHEDULE_READ_ABANDONED: unique symbol = Symbol('schedule read abandoned')

/** `weeklyControl`: follow the weekly schedule. */
const SCHEDULE_ON = 1

/** `weeklyControl`: recirculate all the time. */
const SCHEDULE_OFF = 2

/**
 * The shortest echo of a `sessionID` that is matched. The cloud truncates
 * the milliseconds it is sent to seconds: ten digits.
 */
const SESSION_ID_ECHO_MIN = 10

/** How many reasons a refused schedule answer's log line lists. */
const SCHEDULE_PROBLEMS_SHOWN = 5

/** The first few reasons, and how many more: a crafted frame could carry thousands. */
function summarizeProblems(problems: readonly string[]): string {
  const shown = problems.slice(0, SCHEDULE_PROBLEMS_SHOWN)
  const more = problems.length - shown.length
  return `${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`
}

/**
 * A group of topics the session subscribes to separately and can do without:
 * the account-wide status answers, the gateways' command topics, and the
 * schedule answers.
 */
type OptionalGroup = 'commands' | 'sessions' | 'schedule'

/**
 * The broker dropped the connection over an optional subscription.
 *
 * The connection itself was accepted, so the signature is right: the session
 * connects again at once, leaving that group out, rather than treating this
 * as an outage or trying the other signature.
 */
class OptionalSubscriptionDropped extends Error {
  constructor(readonly dropped: unknown) {
    super(`the broker closed the connection over an optional subscription: ${describeError(dropped)}`)
    this.name = 'OptionalSubscriptionDropped'
  }
}

/** Every channel either set names, as a new set; `all` if either is. */
function unionChannels(a: Set<number> | 'all', b: Set<number> | 'all'): Set<number> | 'all' {
  return a === 'all' || b === 'all' ? 'all' : new Set([...a, ...b])
}

/** The first entry of a map, in insertion order. */
function firstEntry<K, V>(map: ReadonlyMap<K, V>): [K, V] | undefined {
  for (const entry of map) {
    return entry
  }
  return undefined
}

/** Owns the plugin's entire relationship with the NaviLink cloud. */
export class NaviLinkSession {
  private readonly options: NaviLinkSessionOptions

  private readonly log: PluginLogger

  private readonly rest: NaviLinkRest

  private readonly now: () => number

  private readonly gateways = new Map<string, GatewayState>()

  private readonly observations = new Map<string, ChannelObservation>()

  /** Each device's last real water probe readings. See {@link keepWaterReadings}. */
  private readonly lastWaterReadings = new Map<
    string,
    Partial<Record<WaterProbe, { value: number; at: number }>>
  >()

  private readonly observationListeners: ObservationListener[] = []

  private readonly unreachableListeners: UnreachableListener[] = []

  private readonly staleListeners: StaleListener[] = []

  private connection: MqttConnection | undefined

  /** Gateway firmware by MAC, read once per session for the log and bug reports. */
  private readonly firmwareByMac = new Map<string, string>()

  private clientId = randomUUID()

  private running = false

  /** Resolves when the current connection ends, so the loop can wait on it. */
  private sessionEnded: (() => void) | undefined

  private backoffSleep: { interrupt(): void } | undefined

  private statusTimer: ReturnType<typeof setInterval> | undefined

  /** Asks again for a description that did not arrive. */
  private describeTimer: ReturnType<typeof setInterval> | undefined

  private refreshTimer: ReturnType<typeof setTimeout> | undefined

  /** Set when the account was rejected, which stops the loop permanently. */
  private fatal: Error | undefined

  /** True while a poll, not a push, is asking for status. */
  private pollInFlight = false

  /** Aborts in-flight REST so shutdown does not wait out a 30s request deadline. */
  private readonly abort = new AbortController()

  private expiresAt: number | undefined

  private lastRefreshAt: number | undefined

  private lastMqttEventAt: number | undefined

  /** Families already announced at info, so a later channelinfo is not a new event. */
  private readonly announcedFamilies = new Set<string>()

  /** Firmware lines already announced at info, so a credential refresh is not a new event. */
  private readonly announcedFirmware = new Set<string>()

  /** True after the first `Publish-subscribe (mqtt) up` line, so a refresh is not a boot. */
  private liveAnnounced = false

  /** True after an unexpected drop, so the next connect is a recovery. */
  private liveWasDown = false

  /**
   * Optional subscriptions the broker has refused: by a failure code, or by
   * dropping the connection over them twice in a row. Every later connect,
   * the hourly credential refresh included, leaves them out, so a refusal is
   * warned about once and costs no further connects.
   */
  private readonly optionalRefused = new Set<OptionalGroup>()

  /**
   * Optional subscriptions the broker dropped a connection over since they
   * were last granted. Once may be chance; a second time is taken as policy.
   */
  private readonly optionalDropped = new Set<OptionalGroup>()

  /** Optional subscriptions the next connection leaves out, after a drop over them. */
  private readonly optionalSkipNext = new Set<OptionalGroup>()

  /**
   * Optional subscriptions whose SUBSCRIBE went unanswered and has been
   * warned about. A SUBSCRIBE that is not acknowledged in time is not a
   * refusal and is asked again on every connect, but said once, not hourly.
   */
  private readonly optionalUnansweredWarned = new Set<OptionalGroup>()

  /**
   * The last frame on a session topic. This session's own answers match two
   * subscriptions, its own topic and the account-wide one, and the broker
   * delivers a copy for each; the second is dropped.
   */
  private lastSessionFrame: { topic: string; payload: string } | undefined

  /** True when the current wait ended because this plugin closed the socket. */
  private lastCloseWasExpected = false

  /**
   * Spacing and lockout for control commands.
   *
   * Owned here rather than by the per-connection gateway record, so a
   * credential refresh during a lockout does not forget it.
   */
  private readonly controlGate: ControlGate

  /** Gateways (by MAC) whose weekly-schedule answer topics are subscribed on this connection. */
  private readonly scheduleSubscribed = new Set<string>()

  /**
   * Whether the gateways' command topics are subscribed on this connection.
   * Without them a schedule press cannot see the NaviLink app's schedule
   * writes, and so cannot stop for one.
   */
  private commandsSubscribed = false

  /** True once a schedule press has been warned about going ahead without the command topics. */
  private warnedScheduleUnguarded = false

  /** Schedule presses waiting to be written, per gateway MAC. */
  private readonly scheduleQueues = new Map<string, ScheduleQueue>()

  /** The schedule read waiting for its answer, per gateway MAC. */
  private readonly scheduleWaiters = new Map<string, ScheduleWaiter>()

  /**
   * Schedule writes seen from other clients, per gateway MAC: the NaviLink
   * app, in practice. A press notes the count when it starts and does not
   * write if it has moved, because the week it read may be the one that
   * write replaced.
   */
  private readonly scheduleWritesSeen = new Map<string, number>()

  /**
   * A channel description a schedule press is waiting for, per gateway MAC.
   * Given the channels that answer described, or undefined if it never came.
   */
  private readonly infoWaiters = new Map<string, (described: readonly ChannelInfo[] | undefined) => void>()

  /** Gateways already warned about as offline, so an hourly refresh does not repeat it. */
  private readonly warnedOffline = new Set<string>()

  /** Configured gateways already warned about as missing from the account. */
  private readonly warnedMissing = new Set<string>()

  /** Configured appliances (by id) already warned about as not on their gateway. */
  private readonly warnedMissingChannel = new Set<string>()

  /** Gateways already warned about as not having described themselves. */
  private readonly warnedUndescribed = new Set<string>()

  /** True once a no-matching-gateway failure has been explained at warn. */
  private hasWarnedNoGateway = false

  constructor(options: NaviLinkSessionOptions) {
    this.options = options
    this.log = options.log
    this.now = options.now ?? Date.now
    this.controlGate = new ControlGate({
      now: this.now,
      spacingMs: CONTROL_RATE_LIMIT_MS,
      lockoutMs: CONTROL_LOCKOUT_MS,
    })
    this.rest = options.rest ?? new NaviLinkRest({
      log: options.log,
      signal: this.abort.signal,
      ...(options.onCircuitOpen === undefined ? {} : { onCircuitOpen: options.onCircuitOpen }),
      ...(options.metrics === undefined
        ? {}
        : { metrics: (sample) => options.metrics?.apiRequest(sample.durationMs, sample.ok) }),
    })
  }

  /** Register a handler for fresh state. */
  onObservation(listener: ObservationListener): void {
    this.observationListeners.push(listener)
  }

  /** Register a handler for the cloud becoming unreachable. */
  onUnreachable(listener: UnreachableListener): void {
    this.unreachableListeners.push(listener)
  }

  /** Register a handler for one appliance going stale while the broker is up. */
  onStale(listener: StaleListener): void {
    this.staleListeners.push(listener)
  }

  /** In-memory gauges for diagnostics. Never reads the network. */
  health(): SessionHealth {
    const mqttState = this.fatal !== undefined
      ? 'auth-failed'
      : !this.running
        ? 'stopped'
        : this.connection?.isConnected === true
          ? 'running'
          : 'connecting'
    return {
      mqttState,
      lastMqttEventAt: this.lastMqttEventAt ?? null,
      expiresAt: this.expiresAt ?? null,
      lastRefreshAt: this.lastRefreshAt ?? null,
      onlineDeviceIds: this.options.devices
        .filter((device) => this.observationFor(device.id) !== undefined)
        .map((device) => device.id),
    }
  }

  /** REST circuit-breaker state for diagnostics. Never reads the network. */
  circuitBreakerState(): string {
    return this.rest.getCircuitBreakerStatus().state
  }

  /**
   * The current state of a device, or undefined when there is none to trust.
   *
   * Undefined covers two cases that accessories treat identically: nothing has
   * arrived yet, and what arrived is too old to present as current. See the
   * file header on why a stale reading is not returned.
   */
  observationFor(deviceId: string): ChannelObservation | undefined {
    const observation = this.observations.get(deviceId)
    if (observation === undefined) {
      return undefined
    }
    const maxAgeMs = maxObservationAgeMs(this.options.statusIntervalSec)
    return this.now() - observation.observedAt > maxAgeMs ? undefined : observation
  }

  /** Start the session and keep it running until {@link stop}. */
  start(): void {
    if (this.running) {
      return
    }
    this.running = true
    this.runForever().catch((error: unknown) => {
      // The loop catches everything it expects. Reaching here is a bug, and
      // without this it would surface as an unhandled rejection, which ends
      // the Homebridge process.
      this.log.error(`session loop stopped: ${describeError(error)}`)
    })
  }

  /** Stop the session and release everything it holds. */
  async stop(): Promise<void> {
    this.running = false
    this.clearTimers()
    this.abandonScheduleReads()
    this.backoffSleep?.interrupt()
    this.controlGate.close()
    this.abort.abort()
    this.dropConnection()
    // `dropConnection` detaches before closing, so the close handler will not
    // wake the loop. Wake it here, or it waits on a session that has ended.
    this.endSessionWait()
    // A beat, so the DISCONNECT reaches the broker before Homebridge exits and
    // the gateway is not told we vanished when in fact we said goodbye.
    await sleep(50)
  }

  /**
   * Publish a control frame for a device.
   *
   * Rate-limited per gateway, and refused outright while a gateway is in a
   * control lockout. A HomeKit scene can touch several tiles at once, and the
   * cloud answers a burst by locking the account's control channel. See
   * {@link handleControlFailure}.
   */
  async publishControl(deviceId: string, spec: ControlSpec): Promise<void> {
    const parsed = parseDeviceId(deviceId)
    if (parsed === undefined || !this.isControllable(parsed.mac)) {
      throw new ControlRejectedError('the appliance is not connected')
    }
    await this.controlGate.acquire(parsed.mac)
    // Read again after the wait: a credential refresh can replace both the
    // socket and the gateway record while a command is queued, and the old
    // socket is closed.
    const gateway = this.gateways.get(parsed.mac)
    const connection = this.connection
    if (gateway === undefined || connection?.isConnected !== true) {
      throw new ControlRejectedError('the appliance is not connected')
    }
    this.options.metrics?.command()

    const frame = spec.build({
      context: gateway.context,
      topics: gateway.topics,
      channelNumber: parsed.channel,
      // The channel-status response topic, not a control-specific one: a
      // control is answered with a status frame rather than an acknowledgement.
      responseTopic: responseTopic(gateway.context, 'channelstatus'),
    })
    await connection.publish(frame.topic, frame.payload, STATUS_RESPONSE_TIMEOUT_MS)
    await this.confirmControl(gateway, parsed.channel)
  }

  /**
   * Make recirculation follow its weekly schedule, or run all the time.
   *
   * The protocol has no flag-only command: the write carries the whole week
   * (see `api/schedule.ts`). So each press re-reads the channel description
   * and the schedule from the appliance, refuses unless both say the write is
   * safe, and writes the schedule back with only the flag changed. Never a
   * remembered copy: the schedule may have been edited in the NaviLink app
   * since, and writing an old copy back would silently undo that edit.
   *
   * Presses queue per gateway, and the last press for a channel wins, as on
   * the other switches: a press made while another is being written waits
   * for it, and a press that is still waiting is replaced by a newer one. A
   * replaced press resolves when its replacement does.
   */
  async publishRecirculationSchedule(deviceId: string, on: boolean): Promise<void> {
    const parsed = parseDeviceId(deviceId)
    if (parsed === undefined || !this.isControllable(parsed.mac)) {
      throw new ControlRejectedError('the appliance is not connected')
    }
    if (!this.scheduleSubscribed.has(parsed.mac)) {
      throw new ControlRejectedError('weekly schedule topics unavailable; nothing sent')
    }
    let queue = this.scheduleQueues.get(parsed.mac)
    if (queue === undefined) {
      queue = { running: false, pending: new Map() }
      this.scheduleQueues.set(parsed.mac, queue)
    }
    const pending = queue.pending
    const done = new Promise<void>((resolve, reject) => {
      const wish = pending.get(parsed.channel)
      if (wish === undefined) {
        pending.set(parsed.channel, { on, settle: [{ resolve, reject }] })
      } else {
        wish.on = on
        wish.settle.push({ resolve, reject })
      }
    })
    if (!queue.running) {
      queue.running = true
      this.drainScheduleQueue(parsed.mac, queue).catch((error: unknown) => {
        // Each wish is settled inside; reaching here is a bug.
        this.log.error(`schedule queue stopped: ${describeError(error)}`)
      })
    }
    return done
  }

  /** Write every waiting press for one gateway, oldest channel first. */
  private async drainScheduleQueue(mac: string, queue: ScheduleQueue): Promise<void> {
    try {
      for (let next = firstEntry(queue.pending); next !== undefined; next = firstEntry(queue.pending)) {
        const [channel, wish] = next
        queue.pending.delete(channel)
        try {
          await this.writeScheduleFlag(mac, channel, wish.on)
          for (const waiting of wish.settle) {
            waiting.resolve()
          }
        } catch (error) {
          for (const waiting of wish.settle) {
            waiting.reject(error)
          }
        }
      }
    } finally {
      queue.running = false
    }
  }

  /**
   * One press: describe, read, and write the schedule back with the flag set.
   *
   * Describing and reading are not control commands, so they take no
   * control-gate slot and hold nothing else up. The write takes one, like any
   * other command, just before it goes out: spaced from the commands around
   * it, and refused if a lockout has been reported since the press began.
   * Another client's command can go out between the read and the write;
   * only a schedule write changes the week, and one seen since the press
   * began stops the press.
   */
  private async writeScheduleFlag(mac: string, channelNumber: number, on: boolean): Promise<void> {
    // Refused up front during a lockout, before anything is read.
    this.controlGate.check(mac)
    if (!this.commandsSubscribed && !this.warnedScheduleUnguarded) {
      this.warnedScheduleUnguarded = true
      this.log.warn(
        `${this.nameFor(mac, channelNumber)}: the gateway's command topics are not subscribed, so a schedule `
        + 'saved in the NaviLink app during a press cannot be seen; a press at that moment could undo it',
      )
    }
    const writesSeen = this.scheduleWritesSeen.get(mac) ?? 0
    // The setting at the heater can change at any time, and #79's captures
    // show `onDemandUse` changing with it, so the description is fetched
    // fresh rather than trusted from connect. This is the last check before a
    // write that replaces the week: a None or HotButton heater, or a family
    // the write has not been tested on, never gets one, whoever asks.
    const described = await this.describeChannel(mac, channelNumber)
    if (!isScheduleFamily(described.raw)) {
      throw new ControlRejectedError(
        `the schedule write has not been tested on ${familyOf(described.raw)} appliances; nothing sent`,
      )
    }
    if (!hasRecirculationPumpMode(described.raw)) {
      throw new ControlRejectedError('recirculation is not in a scheduled pump mode; nothing sent')
    }
    const read = await this.readWeeklySchedule(mac, channelNumber)
    // The connection the week was read on. A new one may have missed another
    // client's schedule write while it was being set up.
    const readOn = this.connection
    const wanted = on ? SCHEDULE_ON : SCHEDULE_OFF
    if (read.weeklyControl === wanted) {
      // Every write replaces the week, so one that changes nothing is not made.
      this.log.debug(`${this.nameFor(mac, channelNumber)}: schedule flag already ${wanted}; nothing sent`)
      const gateway = this.gateways.get(mac)
      if (gateway !== undefined) {
        await this.confirmControl(gateway, channelNumber)
      }
      return
    }
    const refuseIfWrittenSince = (): void => {
      if ((this.scheduleWritesSeen.get(mac) ?? 0) !== writesSeen) {
        // Writing the week read before it would undo that write.
        throw new ControlRejectedError('another client wrote the schedule during this press; nothing sent')
      }
    }
    // Before taking a slot, so a refusal costs the next command no wait, and
    // again after, for a write seen while waiting for the slot.
    refuseIfWrittenSince()
    await this.controlGate.acquire(mac)
    refuseIfWrittenSince()
    const gateway = this.gateways.get(mac)
    const connection = this.connection
    if (gateway === undefined || connection?.isConnected !== true) {
      throw new ControlRejectedError('the appliance is not connected')
    }
    if (connection !== readOn) {
      throw new ControlRejectedError('the connection changed during this press; nothing sent')
    }
    this.options.metrics?.command()
    const frame = weeklyScheduleControl({
      context: gateway.context,
      topics: gateway.topics,
      responseTopic: responseTopic(gateway.context, 'weeklyschedule'),
      channelNumber,
      on,
      days: read.days,
    })
    await connection.publish(frame.topic, frame.payload, STATUS_RESPONSE_TIMEOUT_MS)
    await this.confirmControl(gateway, channelNumber)
    this.recheckAfterScheduleWrite(gateway, channelNumber)
  }

  /**
   * Ask for status once more, {@link SCHEDULE_WRITE_RECHECK_MS} after a
   * schedule write. See that constant for why one ask is not enough here.
   */
  private recheckAfterScheduleWrite(gateway: GatewayState, channelNumber: number): void {
    const earlier = gateway.scheduleRechecks.get(channelNumber)
    if (earlier !== undefined) {
      clearTimeout(earlier)
    }
    const timer = setTimeout(() => {
      gateway.scheduleRechecks.delete(channelNumber)
      this.requestStatus(gateway, channelNumber).catch((error: unknown) => {
        this.log.debug(`status request after a schedule write failed: ${describeError(error)}`)
      })
    }, SCHEDULE_WRITE_RECHECK_MS)
    timer.unref?.()
    gateway.scheduleRechecks.set(channelNumber, timer)
  }

  /**
   * Ask for status right after a control.
   *
   * A PUBACK only means the broker has it. Confirmation that the appliance
   * acted is a status frame, and asking for one now closes the loop in a
   * second or two rather than at the next poll. The appliance's own
   * post-control frame has been observed carrying the pre-control value, so
   * this deliberately asks again rather than trusting it. A failed ask must
   * not fail the HomeKit write: the command was already accepted.
   */
  private async confirmControl(gateway: GatewayState, channelNumber: number): Promise<void> {
    try {
      await this.requestStatus(gateway, channelNumber)
    } catch (error) {
      this.log.debug(`post-control status request failed: ${describeError(error)}`)
    }
  }

  /**
   * Ask the gateway to describe its channels again, and return this one.
   *
   * Throws a {@link ControlRejectedError} ending in "nothing sent" when no
   * description arrives, because then a schedule write does not happen. The
   * channel must be in that answer: the channels kept from earlier ones are
   * never removed, so one a fresh description leaves out would otherwise be
   * judged on what it said before.
   */
  private async describeChannel(mac: string, channelNumber: number): Promise<ChannelInfo> {
    const gateway = this.gateways.get(mac)
    if (gateway === undefined || this.connection?.isConnected !== true) {
      throw new ControlRejectedError('the appliance is not connected')
    }
    const answered = new Promise<readonly ChannelInfo[] | undefined>((resolve) => {
      this.infoWaiters.set(mac, resolve)
    })
    let fresh: readonly ChannelInfo[]
    try {
      await this.requestChannelInfo(gateway)
      const result = await raceTimeout(answered, STATUS_RESPONSE_TIMEOUT_MS)
      if (result === TIMED_OUT || result === undefined) {
        throw new ControlRejectedError('channel description did not arrive; nothing sent')
      }
      fresh = result
    } finally {
      this.infoWaiters.delete(mac)
    }
    const described = fresh.find((channel) => channel.channelNumber === channelNumber)
    if (described === undefined) {
      throw new ControlRejectedError(`channel ${channelNumber} not in the fresh description; nothing sent`)
    }
    return described
  }

  /**
   * Read one channel's weekly schedule, or throw saying why it cannot be trusted.
   *
   * Every failure is a {@link ControlRejectedError} ending in "nothing sent",
   * because each one is the reason a schedule write did not happen. The
   * answer is matched to this read by `sessionID`, so a late answer to an
   * earlier read, which may predate an edit made in the app, is never the
   * week written back.
   */
  private async readWeeklySchedule(mac: string, channelNumber: number): Promise<ReadSchedule> {
    const gateway = this.gateways.get(mac)
    const connection = this.connection
    if (gateway === undefined || connection?.isConnected !== true) {
      throw new ControlRejectedError('the appliance is not connected')
    }
    const request = weeklyScheduleRequest({
      context: gateway.context,
      topics: gateway.topics,
      responseTopic: responseTopic(gateway.context, 'weeklyschedule'),
      channelNumber,
    })
    const sessionId = asNonEmptyString(asRecord(JSON.parse(request.payload) as unknown)?.sessionID)
    if (sessionId === undefined) {
      throw new ControlRejectedError('internal: schedule read has no sessionID; nothing sent')
    }
    const waiter: ScheduleWaiter = { channelNumber, sessionId, resolve: () => undefined, refused: undefined }
    const answered = new Promise<unknown>((resolve) => {
      waiter.resolve = resolve
    })
    this.scheduleWaiters.set(mac, waiter)
    try {
      await connection.publish(request.topic, request.payload, STATUS_RESPONSE_TIMEOUT_MS)
      const frame = await raceTimeout(answered, STATUS_RESPONSE_TIMEOUT_MS)
      if (frame === TIMED_OUT) {
        throw new ControlRejectedError(waiter.refused === undefined
          ? 'weekly schedule did not arrive; nothing sent'
          : `weekly schedule not trusted (${summarizeProblems(waiter.refused)}); nothing sent`)
      }
      if (frame === SCHEDULE_READ_ABANDONED) {
        throw new ControlRejectedError('the connection closed during the schedule read; nothing sent')
      }
      // Checked again here, though only an answer that passed is handed over:
      // this is the week that gets written.
      const parsed = parseScheduleAnswer(frame)
      const problems = [...(parsed.ok ? [] : parsed.problems), ...this.scheduleAnswerSenderProblems(mac, frame)]
      if (!parsed.ok || problems.length > 0) {
        throw new ControlRejectedError(`weekly schedule not trusted (${summarizeProblems(problems)}); nothing sent`)
      }
      return { days: parsed.schedule.days, weeklyControl: parsed.schedule.weeklyControl }
    } finally {
      if (this.scheduleWaiters.get(mac) === waiter) {
        this.scheduleWaiters.delete(mac)
      }
    }
  }

  /**
   * Why a schedule answer is not from this gateway, if it is not.
   *
   * The recorded answer names its sender, `clientID: navilink-{mac}`, and its
   * appliance, `response.macAddress`. Both must name the gateway the read was
   * sent to: the week from this answer is written back to that gateway.
   */
  private scheduleAnswerSenderProblems(mac: string, frame: unknown): string[] {
    const root = asRecord(frame)
    const named = asNonEmptyString(asRecord(root?.response)?.macAddress)?.toLowerCase()
    const sender = asNonEmptyString(root?.clientID)?.toLowerCase()
    const problems: string[] = []
    if (named !== mac.toLowerCase()) {
      problems.push('macAddress missing or names another appliance')
    }
    if (sender !== `navilink-${mac.toLowerCase()}`) {
      problems.push('clientID missing or not this gateway')
    }
    return problems
  }

  /**
   * End every schedule press that is waiting on an answer.
   *
   * Called on stop and when the connection closes: the answer cannot arrive
   * on a closed connection, and the read's timer is cleared rather than left
   * to run out.
   */
  private abandonScheduleReads(): void {
    for (const waiter of this.scheduleWaiters.values()) {
      waiter.resolve(SCHEDULE_READ_ABANDONED)
    }
    this.scheduleWaiters.clear()
    for (const waiter of this.infoWaiters.values()) {
      waiter(undefined)
    }
    this.infoWaiters.clear()
  }

  /** True when this gateway is known and the live connection is up. */
  private isControllable(mac: string): boolean {
    return this.gateways.has(mac) && this.connection?.isConnected === true
  }

  // --- Lifecycle --------------------------------------------------------------

  /**
   * Sign in, connect, and keep doing so.
   *
   * One loop rather than a web of callbacks, so the order of operations is
   * readable and there is exactly one place that decides whether to try again.
   */
  private async runForever(): Promise<void> {
    let attempt = 0
    while (this.running) {
      let maxMs = RECONNECT_BACKOFF_MAX_MS
      try {
        await this.establish()
        if (!this.running) {
          // Stopped while connecting. `stop` closed what existed then; a
          // connection that came up after it must not stay open behind it.
          this.clearTimers()
          this.dropConnection()
          return
        }
        this.hasWarnedNoGateway = false
        const establishedAt = this.now()
        await this.waitForSessionEnd()
        if (!this.running) {
          return
        }
        // A credential refresh closes the socket on purpose. Re-sign-in is
        // immediate, like the sibling plugins' token-refresh reconnect: no
        // outage line, no backoff, no recovery line for a drop we caused.
        if (this.lastCloseWasExpected) {
          attempt = 0
          continue
        }
        // Only a session that stayed up earns a fresh backoff. One the broker
        // drops straight after accepting it keeps climbing, or the plugin
        // would sign in again every second or two for as long as that lasts.
        // See RECONNECT_STABLE_SESSION_MS.
        attempt = this.now() - establishedAt >= RECONNECT_STABLE_SESSION_MS ? 1 : attempt + 1
      } catch (error) {
        // Nothing from a failed attempt may outlive it. A socket that opened
        // before a later step failed would otherwise keep polling and
        // delivering frames through the whole backoff.
        this.clearTimers()
        this.dropConnection()
        if (error instanceof AuthenticationError && error.credentialsRejected) {
          this.stopPermanently(error)
          return
        }
        // A missing gateway is reported to the platform once, like the warn
        // below. Every retry would otherwise re-arm the platform's hourly
        // outage warning for a configuration problem that has not changed.
        const isRepeatNoGateway = error instanceof GatewayNotFoundError && this.hasWarnedNoGateway
        if (!isRepeatNoGateway) {
          this.notifyUnreachable(error)
        }
        if (error instanceof CircuitBreakerError) {
          // The OPEN line already named the outage. Fail-fast until cooldown.
          await this.waitToReconnect(Math.max(error.retryAfterMs, 1_000))
          continue
        }
        attempt += 1
        if (error instanceof GatewayNotFoundError) {
          maxMs = GATEWAY_NOT_FOUND_BACKOFF_MAX_MS
          this.explainNoGateway(error)
        } else {
          this.log.warn(`session failed: ${describeError(error)}`)
        }
      }
      if (!this.running) {
        return
      }
      const delay = backoffDelayMs({
        attempt: Math.max(attempt, 1),
        baseMs: RECONNECT_BACKOFF_BASE_MS,
        maxMs,
        floorMs: RECONNECT_BACKOFF_FLOOR_MS,
        ...(this.options.random === undefined ? {} : { random: this.options.random }),
      })
      await this.waitToReconnect(delay)
    }
  }

  /**
   * Say once that no configured gateway is on the account.
   *
   * Usually a configuration mistake. Repeating it on every retry, for as long
   * as the mistake stays in the file, would bury every other line.
   */
  private explainNoGateway(error: GatewayNotFoundError): void {
    const line = `session failed: ${error.message}; check each appliance id in the settings`
    if (this.hasWarnedNoGateway) {
      this.log.debug(line)
      return
    }
    this.hasWarnedNoGateway = true
    this.log.warn(line)
  }

  /** Sleep the reconnect delay, abortable on shutdown. */
  private async waitToReconnect(delayMs: number): Promise<void> {
    if (!this.running) {
      return
    }
    this.log.info(`reconnect in ${Math.round(delayMs / 1_000)}s`)
    const backoff = interruptibleSleep(delayMs)
    this.backoffSleep = backoff
    await backoff.promise
    this.backoffSleep = undefined
  }

  /** Sign in, list devices, connect MQTT, subscribe, and ask for state. */
  private async establish(): Promise<void> {
    this.clearTimers()
    this.dropConnection()
    const tokens = await this.rest.signIn(this.options.account.email, this.options.account.password)
    this.reportAuthentication('accepted')
    this.expiresAt = tokens.expiresAt
    if (this.lastRefreshAt !== undefined) {
      this.options.metrics?.sessionRefresh()
    }
    this.lastRefreshAt = this.now()
    this.log.debug(`signed in as ${maskEmail(this.options.account.email)}`)

    const listed = await this.rest.listDevices({
      email: this.options.account.email,
      accessToken: tokens.accessToken,
    })
    this.adoptGateways(listed, tokens.userSeq)
    if (this.gateways.size === 0) {
      throw new GatewayNotFoundError('the account has no gateway matching any configured device')
    }
    await this.readFirmware(tokens.accessToken)

    await this.openConnection(tokens)
    if (!this.running) {
      return
    }
    this.scheduleRefresh(tokens)
    this.scheduleStatusPolling()
    this.scheduleDescribing()
    for (const gateway of this.gateways.values()) {
      await this.requestChannelInfo(gateway)
    }
  }

  /** Match the account's gateways against what the user configured. */
  private adoptGateways(listed: readonly ListedDevice[], userSeq: string): void {
    const wanted = new Set(
      this.options.devices
        .map((device) => parseDeviceId(device.id)?.mac)
        .filter((mac): mac is string => mac !== undefined),
    )
    this.gateways.clear()
    for (const entry of listed) {
      if (!wanted.has(entry.macAddress)) {
        this.log.debug(
          `ignoring ${this.nameFor(entry.macAddress)}: not configured`,
        )
        continue
      }
      this.noteListedState(entry)
      const context = requestContextFor(entry, { userSeq, clientId: this.clientId })
      this.gateways.set(entry.macAddress, {
        listed: entry,
        topics: buildTopics(context),
        context,
        infoByChannel: new Map(),
        foreignRefresh: undefined,
        foreignRecheck: undefined,
        scheduleRechecks: new Map(),
      })
    }
    for (const mac of wanted) {
      if (this.gateways.has(mac)) {
        this.warnedMissing.delete(mac)
        continue
      }
      this.warnOncePer(this.warnedMissing, mac, `${this.nameFor(mac)}: not on this account`)
    }
  }

  /**
   * Say when the cloud lists a gateway as offline, once per spell offline.
   *
   * The device list is read on every credential refresh, about hourly. A
   * gateway that stays offline for a week would otherwise repeat the same
   * warning a hundred and sixty times. Seeing it online again re-arms it.
   */
  private noteListedState(entry: ListedDevice): void {
    if (entry.connected === 2) {
      this.warnedOffline.delete(entry.macAddress)
      return
    }
    this.warnOncePer(
      this.warnedOffline,
      entry.macAddress,
      `${this.nameFor(entry.macAddress)}: cloud reports offline; subscribing`,
    )
  }

  /** Warn the first time, debug after, until the key is cleared. */
  private warnOncePer(warned: Set<string>, key: string, line: string): void {
    if (warned.has(key)) {
      this.log.debug(line)
      return
    }
    warned.add(key)
    this.log.warn(line)
  }

  /**
   * Read each gateway's firmware, once per session.
   *
   * Only so the log says which firmware a report is about. The endpoint that
   * carries it also carries the installation's street address and
   * coordinates, which is why it is read through a method that takes only the
   * version and why nothing else from that response is available here.
   *
   * Never fatal: this endpoint has been seen answering 403 on accounts whose
   * device list works perfectly well, and an unknown firmware is not a reason
   * to refuse to run.
   */
  private async readFirmware(accessToken: string): Promise<void> {
    const byMac = await readFirmwareFor(this.rest, this.log, {
      email: this.options.account.email,
      accessToken,
      gateways: [...this.gateways.values()].map((gateway) => gateway.listed),
    })
    for (const [mac, firmware] of byMac) {
      this.firmwareByMac.set(mac, firmware)
      const line = `${this.nameFor(mac)} firmware ${firmware}`
      const key = `${mac}:${firmware}`
      if (this.announcedFirmware.has(key)) {
        this.log.debug(line)
      } else {
        this.announcedFirmware.add(key)
        this.log.info(line)
      }
    }
  }

  /** The gateway firmware behind a device, when the cloud disclosed it. */
  firmwareFor(deviceId: string): string | undefined {
    const mac = parseDeviceId(deviceId)?.mac
    return mac === undefined ? undefined : this.firmwareByMac.get(mac)
  }

  /** Appliance name from config, or a labelled masked gateway if there is none. */
  private nameFor(mac: string, channel?: number): string {
    const onGateway = this.options.devices.filter((device) => parseDeviceId(device.id)?.mac === mac)
    const exact = channel === undefined
      ? undefined
      : onGateway.find((device) => parseDeviceId(device.id)?.channel === channel)
    return labelAppliance({ mac, name: exact?.name ?? onGateway[0]?.name })
  }

  /**
   * Open the MQTT connection, trying both Host header signatures.
   *
   * The fallback itself is in {@link openIotConnection}, shared with
   * discovery. What is particular to the session is the last will and when
   * the close handler is attached.
   */
  private async openConnection(tokens: NaviLinkSessionTokens): Promise<void> {
    // Each drop over an optional group leaves that group out of the next try,
    // so there can be one try more than there are groups.
    const tries = 4
    let connection: MqttConnection | undefined
    for (let attempt = 1; connection === undefined; attempt += 1) {
      try {
        connection = await openIotConnection({
          log: this.log,
          options: this.connectionOptions(tokens),
          createConnection: this.options.createConnection,
          prepare: (candidate) => {
            candidate.onMessage((message) => this.handleMessage(message.topic, message.payload))
          },
          subscribe: (candidate) => this.subscribeAll(candidate),
        })
      } catch (error) {
        if (!(error instanceof OptionalSubscriptionDropped) || attempt >= tries) {
          throw error
        }
        if (!this.running) {
          // Stopping: no reason to connect again, and no outage to report.
          return
        }
        this.log.debug(`${MQTT_CHANNEL} connecting again without the topics the broker dropped it over`)
      }
    }
    if (!this.running) {
      // Stopped while this was connecting: `stop` found no connection to close.
      connection.close()
      return
    }
    this.connection = connection
    // Close is only a session event after the connection is the live one.
    // A refused fallback must not look like an outage mid-establish.
    connection.onClose((error) => this.handleConnectionClosed(connection, error))
    if (!this.liveAnnounced || this.liveWasDown) {
      this.log.info(`${MQTT_CHANNEL} up`)
      this.liveAnnounced = true
      this.liveWasDown = false
    } else {
      this.log.debug(`${MQTT_CHANNEL} up`)
    }
  }

  private connectionOptions(
    tokens: NaviLinkSessionTokens,
  ): Omit<MqttConnectionOptions, 'signHostWithPort'> {
    // One gateway's will, because a will is per connection and there is one
    // connection. On a multi-gateway account the others simply do not get the
    // courtesy notice, which costs nothing: it only tells a gateway whether an
    // app is watching.
    const first = [...this.gateways.values()][0]
    return {
      log: this.log,
      credentials: tokens.credentials,
      clientId: this.clientId,
      ...(first === undefined ? {} : {
        will: {
          topic: first.topics.appConnection,
          payload: appDisconnectWill(first.context, first.topics.appConnection),
          qos: 1,
          retain: false,
        },
      }),
    }
  }

  private async subscribeAll(connection: MqttConnection): Promise<void> {
    const topics = [...this.gateways.values()]
      .flatMap((gateway) => gateway.topics.subscriptions)
      .map((topic) => ({ topic, qos: 1 as const }))
    await connection.subscribe(topics)
    const gateways = [...this.gateways.values()]
    await this.subscribeOptionalGroup(
      connection,
      'sessions',
      [...new Set(gateways.flatMap((gateway) => gateway.topics.accountStatusSubscriptions))],
      'a change made in the NaviLink app will cost a status request',
    )
    // False until granted on this connection, including when the SUBSCRIBE throws.
    this.commandsSubscribed = false
    this.commandsSubscribed = await this.subscribeOptionalGroup(
      connection,
      'commands',
      gateways.flatMap((gateway) => gateway.topics.commandSubscriptions),
      'changes made in the NaviLink app may wait for the next status poll',
    )
    // Only for a gateway with a schedule switch: an account that never asked
    // for the switch must not be put at risk by its topics. The answer topic
    // is this session's own, which names no gateway, so one SUBSCRIBE covers
    // every gateway with the switch, and its answers are told apart by the
    // MAC they name.
    this.scheduleSubscribed.clear()
    const scheduled = gateways.filter((gateway) => this.options.devices.some(
      (device) => device.recirculationSchedule && parseDeviceId(device.id)?.mac === gateway.listed.macAddress,
    ))
    if (scheduled.length > 0 && await this.subscribeOptionalGroup(
      connection,
      'schedule',
      [...new Set(scheduled.flatMap((gateway) => gateway.topics.scheduleSubscriptions))],
      'the recirculation schedule switch is unavailable',
    )) {
      for (const gateway of scheduled) {
        this.scheduleSubscribed.add(gateway.listed.macAddress)
      }
    }
  }

  /**
   * Subscribe to a group of topics the session can do without, and return
   * whether the broker granted it on this connection.
   *
   * A separate SUBSCRIBE, so a refusal names these topics and nothing else,
   * and not fatal, unlike the status topics. What the broker did is
   * remembered per group:
   *
   * - A failure code is its policy, which a reconnect will not change: the
   *   group is warned about once and not asked for again until a restart.
   * - A SUBSCRIBE not acknowledged in time, on a connection that is still up,
   *   is not a refusal: the group goes without on this connection and is
   *   asked for again on the next. Warned about once, not at every hourly
   *   reconnect.
   * - A dropped connection may be the broker's answer to these topics, or
   *   chance. The connection cannot carry on, so this throws
   *   {@link OptionalSubscriptionDropped}, and the next connection, a moment
   *   later, leaves the group out. The one after asks again; a second drop
   *   over the group in a row is taken as a refusal.
   */
  private async subscribeOptionalGroup(
    connection: MqttConnection,
    group: OptionalGroup,
    topics: readonly string[],
    consequence: string,
  ): Promise<boolean> {
    if (topics.length === 0 || this.optionalRefused.has(group)) {
      return false
    }
    if (this.optionalSkipNext.delete(group)) {
      this.log.debug(`${consequence} on this connection: the broker dropped the last one over these topics`)
      return false
    }
    try {
      await connection.subscribe(topics.map((topic) => ({ topic, qos: 1 as const })))
    } catch (error) {
      if (!connection.isConnected) {
        if (this.optionalDropped.has(group)) {
          this.optionalRefused.add(group)
          this.log.warn(`${describeError(error)}; ${consequence}`)
        } else {
          this.optionalDropped.add(group)
          this.optionalSkipNext.add(group)
          this.log.warn(`${describeError(error)}; ${consequence} until a later connect asks again`)
        }
        throw new OptionalSubscriptionDropped(error)
      }
      if (error instanceof ProtocolError) {
        this.optionalRefused.add(group)
        this.log.warn(`${describeError(error)}; ${consequence}`)
        return false
      }
      const line = `${describeError(error)}; ${consequence} until the next connect`
      if (this.optionalUnansweredWarned.has(group)) {
        this.log.debug(line)
      } else {
        this.optionalUnansweredWarned.add(group)
        this.log.warn(line)
      }
      return false
    }
    this.optionalDropped.delete(group)
    this.optionalUnansweredWarned.delete(group)
    return true
  }

  private handleConnectionClosed(from: MqttConnection, error: Error): void {
    if (this.connection !== from) {
      return
    }
    this.connection = undefined
    this.clearTimers()
    this.abandonScheduleReads()
    this.lastCloseWasExpected = error instanceof ConnectionError && error.expected
    if (this.running && !this.lastCloseWasExpected) {
      this.liveWasDown = true
      this.options.metrics?.mqttReconnect()
      this.notifyUnreachable(error)
    }
    this.endSessionWait()
  }

  /** Wake {@link runForever} from {@link waitForSessionEnd}, if it is waiting. */
  private endSessionWait(): void {
    const ended = this.sessionEnded
    this.sessionEnded = undefined
    ended?.()
  }

  private waitForSessionEnd(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.sessionEnded = resolve
    })
  }

  /** Stop trying, and say why exactly once. */
  private stopPermanently(error: Error): void {
    this.running = false
    this.fatal = error
    this.clearTimers()
    this.dropConnection()
    this.log.error(`${error.message}; sign-in stopped`)
    this.reportAuthentication('rejected')
    this.notifyUnreachable(error)
  }

  /** Tell the platform, and keep a thrown listener from stopping the session. */
  private reportAuthentication(result: 'accepted' | 'rejected'): void {
    try {
      this.options.onAuthentication?.(result)
    } catch (error) {
      this.log.debug(`an authentication listener threw: ${describeError(error)}`)
    }
  }

  // --- Requests ---------------------------------------------------------------

  private async requestChannelInfo(gateway: GatewayState): Promise<void> {
    const connection = this.connection
    if (connection?.isConnected !== true) {
      return
    }
    const frame = channelInfoRequest({
      context: gateway.context,
      topics: gateway.topics,
      responseTopic: responseTopic(gateway.context, 'channelinfo'),
    })
    await connection.publish(frame.topic, frame.payload, STATUS_RESPONSE_TIMEOUT_MS)
  }

  private async requestStatus(gateway: GatewayState, channelNumber: number): Promise<void> {
    const connection = this.connection
    if (connection?.isConnected !== true) {
      return
    }
    const unitCount = unitCountOf(gateway.infoByChannel.get(channelNumber)?.raw)
    const frame = channelStatusRequest({
      context: gateway.context,
      topics: gateway.topics,
      responseTopic: responseTopic(gateway.context, 'channelstatus'),
      channelNumber,
      unitCount,
    })
    await connection.publish(frame.topic, frame.payload, STATUS_RESPONSE_TIMEOUT_MS)
  }

  /** Ask every known channel for its state. Returns how many requests failed. */
  private async requestAllStatus(): Promise<number> {
    let failed = 0
    for (const gateway of this.gateways.values()) {
      for (const channelNumber of gateway.infoByChannel.keys()) {
        try {
          await this.requestStatus(gateway, channelNumber)
        } catch (error) {
          failed += 1
          this.log.debug(`status request failed: ${describeError(error)}`)
        }
      }
    }
    return failed
  }

  // --- Inbound ----------------------------------------------------------------

  private handleMessage(topic: string, payload: string): void {
    this.lastMqttEventAt = this.now()
    const kind = classifyTopic(topic)
    if (kind === 'other') {
      return
    }
    let frame: unknown
    try {
      frame = JSON.parse(payload)
    } catch {
      this.log.debug(`ignoring a ${kind} frame that is not JSON`)
      return
    }
    const gateway = this.gatewayFor(topic, frame)
    if (gateway === undefined) {
      return
    }
    if (topic.startsWith(gateway.topics.accountSessions)) {
      const last = this.lastSessionFrame
      if (last !== undefined && last.topic === topic && last.payload === payload) {
        return
      }
      this.lastSessionFrame = { topic, payload }
    }
    switch (kind) {
      case 'channelinfo':
        this.handleChannelInfo(gateway, frame)
        return
      case 'channelstatus':
        this.handleChannelStatus(gateway, frame, isAnswerToAnotherClient(gateway.topics, topic))
        return
      case 'controlfail':
        this.handleControlFailure(gateway, frame)
        return
      case 'command':
        this.handleCommand(gateway, frame)
        return
      case 'weeklyschedule':
        this.handleWeeklySchedule(gateway, topic, frame)
        return
      case 'connection':
        this.log.debug(`${this.nameFor(gateway.listed.macAddress)}: gateway connection event`)
        return
    }
  }

  /**
   * Which gateway a frame is about.
   *
   * Answers arrive on the gateway prefix, which contains the MAC, so a frame
   * can be attributed even though it may be the answer to somebody else's
   * request: the NaviLink app on a phone, or the wall controller. That is how
   * a setpoint changed elsewhere reaches HomeKit without being asked for.
   */
  private gatewayFor(topic: string, frame: unknown): GatewayState | undefined {
    // The gateway's own topics name it as their third segment,
    // `cmd/{dt}/navilink-{mac}/...`. Matched as a whole segment there, not
    // anywhere in the topic: another client's session topic can carry the
    // same text in its client id.
    const topicGateway = topic.split('/')[2]
    for (const [mac, gateway] of this.gateways) {
      if (topicGateway === `navilink-${mac}`) {
        return gateway
      }
    }
    // A session topic carries no MAC, but an answer names its appliance. The
    // account-wide subscription receives the app's answers for every gateway
    // of this type in the home, configured here or not, and the schedule
    // answer arrives only on a session topic. So a frame that names
    // an appliance this plugin does not drive is nobody's here.
    const named = asNonEmptyString(asRecord(asRecord(frame)?.response)?.macAddress)?.toLowerCase()
    if (named !== undefined) {
      for (const [mac, gateway] of this.gateways) {
        if (mac.toLowerCase() === named) {
          return gateway
        }
      }
      return undefined
    }
    // A frame that names no appliance, on a topic that names none either. On
    // this session's own topic it answers a request this session sent, so
    // with one gateway it can only be about that one; with several it is
    // dropped rather than attributed to the wrong appliance, and the gateway
    // prefix carries it anyway. On another client's topic, reached through
    // the account-wide subscription, it could be about any gateway in the
    // home, configured here or not, so it is dropped too.
    const [only, ...others] = this.gateways.values()
    if (only === undefined || others.length > 0 || !topic.startsWith(only.topics.sessionAnswers)) {
      return undefined
    }
    return only
  }

  /**
   * A weekly-schedule answer.
   *
   * Only ever consumed by the schedule read in flight; nothing about the
   * schedule is kept between switch presses (see
   * {@link publishRecirculationSchedule}). The answer must echo that read's
   * `sessionID`, truncated to seconds as the cloud does: a late answer to an
   * earlier read could predate an edit made in the app, and writing it back
   * would undo the edit. An answer for another channel is not this read's
   * answer either.
   */
  private handleWeeklySchedule(gateway: GatewayState, topic: string, frame: unknown): void {
    const mac = gateway.listed.macAddress
    const waiter = this.scheduleWaiters.get(mac)
    if (waiter === undefined) {
      this.log.debug(`${this.nameFor(mac)}: unrequested weekly schedule`)
      return
    }
    // The read nominates this session's own topic, and that is the only place
    // the answer has been seen.
    if (!topic.startsWith(gateway.topics.sessionAnswers)) {
      this.log.debug(`${this.nameFor(mac)}: weekly schedule not on this session's topic; ignored`)
      return
    }
    const echoed = asNonEmptyString(asRecord(frame)?.sessionID)
    if (echoed === undefined || echoed.length < SESSION_ID_ECHO_MIN || !waiter.sessionId.startsWith(echoed)) {
      this.log.debug(`${this.nameFor(mac)}: weekly schedule answering another request; ignored`)
      return
    }
    const parsed = parseScheduleAnswer(frame)
    if (parsed.ok && parsed.schedule.channelNumber !== waiter.channelNumber) {
      // Valid, but for another channel: not this read's answer.
      return
    }
    // Only an answer the write could use ends the read. The echo is just the
    // current second, so a frame that matches it proves little, and one that
    // fails a check must not end a read the real answer may still settle. If
    // none does, the timeout says why this one was refused.
    const problems = [...(parsed.ok ? [] : parsed.problems), ...this.scheduleAnswerSenderProblems(mac, frame)]
    if (problems.length > 0) {
      waiter.refused = problems
      this.log.debug(`${this.nameFor(mac)}: weekly schedule answer refused (${summarizeProblems(problems)})`)
      return
    }
    this.scheduleWaiters.delete(mac)
    waiter.resolve(frame)
  }

  /**
   * A command some client sent this gateway, seen on its control topic.
   *
   * Our own come back too, and are ignored by `clientID`: those already ask
   * for status themselves. Anyone else's (the NaviLink app, in practice) is the
   * one sign this plugin gets of a change it did not make, on a gateway that
   * answers only the client that asked. So it asks for status itself, once,
   * shortly after the last command in a burst. Nothing in the command is
   * trusted as state: it says what was asked for, and the status frame says
   * what the appliance did.
   *
   * A schedule write is also counted, so that a schedule press in flight on
   * this gateway does not write back the week it read before it.
   */
  private handleCommand(gateway: GatewayState, frame: unknown): void {
    const envelope = asRecord(frame)
    if (envelope === undefined || envelope.clientID === this.clientId) {
      return
    }
    const request = asRecord(envelope.request)
    if (request?.command === Command.WEEKLY_SCHEDULE_CONTROL) {
      const mac = gateway.listed.macAddress
      this.scheduleWritesSeen.set(mac, (this.scheduleWritesSeen.get(mac) ?? 0) + 1)
    }
    const channel = asRecord(request?.control)?.channelNumber
    // A new change supersedes the recheck of an earlier one: its own cycle
    // asks twice, for the earlier one's channels too.
    let carried: Set<number> | 'all' = new Set<number>()
    if (gateway.foreignRecheck !== undefined) {
      clearTimeout(gateway.foreignRecheck.timer)
      carried = gateway.foreignRecheck.channels
      gateway.foreignRecheck = undefined
    }
    const pending = gateway.foreignRefresh
    if (pending !== undefined) {
      clearTimeout(pending.debounce)
    }
    // A command that does not name a channel could have changed any of them.
    const named: Set<number> | 'all' = typeof channel === 'number' && Number.isInteger(channel)
      ? new Set([channel])
      : 'all'
    const channels = unionChannels(unionChannels(pending?.channels ?? new Set<number>(), carried), named)
    const ask = (): void => {
      const due = gateway.foreignRefresh
      if (due === undefined) {
        return
      }
      clearTimeout(due.debounce)
      clearTimeout(due.deadline)
      gateway.foreignRefresh = undefined
      this.log.debug(`${this.nameFor(gateway.listed.macAddress)}: no answer to another client's command seen; asking for status`)
      this.refreshAfterCommandLogged(gateway, due.channels)
      // A confirmation already waiting for another channel joins this recheck.
      const earlier = gateway.foreignRecheck
      if (earlier !== undefined) {
        clearTimeout(earlier.timer)
      }
      const rechecked = unionChannels(due.channels, earlier?.channels ?? new Set<number>())
      const recheck = setTimeout(() => {
        gateway.foreignRecheck = undefined
        this.refreshAfterCommandLogged(gateway, rechecked)
      }, FOREIGN_COMMAND_RECHECK_MS)
      recheck.unref?.()
      gateway.foreignRecheck = { timer: recheck, channels: rechecked }
    }
    const debounce = setTimeout(ask, FOREIGN_COMMAND_REFRESH_MS)
    debounce.unref?.()
    let deadline = pending?.deadline
    if (deadline === undefined) {
      deadline = setTimeout(ask, FOREIGN_COMMAND_MAX_WAIT_MS)
      deadline.unref?.()
    }
    gateway.foreignRefresh = { debounce, deadline, channels }
    this.log.debug(`${this.nameFor(gateway.listed.macAddress)}: command from another client`)
  }

  /** {@link refreshAfterCommand}, from a timer: a failure is logged, never thrown. */
  private refreshAfterCommandLogged(gateway: GatewayState, channels: Set<number> | 'all'): void {
    this.refreshAfterCommand(gateway, channels).catch((error: unknown) => {
      this.log.debug(`status refresh after another client's command failed: ${describeError(error)}`)
    })
  }

  /**
   * The gateway answered another client about one channel while an ask for
   * it was pending: take that channel out of the ask, and confirm it once
   * instead, {@link FOREIGN_COMMAND_RECHECK_MS} later.
   *
   * The plugin sees that answer on the gateway prefix where the gateway
   * answers every client (the NCB-240E), and on the app's own session topic
   * where it answers only the client that asked (the NPE-240A2), through the
   * account-wide subscription. It may carry the new state. It may also be
   * the answer to the app's poll sent just before the change, still carrying
   * the old one, and nothing in the frame tells the two apart. So it is not
   * the last word: one status request confirms it, where the ask would have
   * sent one now and another five seconds later. Only the channel it is
   * about: another channel the ask covers is still asked for. A change made
   * from another account, or with the account-wide subscription refused,
   * shows no answer, and the ask goes ahead.
   */
  private noteAnswerToAnotherClient(gateway: GatewayState, channelNumber: number): void {
    const pending = gateway.foreignRefresh
    if (pending === undefined || (pending.channels !== 'all' && !pending.channels.has(channelNumber))) {
      return
    }
    const rest = pending.channels === 'all' ? new Set(gateway.infoByChannel.keys()) : pending.channels
    rest.delete(channelNumber)
    pending.channels = rest
    if (rest.size === 0) {
      clearTimeout(pending.debounce)
      clearTimeout(pending.deadline)
      gateway.foreignRefresh = undefined
    }
    this.log.debug(
      `${this.nameFor(gateway.listed.macAddress, channelNumber)}: the gateway answered another client's command; `
      + 'confirming once rather than asking now',
    )
    const recheck = gateway.foreignRecheck
    if (recheck !== undefined) {
      if (recheck.channels !== 'all') {
        recheck.channels.add(channelNumber)
      }
      return
    }
    const channels = new Set([channelNumber])
    const timer = setTimeout(() => {
      gateway.foreignRecheck = undefined
      this.refreshAfterCommandLogged(gateway, channels)
    }, FOREIGN_COMMAND_RECHECK_MS)
    timer.unref?.()
    gateway.foreignRecheck = { timer, channels }
  }

  /** Ask for status on the channels another client's commands touched. */
  private async refreshAfterCommand(
    gateway: GatewayState,
    channels: Set<number> | 'all',
  ): Promise<void> {
    const known = [...gateway.infoByChannel.keys()]
    const targets = channels === 'all' ? known : known.filter((channel) => channels.has(channel))
    for (const channelNumber of targets) {
      try {
        await this.requestStatus(gateway, channelNumber)
      } catch (error) {
        this.log.debug(`status request after another client's command failed: ${describeError(error)}`)
      }
    }
  }

  /**
   * A refused control command.
   *
   * This arrives on its own topic rather than as an answer to the publish, so
   * it cannot be handed back to the accessory that asked. The frame names no
   * command. A `sessionID` echoed truncated to seconds can be matched by
   * prefix, as the schedule read is, but no failure frame has been recorded to
   * show that it carries one, and two commands in the same second could not
   * be told apart. It is therefore logged, not thrown, and logged as a
   * warning because a control that silently did nothing is exactly what a
   * user needs to see.
   *
   * `failCode` 2 is the one documented value: commands sent too quickly. The
   * gateway is locked out of control for a while afterwards, so the plugin
   * stops sending rather than hammering a channel that is refusing.
   */
  private handleControlFailure(gateway: GatewayState, frame: unknown): void {
    const failCode = asRecord(asRecord(frame)?.response)?.failCode
    const label = this.nameFor(gateway.listed.macAddress)

    if (failCode === CONTROL_INTERVAL_FAIL_CODE) {
      this.controlGate.lock(gateway.listed.macAddress)
      this.log.warn(
        `${label}: rate limited; pause ${Math.round(CONTROL_LOCKOUT_MS / 1_000)}s`,
      )
      return
    }
    this.log.warn(
      `${label}: control refused`
      + `${typeof failCode === 'number' ? ` (failCode ${failCode})` : ''}`,
    )
  }

  private handleChannelInfo(gateway: GatewayState, frame: unknown): void {
    const channels = parseChannelInfo(frame)
    if (channels.length === 0) {
      return
    }
    for (const channel of channels) {
      gateway.infoByChannel.set(channel.channelNumber, channel)
    }
    this.log.debug(
      `${this.nameFor(gateway.listed.macAddress)}: ${channels.length} channel(s) described`,
    )
    this.logChannelFamilies(gateway)
    this.warnMissingChannels(gateway)
    const waiter = this.infoWaiters.get(gateway.listed.macAddress)
    if (waiter !== undefined) {
      // Asked for by a schedule press, which reads status itself afterwards.
      this.infoWaiters.delete(gateway.listed.macAddress)
      waiter(channels)
      return
    }
    // Now that the channels and their unit counts are known, ask each for its
    // state. Nothing before this point can be decoded: `channelinfo` carries
    // the temperature scale. `requestAllStatus` settles every request itself.
    this.requestAllStatus().catch((error: unknown) => {
      this.log.debug(`status requests failed: ${describeError(error)}`)
    })
  }

  private handleChannelStatus(gateway: GatewayState, frame: unknown, toAnotherClient = false): void {
    const status = parseChannelStatus(frame)
    if (status === undefined) {
      return
    }
    if (toAnotherClient) {
      this.noteAnswerToAnotherClient(gateway, status.channelNumber)
    }
    const info = gateway.infoByChannel.get(status.channelNumber)
    if (info === undefined) {
      // A status frame before its description. Nothing can be read from it, so
      // ask for the description rather than guessing at the scale. This runs
      // from a socket event with nobody awaiting it, so a failed publish has
      // to be caught here: an unhandled rejection ends the Homebridge process.
      this.log.debug(
        `${this.nameFor(gateway.listed.macAddress)}: status before channelinfo; requesting`,
      )
      this.requestChannelInfo(gateway).catch((error: unknown) => {
        this.log.debug(`channelinfo request failed: ${describeError(error)}`)
      })
      return
    }
    const observation = decodeChannel({ info, status, now: this.now() })
    if (observation === undefined) {
      this.log.debug(`${this.nameFor(gateway.listed.macAddress)}: scale unknown`)
      return
    }
    const deviceId = makeDeviceId(gateway.listed.macAddress, status.channelNumber)
    const reason: RefreshReason = this.observations.has(deviceId)
      ? (this.pollInFlight ? 'poll' : 'push')
      : 'startup'
    const kept = this.keepWaterReadings(deviceId, observation)
    this.log.debug(describeStatusFrame({
      name: this.nameFor(gateway.listed.macAddress, status.channelNumber),
      reason,
      observation,
      kept,
      sent: (probe) => waterProbeWireValues(status.raw, probe),
    }))
    this.observations.set(deviceId, observation)
    if (reason === 'push') {
      this.options.metrics?.push()
    }
    this.emit(deviceId, observation, reason)
  }

  /**
   * Carry a water probe's last real reading through a frame that has none.
   *
   * By now a probe with no reading had a placeholder or nothing in both of its
   * copies, the channel average and the unit's own field. A placeholder in
   * the average alone is already read through to the unit by
   * `decodeChannel`. Taken at its word, a frame empty in both takes a working
   * probe away for a poll. So a gap keeps the last real reading, for as long
   * as a live observation would count as current. A probe that has really
   * stopped reporting goes absent once that window passes. Returns the probes
   * kept.
   */
  private keepWaterReadings(deviceId: string, observation: ChannelObservation): WaterProbe[] {
    const last = this.lastWaterReadings.get(deviceId) ?? {}
    const maxAgeMs = maxObservationAgeMs(this.options.statusIntervalSec)
    const kept: WaterProbe[] = []
    for (const probe of WATER_PROBES) {
      const value = observation[probe]
      if (value !== undefined) {
        last[probe] = { value, at: observation.observedAt }
        continue
      }
      const earlier = last[probe]
      if (earlier !== undefined && observation.observedAt - earlier.at <= maxAgeMs) {
        observation[probe] = earlier.value
        kept.push(probe)
      }
    }
    this.lastWaterReadings.set(deviceId, last)
    return kept
  }

  private emit(deviceId: string, observation: ChannelObservation, reason: RefreshReason): void {
    for (const listener of this.observationListeners) {
      try {
        listener(deviceId, observation, reason)
      } catch (error) {
        this.log.debug(`an observation listener threw: ${describeError(error)}`)
      }
    }
  }

  private notifyUnreachable(error: unknown): void {
    this.observations.clear()
    for (const listener of this.unreachableListeners) {
      try {
        listener(error)
      } catch (listenerError) {
        this.log.debug(`an unreachable listener threw: ${describeError(listenerError)}`)
      }
    }
  }

  // --- Timers -----------------------------------------------------------------

  private scheduleStatusPolling(): void {
    this.statusTimer = setInterval(() => {
      this.pollAllStatus().catch((error: unknown) => {
        this.log.debug(`status poll failed: ${describeError(error)}`)
      })
    }, this.options.statusIntervalSec * 1_000)
    this.statusTimer.unref?.()
  }

  /**
   * Keep asking an appliance what it is until it has said.
   *
   * On its own timer rather than from the answer: a gateway that replies
   * before it has heard from its appliance sends `temperatureType: 0`, and
   * asking again as soon as that arrives would be a loop at network speed.
   */
  private scheduleDescribing(): void {
    const everySec = Math.min(this.options.statusIntervalSec, DESCRIBE_RETRY_SEC)
    this.describeTimer = setInterval(() => {
      for (const [mac, gateway] of this.gateways) {
        if (this.isDescribed(mac, gateway)) {
          this.warnedUndescribed.delete(mac)
          continue
        }
        this.warnOncePer(
          this.warnedUndescribed,
          mac,
          `${this.nameFor(mac)}: has not described itself yet; asking again every ${everySec}s`,
        )
        this.requestChannelInfo(gateway).catch((error: unknown) => {
          this.log.debug(`channelinfo request failed: ${describeError(error)}`)
        })
      }
    }, everySec * 1_000)
    this.describeTimer.unref?.()
  }

  /**
   * True when a gateway's description is enough to read its status frames.
   *
   * A configured channel that a complete description leaves out is not asked
   * about again: it is not on that gateway, and the log has said so.
   */
  private isDescribed(mac: string, gateway: GatewayState): boolean {
    if (gateway.infoByChannel.size === 0) {
      return false
    }
    return this.options.devices.every((device) => {
      const parsed = parseDeviceId(device.id)
      const info = parsed?.mac === mac ? gateway.infoByChannel.get(parsed.channel) : undefined
      return info === undefined || scaleOf(info) !== undefined
    })
  }

  /** Ask every known channel, labelled as a poll. */
  private async pollAllStatus(): Promise<void> {
    this.pollInFlight = true
    const started = this.now()
    let failed = 0
    try {
      failed = await this.requestAllStatus()
    } catch {
      failed += 1
    } finally {
      this.pollInFlight = false
      this.dropStaleObservations()
      this.options.metrics?.pollCycle(failed === 0 ? 1 : 0, failed, this.now() - started)
    }
  }

  /**
   * Report appliances whose last frame is now too old.
   *
   * The broker can stay connected while a gateway is dead. `observationFor`
   * already hides those readings from every read; this tells the platform, so
   * it can say so in the log and clear anything an accessory holds of its own.
   */
  private dropStaleObservations(): void {
    const stale: string[] = []
    for (const deviceId of this.observations.keys()) {
      if (this.observationFor(deviceId) === undefined) {
        stale.push(deviceId)
      }
    }
    for (const deviceId of stale) {
      this.observations.delete(deviceId)
      for (const listener of this.staleListeners) {
        try {
          listener(deviceId)
        } catch (error) {
          this.log.debug(`a stale listener threw: ${describeError(error)}`)
        }
      }
    }
  }

  /** Close the live socket without treating a leftover as the current one. */
  private dropConnection(): void {
    const existing = this.connection
    this.connection = undefined
    existing?.close()
  }

  /**
   * One line per channel so a bug report can say `family=` without a capture.
   *
   * Channelinfo can arrive again on a poll, a reconnect, or a credential
   * refresh. The first time is the useful one; repeats stay at debug.
   */
  private logChannelFamilies(gateway: GatewayState): void {
    for (const channel of gateway.infoByChannel.values()) {
      const family = familyOf(channel.raw)
      const line = `${this.nameFor(gateway.listed.macAddress, channel.channelNumber)} `
        + `channel ${channel.channelNumber} family=${family}`
      const key = `${gateway.listed.macAddress}:${channel.channelNumber}:${family}`
      if (this.announcedFamilies.has(key)) {
        this.log.debug(line)
        continue
      }
      this.announcedFamilies.add(key)
      this.log.info(line)
    }
  }

  /** A configured id whose channel is missing stays No Response otherwise. */
  private warnMissingChannels(gateway: GatewayState): void {
    for (const device of this.options.devices) {
      const parsed = parseDeviceId(device.id)
      if (parsed === undefined || parsed.mac !== gateway.listed.macAddress) {
        continue
      }
      if (gateway.infoByChannel.has(parsed.channel)) {
        this.warnedMissingChannel.delete(device.id)
      } else {
        this.warnOncePer(
          this.warnedMissingChannel,
          device.id,
          `${forLog(device.name)} channel ${parsed.channel}: not on gateway`,
        )
      }
    }
  }

  /**
   * Re-establish the session before its credentials expire.
   *
   * Closing the connection is what wakes {@link runForever}, which signs in
   * again from the top. Refreshing in place would be less disruptive and is
   * not done, because there is no confirmed refresh endpoint: a full sign-in
   * is the only path known to produce a working set of AWS credentials, and a
   * brief reconnect on a timer we choose is better than an expiry we do not
   * control.
   *
   * The close is marked expected, so it is not logged as an outage and does
   * not put the tiles into No Response. Sibling plugins do the same on a
   * token-refresh reconnect.
   */
  private scheduleRefresh(tokens: NaviLinkSessionTokens): void {
    const delay = Math.max(
      MIN_REFRESH_DELAY_MS,
      tokens.expiresAt - this.now() - CREDENTIAL_REFRESH_MARGIN_MS,
    )
    this.refreshTimer = setTimeout(() => {
      this.log.debug('credentials expiring; refresh')
      // A fresh client id, so the broker cannot mistake the new connection for
      // the old one and disconnect it as a duplicate.
      this.clientId = randomUUID()
      this.connection?.close()
    }, delay)
    this.refreshTimer.unref?.()
  }

  private clearTimers(): void {
    for (const gateway of this.gateways.values()) {
      if (gateway.foreignRefresh !== undefined) {
        clearTimeout(gateway.foreignRefresh.debounce)
        clearTimeout(gateway.foreignRefresh.deadline)
        gateway.foreignRefresh = undefined
      }
      if (gateway.foreignRecheck !== undefined) {
        clearTimeout(gateway.foreignRecheck.timer)
        gateway.foreignRecheck = undefined
      }
      for (const timer of gateway.scheduleRechecks.values()) {
        clearTimeout(timer)
      }
      gateway.scheduleRechecks.clear()
    }
    if (this.statusTimer !== undefined) {
      clearInterval(this.statusTimer)
      this.statusTimer = undefined
    }
    if (this.describeTimer !== undefined) {
      clearInterval(this.describeTimer)
      this.describeTimer = undefined
    }
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = undefined
    }
  }
}

/** What the debug line calls each water probe. */
const WATER_PROBE_LABEL: Readonly<Record<WaterProbe, string>> = {
  dhwOutlet: 'out',
  dhwInlet: 'in',
  heatSupply: 'flow',
  heatReturn: 'return',
}

/**
 * One debug line per status frame, so a report can say what the appliance sent.
 *
 * Decoded values, in the appliance's own scale, with no identifier in them.
 * A water probe that was carried over from an earlier frame, or that has no
 * reading at all, also shows the two wire values this frame sent for it: the
 * channel average and the unit's own reading. Those are what tell a
 * placeholder from a probe that is not there.
 */
function describeStatusFrame(input: {
  name: string
  reason: RefreshReason
  observation: ChannelObservation
  kept: readonly WaterProbe[]
  sent: (probe: WaterProbe) => WaterProbeWire
}): string {
  const { name, reason, observation, kept, sent } = input
  const temperature = (value: number | undefined): string => (
    value === undefined ? '-' : formatNative(value, observation.scale)
  )
  const parts = [
    `power ${observation.power ? 'on' : 'off'}`,
    ...(observation.recirculationEquipped
      ? [`recirculation ${observation.recirculationOn ? 'on' : 'off'}`]
      : []),
    `setpoint ${temperature(observation.dhwSetpoint)}`,
    ...WATER_PROBES.map((probe) => `${WATER_PROBE_LABEL[probe]} ${temperature(observation[probe])}`),
  ]
  const wire = (value: unknown): string => {
    if (value === undefined) {
      return 'nothing'
    }
    return typeof value === 'number' ? String(value) : 'a non-number'
  }
  const whatWasSent = (probe: WaterProbe): string => {
    const { average, unit } = sent(probe)
    return `${WATER_PROBE_LABEL[probe]} (frame sent average ${wire(average)}, unit ${wire(unit)})`
  }
  const empty = WATER_PROBES.filter((probe) => observation[probe] === undefined)
  const notes = [
    ...(kept.length === 0 ? [] : [`kept earlier ${kept.map(whatWasSent).join(', ')}`]),
    ...(empty.length === 0 ? [] : [`no reading for ${empty.map(whatWasSent).join(', ')}`]),
  ]
  return `${name}: status ${reason}: ${[parts.join(', '), ...notes].join('; ')}`
}
