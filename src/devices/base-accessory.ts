/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview What every accessory in this plugin has in common.
 *
 * Four rules are enforced here rather than trusted to each subclass, because
 * each of them is the kind of thing that is obvious in review and forgotten in
 * code.
 *
 * **Never invent a reading.** If the appliance has not been heard from, a read
 * throws `SERVICE_COMMUNICATION_FAILURE` and the tile shows No Response. HAP
 * sends no event for an error, so a controller learns this on its next read;
 * the read handlers are the whole mechanism, and there is nothing to push. It is
 * tempting to return the last value, or a plausible default, so the Home app
 * looks tidy. Both are worse than a grey tile: an automation cannot tell a
 * remembered 49 °C from a current one, and this plugin drives a gas appliance.
 * {@link requireObservedState} is the only way a subclass gets state for a
 * read, and it is the only place that decision is made.
 *
 * One reading crosses a restart. HAP-NodeJS does not report No Response for a
 * read that throws while the Home app loads its accessory list: it sends 0 °C
 * for every temperature instead, so a refusal shows as a hard freeze. Reads
 * therefore accept the observation saved before Homebridge stopped, until the
 * first live frame, and only while it is younger than the same staleness
 * window a live observation gets. By the plugin's own rule that observation
 * is still current. Writes never use it.
 *
 * **Never report a write that did not happen.** HAP stores the value it asked
 * for as soon as a write handler returns, and sends it to every other
 * controller, over anything the handler pushed meanwhile. Putting the old value
 * back and returning therefore shows the new one. The only way to say no is to
 * throw, so every write goes through {@link settle}, which puts the tile back
 * and then throws. A write is also refused until the appliance has been heard
 * from ({@link requireLiveState}), because the broker accepts a command for a
 * gateway that is not there.
 *
 * **Answer HomeKit inside its budget.** HAP abandons a write after nine
 * seconds and warns at three. A cloud round trip can legitimately take longer
 * than either, so {@link answerWithinBudget} answers on time and lets the
 * work finish behind it. Without that, a slow cloud turns every setpoint
 * change into an error in the Home app even when it worked.
 *
 * **Keep identity stable.** Accessory information is written once here, from
 * values the platform resolved, so no subclass can key an accessory on
 * something that changes and silently take a user's rooms and automations with
 * it.
 */

import type {
  Characteristic,
  CharacteristicValue,
  PlatformAccessory,
  Service,
  WithUUID,
} from 'homebridge'

import {
  HOMEKIT_WRITE_BUDGET_MS,
  MANUFACTURER,
} from '../settings'
import type { ChannelObservation } from '../types'
import {
  ControlDeclinedError,
  describeError,
  forLog,
  raceTimeout,
  readContextScale,
  TIMED_OUT,
  updateAccessoryContext,
} from '../utils'
import type { AccessoryHost, AccessoryInit } from './host'

/** A concrete HAP service class, such as `Service.Thermostat`. */
export type ServiceConstructor = {
  UUID: string
  new (displayName?: string, subtype?: string): Service
}

/** A concrete HAP characteristic class, such as `Characteristic.On`. */
export type CharacteristicConstructor = WithUUID<new () => Characteristic>

/** One HomeKit write, and what to do when it does not happen. */
export interface AccessoryWrite {
  /** Names the write in the log, as in `power failed: ...`. */
  label: string
  /** Send the command. Rejects when it was not sent or not accepted. */
  send: () => Promise<void>
  /** Put the tile back to what the appliance last said. */
  undo: () => void
  /**
   * True when the appliance is already as asked. A setting that forbids the
   * command then changes nothing, so HomeKit is not given an error for it.
   */
  isAlready: boolean
}

/** Shared behaviour for every accessory this plugin exposes. */
export abstract class BaseAccessory {
  protected readonly host: AccessoryHost

  protected readonly accessory: PlatformAccessory

  readonly deviceId: string

  readonly displayName: string

  /** True once the platform has torn this accessory down. */
  private stopped = false

  /** Said once rather than on every write, so a scene cannot flood the log. */
  private hasExplainedReadOnly = false

  /** The same, for a command that a setting forbids. */
  private hasExplainedDecline = false

  constructor(init: AccessoryInit) {
    this.host = init.host
    this.accessory = init.accessory
    this.deviceId = init.deviceId
    this.displayName = init.displayName
    this.configureAccessoryInformation(init)
  }

  /** Apply a fresh observation. Called by the platform, never by a subclass. */
  applyObservation(observation: ChannelObservation): void {
    if (this.stopped) {
      return
    }
    this.persistScale(observation.scale)
    try {
      this.updateFromObservation(observation)
    } catch (error) {
      // A subclass fault must not stop the other accessories being updated
      // from the same frame.
      this.host.log.debug(
        `${forLog(this.displayName)}: apply failed: ${describeError(error)}`,
      )
    }
  }

