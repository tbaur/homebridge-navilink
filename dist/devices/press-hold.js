"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Holding a tile at a press until the appliance agrees.
 *
 * The appliance's first status frame after a command has been seen still
 * carrying the state from before it. A switch that shows every frame as it
 * arrives flicks back for a second or two, then forward again when the next
 * frame lands, which reads as a press that failed and then changed its mind.
 *
 * So for {@link SWITCH_SETTLE_MS} after a press, a frame that disagrees with
 * it is not shown. The first frame that agrees ends the hold. If nothing agrees
 * in time, the owner is told to show what the appliance last said, so a press
 * that did nothing still shows as nothing.
 *
 * The pressed state lives here and nowhere else. It is never written into the
 * appliance's observation, which would leave nothing true to go back to.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PressHold = void 0;
const settings_1 = require("../settings");
/** One tile's unconfirmed press, if it has one. A number for a setpoint. */
class PressHold {
    onExpire;
    pending;
    /** Presses so far, so an older one can tell that it was replaced. */
    presses = 0;
    /**
     * @param onExpire Called when the window passes with no frame agreeing, so
     * the owner can show what the appliance last reported.
     */
    constructor(onExpire) {
        this.onExpire = onExpire;
    }
    /** The pressed state while the hold lasts, otherwise undefined. */
    get value() {
        return this.pending?.value;
    }
    /**
     * Hold at `value` from now, replacing any earlier hold.
     *
     * @returns this press, for {@link isLatest}.
     */
    start(value) {
        this.end();
        this.presses += 1;
        const timer = setTimeout(() => {
            this.pending = undefined;
            this.onExpire();
        }, settings_1.SWITCH_SETTLE_MS);
        timer.unref?.();
        this.pending = { value, timer };
        return this.presses;
    }
    /**
     * True while no later press has been made.
     *
     * Two commands can be in flight at once. The older one failing must not end
     * the newer one's hold, or put the tile back over it.
     */
    isLatest(press) {
        return press === this.presses;
    }
    /** Drop the hold, as after a failed press or when the accessory stops. */
    end() {
        if (this.pending !== undefined) {
            clearTimeout(this.pending.timer);
            this.pending = undefined;
        }
    }
    /**
     * True when a frame's value may be shown.
     *
     * False while a hold disagrees with the frame. A frame that agrees ends the
     * hold and may be shown.
     */
    accepts(value) {
        const held = this.pending;
        if (held === undefined) {
            return true;
        }
        if (value !== held.value) {
            return false;
        }
        this.end();
        return true;
    }
}
exports.PressHold = PressHold;
