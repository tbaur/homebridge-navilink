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
import type { ChannelObservation, RefreshReason } from '../types';
import { BaseAccessory } from './base-accessory';
import type { AccessoryInit } from './host';
/** Appliance power, as a HomeKit switch. */
export declare class PowerAccessory extends BaseAccessory {
    private readonly service;
    private hasExplainedGuard;
    /** A press the appliance has not confirmed yet. */
    private readonly hold;
    constructor(init: AccessoryInit);
    private readOn;
    private writeOn;
    protected updateFromObservation(observation: ChannelObservation, reason: RefreshReason): void;
    stop(): void;
    private restore;
    private explainGuard;
}
