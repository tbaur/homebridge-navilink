"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The recirculation schedule switch.
 *
 * Mirrors the NaviLink app's scheduled-recirculation toggle, with the same
 * sense. **On**: the pump follows the weekly schedule set in the app. **Off**:
 * it recirculates all the time. The schedule itself is never edited here. A
 * HomeKit user who wants "always hot" overnight, or for guests, flips one
 * tile instead of opening the app.
 *
 * ## Only on a heater whose recirculation can follow a schedule
 *
 * `weeklyControl` is reported in every recirculation setting, including None
 * and HotButton, so it cannot decide this on its own. `onDemandUse: 3` means
 * the heater runs a recirculation pump itself, which is the only
 * setting with a schedule to follow; see `ON_DEMAND_USE_PUMP` in
 * `api/channel.ts`. Anywhere else the switch says so once, reads as No
 * Response, and a press sends nothing.
 *
 * The heater's Always, Intelligent and Weekly settings look identical in
 * every frame the cloud sends, and the NaviLink app shows its toggle in all
 * three, so this cannot tell them apart. The toggle is confirmed to work in
 * Weekly. In Always and Intelligent the write has been tried too: accepted,
 * with the heater's setting and the week left as they were. Intelligent
 * repeats a week it learned, so the toggle presumably means the same there;
 * in Always it should make no difference to the pump.
 *
 * ## A press is a read and a write
 *
 * The protocol cannot set the flag alone, so the session reads the schedule
 * and sends it back unchanged with the new flag (see `api/schedule.ts`). If
 * the schedule cannot be read exactly, nothing is sent and the tile springs
 * back. The log says why.
 *
 * ## A press holds the tile until the appliance agrees
 *
 * As with the other switches: the appliance's first status frame after a
 * command has been seen still carrying the state from before it. See
 * `press-hold.ts`. Unlike theirs, this command can wait: behind an earlier
 * press, then for a description and a read. So the hold does not run out
 * while the press is still waiting, and starts again when its write goes out:
 * the stale frame comes after the write, not after the tap.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.RecirculationScheduleAccessory = void 0;
const utils_1 = require("../utils");
const base_accessory_1 = require("./base-accessory");
const press_hold_1 = require("./press-hold");
/** Scheduled recirculation on or off, as a HomeKit switch. */
class RecirculationScheduleAccessory extends base_accessory_1.BaseAccessory {
    service;
    /** The last reason already logged for being unusable, so each is said once. */
    warnedReason;
    /** Presses made so far; the newest is the only one that settles the tile. */
    presses = 0;
    /** The newest press's state while it is still queued or being written. */
    writing;
    /** A press the appliance has not confirmed yet. */
    hold = new press_hold_1.PressHold(() => this.holdExpired());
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
        if (unusableReason(observation) !== undefined) {
            // No schedule to follow, or no flag reported: there is no honest value,
            // and No Response is the answer that prompts someone to look.
            throw this.communicationFailure();
        }
        return this.hold.value ?? observation.recirculationScheduleOn;
    }
    async writeOn(value) {
        const wantOn = value === true;
        // A write needs a live reading, not one carried over a restart.
        const observation = this.host.observationFor(this.deviceId);
        if (observation === undefined) {
            this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: schedule state unknown`);
            throw this.communicationFailure();
        }
        if (this.declineIfReadOnly()) {
            this.restore();
            return;
        }
        const reason = unusableReason(observation);
        if (reason !== undefined) {
            this.warnUnusable(reason);
            throw this.communicationFailure();
        }
        if ((this.hold.value ?? observation.recirculationScheduleOn) === wantOn) {
            // Not just tidiness: every press rewrites the whole week, so a press
            // that changes nothing is a write worth not making.
            this.host.log.debug(`${(0, utils_1.forLog)(this.displayName)}: already ${wantOn ? 'on schedule' : 'always on'}; nothing sent`);
            return;
        }
        // Held from before the command leaves, because the stale frame can
        // arrive while the read and the write are still in flight.
        this.hold.start(wantOn);
        // Presses queue in the session and the last one wins. Only the newest
        // press may settle the tile: an earlier one finishing, or failing, while
        // a later one waits must not end the later one's hold or restore over it.
        this.presses += 1;
        const press = this.presses;
        const isLatest = () => press === this.presses;
        this.writing = wantOn;
        await this.completeWithinBudget('recirculation schedule', async () => {
            try {
                await this.host.control(this.deviceId).setRecirculationSchedule(wantOn);
                if (isLatest()) {
                    // Written just now, perhaps well after the tap: the window for a
                    // stale frame runs from here.
                    this.writing = undefined;
                    this.hold.start(wantOn);
                    this.host.noteOptimisticWrite(this.deviceId, { recirculationScheduleOn: wantOn });
                    this.logAction(wantOn ? 'RECIRCULATE ON SCHEDULE' : 'RECIRCULATE ALWAYS');
                }
            }
            catch (error) {
                // Sanitised like every other write failure: the reason can carry text
                // from a frame.
                this.warnWriteFailure(`schedule change failed: ${(0, utils_1.describeError)(error)}`);
                if (isLatest()) {
                    this.writing = undefined;
                    this.hold.end();
                    this.restore();
                }
            }
        });
    }
    updateFromObservation(observation, reason) {
        const unusable = unusableReason(observation);
        if (unusable !== undefined) {
            // `readOn` refuses while unusable, so the tile is No Response.
            this.hold.end();
            this.warnUnusable(unusable);
            return;
        }
        // Usable again (the heater's setting changed back): a later change away
        // deserves its own line.
        this.warnedReason = undefined;
        if (!this.hold.accepts(observation.recirculationScheduleOn, reason)) {
            return;
        }
        this.publish(this.service, this.host.hap.Characteristic.On, observation.recirculationScheduleOn);
    }
    stop() {
        this.writing = undefined;
        this.hold.end();
        super.stop();
    }
    /** The hold ran out: keep holding while the press is still waiting to be written. */
    holdExpired() {
        if (this.writing !== undefined) {
            this.hold.start(this.writing);
            return;
        }
        this.restore();
    }
    restore() {
        // Republishes what a read would answer and sends nothing.
        const observation = this.host.readableObservationFor(this.deviceId);
        if (observation === undefined || unusableReason(observation) !== undefined) {
            return;
        }
        this.service.updateCharacteristic(this.host.hap.Characteristic.On, observation.recirculationScheduleOn);
    }
    warnUnusable(reason) {
        if (this.warnedReason === reason) {
            return;
        }
        this.warnedReason = reason;
        this.host.log.warn(`${(0, utils_1.forLog)(this.displayName)}: ${reason}`);
    }
}
exports.RecirculationScheduleAccessory = RecirculationScheduleAccessory;
/** Why the switch cannot be used with this observation, or undefined if it can. */
function unusableReason(observation) {
    if (!observation.recirculationScheduleSupported) {
        return 'not available: needs an NPE2 heater with recirculation set to Always, Intelligent or Weekly';
    }
    if (!observation.recirculationScheduleKnown) {
        return 'no recirculation schedule reported';
    }
    return undefined;
}