  /**
   * Seed what HAP answers from its cache with a reading saved before a restart.
   *
   * HAP-NodeJS calls the read handlers for only the first accessory-list
   * request in any five seconds, and answers the rest from each
   * characteristic's cached value, which starts at 0 °C. Values only: nothing
   * is logged and no other state changes, because this is not a frame.
   */
  primeFromCarriedOver(observation: ChannelObservation): void {
    if (this.stopped) {
      return
    }
    try {
      this.primeReadings(observation)
    } catch (error) {
      this.host.log.debug(
        `${forLog(this.displayName)}: prime failed: ${describeError(error)}`,
      )
    }
  }

  /** Publish the readings a cached answer must not get wrong. None by default. */
  protected primeReadings(_observation: ChannelObservation): void {
    // Only temperatures need this: their HAP default reads as a hard freeze.
  }

  /**
   * Report that the appliance can no longer be heard from.
   *
   * Nothing is pushed to HomeKit: HAP has no event for an error. The session
   * has already dropped the observation, so every read handler now refuses,
   * and that is what a controller sees on its next read. A subclass that
   * holds state of its own (an optimistic setpoint) clears it here.
   */
  noteUnreachable(error: unknown): void {
    if (this.stopped) {
      return
    }
    this.host.log.debug(`${forLog(this.displayName)}: unreachable: ${describeError(error)}`)
  }

  /** Release anything held. After this the accessory ignores every update. */
  stop(): void {
    this.stopped = true
  }

  /**
   * The observation to answer a read with, or a HAP communication failure.
   *
   * The single place a read handler is allowed to obtain state, so the
   * decision to report No Response rather than a remembered value is made
   * once. See the file header.
   */
  protected requireObservedState(): ChannelObservation {
    const observation = this.host.readableObservationFor(this.deviceId)
    if (observation === undefined) {
      throw this.communicationFailure()
    }
    return observation
  }

  /** The HAP error that makes a tile show No Response. */
  protected communicationFailure(): Error {
    return new this.host.api.hap.HapStatusError(
      this.host.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    )
  }

  /** The HAP error for a command that a setting forbids. */
  protected notAllowed(): Error {
    return new this.host.api.hap.HapStatusError(
      this.host.api.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
    )
  }

  /**
   * The live observation a write needs, or a HAP communication failure.
   *
   * Without one the appliance has not been heard from, and the tile reads No
   * Response. The broker would still accept a command, so sending it would
   * report success for something that nothing may have received.
   */
  protected requireLiveState(what: string): ChannelObservation {
    const observation = this.host.observationFor(this.deviceId)
    if (observation === undefined) {
      this.warnWriteFailure(`${what} not sent; no reading from the appliance yet`)
      throw this.communicationFailure()
    }
    return observation
  }

  /**
   * Run a write to its end, once, and say how it went.
   *
   * The returned promise rejects with the HAP error to answer HomeKit with. By
   * then the failure is in the log and the tile is back where it was, so the
   * caller has nothing left to do.
   */
  protected async settle(write: AccessoryWrite): Promise<void> {
    try {
      await write.send()
    } catch (error) {
      write.undo()
      if (!(error instanceof ControlDeclinedError)) {
        this.warnWriteFailure(`${write.label} failed: ${describeError(error)}`)
        throw this.communicationFailure()
      }
      this.explainDecline(error)
      if (!write.isAlready) {
        throw this.notAllowed()
      }
    }
  }

  /**
   * Answer HomeKit with a write's outcome, inside its budget.
   *
   * Over budget, HomeKit is told the write succeeded and the work carries on.
   * If it then fails, {@link settle} puts the tile back, and that sticks: HAP
   * stored the requested value when the handler returned, before the failure.
   * The alternative is not a truthful error but an `OPERATION_TIMED_OUT` for a
   * command that is still in flight and will probably land.
   */
  protected async answerWithinBudget(label: string, settled: Promise<void>): Promise<void> {
    // Attached before the race so a later rejection cannot become an unhandled
    // rejection once the race has moved on without it. `settle` has logged it.
    settled.catch(() => undefined)
    const outcome = await raceTimeout(settled, HOMEKIT_WRITE_BUDGET_MS)
    if (outcome === TIMED_OUT) {
      this.host.log.debug(
        `${forLog(this.displayName)}: ${label} still in flight after ${HOMEKIT_WRITE_BUDGET_MS}ms`,
      )
    }
  }

