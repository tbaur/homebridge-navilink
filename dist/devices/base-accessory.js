"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview What every accessory in this plugin has in common.
 *
 * Three rules are enforced here rather than trusted to each subclass, because
 * each of them is the kind of thing that is obvious in review and forgotten in
 * code.
 *
 * **Never invent a reading.** If the appliance has not been heard from, a read
 * throws `SERVICE_COMMUNICATION_FAILURE` and the tile shows No Response. HAP
 * sends no event for an error, so a controller learns this on its next read;
 * the read handlers are the whole mechanism, and there is nothing to push. It is
 * tempting to return the last value, or a plausible default, so the Home app
 * looks tidy. Both are worse than a grey tile: an automation cannot tell a
 * remembered 49 °C from a current one, and this plugin drives a gas appliance.
 * {@link requireObservedState} is the only way a subclass gets state for a
 * read, and it is the only place that decision is made.
 *
 * One reading crosses a restart. HAP-NodeJS does not report No Response for a
 * read that throws while the Home app loads its accessory list: it sends 0 °C
 * for every temperature instead, so a refusal shows as a hard freeze. Reads
 * therefore accept the observation saved before Homebridge stopped, until the
 * first live frame, and only while it is younger than the same staleness
 * window a live observation gets. By the plugin's own rule that observation
 * is still current. Writes never use it.
 *
 * **Answer HomeKit inside its budget.** HAP abandons a write after nine
 * seconds and warns at three. A cloud round trip can legitimately take longer
 * than either, so {@link completeWithinBudget} answers on time and lets the
 * work finish behind it. Without that, a slow cloud turns every setpoint
 * change into an error in the Home app even when it worked.
 *
 * **Keep identity stable.** Accessory information is written once here, from
 * values the platform resolved, so no subclass can key an accessory on
 * something that changes and silently take a user's rooms and automations with
 * it.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.BaseAccessory = void 0;
