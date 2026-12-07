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

import { ControlRejectedError } from './utils/errors'
import { interruptibleSleep, type InterruptibleSleep } from './utils/timing'

/** Collaborators, injectable so tests need no real clock. */
export interface ControlGateOptions {
  now: () => number
  /** Minimum gap between two commands to one gateway. */
  spacingMs: number
  /** How long to stop sending after the cloud reports a lockout. */
  lockoutMs: number
  /** A cancellable wait. Defaults to a real timer. */
  sleep?: (ms: number) => InterruptibleSleep
}

interface GatewaySlot {
  /** Earliest time the next command may leave. Epoch milliseconds. */
  nextAt: number
  /** End of a cloud-reported lockout. Epoch milliseconds. */
  lockedUntil: number
}

/** Queues control commands per gateway and honours the cloud's lockout. */
export class ControlGate {
  private readonly options: ControlGateOptions

  private readonly sleep: (ms: number) => InterruptibleSleep

  private readonly slots = new Map<string, GatewaySlot>()

  /** Waits in progress, so {@link close} can end them. */
  private readonly waiting = new Set<InterruptibleSleep>()

  /** The clock at the last reading, to notice it stepping backwards. */
  private lastNow: number | undefined

  private closed = false

  constructor(options: ControlGateOptions) {
    this.options = options
    this.sleep = options.sleep ?? interruptibleSleep
  }

  /**
   * Wait for this gateway's next send slot.
   *
   * Rejects with {@link ControlRejectedError} when the gateway is locked out,
   * both before waiting and after, because the refusal that starts a lockout
   * can arrive while a command is queued. Also rejects once {@link close} has
   * been called, including for a command that was already waiting.
   */
  async acquire(mac: string): Promise<void> {
    this.assertOpen()
    const slot = this.slotFor(mac)
    this.assertUnlocked(slot)
    const now = this.now()
    const sendAt = Math.max(now, slot.nextAt)
    slot.nextAt = sendAt + this.options.spacingMs
    if (sendAt > now) {
      const wait = this.sleep(sendAt - now)
      this.waiting.add(wait)
      try {
        await wait.promise
      } finally {
        this.waiting.delete(wait)
      }
    }
    this.assertOpen()
    this.assertUnlocked(slot)
  }

  /**
   * Throw if a command to this gateway would be refused now, without taking
   * a slot.
   *
   * For a command that reads before it writes: it is refused up front during
   * a lockout, before it reads anything, and takes its slot with
   * {@link acquire} only when the write is ready to go.
   */
  check(mac: string): void {
    this.assertOpen()
    this.assertUnlocked(this.slotFor(mac))
  }

  /** Record a lockout the cloud reported for this gateway. */
  lock(mac: string): void {
    this.slotFor(mac).lockedUntil = this.now() + this.options.lockoutMs
  }

  /**
   * Stop admitting commands and end every wait.
   *
   * Called when the session stops. A queued command would otherwise sleep on
   * a referenced timer after shutdown began, wake to find no connection, and
   * fail then rather than now.
   */
  close(): void {
    this.closed = true
    for (const wait of this.waiting) {
      wait.interrupt()
    }
    this.waiting.clear()
  }

  /**
   * The clock, with every slot moved back when the clock itself moved back.
   *
   * Slots are wall-clock times. If the system clock is stepped backwards (an
   * NTP correction, a container resumed from a snapshot), a slot taken just
   * before would sit an hour in the future and the next command would wait
   * an hour. A step forward needs nothing: slots in the past do not wait.
   */
  private now(): number {
    const now = this.options.now()
    if (this.lastNow !== undefined && now < this.lastNow) {
      const step = now - this.lastNow
      for (const slot of this.slots.values()) {
        slot.nextAt += step
        slot.lockedUntil += step
      }
    }
    this.lastNow = now
    return now
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ControlRejectedError('session stopped')
    }
  }

  private assertUnlocked(slot: GatewaySlot): void {
    // The clock first: reading it is what moves the slot when it stepped back.
    const now = this.now()
    const remaining = slot.lockedUntil - now
    if (remaining > 0) {
      throw new ControlRejectedError(`rate limited; retry in ${Math.ceil(remaining / 1_000)}s`)
    }
  }

  private slotFor(mac: string): GatewaySlot {
    const existing = this.slots.get(mac)
    if (existing !== undefined) {
      return existing
    }
    const created: GatewaySlot = { nextAt: 0, lockedUntil: 0 }
    this.slots.set(mac, created)
    return created
  }
}