  /**
   * Fetch or create a service, so a restart reuses the cached one.
   *
   * Matched by UUID against the restored service list rather than through
   * `getService`, whose generic signature does not admit a concrete service
   * subclass without a cast. Reusing the restored service is what preserves
   * the user's room assignment, custom name and automations across a restart.
   */
  protected requireService(type: ServiceConstructor): Service {
    const existing = this.accessory.services.find((service) => service.UUID === type.UUID)
    return existing ?? this.accessory.addService(new type(this.displayName))
  }

  /** Remove a service this accessory no longer exposes. */
  protected dropService(type: ServiceConstructor): void {
    const stale = this.accessory.services.find((service) => service.UUID === type.UUID)
    if (stale !== undefined) {
      this.accessory.removeService(stale)
    }
  }

  /** Publish a characteristic only when the value has actually changed. */
  protected publish(
    service: Service,
    characteristic: CharacteristicConstructor,
    value: CharacteristicValue,
  ): void {
    const current = service.getCharacteristic(characteristic).value
    if (current === value) {
      return
    }
    service.updateCharacteristic(characteristic, value)
  }

  /**
   * Log a write that failed: at warn while running, at debug once stopped.
   *
   * A command queued when Homebridge begins to shut down fails because the
   * session has gone, which is not news. Without this, a scene in flight at a
   * restart writes a warning per tile on the way out.
   */
  protected warnWriteFailure(detail: string): void {
    const line = `${forLog(this.displayName)}: ${detail}`
    if (this.stopped) {
      this.host.log.debug(line)
      return
    }
    this.host.log.warn(line)
  }

  /** True once the platform has torn this accessory down. */
  protected get isStopped(): boolean {
    return this.stopped
  }

  /** One line per accepted command, at info level, with no secrets in it. */
  protected logAction(action: string, detail?: string): void {
    this.host.log.info(
      `${forLog(this.displayName)}: ${action}${detail === undefined ? '' : ` ${detail}`}`,
    )
  }

  /**
   * Refuse a write when `options.readOnly` is on, saying so at most once.
   *
   * A write for the state the appliance is already in is let through with
   * nothing sent, so a scene that includes this tile does not report an error
   * for a tile it did not need to change.
   *
   * @returns true when nothing is to be sent and HomeKit can be told yes.
   */
  protected isSettledByReadOnly(isAlready: boolean): boolean {
    if (!this.host.isReadOnly) {
      return false
    }
    if (!this.hasExplainedReadOnly) {
      this.hasExplainedReadOnly = true
      this.host.log.info(`${forLog(this.displayName)}: readOnly; write ignored`)
    }
    if (!isAlready) {
      throw this.notAllowed()
    }
    return true
  }

  /** Say why a setting stopped a command: at info once, at debug after that. */
  private explainDecline(error: ControlDeclinedError): void {
    const line = `${forLog(this.displayName)}: ${error.message}`
    if (this.hasExplainedDecline || this.stopped) {
      this.host.log.debug(line)
      return
    }
    this.hasExplainedDecline = true
    this.host.log.info(line)
  }

  /** Update Accessory Information once the appliance has named itself. */
  updateIdentity(input: { model: string; firmware?: string }): void {
    const { Characteristic, Service: HapService } = this.host.hap
    const service = this.accessory.getService(HapService.AccessoryInformation)
    if (service === undefined) {
      return
    }
    this.publish(service, Characteristic.Model, input.model)
    if (input.firmware !== undefined && Characteristic.HardwareRevision !== undefined) {
      this.publish(service, Characteristic.HardwareRevision, input.firmware)
    }
    updateAccessoryContext(this.accessory, { model: input.model })
  }

  /**
   * Write the Accessory Information service.
   *
   * SerialNumber is the opaque generated value, never the gateway MAC: the
   * Home app shows it, so it ends up in screenshots and bug reports, and the
   * MAC is the appliance's address in every MQTT topic.
   */
  private configureAccessoryInformation(init: AccessoryInit): void {
    const { Characteristic, Service: HapService } = this.host.hap
    const service = this.accessory.getService(HapService.AccessoryInformation)
      ?? this.accessory.addService(HapService.AccessoryInformation)
    service
      .setCharacteristic(Characteristic.Manufacturer, MANUFACTURER)
      .setCharacteristic(Characteristic.Model, init.model)
      .setCharacteristic(Characteristic.SerialNumber, init.serialNumber)
      .setCharacteristic(Characteristic.FirmwareRevision, this.host.pluginVersion)
      .setCharacteristic(Characteristic.Name, this.displayName)
  }

  /** Apply an observation to this accessory's characteristics. */
  protected abstract updateFromObservation(observation: ChannelObservation): void

  /** Keep the last observed scale so a restart can honour display units. */
  private persistScale(scale: ChannelObservation['scale']): void {
    if (readContextScale(this.accessory.context) === scale) {
      return
    }
    updateAccessoryContext(this.accessory, { scale })
  }
}