const settings_1 = require("../settings");
const utils_1 = require("../utils");
/** Shared behaviour for every accessory this plugin exposes. */
class BaseAccessory {
    host;
    accessory;
    deviceId;
    displayName;
    /** True once the platform has torn this accessory down. */
    stopped = false;
    /** Said once rather than on every write, so a scene cannot flood the log. */
    hasExplainedReadOnly = false;
    constructor(init) {
        this.host = init.host;
        this.accessory = init.accessory;
        this.deviceId = init.deviceId;
        this.displayName = init.displayName;
        this.configureAccessoryInformation(init);
    }
    /** Apply a fresh observation. Called by the platform, never by a subclass. */
    applyObservation(observation, reason) {
        if (this.stopped) {
            return;
        }
        this.persistScale(observation.scale);
        try {
            this.updateFromObservation(observation, reason);
        }
        catch (error) {
            // A subclass fault must not stop the other accessories being updated
            // from the same frame.
            this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: apply failed: ${(0, utils_1.describeError)(error)}`);
        }
    }
    /**
     * Seed what HAP answers from its cache with a reading saved before a restart.
     *
     * HAP-NodeJS calls the read handlers for only the first accessory-list
     * request in any five seconds, and answers the rest from each
     * characteristic's cached value, which starts at 0 °C. Values only: nothing
     * is logged and no other state changes, because this is not a frame.
     */
    primeFromCarriedOver(observation) {
        if (this.stopped) {
            return;
        }
        try {
            this.primeReadings(observation);
        }
        catch (error) {
            this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: prime failed: ${(0, utils_1.describeError)(error)}`);
        }
    }
    /** Publish the readings a cached answer must not get wrong. None by default. */
    primeReadings(_observation) {
        // Only temperatures need this: their HAP default reads as a hard freeze.
    }
    /**
     * Report that the appliance can no longer be heard from.
     *
     * Nothing is pushed to HomeKit: HAP has no event for an error. The session
     * has already dropped the observation, so every read handler now refuses,
     * and that is what a controller sees on its next read. A subclass that
     * holds state of its own (an optimistic setpoint) clears it here.
     */
    noteUnreachable(error) {
        if (this.stopped) {
            return;
        }
        this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: unreachable: ${(0, utils_1.describeError)(error)}`);
    }
    /** Release anything held. After this the accessory ignores every update. */
    stop() {
        this.stopped = true;
    }
    /**
     * The observation to answer a read with, or a HAP communication failure.
     *
     * The single place a read handler is allowed to obtain state, so the
     * decision to report No Response rather than a remembered value is made
     * once. See the file header.
     */
    requireObservedState() {
        const observation = this.host.readableObservationFor(this.deviceId);
        if (observation === undefined) {
            throw this.communicationFailure();
        }
        return observation;
    }
    /** The HAP error that makes a tile show No Response. */
    communicationFailure() {
        return new this.host.api.hap.HapStatusError(this.host.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    /**
     * Run a write, answering HomeKit within its budget.
     *
     * On time, the caller's promise decides the outcome. Over budget, HomeKit is
     * told the write succeeded and the work carries on; the next observation is
     * what corrects the tile if it did not. That is the honest trade: HAP has
     * already stopped listening by then, so the alternative is not a truthful
     * error but a `OPERATION_TIMED_OUT` for a command that is still in flight
     * and will probably land.
     */
    async completeWithinBudget(label, work) {
        const started = work();
        // Attached before the race so a later rejection cannot become an unhandled
        // rejection once the race has moved on without it.
        started.catch((error) => {
            this.warnWriteFailure(`${label} failed: ${(0, utils_1.describeError)(error)}`);
        });
        const outcome = await (0, utils_1.raceTimeout)(started, settings_1.HOMEKIT_WRITE_BUDGET_MS);
        if (outcome === utils_1.TIMED_OUT) {
            this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: ${label} still in flight after ${settings_1.HOMEKIT_WRITE_BUDGET_MS}ms`);
        }
    }
    /**
     * Fetch or create a service, so a restart reuses the cached one.
     *
     * Matched by UUID against the restored service list rather than through
     * `getService`, whose generic signature does not admit a concrete service
     * subclass without a cast. Reusing the restored service is what preserves
     * the user's room assignment, custom name and automations across a restart.
     */
    requireService(type) {
        const existing = this.accessory.services.find((service) => service.UUID === type.UUID);
        return existing ?? this.accessory.addService(new type(this.displayName));
    }
    /** Remove a service this accessory no longer exposes. */
    dropService(type) {
        const stale = this.accessory.services.find((service) => service.UUID === type.UUID);
        if (stale !== undefined) {
            this.accessory.removeService(stale);
        }
    }
    /** Publish a characteristic only when the value has actually changed. */
    publish(service, characteristic, value) {
        const current = service.getCharacteristic(characteristic).value;
        if (current === value) {
            return;
        }
        service.updateCharacteristic(characteristic, value);
    }
    /**
     * Log a write that failed: at warn while running, at debug once stopped.
     *
     * A command queued when Homebridge begins to shut down fails because the
     * session has gone, which is not news. Without this, a scene in flight at a
     * restart writes a warning per tile on the way out.
     */
    warnWriteFailure(detail) {
        const line = `${(0, utils_1.forLog)(this.displayName)}: ${detail}`;
        if (this.stopped) {
            this.host.log.debug(line);
            return;
        }
        this.host.log.warn(line);
    }
    /** True once the platform has torn this accessory down. */
    get isStopped() {
        return this.stopped;
    }
    /** One line per accepted command, at info level, with no secrets in it. */
    logAction(action, detail) {
        this.host.log.info(`${(0, utils_1.forLog)(this.displayName)}: ${action}${detail === undefined ? '' : ` ${detail}`}`);
    }
    /**
     * True when the write must not happen, having said so at most once.
     *
     * Shared so a thermostat, a power switch and recirculation all use the same
     * line when `options.readOnly` is on.
     */
    declineIfReadOnly() {
        if (!this.host.isReadOnly) {
            return false;
        }
        if (!this.hasExplainedReadOnly) {
            this.hasExplainedReadOnly = true;
            this.host.log.info(`${(0, utils_1.forLog)(this.displayName)}: readOnly; write ignored`);
        }
        return true;
    }
    /** Update Accessory Information once the appliance has named itself. */
    updateIdentity(input) {
        const { Characteristic, Service: HapService } = this.host.hap;
        const service = this.accessory.getService(HapService.AccessoryInformation);
        if (service === undefined) {
            return;
        }
        this.publish(service, Characteristic.Model, input.model);
        if (input.firmware !== undefined && Characteristic.HardwareRevision !== undefined) {
            this.publish(service, Characteristic.HardwareRevision, input.firmware);
        }
        (0, utils_1.updateAccessoryContext)(this.accessory, { model: input.model });
    }
    /**
     * Write the Accessory Information service.
     *
     * SerialNumber is the opaque generated value, never the gateway MAC: the
     * Home app shows it, so it ends up in screenshots and bug reports, and the
     * MAC is the appliance's address in every MQTT topic.
     */
    configureAccessoryInformation(init) {
        const { Characteristic, Service: HapService } = this.host.hap;
        const service = this.accessory.getService(HapService.AccessoryInformation)
            ?? this.accessory.addService(HapService.AccessoryInformation);
        service
            .setCharacteristic(Characteristic.Manufacturer, settings_1.MANUFACTURER)
            .setCharacteristic(Characteristic.Model, init.model)
            .setCharacteristic(Characteristic.SerialNumber, init.serialNumber)
            .setCharacteristic(Characteristic.FirmwareRevision, this.host.pluginVersion)
            .setCharacteristic(Characteristic.Name, this.displayName);
    }
    /** Keep the last observed scale so a restart can honour display units. */
    persistScale(scale) {
        if ((0, utils_1.readContextScale)(this.accessory.context) === scale) {
            return;
        }
        (0, utils_1.updateAccessoryContext)(this.accessory, { scale });
    }
}
exports.BaseAccessory = BaseAccessory;
