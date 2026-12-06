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
 * carrying the state from before it. Reporting that would flick the tile back
 * for a second or two. So for {@link RECIRCULATION_SETTLE_MS} after a press,
 * a frame that disagrees with it is not shown, and the first frame that
 * agrees ends the hold. If none agrees in time, the tile shows what the
 * appliance last said.
 *
 * ## It disables itself on hardware that has no pump
 *
 * Whether a pump is fitted is only knowable from a live `channelinfo` frame,
 * which arrives after accessories are registered. So the accessory can be
 * configured on an appliance that cannot do it, and when that turns out to be
 * the case it says so once and reports No Response from then on. Silently
 * accepting presses that do nothing would be worse.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.RecirculationAccessory = void 0;
const settings_1 = require("../settings");
const utils_1 = require("../utils");
const base_accessory_1 = require("./base-accessory");
/** Hot water recirculation, as a HomeKit switch. */
class RecirculationAccessory extends base_accessory_1.BaseAccessory {
    service;
    /** Undefined until the first frame says whether a pump is fitted. */
    isEquipped;
    hasWarnedNotEquipped = false;
    /** A press the appliance has not confirmed yet. See the file header. */
    pending;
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
        return this.pending?.on ?? observation.recirculationOn;
    }
    async writeOn(value) {
        const wantOn = value === true;
        const equipped = this.equippedState();
        if (equipped === undefined) {
            this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: recirculation unknown`);
            throw this.communicationFailure();
        }
        if (this.declineIfReadOnly()) {
            this.restore();
            return;
        }
        if (equipped === false) {
            this.host.log.info(`${(0, utils_1.forLog)(this.displayName)}: no recirculation pump`);
            this.service.updateCharacteristic(this.host.hap.Characteristic.On, false);
            return;
        }
        // Held from before the command leaves, because the stale frame can
        // arrive while the send is still in flight.
        this.holdUntilConfirmed(wantOn);
        await this.completeWithinBudget('recirculation', async () => {
            try {
                await this.host.control(this.deviceId).setRecirculation(wantOn);
                this.host.noteOptimisticWrite(this.deviceId, { recirculationOn: wantOn });
                this.logAction(wantOn ? 'RECIRCULATE' : 'RECIRCULATE OFF');
            }
            catch (error) {
                this.endHold();
                this.warnWriteFailure(`recirculation failed: ${(0, utils_1.describeError)(error)}`);
                this.restore();
            }
        });
    }
    updateFromObservation(observation, reason) {
        this.isEquipped = observation.recirculationEquipped;
        if (!observation.recirculationEquipped) {
            // `readOn` refuses while no pump is fitted, so the tile is No Response.
            this.endHold();
            this.warnNotEquipped();
            return;
        }
        const held = this.pending;
        if (held !== undefined) {
            // Our own optimistic frame says what we asked for, so it confirms
            // nothing. Only the appliance can end the hold.
            if (reason === 'post-set' || observation.recirculationOn !== held.on) {
                return;
            }
            this.endHold();
        }
        this.publish(this.service, this.host.hap.Characteristic.On, observation.recirculationOn);
    }
    stop() {
        this.endHold();
        super.stop();
    }
    /** Hold the tile at a press until the appliance agrees or the window ends. */
    holdUntilConfirmed(on) {
        this.endHold();
        const timer = setTimeout(() => {
            this.pending = undefined;
            // Nothing agreed in time: show what the appliance last said.
            this.restore();
        }, settings_1.RECIRCULATION_SETTLE_MS);
        timer.unref?.();
        this.pending = { on, timer };
    }
    endHold() {
        if (this.pending !== undefined) {
            clearTimeout(this.pending.timer);
            this.pending = undefined;
        }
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
        this.host.log.warn(`${(0, utils_1.forLog)(this.displayName)}: no recirculation pump`);
    }
}
exports.RecirculationAccessory = RecirculationAccessory;
