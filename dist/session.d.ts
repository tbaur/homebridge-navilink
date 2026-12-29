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
import type { MqttConnection, MqttConnectionOptions } from './api/mqtt';
import { type ControlInput, type OutboundFrame } from './api/protocol';
import { NaviLinkRest } from './api/rest';
import type { ChannelObservation, PluginLogger, RefreshReason, ResolvedDevice, SessionHealth, SessionMetrics } from './types';
import { type ResolvedAccount } from './utils';
/**
 * One control command, with enough about it to log and to gate.
 *
 * The command code travels alongside the builder rather than being dug out
 * of the frame, so a log line does not have to re-parse JSON this module
 * just produced.
 */
export interface ControlSpec {
    /** The numeric command. */
    command: number;
    /** What this does, in words, for the log. */
    what: string;
    build(input: ControlInput & {
        channelNumber: number;
    }): OutboundFrame;
}
/** What the session tells the platform when state arrives. */
export type ObservationListener = (deviceId: string, observation: ChannelObservation, reason: RefreshReason) => void;
/** What the session tells the platform when the cloud is not answering. */
export type UnreachableListener = (error: unknown) => void;
/** What the session tells the platform when one appliance has gone quiet. */
export type StaleListener = (deviceId: string) => void;
/** Collaborators, all injectable so tests need no network and no real clock. */
export interface NaviLinkSessionOptions {
    log: PluginLogger;
    account: ResolvedAccount;
    devices: readonly ResolvedDevice[];
    statusIntervalSec: number;
    rest?: NaviLinkRest;
    createConnection?: (options: MqttConnectionOptions) => MqttConnection;
    now?: () => number;
    random?: () => number;
    metrics?: SessionMetrics;
    /** Fired when REST trips OPEN, so diagnostics can count a trip. */
    onCircuitOpen?: () => void;
    /**
     * Sign-in finished one way or the other.
     *
     * `accepted` means the account was taken. A later network failure or a
     * rejected session token is not this. `rejected` means NaviLink refused
     * the email or password and sign-in has stopped.
     */
    onAuthentication?: (result: 'accepted' | 'rejected') => void;
}
/** Owns the plugin's entire relationship with the NaviLink cloud. */
export declare class NaviLinkSession {
    private readonly options;
    private readonly log;
    private readonly rest;
    private readonly now;
    private readonly gateways;
    private readonly observations;
    /** Each device's last real water probe readings. See {@link keepWaterReadings}. */
    private readonly lastWaterReadings;
    private readonly observationListeners;
    private readonly unreachableListeners;
    private readonly staleListeners;
    private connection;
    /** Gateway firmware by MAC, read once per session for the log and bug reports. */
    private readonly firmwareByMac;
    private clientId;
    private running;
    /** Resolves when the current connection ends, so the loop can wait on it. */
    private sessionEnded;
    private backoffSleep;
    private statusTimer;
    /** Asks again for a description that did not arrive. */
    private describeTimer;
    private refreshTimer;
    /** Set when the account was rejected, which stops the loop permanently. */
    private fatal;
    /** True while a poll, not a push, is asking for status. */
    private pollInFlight;
    /** Aborts in-flight REST so shutdown does not wait out a 30s request deadline. */
    private readonly abort;
    private expiresAt;
    private lastRefreshAt;
    private lastMqttEventAt;
    /** Families already announced at info, so a later channelinfo is not a new event. */
    private readonly announcedFamilies;
    /** Firmware lines already announced at info, so a credential refresh is not a new event. */
    private readonly announcedFirmware;
    /** True after the first `Publish-subscribe (mqtt) up` line, so a refresh is not a boot. */
    private liveAnnounced;
    /** True after an unexpected drop, so the next connect is a recovery. */
    private liveWasDown;
    /**
     * Optional subscriptions the broker has refused: by a failure code, or by
     * dropping the connection over them twice in a row. Every later connect,
     * the hourly credential refresh included, leaves them out, so a refusal is
     * warned about once and costs no further connects.
     */
    private readonly optionalRefused;
    /**
     * Optional subscriptions the broker dropped a connection over since they
     * were last granted. Once may be chance; a second time is taken as policy.
     */
    private readonly optionalDropped;
    /** Optional subscriptions the next connection leaves out, after a drop over them. */
    private readonly optionalSkipNext;
    /**
     * Optional subscriptions whose SUBSCRIBE went unanswered and has been
     * warned about. A SUBSCRIBE that is not acknowledged in time is not a
     * refusal and is asked again on every connect, but said once, not hourly.
     */
    private readonly optionalUnansweredWarned;
    /**
     * The last frame on a session topic. This session's own answers match two
     * subscriptions, its own topic and the account-wide one, and the broker
     * delivers a copy for each; the second is dropped.
     */
    private lastSessionFrame;
    /** True when the current wait ended because this plugin closed the socket. */
    private lastCloseWasExpected;
    /**
     * Spacing and lockout for control commands.
     *
     * Owned here rather than by the per-connection gateway record, so a
     * credential refresh during a lockout does not forget it.
     */
    private readonly controlGate;
    /** Gateways (by MAC) whose weekly-schedule answer topics are subscribed on this connection. */
    private readonly scheduleSubscribed;
    /**
     * Whether the gateways' command topics are subscribed on this connection.
     * Without them a schedule press cannot see the NaviLink app's schedule
     * writes, and so cannot stop for one.
     */
    private commandsSubscribed;
    /** True once a schedule press has been warned about going ahead without the command topics. */
    private warnedScheduleUnguarded;
    /** Schedule presses waiting to be written, per gateway MAC. */
    private readonly scheduleQueues;
    /** The schedule read waiting for its answer, per gateway MAC. */
    private readonly scheduleWaiters;
    /**
     * Schedule writes seen from other clients, per gateway MAC: the NaviLink
     * app, in practice. A press notes the count when it starts and does not
     * write if it has moved, because the week it read may be the one that
     * write replaced.
     */
    private readonly scheduleWritesSeen;
    /**
     * A channel description a schedule press is waiting for, per gateway MAC.
     * Given the channels that answer described, or undefined if it never came.
     */
    private readonly infoWaiters;
    /** Gateways already warned about as offline, so an hourly refresh does not repeat it. */
    private readonly warnedOffline;
    /** Configured gateways already warned about as missing from the account. */
    private readonly warnedMissing;
    /** Configured appliances (by id) already warned about as not on their gateway. */
    private readonly warnedMissingChannel;
    /** Gateways already warned about as not having described themselves. */
    private readonly warnedUndescribed;
    /** True once a no-matching-gateway failure has been explained at warn. */
    private hasWarnedNoGateway;
    constructor(options: NaviLinkSessionOptions);
    /** Register a handler for fresh state. */
    onObservation(listener: ObservationListener): void;
    /** Register a handler for the cloud becoming unreachable. */
    onUnreachable(listener: UnreachableListener): void;
    /** Register a handler for one appliance going stale while the broker is up. */
    onStale(listener: StaleListener): void;
    /** In-memory gauges for diagnostics. Never reads the network. */
    health(): SessionHealth;
    /** REST circuit-breaker state for diagnostics. Never reads the network. */
    circuitBreakerState(): string;
    /**
     * The current state of a device, or undefined when there is none to trust.
     *
     * Undefined covers two cases that accessories treat identically: nothing has
     * arrived yet, and what arrived is too old to present as current. See the
     * file header on why a stale reading is not returned.
     */
    observationFor(deviceId: string): ChannelObservation | undefined;
    /** Start the session and keep it running until {@link stop}. */
    start(): void;
    /** Stop the session and release everything it holds. */
    stop(): Promise<void>;
    /**
     * Publish a control frame for a device.
     *
     * Rate-limited per gateway, and refused outright while a gateway is in a
     * control lockout. A HomeKit scene can touch several tiles at once, and the
     * cloud answers a burst by locking the account's control channel. See
     * {@link handleControlFailure}.
     */
    publishControl(deviceId: string, spec: ControlSpec): Promise<void>;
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
    publishRecirculationSchedule(deviceId: string, on: boolean): Promise<void>;
    /** Write every waiting press for one gateway, oldest channel first. */
    private drainScheduleQueue;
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
    private writeScheduleFlag;
    /**
     * Ask for status once more, {@link SCHEDULE_WRITE_RECHECK_MS} after a
     * schedule write. See that constant for why one ask is not enough here.
     */
    private recheckAfterScheduleWrite;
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
    private confirmControl;
    /**
     * Ask the gateway to describe its channels again, and return this one.
     *
     * Throws a {@link ControlRejectedError} ending in "nothing sent" when no
     * description arrives, because then a schedule write does not happen. The
     * channel must be in that answer: the channels kept from earlier ones are
     * never removed, so one a fresh description leaves out would otherwise be
     * judged on what it said before.
     */
    private describeChannel;
    /**
     * Read one channel's weekly schedule, or throw saying why it cannot be trusted.
     *
     * Every failure is a {@link ControlRejectedError} ending in "nothing sent",
     * because each one is the reason a schedule write did not happen. The
     * answer is matched to this read by `sessionID`, so a late answer to an
     * earlier read, which may predate an edit made in the app, is never the
     * week written back.
     */
    private readWeeklySchedule;
    /**
     * Why a schedule answer is not from this gateway, if it is not.
     *
     * The recorded answer names its sender, `clientID: navilink-{mac}`, and its
     * appliance, `response.macAddress`. Both must name the gateway the read was
     * sent to: the week from this answer is written back to that gateway.
     */
    private scheduleAnswerSenderProblems;
    /**
     * End every schedule press that is waiting on an answer.
     *
     * Called on stop and when the connection closes: the answer cannot arrive
     * on a closed connection, and the read's timer is cleared rather than left
     * to run out.
     */
    private abandonScheduleReads;
    /** True when this gateway is known and the live connection is up. */
    private isControllable;
    /**
     * Sign in, connect, and keep doing so.
     *
     * One loop rather than a web of callbacks, so the order of operations is
     * readable and there is exactly one place that decides whether to try again.
     */
    private runForever;
    /**
     * Say once that no configured gateway is on the account.
     *
     * Usually a configuration mistake. Repeating it on every retry, for as long
     * as the mistake stays in the file, would bury every other line.
     */
    private explainNoGateway;
    /** Sleep the reconnect delay, abortable on shutdown. */
    private waitToReconnect;
    /** Sign in, list devices, connect MQTT, subscribe, and ask for state. */
    private establish;
    /** Match the account's gateways against what the user configured. */
    private adoptGateways;
    /**
     * Say when the cloud lists a gateway as offline, once per spell offline.
     *
     * The device list is read on every credential refresh, about hourly. A
     * gateway that stays offline for a week would otherwise repeat the same
     * warning a hundred and sixty times. Seeing it online again re-arms it.
     */
    private noteListedState;
    /** Warn the first time, debug after, until the key is cleared. */
    private warnOncePer;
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
    private readFirmware;
    /** The gateway firmware behind a device, when the cloud disclosed it. */
    firmwareFor(deviceId: string): string | undefined;
    /** Appliance name from config, or a labelled masked gateway if there is none. */
    private nameFor;
    /**
     * Open the MQTT connection, trying both Host header signatures.
     *
     * The fallback itself is in {@link openIotConnection}, shared with
     * discovery. What is particular to the session is the last will and when
     * the close handler is attached.
     */
    private openConnection;
    private connectionOptions;
    private subscribeAll;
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
    private subscribeOptionalGroup;
    private handleConnectionClosed;
    /** Wake {@link runForever} from {@link waitForSessionEnd}, if it is waiting. */
    private endSessionWait;
    private waitForSessionEnd;
    /** Stop trying, and say why exactly once. */
    private stopPermanently;
    /** Tell the platform, and keep a thrown listener from stopping the session. */
    private reportAuthentication;
    private requestChannelInfo;
    private requestStatus;
    /** Ask every known channel for its state. Returns how many requests failed. */
    private requestAllStatus;
    private handleMessage;
    /**
     * Which gateway a frame is about.
     *
     * Answers arrive on the gateway prefix, which contains the MAC, so a frame
     * can be attributed even though it may be the answer to somebody else's
     * request: the NaviLink app on a phone, or the wall controller. That is how
     * a setpoint changed elsewhere reaches HomeKit without being asked for.
     */
    private gatewayFor;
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
    private handleWeeklySchedule;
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
    private handleCommand;
    /** {@link refreshAfterCommand}, from a timer: a failure is logged, never thrown. */
    private refreshAfterCommandLogged;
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
    private noteAnswerToAnotherClient;
    /** Ask for status on the channels another client's commands touched. */
    private refreshAfterCommand;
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
    private handleControlFailure;
    private handleChannelInfo;
    private handleChannelStatus;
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
    private keepWaterReadings;
    private emit;
    private notifyUnreachable;
    private scheduleStatusPolling;
    /**
     * Keep asking an appliance what it is until it has said.
     *
     * On its own timer rather than from the answer: a gateway that replies
     * before it has heard from its appliance sends `temperatureType: 0`, and
     * asking again as soon as that arrives would be a loop at network speed.
     */
    private scheduleDescribing;
    /**
     * True when a gateway's description is enough to read its status frames.
     *
     * A configured channel that a complete description leaves out is not asked
     * about again: it is not on that gateway, and the log has said so.
     */
    private isDescribed;
    /** Ask every known channel, labelled as a poll. */
    private pollAllStatus;
    /**
     * Report appliances whose last frame is now too old.
     *
     * The broker can stay connected while a gateway is dead. `observationFor`
     * already hides those readings from every read; this tells the platform, so
     * it can say so in the log and clear anything an accessory holds of its own.
     */
    private dropStaleObservations;
    /** Close the live socket without treating a leftover as the current one. */
    private dropConnection;
    /**
     * One line per channel so a bug report can say `family=` without a capture.
     *
     * Channelinfo can arrive again on a poll, a reconnect, or a credential
     * refresh. The first time is the useful one; repeats stay at debug.
     */
    private logChannelFamilies;
    /** A configured id whose channel is missing stays No Response otherwise. */
    private warnMissingChannels;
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
    private scheduleRefresh;
    private clearTimers;
}
