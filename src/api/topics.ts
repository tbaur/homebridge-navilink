/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview NaviLink MQTT topic construction.
 *
 * Two prefixes, and the difference between them is the thing to understand.
 *
 * The **gateway prefix**, `cmd/{deviceType}/navilink-{mac}/`, addresses one
 * appliance. Requests are published under it, and the gateway publishes its
 * answers under it too, below `res/`. It contains nothing about who is asking,
 * so every client watching that appliance sees every answer, including
 * answers to somebody else's request, such as the NaviLink app on a phone.
 * That is a feature, not a hazard: a setpoint changed on the wall
 * controller or in the app reaches this plugin without it asking.
 *
 * The **session prefix**, `cmd/{deviceType}/{homeSeq}/{userSeq}/{clientId}/res/`,
 * is private to one client. A request nominates it as its response topic.
 *
 * Both are subscribed. Measured against an NCB-240E: the answers arrived on
 * the gateway prefix, not the session prefix. Relying on the session prefix
 * alone would produce a plugin that connects cleanly, subscribes successfully
 * and then waits forever. So both are taken, and an answer is matched on its
 * last path segment, not on an exact topic.
 *
 * An NPE-240A2's gateway is the opposite case: its answers go only to the
 * client that asked, so a change made in the NaviLink app never arrives here
 * as an answer at all. The app's *command* does, on the gateway prefix, which
 * is what {@link GatewayTopics.commandSubscriptions} is for.
 */

/** Everything needed to address one gateway. */
export interface TopicIdentity {
  /** Gateway MAC, lower-case hex with no separators, as the cloud spells it. */
  macAddress: string
  /** Gateway kind. `1` for every NaviLink gateway seen so far. */
  deviceType: number
  /** Home grouping id from the device list. */
  homeSeq: string
  /** Account sequence number from sign-in. */
  userSeq: string
  /** This client's MQTT client identifier. */
  clientId: string
}

/** The topics one session uses for one gateway. */
export interface GatewayTopics {
  /** Where a channel-info request goes, and where a session announces itself. */
  start: string
  /** Where a channel-status request goes. */
  statusRequest: string
  /** Where a control command goes. */
  control: string
  /**
   * The status answer on the gateway prefix, as opposed to this session's
   * own topic. A frame here after the app's command shows the gateway
   * answers every client, so the session need not ask itself.
   */
  prefixStatus: string
  /** This session's own status answer topic. */
  sessionStatus: string
  /**
   * The start of this session's own answer topics,
   * `cmd/{deviceType}/{homeSeq}/{userSeq}/{clientId}/res/`. Unlike the
   * account-wide ones, a frame here answers a request this session sent.
   */
  sessionAnswers: string
  /**
   * The start of every session topic on this account,
   * `cmd/{deviceType}/{homeSeq}/{userSeq}/`. A status answer under it on any
   * client's topic but this one's is the gateway answering someone else.
   */
  accountSessions: string
  /**
   * Every status answer the gateway sends any client signed in to this
   * account, the NaviLink app included. On a gateway that answers only the
   * client that asked, this is how the app's answers reach the plugin without
   * asking itself. Subscribed separately, like
   * {@link commandSubscriptions}, because a policy that refused it must not
   * stop the session. Status only: another client's `controlfail` is about
   * its command, not this plugin's.
   */
  accountStatusSubscriptions: readonly string[]
  /** Everything to subscribe to, in one list. */
  subscriptions: readonly string[]
  /**
   * Every command any client sends this gateway, the NaviLink app included.
   *
   * Watched so a change made in the app reaches HomeKit promptly on gateways
   * that answer only the client that asked; see {@link classifyTopic} and
   * `docs/PROTOCOL.md`. Kept out of {@link subscriptions} and subscribed
   * separately, because it is an improvement, and a policy that refused it
   * must not stop the session.
   */
  commandSubscriptions: readonly string[]
  /** Where a weekly-schedule read goes. */
  scheduleRequest: string
  /** Where a weekly-schedule write goes: the schedule and its enable flag together. */
  scheduleControl: string
  /**
   * The weekly-schedule answer topics.
   *
   * Kept out of {@link subscriptions} and subscribed only when the
   * recirculation-schedule switch is configured, in a separate, non-fatal
   * SUBSCRIBE: an account that never asked for this feature must not be put
   * at risk by it.
   */
  scheduleSubscriptions: readonly string[]
  /** The gateway's own last-will topic, announcing an app coming or going. */
  appConnection: string
}

/**
 * The response kinds this plugin understands.
 *
 * `other` is not an error: the gateway publishes several frame types nobody
 * here has needed yet, and an unrecognised one should be ignored quietly
 * rather than logged as a fault on every arrival.
 */
export type FrameKind =
  | 'channelinfo'
  | 'channelstatus'
  | 'controlfail'
  | 'connection'
  | 'weeklyschedule'
  | 'command'
  | 'other'

/** Build the gateway prefix. */
function gatewayPrefix(identity: TopicIdentity): string {
  return `cmd/${identity.deviceType}/navilink-${identity.macAddress}/`
}

/** The part of every session prefix this account's clients share. */
function accountSessionsPrefix(identity: TopicIdentity): string {
  return `cmd/${identity.deviceType}/${identity.homeSeq}/${identity.userSeq}/`
}

