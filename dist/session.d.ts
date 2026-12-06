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
    private refreshTimer;
    /** Set when the account was rejected, which stops the loop permanently. */
    private fatal;
    /** True while a poll, not a push or a post-set, is asking for status. */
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
    /** True when the current wait ended because this plugin closed the socket. */
    private lastCloseWasExpected;
    /**
     * Spacing and lockout for control commands.
     *
     * Owned here rather than by the per-connection gateway record, so a
     * credential refresh during a lockout does not forget it.
     */
    private readonly controlGate;
    /** Gateways already warned about as offline, so an hourly refresh does not repeat it. */
    private readonly warnedOffline;
    /** Configured gateways already warned about as missing from the account. */
    private readonly warnedMissing;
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
    /**
     * Adopt the effect of a write before the appliance confirms it.
     *
     * The tile should settle on what was asked for rather than flicking back to
     * the old value for the second it takes a status frame to arrive. The next
     * real observation overwrites this wholesale, so a write that silently did
     * nothing corrects itself rather than sticking.
     */
    applyOptimisticWrite(deviceId: string, patch: Partial<ChannelObservation>): void;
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
    private gatewayForTopic;
    /**
     * A refused control command.
     *
     * This arrives on its own topic rather than as an answer to the publish, so
     * it cannot be handed back to the accessory that asked. The frame names no
     * command and echoes no correlation value that survives the round trip.
     * (The cloud truncates the `sessionID` it echoes from milliseconds to
     * seconds, so matching on it does not work either.) It is therefore logged,
     * not thrown, and logged as a warning because a control that
     * silently did nothing is exactly what a user needs to see.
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
    /** Ask every known channel, labelled as a poll so accessories can tell. */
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
