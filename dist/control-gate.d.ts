/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Spacing and lockout for control commands, per gateway.
 *
 * The cloud refuses a control command that arrives too soon after the last
 * one, and then locks the gateway's control channel for a while. A HomeKit
 * scene touches several tiles at once, so the plugin has to space its own
 * commands out, and stop sending while a lockout it was told about lasts.
 *
 * Two things here are easy to get wrong.
 *
 * **The slot is reserved before waiting.** Reading "when was the last send"
 * and writing it only after the wait lets two callers that arrive together
 * both wait the same time and both send at once, which is exactly the burst
 * the spacing exists to prevent. Reserving first queues them.
 *
 * **State outlives the connection.** It is keyed by gateway MAC and owned by
 * the session, not by the per-connection gateway record, so a credential
 * refresh in the middle of a lockout does not forget the lockout.
 */
/** Collaborators, injectable so tests need no real clock. */
export interface ControlGateOptions {
    now: () => number;
    /** Minimum gap between two commands to one gateway. */
    spacingMs: number;
    /** How long to stop sending after the cloud reports a lockout. */
    lockoutMs: number;
    sleep?: (ms: number) => Promise<void>;
}
/** Queues control commands per gateway and honours the cloud's lockout. */
export declare class ControlGate {
    private readonly options;
    private readonly sleep;
    private readonly slots;
    constructor(options: ControlGateOptions);
    /**
     * Wait for this gateway's next send slot.
     *
     * Rejects with {@link ControlRejectedError} when the gateway is locked out,
     * both before waiting and after, because the refusal that starts a lockout
     * can arrive while a command is queued.
     */
    acquire(mac: string): Promise<void>;
    /** Record a lockout the cloud reported for this gateway. */
    lock(mac: string): void;
    private assertUnlocked;
    private slotFor;
}
