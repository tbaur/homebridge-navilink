"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The appliance's power switch.
 *
 * Deliberately a separate, opt-in accessory rather than something folded into
 * a thermostat. Powering a combi appliance down stops the hot water *and* the
 * central heating, so it deserves a tile that says what it is instead of
 * hiding behind "off" on a tile labelled Hot Water.
 *
 * Turning it off still requires `options.allowPowerOff`. Asking for the switch
 * is asking to see the state and to be able to switch the appliance back on;
 * it is not, on its own, a decision that a scene should be able to shut the
 * heating down. The two are separated because one of them is recoverable from
 * a phone and the other is recoverable from a cold house.
 *
 * The appliance's first status frame after a command has been seen still
 * carrying the state from before it, so a press holds the tile for a few
 * seconds. See `press-hold.ts`.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PowerAccessory = void 0;
const base_accessory_1 = require("./base-accessory");
const press_hold_1 = require("./press-hold");
/** Appliance power, as a HomeKit switch. */
class PowerAccessory extends base_accessory_1.BaseAccessory {
    service;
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
        return this.hold.value ?? observation.power;
    }
    async writeOn(value) {
        const wantOn = value === true;
        const observation = this.requireLiveState('power change');
        const isAlready = (this.hold.value ?? observation.power) === wantOn;
        if (this.isSettledByReadOnly(isAlready)) {
            return;
        }
        // Sent even when the appliance looks to be in this state already. The last
        // frame can be minutes old, and the wall panel or the app may have changed
        // it since; the control gate spaces the commands of a scene.
        //
        // Held from before the command leaves, because the stale frame can
        // arrive while the send is still in flight.
        const press = this.hold.start(wantOn);
        await this.answerWithinBudget('power', this.settle({
            label: 'power',
            isAlready,
            send: async () => {
                await this.host.control(this.deviceId).setPower(wantOn);
                this.logAction(wantOn ? 'POWER ON' : 'POWER OFF');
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
        if (!this.hold.accepts(observation.power)) {
            return;
        }
        this.publish(this.service, this.host.hap.Characteristic.On, observation.power);
    }
    stop() {
        this.hold.end();
        super.stop();
    }
    restore() {
        // Republishes what a read would answer and sends nothing.
        const observation = this.host.readableObservationFor(this.deviceId);
        if (observation === undefined) {
            return;
        }
        this.service.updateCharacteristic(this.host.hap.Characteristic.On, observation.power);
    }
}
exports.PowerAccessory = PowerAccessory;
