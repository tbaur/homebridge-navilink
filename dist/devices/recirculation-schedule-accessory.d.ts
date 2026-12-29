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
 * the schedule cannot be read exactly, nothing is sent, HomeKit is told the
 * press failed, and the tile keeps its state. The log says why.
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
import type { ChannelObservation } from '../types';
import { BaseAccessory } from './base-accessory';
import type { AccessoryInit } from './host';
/** Scheduled recirculation on or off, as a HomeKit switch. */
export declare class RecirculationScheduleAccessory extends BaseAccessory {
    private readonly service;
    /** The last reason already logged for being unusable, so each is said once. */
    private warnedReason;
    /** Presses made so far; the newest is the only one that settles the tile. */
    private presses;
    /** The newest press's state while it is still queued or being written. */
    private writing;
    /** A press the appliance has not confirmed yet. */
    private readonly hold;
    constructor(init: AccessoryInit);
    private readOn;
    private writeOn;
    protected updateFromObservation(observation: ChannelObservation): void;
    stop(): void;
    /** The hold ran out: keep holding while the press is still waiting to be written. */
    private holdExpired;
    private restore;
    private warnUnusable;
}