/**
 * Whether a status frame is the gateway's answer to some other client: on
 * the gateway prefix, or on another session topic of this account.
 *
 * Either one shows the gateway has already sent the state after a change, so
 * the session need not ask for it. This session's own topic does not count:
 * an answer to its own request says nothing about what anyone else was sent.
 */
export function isAnswerToAnotherClient(topics: GatewayTopics, topic: string): boolean {
  if (topic === topics.prefixStatus) {
    return true
  }
  if (topic === topics.sessionStatus || !topic.startsWith(topics.accountSessions)) {
    return false
  }
  // {clientId}/res/channelstatus, and nothing deeper.
  const rest = topic.slice(topics.accountSessions.length).split('/')
  return rest.length === 3 && rest[0] !== '' && rest[1] === 'res' && rest[2] === 'channelstatus'
}

/** Build the session prefix. */
function sessionPrefix(identity: TopicIdentity): string {
  return `cmd/${identity.deviceType}/${identity.homeSeq}/${identity.userSeq}/${identity.clientId}/res/`
}

/** The response topic a request nominates for its answer. */
export function responseTopic(identity: TopicIdentity, kind: FrameKind): string {
  return `${sessionPrefix(identity)}${kind}`
}

/** Build every topic one session needs for one gateway. */
export function buildTopics(identity: TopicIdentity): GatewayTopics {
  const gateway = gatewayPrefix(identity)
  const session = sessionPrefix(identity)
  return {
    start: `${gateway}status/start`,
    statusRequest: `${gateway}status/channelstatus`,
    control: `${gateway}control`,
    prefixStatus: `${gateway}res/channelstatus`,
    sessionStatus: `${session}channelstatus`,
    sessionAnswers: session,
    accountSessions: accountSessionsPrefix(identity),
    accountStatusSubscriptions: [`${accountSessionsPrefix(identity)}+/res/channelstatus`],
    // Both filters. By the MQTT spec `control/#` also matches `control`
    // itself, but on the NaviLink broker it does not: an NPE-240A2's app
    // published power commands to `control` and a `control/#` subscriber never
    // saw them, while `control/weeklyschedule` arrived.
    commandSubscriptions: [`${gateway}control`, `${gateway}control/#`],
    scheduleRequest: `${gateway}status/weeklyschedule`,
    scheduleControl: `${gateway}control/weeklyschedule`,
    // Unlike the status frames, the schedule answer has been observed only on
    // the requester's own session topic: a capture watching the whole gateway
    // prefix saw the app's read and never saw the reply. So only that topic is
    // taken. The week in this answer is written back, and the gateway prefix
    // is one more place another client could put a frame.
    scheduleSubscriptions: [`${session}weeklyschedule`],
    subscriptions: [
      // The gateway prefix first, because that is where answers actually
      // arrive, and because it is the path a change made elsewhere reaches us
      // on.
      `${gateway}res/channelinfo`,
      `${gateway}res/channelstatus`,
      `${gateway}res/controlfail`,
      `${gateway}connection`,
      // The session prefix, for a firmware that honours the nominated
      // response topic. Subscribing to both costs one SUBSCRIBE.
      `${session}channelinfo`,
      `${session}channelstatus`,
      `${session}controlfail`,
    ],
    appConnection: `evt/${identity.deviceType}/navilink-${identity.macAddress}/app-connection`,
  }
}

/** The frame kinds that only ever arrive as an answer, under `res/`. */
const ANSWER_KINDS: ReadonlySet<FrameKind> = new Set<FrameKind>([
  'channelinfo',
  'channelstatus',
  'controlfail',
  'weeklyschedule',
])

/**
 * Classify an inbound topic.
 *
 * An answer is matched on its last segment, and deliberately not against the
 * subscribed list. The two prefixes produce two topics per frame kind, a
 * gateway can answer on either, and matching exactly would mean a frame
 * arriving on the unexpected prefix is silently dropped. That looks exactly
 * like an appliance that has stopped reporting.
 *
 * But only directly under `res/`. With the gateway's control topics
 * subscribed, other clients' requests arrive too, and a request can end in
 * the same word as an answer. The NaviLink app's `control/weeklyschedule`
 * write ends in the same word as the `res/weeklyschedule` answer; read by its
 * last segment alone, the app's write would pass for the appliance's answer,
 * and could be taken as the schedule a write of ours is built from. Anything
 * under a gateway's `control` is a `command` or ignored, never an answer,
 * even one ending `res/{kind}`: a client can publish there, and only the
 * gateway answers.
 */
export function classifyTopic(topic: string): FrameKind {
  const segments = topic.split('/')
  const last = segments[segments.length - 1] ?? ''
  if (last === 'connection' && !segments.includes('res')) {
    return 'connection'
  }
  // A gateway's control topic, and everything below it, carries some
  // client's command, never the gateway's answer, however the topic ends:
  // `control/res/channelstatus` is something a client published there, not
  // a status frame. Checked before `res/` for that reason.
  const control = segments.indexOf('control')
  if (control > 0 && segments[control - 1]?.startsWith('navilink-') === true) {
    return control >= segments.length - 2 && !segments.includes('res') ? 'command' : 'other'
  }
  if (segments[segments.length - 2] === 'res') {
    return ANSWER_KINDS.has(last as FrameKind) ? last as FrameKind : 'other'
  }
  return 'other'
}
