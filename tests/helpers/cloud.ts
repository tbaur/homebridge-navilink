/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview A NaviLink cloud stand-in for session and discovery tests.
 *
 * Enough of the service to drive the real session code: a REST client that
 * hands back tokens and a device list, and an MQTT connection that records
 * what was published and lets a test deliver a frame back on any topic.
 *
 * Deliberately not a mock library. What these tests are about is the order of
 * operations against a cloud (sign in, list, connect, describe, then read)
 * and assertions about that order read better against a recorded transcript
 * than against `toHaveBeenNthCalledWith`.
 */

import type { MqttConnection, MqttConnectionOptions, MqttMessage } from '../../src/api/mqtt'
import { ConnectionError, ProtocolError } from '../../src/utils/errors'
import { FAKE_ASIA_KEY } from './secrets'
import type { ListedDevice, NaviLinkRest, NaviLinkSessionTokens } from '../../src/api/rest'
import { CircuitState, type CircuitBreakerStatus } from '../../src/api/circuit-breaker'
import { buildTopics, responseTopic, type TopicIdentity } from '../../src/api/topics'
import channelInfoFrame from '../fixtures/ncb-240e.channelinfo.json'
import channelStatusFrame from '../fixtures/ncb-240e.channelstatus.json'

/** The gateway every fixture and every test in this suite is about. */
export const MAC = 'a1b2c3d4e5f6'

/** `{mac}:{channel}`, as the settings page would write it. */
export const DEVICE_ID = `${MAC}:1`

export const IDENTITY: TopicIdentity = {
  macAddress: MAC,
  deviceType: 1,
  homeSeq: '200000',
  userSeq: '100000',
  clientId: 'test-client',
}

/** One published frame, as the session sent it. */
export interface Published {
  topic: string
  payload: string
}

/** A recorded MQTT connection a test can deliver frames into. */
export class FakeConnection {
  readonly published: Published[] = []

  readonly subscribed: string[] = []

  connectCalls = 0

  closeCalls = 0

  isConnected = false

  /** Set to make `connect` reject, for the two-signature fallback path. */
  failConnect: Error | undefined

  /** Set to make `publish` reject after recording the frame. */
  failPublish: Error | undefined

  /** Topics the broker refuses, the way a SUBACK failure code would. */
  refuseSubscriptions: string[] = []

  /**
   * Topics the broker answers by dropping the connection instead of with a
   * failure code. The subscribe rejects and the connection is gone.
   */
  dropOnSubscriptions: string[] = []

  /**
   * Topics whose SUBSCRIBE is never acknowledged. The subscribe rejects as
   * the real one does on its timer, and the connection stays up.
   */
  unansweredSubscriptions: string[] = []

  /** Topics whose SUBSCRIBE waits, granted, until {@link releaseHeld}. */
  holdSubscriptions: string[] = []

  private readonly held: (() => void)[] = []

  private messageHandler: ((message: MqttMessage) => void) | undefined

  private closeHandler: ((error: Error) => void) | undefined

  constructor(readonly options: MqttConnectionOptions) {}

  onMessage(handler: (message: MqttMessage) => void): void {
    this.messageHandler = handler
  }

  onClose(handler: (error: Error) => void): void {
    this.closeHandler = handler
  }

  connect(): Promise<void> {
    this.connectCalls += 1
    if (this.failConnect !== undefined) {
      return Promise.reject(this.failConnect)
    }
    this.isConnected = true
    return Promise.resolve()
  }

  subscribe(subscriptions: readonly { topic: string }[]): Promise<void> {
    if (subscriptions.some((entry) => this.dropOnSubscriptions.includes(entry.topic))) {
      this.isConnected = false
      return Promise.reject(new Error('NaviLink broker closed the connection (code 1006)'))
    }
    if (subscriptions.some((entry) => this.unansweredSubscriptions.includes(entry.topic))) {
      return Promise.reject(new ConnectionError('the broker did not acknowledge SUBSCRIBE within 10000ms'))
    }
    const refused = subscriptions.filter((entry) => this.refuseSubscriptions.includes(entry.topic))
    if (refused.length > 0) {
      return Promise.reject(new ProtocolError(`the broker refused ${refused.length} subscription(s)`))
    }
    if (subscriptions.some((entry) => this.holdSubscriptions.includes(entry.topic))) {
      return new Promise((resolve) => {
        this.held.push(() => {
          this.subscribed.push(...subscriptions.map((entry) => entry.topic))
          resolve()
        })
      })
    }
    this.subscribed.push(...subscriptions.map((entry) => entry.topic))
    return Promise.resolve()
  }

  /** Grant every SUBSCRIBE held by {@link holdSubscriptions}. */
  releaseHeld(): void {
    for (const release of this.held.splice(0)) {
      release()
    }
  }

  publish(topic: string, payload: string): Promise<void> {
    this.published.push({ topic, payload })
    if (this.failPublish !== undefined) {
      return Promise.reject(this.failPublish)
    }
    return Promise.resolve()
  }

