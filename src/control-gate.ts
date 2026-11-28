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
import { sleep as defaultSleep } from './utils/timing'

/** Collaborators, injectable so tests need no real clock. */
export interface ControlGateOptions {
  now: () => number
  /** Minimum gap between two commands to one gateway. */
  spacingMs: number
  /** How long to stop sending after the cloud reports a lockout. */
  lockoutMs: number
  sleep?: (ms: number) => Promise<void>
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

  private readonly sleep: (ms: number) => Promise<void>

  private readonly slots = new Map<string, GatewaySlot>()

  constructor(options: ControlGateOptions) {
    this.options = options
    this.sleep = options.sleep ?? defaultSleep
  }

  /**
   * Wait for this gateway's next send slot.
   *
   * Rejects with {@link ControlRejectedError} when the gateway is locked out,
   * both before waiting and after, because the refusal that starts a lockout
   * can arrive while a command is queued.
   */
  async acquire(mac: string): Promise<void> {
    const slot = this.slotFor(mac)
    this.assertUnlocked(slot)
    const now = this.options.now()
    const sendAt = Math.max(now, slot.nextAt)
    slot.nextAt = sendAt + this.options.spacingMs
    if (sendAt > now) {
      await this.sleep(sendAt - now)
    }
    this.assertUnlocked(slot)
  }

  /** Record a lockout the cloud reported for this gateway. */
  lock(mac: string): void {
    this.slotFor(mac).lockedUntil = this.options.now() + this.options.lockoutMs
  }

  private assertUnlocked(slot: GatewaySlot): void {
    const remaining = slot.lockedUntil - this.options.now()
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
