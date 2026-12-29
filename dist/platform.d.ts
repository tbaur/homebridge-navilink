/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The platform: accessory lifecycle, and the rules that govern
 * every write.
 *
 * It owns three things and delegates everything else.
 *
 * **Which accessories exist.** Configuration is validated once, expanded into
 * a list of accessories, and reconciled against what Homebridge restored from
 * its cache. Adopting a restored accessory rather than recreating it is what
 * keeps a tile attached to its room, its scenes and its automations.
 *
 * **What happens when configuration is unusable.** The platform disables
 * itself and leaves cached accessories registered, so HomeKit shows No
 * Response instead of losing the rooms built on them. Unregistering would be
 * tidier and is the wrong trade: a typo in a password should not cost
 * somebody their automations.
 *
 * **The rules that govern writes.** Read-only mode and the power-off guard
 * are enforced here, in {@link control}, rather than in each accessory that
 * might forget. An accessory can only express an intent; whether it is
 * carried out is decided in one place. Setpoint coalescing is thermostat-only
 * and lives on the thermostat accessory.
 */
import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { type AccessoryHost, type ControlIntent } from './devices';
import type { ChannelObservation } from './types';
import { describeError } from './utils';
/** Homebridge's dynamic platform for NaviLink appliances. */
export declare class NaviLinkPlatform implements DynamicPlatformPlugin, AccessoryHost {
    readonly api: API;
    readonly log: Logging;
    readonly pluginVersion: string;
    readonly Service: typeof Service;
    readonly Characteristic: typeof Characteristic;
    /** Accessories Homebridge restored, by UUID, before configuration is read. */
    private readonly restored;
    /** Live accessory handlers, by UUID. */
    private readonly handlers;
    /**
     * Handlers for tiles kept only because the configuration could not be read
     * in full. They answer No Response and refuse every write.
     */
    private readonly heldHandlers;
    /** True when the configuration asks for more than could be understood. */
    private hasUnusableEntry;
    private readonly devices;
    private options;
    private session;
    /** PagerDuty signals, present only when the user turned them on. */
    private signals;
    /** The startup line is once per process, including a second call to start. */
    private hasAnnouncedPagerDuty;
    /** The missing-storage warning is once per process. */
    private hasWarnedMissingSignalStorage;
    private readonly diagnostics;
    private diagnosticsTimer;
    private lastDiagnosticsHealth;
    /** True when configuration was unusable and nothing should be attempted. */
    private disabled;
    /** True between the cloud going quiet and the next observation. */
    private cloudOffline;
    private lastOutageWarnAt;
    /** Appliances that went quiet while the broker stayed up, until they report again. */
    private readonly staleDevices;
    /**
     * Each appliance's last observation from before the restart, until its
     * first live one. Answers reads only. See {@link readableObservationFor}.
     */
    private readonly carriedOver;
    constructor(log: Logging, config: PlatformConfig, api: API);
    get hap(): API['hap'];
    get isReadOnly(): boolean;
    /** Homebridge hands back every accessory it restored from its cache. */
    configureAccessory(accessory: PlatformAccessory): void;
    private start;
    private stop;
    /**
     * Open PagerDuty signals when the user asked for them.
     *
     * The log line comes before sign-in, and only once a storage directory is
     * known. Current fault state is not written here: that waits for a status
     * frame, so a restart during a lockout does not resolve the page.
     *
     * Turning the setting off clears active rows. A restart with the setting
     * on does not, or a page that is still true would resolve and open again.
     */
    private openPagerDuty;
    /** Resolve every active signal. Leaves the store alone when it is not there. */
    private retirePagerDuty;
    private storagePathForSignals;
    private warnMissingSignalStorage;
    /** A status frame is the first moment a fault is known, tile or no tile. */
    private noteFault;
    /** Keep cached accessories registered when configuration is unusable. */
    private keepRestoredRegistered;
    /**
     * Bind handlers on a restored tile so HomeKit shows No Response.
     *
     * Without handlers, HAP keeps serving the last persisted value, and accepts
     * a write as done. Nothing is running for this tile, so every read and every
     * write must fail as a communication error.
     */
    private reviveAsUnavailable;
    /**
     * Refuse every read and write on a tile whose cache entry does not say what
     * it is, so no handler class can be chosen for it.
     */
    private refuseEverything;
    /** What a tile that nothing is running for sees: no reading, and no way to send. */
    private unavailableHost;
    /**
     * Keep tiles that nothing in the configuration asks for, because part of the
     * configuration could not be read and they may belong to that part.
     */
    private holdUnmatched;
    /**
     * Bring the registered accessory set in line with configuration.
     *
     * Adopting a restored accessory rather than recreating it is the whole point
     * of this method. An accessory that is removed and re-added is a *different*
     * accessory to HomeKit, and takes its room, scenes and automations with it.
     */
    private syncAccessories;
    private adopt;
    private createHandler;
    /**
     * The UUID for an accessory.
     *
     * Seeded from the identity key alone. Nothing about the account, the
     * address or the display name is in it, so none of those can change a UUID
     * and orphan somebody's tile.
     */
    private uuidFor;
    private modelFor;
    /**
     * Pick up each appliance's observation from before the restart.
     *
     * Every accessory of an appliance saves the same observation, so the newest
     * wins. One already outside the staleness window is not kept.
     */
    private loadCarriedOver;
    /**
     * Keep an appliance's latest observation in each of its accessories.
     *
     * In memory only. Homebridge writes the accessory cache on a clean shutdown,
     * so this costs no disk write per frame.
     */
    private saveObservation;
    /**
     * True while an observation is young enough to present as current.
     *
     * The same window the session applies to a live one. An observation dated
     * in the future means the clock moved, so its age cannot be known.
     */
    private isWithinStaleWindow;
    private distribute;
    /**
     * The cloud has stopped answering.
     *
     * Logged here rather than in each accessory, unlike the LAN plugins in this
     * family. There is one connection for the whole account, so an outage is
     * one event: a warning per accessory would turn a single dropped socket
     * into eight identical lines saying the same thing.
     */
    private markAllUnreachable;
    /**
     * One appliance has gone quiet while the broker is still connected.
     *
     * Said once, at warn, with a matching line when it reports again. Without
     * it the tiles go to No Response and the log says nothing above debug,
     * which is the hardest kind of failure to report.
     */
    private markDeviceUnreachable;
    /** The other half of {@link markDeviceUnreachable}. */
    private noteDeviceReporting;
    /** The configured name for a log line, or a masked gateway if there is none. */
    private labelFor;
    /**
     * The cloud is answering again.
     *
     * Every outage warns on its way in, so it gets a matching line on its way
     * out. Without one, a log shows the cloud failing and never recovering, and
     * an outage that healed reads exactly like one still in progress.
     */
    private noteCloudReachable;
    observationFor(deviceId: string): ChannelObservation | undefined;
    readableObservationFor(deviceId: string): ChannelObservation | undefined;
    /**
     * The commands an accessory may issue, with this plugin's rules applied.
     *
     * `readOnly` and the power-off guard live here. An accessory expresses an
     * intent and this decides whether it happens. Setpoint coalescing is
     * thermostat-only and is not enforced here.
     */
    control(deviceId: string): ControlIntent;
    private diagnosticsIntervalMs;
    private startDiagnostics;
    private stopDiagnostics;
    private diagnosticsHeartbeat;
    private buildDiagnosticsReaders;
    private emitDiagnostic;
}
/** Describe an error for the log, re-exported so the entry point can use it. */
export { describeError };