  close(): void {
    this.closeCalls += 1
    const wasConnected = this.isConnected
    this.isConnected = false
    if (wasConnected) {
      this.closeHandler?.(
        new ConnectionError('the connection was closed by this plugin', { expected: true }),
      )
    }
  }

  /** End the socket the way a broker drop would: an unexpected close. */
  drop(reason = 'NaviLink broker closed the connection (code 1006)'): void {
    this.isConnected = false
    this.closeHandler?.(new ConnectionError(reason))
  }

  /** Deliver a frame the way the broker would. */
  deliver(topic: string, frame: unknown): void {
    this.messageHandler?.({ topic, payload: JSON.stringify(frame) })
  }

  /** Deliver the recorded channel description for this gateway. */
  deliverChannelInfo(overrides: Record<string, unknown> = {}): void {
    this.deliver(
      `cmd/1/navilink-${MAC}/res/channelinfo`,
      mergeResponse(channelInfoFrame, overrides),
    )
  }

  /** Deliver the recorded status frame for this gateway. */
  deliverChannelStatus(overrides: Record<string, unknown> = {}): void {
    this.deliver(
      `cmd/1/navilink-${MAC}/res/channelstatus`,
      mergeResponse(channelStatusFrame, overrides),
    )
  }

  /** Deliver a control refusal. */
  deliverControlFailure(failCode: number): void {
    this.deliver(`cmd/1/navilink-${MAC}/res/controlfail`, { response: { failCode } })
  }

  /** Frames published to the control topic, decoded. */
  get controlFrames(): Record<string, unknown>[] {
    return this.published
      .filter((entry) => entry.topic === buildTopics(IDENTITY).control)
      .map((entry) => JSON.parse(entry.payload) as Record<string, unknown>)
  }

  asConnection(): MqttConnection {
    return this as unknown as MqttConnection
  }
}

/** Overlay a few fields onto a recorded frame's `response` object. */
function mergeResponse(frame: unknown, overrides: Record<string, unknown>): unknown {
  const base = frame as { response?: Record<string, unknown> }
  if (Object.keys(overrides).length === 0) {
    return frame
  }
  return { ...base, response: { ...base.response, ...overrides } }
}

/** What a fake REST client was asked to do. */
export interface RestCalls {
  signIn: { email: string; password: string }[]
  listDevices: number
  readFirmware: number
}

export interface FakeRest {
  rest: NaviLinkRest
  calls: RestCalls
  /** Make the next `signIn` reject with this, then clear it. */
  failNextSignIn(error: Error): void
  /** Make every `signIn` reject with this. */
  failSignIn(error: Error | undefined): void
}

export function tokens(overrides: Partial<NaviLinkSessionTokens> = {}): NaviLinkSessionTokens {
  return {
    userSeq: IDENTITY.userSeq,
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    credentials: {
      accessKeyId: FAKE_ASIA_KEY,
      secretKey: 'secret',
      sessionToken: 'session',
      endpoint: 'example-ats.iot.us-east-1.amazonaws.com',
      region: 'us-east-1',
    },
    expiresAt: 1_700_000_000_000 + 3_600_000,
    ...overrides,
  }
}

export function listedDevice(overrides: Partial<ListedDevice> = {}): ListedDevice {
  return {
    macAddress: MAC,
    additionalValue: 'SERIAL-0001',
    deviceType: 1,
    homeSeq: IDENTITY.homeSeq,
    deviceName: 'Boiler',
    connected: 2,
    ...overrides,
  }
}

/** A REST client that answers from memory. */
export function fakeRest(overrides: {
  tokens?: NaviLinkSessionTokens
  devices?: readonly ListedDevice[]
  firmware?: string | undefined
} = {}): FakeRest {
  const calls: RestCalls = { signIn: [], listDevices: 0, readFirmware: 0 }
  let persistentFailure: Error | undefined
  let onceFailure: Error | undefined

  const rest = {
    signIn: (email: string, password: string) => {
      calls.signIn.push({ email, password })
      if (onceFailure !== undefined) {
        const error = onceFailure
        onceFailure = undefined
        return Promise.reject(error)
      }
      if (persistentFailure !== undefined) {
        return Promise.reject(persistentFailure)
      }
      return Promise.resolve(overrides.tokens ?? tokens())
    },
    listDevices: () => {
      calls.listDevices += 1
      return Promise.resolve([...(overrides.devices ?? [listedDevice()])])
    },
    readFirmware: () => {
      calls.readFirmware += 1
      return Promise.resolve('firmware' in overrides ? overrides.firmware : '4352')
    },
    getCircuitBreakerStatus: (): CircuitBreakerStatus => ({
      state: CircuitState.CLOSED,
      failures: 0,
      successes: 0,
      lastFailureTime: null,
      halfOpenRequests: 0,
      isOpen: false,
      remainingResetTime: null,
    }),
  }

  return {
    rest: rest as unknown as NaviLinkRest,
    calls,
    failNextSignIn: (error) => {
      onceFailure = error
    },
    failSignIn: (error) => {
      persistentFailure = error
    },
  }
}

/** The response topic the session nominates for a kind. */
export function responseTopicFor(kind: 'channelinfo' | 'channelstatus'): string {
  return responseTopic(IDENTITY, kind)
}
