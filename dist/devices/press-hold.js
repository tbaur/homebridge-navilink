"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Holding a switch at a press until the appliance agrees.
 *
 * The appliance's first status frame after a command has been seen still
 * carrying the state from before it. A switch that shows every frame as it
 * arrives flicks back for a second or two, then forward again when the next
 * frame lands, which reads as a press that failed and then changed its mind.
 *
 * So for {@link SWITCH_SETTLE_MS} after a press, a frame that disagrees with
 * it is not shown. The first frame from the appliance that agrees ends the
 * hold. The plugin's own optimistic `post-set` frame says what was asked for,
 * so it confirms nothing. If nothing agrees in time, the owner is told to show
 * what the appliance last said, so a press that did nothing still shows as
 * nothing.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PressHold = void 0;
const settings_1 = require("../settings");
/** One switch's unconfirmed press, if it has one. */
class PressHold {
    onExpire;
    pending;
    /**
     * @param onExpire Called when the window passes with no frame agreeing, so
     * the owner can show what the appliance last reported.
     */
    constructor(onExpire) {
        this.onExpire = onExpire;
    }
    /** The pressed state while the hold lasts, otherwise undefined. */
    get value() {
        return this.pending?.on;
    }
    /** Hold at `on` from now, replacing any earlier hold. */
    start(on) {
        this.end();
        const timer = setTimeout(() => {
            this.pending = undefined;
            this.onExpire();
        }, settings_1.SWITCH_SETTLE_MS);
        timer.unref?.();
        this.pending = { on, timer };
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
     * False while a hold disagrees with the frame, or while the frame is the
     * plugin's own optimistic one. A frame from the appliance that agrees ends
     * the hold and may be shown.
     */
    accepts(value, reason) {
        const held = this.pending;
        if (held === undefined) {
            return true;
        }
        if (reason === 'post-set' || value !== held.on) {
            return false;
        }
        this.end();
        return true;
    }
}
exports.PressHold = PressHold;
