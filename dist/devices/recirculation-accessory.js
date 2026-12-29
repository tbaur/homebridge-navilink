"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The hot water recirculation switch.
 *
 * On an installation with a recirculation pump (Navien's "HotButton" or
 * on-demand feature) this starts it, so the water at a distant tap is hot by
 * the time someone gets there. It is the one accessory here with an obvious
 * and genuinely useful Siri phrase: "turn on the hot water" before walking to
 * the shower.
 *
 * ## It switches itself off, and that is correct
 *
 * The appliance runs the pump for a fixed period and then stops. The tile
 * follows, because it reports what the appliance says, not what was asked
 * for. A user who has not met this feature before will read the tile
 * turning itself off as a bug, which is why the README explains it.
 *
 * ## A press holds the tile until the appliance agrees
 *
 * The appliance's first status frame after a command has been seen still
 * carrying the state from before it, so a press holds the tile for a few
 * seconds. See `press-hold.ts`.
 *
 * ## It disables itself without HotButton recirculation
 *
 * That covers an appliance with no pump, and one whose pump the appliance
 * runs itself (an NPE-240A2 set to Always, Intelligent or Weekly), where a
 * press would be ignored. Whether HotButton recirculation is set is only
 * knowable from a live `channelinfo` frame,
 * which arrives after accessories are registered. So the accessory can be
 * configured on an appliance that cannot do it, and when that turns out to be
 * the case it says so once and reports No Response from then on. Silently
 * accepting presses that do nothing would be worse.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.RecirculationAccessory = void 0;
const utils_1 = require("../utils");
const base_accessory_1 = require("./base-accessory");
const press_hold_1 = require("./press-hold");
/** Hot water recirculation, as a HomeKit switch. */
class RecirculationAccessory extends base_accessory_1.BaseAccessory {
    service;
    /** Undefined until the first frame says whether HotButton recirculation is set. */
    isEquipped;
    hasWarnedNotEquipped = false;
    /** A press the appliance has not confirmed yet. */
    hold = new press_hold_1.PressHold(() => this.restore());
    constructor(init) {
        super(init);
        const { Characteristic, Service: HapService } = this.host.hap;
        this.service = this.requireService(HapService.Switch);
        this.service.setCharacteristic(Characteristic.Name, this.displayName);
        this.service
            .getCharacteristic(Characteristic.On)
            .onGet(() => this.readOn())
            .onSet(async (value) => this.writeOn(value));
    }
    readOn() {
        const observation = this.requireObservedState();
        if (!observation.recirculationEquipped) {
            // No pump, so there is no honest value to report. No Response is the
            // truthful answer and the one that prompts someone to look.
            throw this.communicationFailure();
        }
        return this.hold.value ?? observation.recirculationOn;
    }
    async writeOn(value) {
        const wantOn = value === true;
        const equipped = this.equippedState();
        if (equipped === undefined) {
            this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: recirculation unknown`);
            throw this.communicationFailure();
        }
        if (equipped === false) {
            // The tile reads No Response, so a press answers the same way.
            this.host.log.info(`${(0, utils_1.forLog)(this.displayName)}: no HotButton recirculation`);
            throw this.communicationFailure();
        }
        const observation = this.requireLiveState('recirculation change');
        const isAlready = (this.hold.value ?? observation.recirculationOn) === wantOn;
        if (this.isSettledByReadOnly(isAlready)) {
            return;
        }
        // Held from before the command leaves, because the stale frame can
        // arrive while the send is still in flight.
        const press = this.hold.start(wantOn);
        await this.answerWithinBudget('recirculation', this.settle({
            label: 'recirculation',
            isAlready,
            send: async () => {
                await this.host.control(this.deviceId).setRecirculation(wantOn);
                this.logAction(wantOn ? 'RECIRCULATE' : 'RECIRCULATE OFF');
            },
            undo: () => {
                if (this.hold.isLatest(press)) {
                    this.hold.end();
                    this.restore();
                }
            },
        }));
    }
    updateFromObservation(observation) {
        this.isEquipped = observation.recirculationEquipped;
        if (!observation.recirculationEquipped) {
            // `readOn` refuses without HotButton recirculation, so the tile is No Response.
            this.hold.end();
            this.warnNotEquipped();
            return;
        }
        if (!this.hold.accepts(observation.recirculationOn)) {
            return;
        }
        this.publish(this.service, this.host.hap.Characteristic.On, observation.recirculationOn);
    }
    stop() {
        this.hold.end();
        super.stop();
    }
    /** Fitted state from a live frame, or from the last observation if none yet. */
    equippedState() {
        if (this.isEquipped !== undefined) {
            return this.isEquipped;
        }
        return this.host.observationFor(this.deviceId)?.recirculationEquipped;
    }
    restore() {
        // Republishes what a read would answer and sends nothing.
        const observation = this.host.readableObservationFor(this.deviceId);
        if (observation === undefined) {
            return;
        }
        this.service.updateCharacteristic(this.host.hap.Characteristic.On, observation.recirculationOn);
    }
    warnNotEquipped() {
        if (this.hasWarnedNotEquipped) {
            return;
        }
        this.hasWarnedNotEquipped = true;
        this.host.log.warn(`${(0, utils_1.forLog)(this.displayName)}: no HotButton recirculation`);
    }
}
exports.RecirculationAccessory = RecirculationAccessory;
