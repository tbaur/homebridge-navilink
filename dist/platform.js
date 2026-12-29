"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.describeError = exports.NaviLinkPlatform = void 0;
const channel_1 = require("./api/channel");
const identity_1 = require("./api/identity");
const protocol_1 = require("./api/protocol");
const devices_1 = require("./devices");
const collector_1 = require("./diagnostics/collector");
const format_1 = require("./diagnostics/format");
const navilink_signals_1 = require("./navilink-signals");
const session_1 = require("./session");
const settings_1 = require("./settings");
const types_1 = require("./types");
const utils_1 = require("./utils");
Object.defineProperty(exports, "describeError", { enumerable: true, get: function () { return utils_1.describeError; } });
/** Homebridge's dynamic platform for NaviLink appliances. */
class NaviLinkPlatform {
    api;
    log;
    pluginVersion;
    Service;
    Characteristic;
    /** Accessories Homebridge restored, by UUID, before configuration is read. */
    restored = new Map();
    /** Live accessory handlers, by UUID. */
    handlers = new Map();
    /**
     * Handlers for tiles kept only because the configuration could not be read
     * in full. They answer No Response and refuse every write.
     */
    heldHandlers = [];
    /** True when the configuration asks for more than could be understood. */
    hasUnusableEntry = false;
    devices = new Map();
    options = {
        statusIntervalSec: settings_1.DEFAULT_STATUS_INTERVAL_SEC,
        allowPowerOff: false,
        readOnly: false,
        diagnosticsInterval: 0,
        structuredLogs: false,
        accessoryPrefix: '',
        pagerdutySignals: false,
    };
    session;
    /** PagerDuty signals, present only when the user turned them on. */
    signals;
    /** The startup line is once per process, including a second call to start. */
    hasAnnouncedPagerDuty = false;
    /** The missing-storage warning is once per process. */
    hasWarnedMissingSignalStorage = false;
    diagnostics;
    diagnosticsTimer;
    lastDiagnosticsHealth = null;
    /** True when configuration was unusable and nothing should be attempted. */
    disabled = false;
    /** True between the cloud going quiet and the next observation. */
    cloudOffline = false;
    lastOutageWarnAt = 0;
    /** Appliances that went quiet while the broker stayed up, until they report again. */
    staleDevices = new Set();
    /**
     * Each appliance's last observation from before the restart, until its
     * first live one. Answers reads only. See {@link readableObservationFor}.
     */
    carriedOver = new Map();
    constructor(log, config, api) {
        this.log = log;
        this.api = api;
        this.Service = api.hap.Service;
        this.Characteristic = api.hap.Characteristic;
        this.pluginVersion = (0, settings_1.readPluginVersion)(log);
        this.diagnostics = new collector_1.DiagnosticsCollector({
            pluginVersion: this.pluginVersion,
            config,
        });
        const result = (0, utils_1.validateConfig)(config);
        for (const warning of result.warnings) {
            this.log.warn(warning);
        }
        this.options = result.options;
        this.hasUnusableEntry = result.hasUnusableEntry;
        if (result.errors.length > 0 || result.account === undefined) {
            this.disabled = true;
            for (const error of result.errors) {
                this.log.error(error);
            }
            this.log.error('platform disabled; cached accessories kept');
            // Still registered so Homebridge does not complain about orphans, and so
            // fixing the configuration restores them rather than recreating them.
            api.on('didFinishLaunching', () => this.keepRestoredRegistered());
            return;
        }
        for (const device of result.devices) {
            this.devices.set(device.id, device);
        }
        const account = result.account;
        api.on('didFinishLaunching', () => this.start(account, result.devices));
        api.on('shutdown', () => {
            this.stop().catch((error) => {
                this.log.debug(`shutdown did not finish cleanly: ${(0, utils_1.describeError)(error)}`);
            });
        });
    }
    get hap() {
        return this.api.hap;
    }
    get isReadOnly() {
        return this.options.readOnly;
    }
    /** Homebridge hands back every accessory it restored from its cache. */
    configureAccessory(accessory) {
        this.restored.set(accessory.UUID, accessory);
    }
    // --- Lifecycle --------------------------------------------------------------
    start(account, devices) {
        const warnings = [];
        const accessories = (0, utils_1.resolveAccessories)(devices, warnings, this.options.accessoryPrefix);
        for (const warning of warnings) {
            this.log.warn(warning);
        }
        this.syncAccessories(accessories);
        this.loadCarriedOver();
        this.openPagerDuty(devices);
        const session = new session_1.NaviLinkSession({
            log: this.log,
            account,
            devices,
            statusIntervalSec: this.options.statusIntervalSec,
            metrics: this.diagnostics,
            onCircuitOpen: () => this.diagnostics.breakerTrip(),
            onAuthentication: (result) => {
                this.signals?.setAuthenticationRejected(result === 'rejected');
            },
        });
        session.onObservation((deviceId, observation) => {
            this.carriedOver.delete(deviceId);
            this.saveObservation(deviceId, observation);
            this.noteFault(deviceId, observation);
            this.distribute(deviceId, observation);
        });
        session.onUnreachable((error) => this.markAllUnreachable(error));
        session.onStale((deviceId) => this.markDeviceUnreachable(deviceId));
        this.session = session;
        session.start();
        this.startDiagnostics();
        this.log.info(`${devices.length} appliance(s), ${accessories.length} accessory(ies)`);
    }
    async stop() {
        this.stopDiagnostics();
        for (const handler of [...this.handlers.values(), ...this.heldHandlers]) {
            handler.stop();
        }
        this.handlers.clear();
        try {
            await this.session?.stop();
        }
        finally {
            this.session = undefined;
            this.signals?.close();
            this.signals = undefined;
        }
    }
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
    openPagerDuty(devices) {
        if (!this.options.pagerdutySignals) {
            this.retirePagerDuty();
            return;
        }
        const storagePath = this.storagePathForSignals();
        if (storagePath === undefined) {
            this.warnMissingSignalStorage();
            return;
        }
        if (!this.hasAnnouncedPagerDuty) {
            this.hasAnnouncedPagerDuty = true;
            this.log.info(navilink_signals_1.PAGERDUTY_STARTUP_LOG);
        }
        if (this.signals === undefined) {
            this.signals = (0, navilink_signals_1.createNaviLinkSignals)({
                plugin: settings_1.PLUGIN_NAME,
                storagePath,
                log: this.log,
            });
        }
        this.signals.syncDevices(devices, { keepOthers: this.hasUnusableEntry });
    }
    /** Resolve every active signal. Leaves the store alone when it is not there. */
    retirePagerDuty() {
        const storagePath = this.storagePathForSignals();
        if (storagePath === undefined) {
            return;
        }
        const signals = (0, navilink_signals_1.createNaviLinkSignals)({
            plugin: settings_1.PLUGIN_NAME,
            storagePath,
            log: this.log,
        });
        try {
            signals.clearActive();
        }
        finally {
            signals.close();
        }
    }
    storagePathForSignals() {
        try {
            const storagePath = this.api.user.storagePath();
            return storagePath.length === 0 ? undefined : storagePath;
        }
        catch {
            return undefined;
        }
    }
    warnMissingSignalStorage() {
        if (this.hasWarnedMissingSignalStorage) {
            return;
        }
        this.hasWarnedMissingSignalStorage = true;
        this.log.warn('PagerDuty signals need a Homebridge storage directory; not writing signals');
    }
    /** A status frame is the first moment a fault is known, tile or no tile. */
    noteFault(deviceId, observation) {
        const device = this.devices.get(deviceId);
        if (device === undefined) {
            return;
        }
        this.signals?.setFault(device.id, device.name, observation.readings.errorCode !== 0);
    }
    /** Keep cached accessories registered when configuration is unusable. */
    keepRestoredRegistered() {
        if (this.restored.size === 0) {
            return;
        }
        for (const accessory of this.restored.values()) {
            this.reviveAsUnavailable(accessory);
        }
        this.log.warn(`${this.restored.size} cached accessory(ies) inactive (config invalid)`);
    }
    /**
     * Bind handlers on a restored tile so HomeKit shows No Response.
     *
     * Without handlers, HAP keeps serving the last persisted value, and accepts
     * a write as done. Nothing is running for this tile, so every read and every
     * write must fail as a communication error.
     */
    reviveAsUnavailable(accessory) {
        const context = (0, utils_1.parseAccessoryContext)(accessory.context);
        if (context === undefined) {
            this.refuseEverything(accessory);
            return;
        }
        const init = {
            host: this.unavailableHost(),
            accessory,
            deviceId: context.deviceId,
            displayName: accessory.displayName,
            model: context.model,
            serialNumber: context.serialNumber,
        };
        const handler = this.createHandler(context.kind, init);
        if (handler === undefined) {
            return;
        }
        this.heldHandlers.push(handler);
    }
    /**
     * Refuse every read and write on a tile whose cache entry does not say what
     * it is, so no handler class can be chosen for it.
     */
    refuseEverything(accessory) {
        const { Characteristic, Service: HapService, HapStatusError, HAPStatus } = this.hap;
        const refuse = () => {
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        };
        const readings = [
            [HapService.Switch, [Characteristic.On]],
            [HapService.Thermostat, [
                    Characteristic.CurrentHeatingCoolingState,
                    Characteristic.TargetHeatingCoolingState,
                    Characteristic.CurrentTemperature,
                    Characteristic.TargetTemperature,
                ]],
            [HapService.TemperatureSensor, [Characteristic.CurrentTemperature]],
            [HapService.ContactSensor, [Characteristic.ContactSensorState]],
        ];
        for (const [type, names] of readings) {
            const service = accessory.services.find((candidate) => candidate.UUID === type.UUID);
            for (const name of names) {
                service?.getCharacteristic(name).onGet(refuse).onSet(refuse);
            }
        }
    }
    /** What a tile that nothing is running for sees: no reading, and no way to send. */
    unavailableHost() {
        const refuse = () => Promise.reject(new utils_1.ControlRejectedError('not configured'));
        return {
            api: this.api,
            hap: this.hap,
            log: this.log,
            pluginVersion: this.pluginVersion,
            isReadOnly: false,
            observationFor: () => undefined,
            readableObservationFor: () => undefined,
            control: () => ({
                setPower: refuse,
                setHeating: refuse,
                setDomesticHotWaterSetpoint: refuse,
                setHeatingSetpoint: refuse,
                setRecirculation: refuse,
                setRecirculationSchedule: refuse,
            }),
        };
    }
    /**
     * Keep tiles that nothing in the configuration asks for, because part of the
     * configuration could not be read and they may belong to that part.
     */
    holdUnmatched(accessories) {
        for (const accessory of accessories) {
            this.reviveAsUnavailable(accessory);
        }
        const names = accessories.map((accessory) => (0, utils_1.forLog)(accessory.displayName)).join(', ');
        this.log.warn(`keeping ${names} at No Response until the device settings above are fixed`);
    }
    /**
     * Bring the registered accessory set in line with configuration.
     *
     * Adopting a restored accessory rather than recreating it is the whole point
     * of this method. An accessory that is removed and re-added is a *different*
     * accessory to HomeKit, and takes its room, scenes and automations with it.
     */
    syncAccessories(resolved) {
        const wanted = new Map();
        for (const accessory of resolved) {
            wanted.set(this.uuidFor(accessory), accessory);
        }
        const stale = [...this.restored.entries()]
            .filter(([uuid]) => !wanted.has(uuid))
            .map(([, accessory]) => accessory);
        if (stale.length > 0 && this.hasUnusableEntry) {
            // Removing a tile takes its room, scenes and automations with it, which
            // is far too much for a typing mistake to cost.
            this.holdUnmatched(stale);
        }
        else if (stale.length > 0) {
            for (const accessory of stale) {
                this.log.info(`removing ${(0, utils_1.forLog)(accessory.displayName)}`);
                this.restored.delete(accessory.UUID);
            }
            this.api.unregisterPlatformAccessories(settings_1.PLUGIN_NAME, settings_1.PLATFORM_NAME, stale);
        }
        const created = [];
        for (const [uuid, accessory] of wanted) {
            const existing = this.restored.get(uuid);
            if (existing !== undefined) {
                this.adopt(existing, accessory);
                continue;
            }
            this.log.info(`adding ${(0, utils_1.forLog)(accessory.name)}`);
            const platformAccessory = new this.api.platformAccessory(accessory.name, uuid);
            this.adopt(platformAccessory, accessory);
            created.push(platformAccessory);
        }
        if (created.length > 0) {
            this.api.registerPlatformAccessories(settings_1.PLUGIN_NAME, settings_1.PLATFORM_NAME, created);
        }
    }
    adopt(accessory, resolved) {
        const model = this.modelFor(resolved.deviceId);
        const context = (0, utils_1.bindAccessoryContext)({ accessory, resolved, model });
        if (!(0, identity_1.hasAccessoryIdentity)(context, resolved)) {
            // Cannot happen: the context was just written from `resolved`. Checked
            // anyway because getting it wrong silently re-keys somebody's tile.
            this.log.warn(`${(0, utils_1.forLog)(resolved.name)}: identity bind failed; skipped`);
            return;
        }
        if (accessory.displayName !== resolved.name) {
            this.log.info(`${(0, utils_1.forLog)(accessory.displayName)} is now named ${(0, utils_1.forLog)(resolved.name)}`);
            // Assigning `displayName` only changes the wrapper. Homebridge publishes
            // and restores the HAP accessory's name, so a cached tile keeps the old
            // one until `updateDisplayName` writes both.
            accessory.updateDisplayName(resolved.name);
        }
        const init = {
            host: this,
            accessory,
            deviceId: resolved.deviceId,
            displayName: resolved.name,
            model,
            serialNumber: context.serialNumber,
        };
        const handler = this.createHandler(resolved.kind, init);
        if (handler === undefined) {
            return;
        }
        this.handlers.set(accessory.UUID, handler);
        this.restored.set(accessory.UUID, accessory);
    }
    createHandler(kind, init) {
        if ((0, types_1.isProbeKind)(kind)) {
            return new devices_1.ProbeAccessory({ ...init, kind });
        }
        switch (kind) {
            case 'dhw':
                return new devices_1.DomesticHotWaterAccessory(init);
            case 'heating':
                return new devices_1.SpaceHeatingAccessory(init);
            case 'power':
                return new devices_1.PowerAccessory(init);
            case 'recirculation':
                return new devices_1.RecirculationAccessory(init);
            case 'recirculationSchedule':
                return new devices_1.RecirculationScheduleAccessory(init);
            case 'fault':
                return new devices_1.FaultAccessory(init);
            default:
                this.log.warn(`${(0, utils_1.forLog)(init.displayName)}: unknown kind; skipped`);
                return undefined;
        }
    }
    /**
     * The UUID for an accessory.
     *
     * Seeded from the identity key alone. Nothing about the account, the
     * address or the display name is in it, so none of those can change a UUID
     * and orphan somebody's tile.
     */
    uuidFor(accessory) {
        return this.api.hap.uuid.generate(`${settings_1.UUID_PREFIX}${(0, identity_1.accessoryIdentityKey)(accessory)}`);
    }
    modelFor(deviceId) {
        const observation = this.session?.observationFor(deviceId);
        return observation === undefined || observation.family === 'UNKNOWN'
            ? settings_1.DEFAULT_MODEL
            : `Navien ${(0, channel_1.formatFamily)(observation.family)}`;
    }
    // --- Readings across a restart ----------------------------------------------
    /**
     * Pick up each appliance's observation from before the restart.
     *
     * Every accessory of an appliance saves the same observation, so the newest
     * wins. One already outside the staleness window is not kept.
     */
    loadCarriedOver() {
        for (const [uuid, handler] of this.handlers) {
            const saved = (0, utils_1.readContextObservation)(this.restored.get(uuid)?.context);
            if (saved === undefined || !this.isWithinStaleWindow(saved)) {
                continue;
            }
            const held = this.carriedOver.get(handler.deviceId);
            if (held === undefined || saved.observedAt > held.observedAt) {
                this.carriedOver.set(handler.deviceId, saved);
            }
        }
        for (const [deviceId, observation] of this.carriedOver) {
            this.log.debug(`${this.labelFor(deviceId)}: answering reads from before the restart`);
            for (const handler of this.handlers.values()) {
                if (handler.deviceId === deviceId) {
                    handler.primeFromCarriedOver(observation);
                }
            }
        }
    }
    /**
     * Keep an appliance's latest observation in each of its accessories.
     *
     * In memory only. Homebridge writes the accessory cache on a clean shutdown,
     * so this costs no disk write per frame.
     */
    saveObservation(deviceId, observation) {
        for (const [uuid, handler] of this.handlers) {
            const accessory = handler.deviceId === deviceId ? this.restored.get(uuid) : undefined;
            if (accessory !== undefined) {
                (0, utils_1.updateAccessoryContext)(accessory, { lastObservation: observation });
            }
        }
    }
    /**
     * True while an observation is young enough to present as current.
     *
     * The same window the session applies to a live one. An observation dated
     * in the future means the clock moved, so its age cannot be known.
     */
    isWithinStaleWindow(observation) {
        const age = Date.now() - observation.observedAt;
        return age >= 0 && age <= (0, settings_1.maxObservationAgeMs)(this.options.statusIntervalSec);
    }
    // --- Fan-out ----------------------------------------------------------------
    distribute(deviceId, observation) {
        this.noteCloudReachable();
        this.noteDeviceReporting(deviceId);
        const model = this.modelFor(deviceId);
        const firmware = this.session?.firmwareFor(deviceId);
        for (const handler of this.handlers.values()) {
            if (handler.deviceId === deviceId) {
                handler.updateIdentity({
                    model,
                    ...(firmware === undefined ? {} : { firmware }),
                });
                handler.applyObservation(observation);
            }
        }
    }
    /**
     * The cloud has stopped answering.
     *
     * Logged here rather than in each accessory, unlike the LAN plugins in this
     * family. There is one connection for the whole account, so an outage is
     * one event: a warning per accessory would turn a single dropped socket
     * into eight identical lines saying the same thing.
     */
    markAllUnreachable(error) {
        const now = Date.now();
        const isNew = !this.cloudOffline;
        this.cloudOffline = true;
        if (isNew || now - this.lastOutageWarnAt > settings_1.UNREACHABLE_REWARN_MS) {
            this.lastOutageWarnAt = now;
            this.log.warn(describeOutage(error));
        }
        else {
            this.log.debug(describeOutage(error, { repeating: true }));
        }
        // A restart into an outage must not keep answering from before it.
        this.carriedOver.clear();
        for (const handler of this.handlers.values()) {
            handler.noteUnreachable(error);
        }
    }
    /**
     * One appliance has gone quiet while the broker is still connected.
     *
     * Said once, at warn, with a matching line when it reports again. Without
     * it the tiles go to No Response and the log says nothing above debug,
     * which is the hardest kind of failure to report.
     */
    markDeviceUnreachable(deviceId) {
        if (!this.staleDevices.has(deviceId)) {
            this.staleDevices.add(deviceId);
            this.log.warn(`${this.labelFor(deviceId)}: not reporting; No Response until it does`);
        }
        this.carriedOver.delete(deviceId);
        for (const handler of this.handlers.values()) {
            if (handler.deviceId === deviceId) {
                handler.noteUnreachable(new Error('the appliance has not reported recently'));
            }
        }
    }
    /** The other half of {@link markDeviceUnreachable}. */
    noteDeviceReporting(deviceId) {
        if (this.staleDevices.delete(deviceId)) {
            this.log.info(`${this.labelFor(deviceId)}: reporting again`);
        }
    }
    /** The configured name for a log line, or a masked gateway if there is none. */
    labelFor(deviceId) {
        const name = this.devices.get(deviceId)?.name;
        if (name !== undefined) {
            return (0, utils_1.forLog)(name);
        }
        return (0, utils_1.labelAppliance)({ mac: (0, identity_1.parseDeviceId)(deviceId)?.mac ?? '' });
    }
    /**
     * The cloud is answering again.
     *
     * Every outage warns on its way in, so it gets a matching line on its way
     * out. Without one, a log shows the cloud failing and never recovering, and
     * an outage that healed reads exactly like one still in progress.
     */
    noteCloudReachable() {
        if (!this.cloudOffline) {
            return;
        }
        this.cloudOffline = false;
        this.lastOutageWarnAt = 0;
        this.log.info(`${utils_1.MQTT_CHANNEL} recovered`);
    }
    // --- AccessoryHost ----------------------------------------------------------
    observationFor(deviceId) {
        return this.disabled ? undefined : this.session?.observationFor(deviceId);
    }
    readableObservationFor(deviceId) {
        if (this.disabled) {
            return undefined;
        }
        const live = this.session?.observationFor(deviceId);
        if (live !== undefined) {
            return live;
        }
        const carried = this.carriedOver.get(deviceId);
        if (carried === undefined) {
            return undefined;
        }
        if (!this.isWithinStaleWindow(carried)) {
            this.carriedOver.delete(deviceId);
            return undefined;
        }
        return carried;
    }
    /**
     * The commands an accessory may issue, with this plugin's rules applied.
     *
     * `readOnly` and the power-off guard live here. An accessory expresses an
     * intent and this decides whether it happens. Setpoint coalescing is
     * thermostat-only and is not enforced here.
     */
    control(deviceId) {
        const send = (spec) => {
            if (this.options.readOnly) {
                return Promise.reject(new utils_1.ControlDeclinedError(`readOnly; ${spec.what} not sent`));
            }
            const session = this.session;
            if (session === undefined) {
                return Promise.reject(new utils_1.ControlRejectedError('session not running'));
            }
            return session.publishControl(deviceId, spec);
        };
        /**
         * The scale to encode a setpoint in.
         *
         * Read from the appliance rather than assumed. A Celsius unit takes
         * half-degree ticks and a Fahrenheit one takes whole degrees, so guessing
         * wrong sends a setpoint out by a factor of two.
         */
        const requireScale = () => {
            const observation = this.observationFor(deviceId);
            if (observation === undefined) {
                throw new utils_1.ControlRejectedError('scale unknown');
            }
            return observation.scale;
        };
        return {
            setPower: async (on) => {
                if (!on && !this.options.allowPowerOff) {
                    throw new utils_1.ControlDeclinedError('power-off disabled (allowPowerOff is off)');
                }
                await send({
                    command: protocol_1.Command.POWER,
                    what: 'a power change',
                    build: (input) => (0, protocol_1.powerControl)({ ...input, on }),
                });
            },
            setHeating: async (on) => {
                await send({
                    command: protocol_1.Command.HEAT,
                    what: 'a space-heating enable command',
                    build: (input) => (0, protocol_1.heatingEnableControl)({ ...input, on }),
                });
            },
            setDomesticHotWaterSetpoint: async (native) => {
                const scale = requireScale();
                await send({
                    command: protocol_1.Command.DHW_TEMPERATURE,
                    what: 'a hot water setpoint',
                    build: (input) => (0, protocol_1.dhwSetpointControl)({ ...input, native, scale }),
                });
            },
            setHeatingSetpoint: async (native) => {
                const scale = requireScale();
                await send({
                    command: protocol_1.Command.HEAT_TEMPERATURE,
                    what: 'a space-heating setpoint',
                    build: (input) => (0, protocol_1.heatingSetpointControl)({ ...input, native, scale }),
                });
            },
            setRecirculation: async (on) => {
                await send({
                    command: protocol_1.Command.ON_DEMAND,
                    what: 'a recirculation command',
                    build: (input) => (0, protocol_1.onDemandControl)({ ...input, on }),
                });
            },
            // Not through `send`: this is a read followed by a write built from what
            // the read returned, so the session owns the whole sequence. The same
            // two gates apply.
            setRecirculationSchedule: async (on) => {
                if (this.options.readOnly) {
                    throw new utils_1.ControlDeclinedError('readOnly; a recirculation schedule change not sent');
                }
                const session = this.session;
                if (session === undefined) {
                    throw new utils_1.ControlRejectedError('session not running');
                }
                await session.publishRecirculationSchedule(deviceId, on);
            },
        };
    }
    diagnosticsIntervalMs() {
        const seconds = this.options.diagnosticsInterval;
        return seconds > 0 ? seconds * 1_000 : 0;
    }
    startDiagnostics() {
        const interval = this.diagnosticsIntervalMs();
        if (interval <= 0 || this.diagnosticsTimer !== undefined) {
            return;
        }
        try {
            this.emitDiagnostic('info', this.diagnostics.snapshot('diagnostics.start', this.buildDiagnosticsReaders()));
        }
        catch (error) {
            this.log.debug(`Failed to emit diagnostics start snapshot: ${(0, utils_1.describeError)(error)}`);
        }
        this.diagnosticsTimer = setInterval(() => this.diagnosticsHeartbeat(), interval);
        this.diagnosticsTimer.unref?.();
    }
    stopDiagnostics() {
        if (this.diagnosticsTimer === undefined) {
            return;
        }
        try {
            this.emitDiagnostic('info', this.diagnostics.snapshot('diagnostics.stop', this.buildDiagnosticsReaders()));
        }
        catch (error) {
            this.log.debug(`Failed to emit diagnostics stop snapshot: ${(0, utils_1.describeError)(error)}`);
        }
        clearInterval(this.diagnosticsTimer);
        this.diagnosticsTimer = undefined;
    }
    diagnosticsHeartbeat() {
        try {
            const report = this.diagnostics.buildHeartbeat(this.buildDiagnosticsReaders());
            this.emitDiagnostic('info', report);
            const health = report.lifecycle.health;
            if (this.lastDiagnosticsHealth !== null && health !== this.lastDiagnosticsHealth) {
                const isDegraded = health === 'degraded';
                this.emitDiagnostic(isDegraded ? 'warn' : 'info', {
                    ...report,
                    msg: isDegraded ? 'health.degraded' : 'health.recovered',
                }, { concise: true });
            }
            this.lastDiagnosticsHealth = health;
        }
        catch (error) {
            this.log.debug(`Diagnostics heartbeat failed: ${(0, utils_1.describeError)(error)}`);
        }
    }
    buildDiagnosticsReaders() {
        const health = this.session?.health();
        const now = Date.now();
        return {
            devices: () => ({
                total: this.devices.size,
                online: health?.onlineDeviceIds.length ?? 0,
            }),
            mqttState: () => health?.mqttState ?? 'stopped',
            lastMqttEventAgeSec: () => {
                if (health?.lastMqttEventAt === null || health?.lastMqttEventAt === undefined) {
                    return null;
                }
                return Math.round((now - health.lastMqttEventAt) / 1_000);
            },
            tokenExpiresInSec: () => {
                if (health?.expiresAt === null || health?.expiresAt === undefined) {
                    return null;
                }
                return Math.round((health.expiresAt - now) / 1_000);
            },
            tokenLastRefreshAt: () => health?.lastRefreshAt ?? null,
            pollingCadenceSec: () => this.options.statusIntervalSec,
            circuitBreaker: () => ({
                state: this.session?.circuitBreakerState() ?? 'CLOSED',
            }),
        };
    }
    emitDiagnostic(level, report, options = {}) {
        this.log[level](options.concise === true
            ? (0, format_1.formatHealthTransitionLine)(report)
            : (0, format_1.formatDiagnosticLine)(report));
        if (this.options.structuredLogs) {
            this.log[level](JSON.stringify(report));
        }
    }
}
exports.NaviLinkPlatform = NaviLinkPlatform;
/**
 * One outage line for the whole account.
 *
 * A broker close already names NaviLink, so it is logged as-is. Anything else
 * is prefixed so a generic `socket hang up` still names the outage.
 */
function describeOutage(error, options = {}) {
    const detail = (0, utils_1.describeError)(error);
    if (detail.startsWith('NaviLink ')) {
        return detail;
    }
    return options.repeating === true
        ? `not answering (repeat): ${detail}`
        : `not answering: ${detail}`;
}
