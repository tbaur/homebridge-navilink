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
import { type InterruptibleSleep } from './utils/timing';
/** Collaborators, injectable so tests need no real clock. */
export interface ControlGateOptions {
    now: () => number;
    /** Minimum gap between two commands to one gateway. */
    spacingMs: number;
    /** How long to stop sending after the cloud reports a lockout. */
    lockoutMs: number;
    /** A cancellable wait. Defaults to a real timer. */
    sleep?: (ms: number) => InterruptibleSleep;
}
/** Queues control commands per gateway and honours the cloud's lockout. */
export declare class ControlGate {
    private readonly options;
    private readonly sleep;
    private readonly slots;
    /** Waits in progress, so {@link close} can end them. */
    private readonly waiting;
    /** The clock at the last reading, to notice it stepping backwards. */
    private lastNow;
    private closed;
    constructor(options: ControlGateOptions);
    /**
     * Wait for this gateway's next send slot.
     *
     * Rejects with {@link ControlRejectedError} when the gateway is locked out,
     * both before waiting and after, because the refusal that starts a lockout
     * can arrive while a command is queued. Also rejects once {@link close} has
     * been called, including for a command that was already waiting.
     */
    acquire(mac: string): Promise<void>;
    /**
     * Throw if a command to this gateway would be refused now, without taking
     * a slot.
     *
     * For a command that reads before it writes: it is refused up front during
     * a lockout, before it reads anything, and takes its slot with
     * {@link acquire} only when the write is ready to go.
     */
    check(mac: string): void;
    /** Record a lockout the cloud reported for this gateway. */
    lock(mac: string): void;
    /**
     * Stop admitting commands and end every wait.
     *
     * Called when the session stops. A queued command would otherwise sleep on
     * a referenced timer after shutdown began, wake to find no connection, and
     * fail then rather than now.
     */
    close(): void;
    /**
     * The clock, with every slot moved back when the clock itself moved back.
     *
     * Slots are wall-clock times. If the system clock is stepped backwards (an
     * NTP correction, a container resumed from a snapshot), a slot taken just
     * before would sit an hour in the future and the next command would wait
     * an hour. A step forward needs nothing: slots in the past do not wait.
     */
    private now;
    private assertOpen;
    private assertUnlocked;
    private slotFor;
}
