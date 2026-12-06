/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Reading and writing accessory context.
 *
 * Homebridge persists `PlatformAccessory.context` to disk and hands it back as
 * `any` on the next start. Everything in it is therefore untrusted input: it
 * may have been written by an older version of this plugin, hand-edited, or
 * restored from a backup taken before a field existed.
 *
 * Parsing it in one place means the rest of the plugin can hold a typed value,
 * and means there is a single answer to "what happens when the cache is from
 * two versions ago".
 */

import type { PlatformAccessory } from 'homebridge'

import { OPTIONAL_READINGS } from '../api/channel'
import { DEFAULT_MODEL } from '../settings'
import type {
  AccessoryContext,
  ApplianceFamily,
  ChannelObservation,
  ResolvedAccessory,
  UnitReadings,
} from '../types'
import { APPLIANCE_FAMILIES, isAccessoryKind } from '../types'
import { asRecord } from './records'
import { newAccessorySerialNumber } from './serial'
import type { TemperatureScale } from './temperature'

/**
 * The scale a cached context last recorded, if it recorded a valid one.
 *
 * Read on every status frame and on display-unit reads, so it narrows the one
 * field rather than parsing (and minting a serial number for) the whole
 * context.
 */
export function readContextScale(value: unknown): TemperatureScale | undefined {
  const scale = asRecord(value)?.scale
  return scale === 'celsius' || scale === 'fahrenheit' ? scale : undefined
}

/**
 * The observation a cached context saved, if every field in it is usable.
 *
 * All or nothing. A partial observation would answer some reads and not
 * others, from one frame, and a field of the wrong type would reach HomeKit
 * as a reading. Anything this version did not write is rejected rather than
 * repaired.
 */
export function readContextObservation(value: unknown): ChannelObservation | undefined {
  const saved = asRecord(asRecord(value)?.lastObservation)
  if (saved === undefined) {
    return undefined
  }
  const { channelNumber, unitCount, observedAt } = saved
  const scale = readContextScale(saved)
  const family = readFamily(saved.family)
  const readings = readUnitReadings(saved.readings)
  const flags = readFlags(saved)
  if (
    !isPositiveInteger(channelNumber)
    || !isPositiveInteger(unitCount)
    || typeof observedAt !== 'number'
    || !Number.isFinite(observedAt)
    || scale === undefined
    || family === undefined
    || readings === undefined
    || flags === undefined
  ) {
    return undefined
  }
  const observation: ChannelObservation = {
    channelNumber,
    family,
    scale,
    unitCount,
    ...flags,
    readings,
    observedAt,
  }
  for (const key of OPTIONAL_READINGS) {
    const reading = saved[key]
    if (reading === undefined) {
      continue
    }
    if (typeof reading !== 'number' || !Number.isFinite(reading)) {
      return undefined
    }
    observation[key] = reading
  }
  return observation
}

/** The boolean fields of a saved observation, or undefined if any is missing. */
function readFlags(saved: Readonly<Record<string, unknown>>): Pick<
  ChannelObservation,
  | 'power'
  | 'heating'
  | 'heatingActive'
  | 'heatingSupported'
  | 'recirculationEquipped'
  | 'recirculationOn'
> | undefined {
  const {
    power,
    heating,
    heatingActive,
    heatingSupported,
    recirculationEquipped,
    recirculationOn,
  } = saved
  if (
    typeof power !== 'boolean'
    || typeof heating !== 'boolean'
    || typeof heatingActive !== 'boolean'
    || typeof heatingSupported !== 'boolean'
    || typeof recirculationEquipped !== 'boolean'
    || typeof recirculationOn !== 'boolean'
  ) {
    return undefined
  }
  return { power, heating, heatingActive, heatingSupported, recirculationEquipped, recirculationOn }
}

function readFamily(value: unknown): ApplianceFamily | undefined {
  return APPLIANCE_FAMILIES.find((family) => family === value)
}

function readUnitReadings(value: unknown): UnitReadings | undefined {
  const saved = asRecord(value)
  const errorCode = saved?.errorCode
  const subErrorCode = saved?.subErrorCode
  if (!isInteger(errorCode) || !isInteger(subErrorCode)) {
    return undefined
  }
  const readings: UnitReadings = { errorCode, subErrorCode }
  const controllerVersion = saved?.controllerVersion
  if (controllerVersion !== undefined) {
    if (!isInteger(controllerVersion)) {
      return undefined
    }
    readings.controllerVersion = controllerVersion
  }
  return readings
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
}

function isPositiveInteger(value: unknown): value is number {
  return isInteger(value) && value >= 1
}

/**
 * Write fields into an accessory's persisted context.
 *
 * The one place a typed patch meets Homebridge's untyped context object, so
 * no caller needs a cast to write it.
 */
export function updateAccessoryContext(
  accessory: PlatformAccessory,
  patch: Partial<AccessoryContext>,
): void {
  Object.assign(accessory.context, patch)
}

/** A cached context, or undefined when it is unusable. */
export function parseAccessoryContext(value: unknown): AccessoryContext | undefined {
  const context = asRecord(value)
  if (context === undefined || !isAccessoryKind(context.kind) || typeof context.deviceId !== 'string') {
    return undefined
  }
  const parsed: AccessoryContext = {
    kind: context.kind,
    deviceId: context.deviceId,
    model: typeof context.model === 'string' && context.model.length > 0
      ? context.model
      : DEFAULT_MODEL,
    // Regenerated rather than rejected. A cache written before serial numbers
    // were persisted is still a valid accessory, and discarding it would cost
    // the user the room and automations attached to it.
    serialNumber: typeof context.serialNumber === 'string' && context.serialNumber.length > 0
      ? context.serialNumber
      : newAccessorySerialNumber(),
    adoptedLegacyUuid: context.adoptedLegacyUuid === true,
  }
  const scale = readContextScale(context)
  if (scale !== undefined) {
    parsed.scale = scale
  }
  return parsed
}

/**
 * Write a resolved accessory's identity into its context.
 *
 * Returns the context it wrote, so a caller can use the same object it just
 * persisted rather than reading it back and re-parsing.
 */
export function bindAccessoryContext(input: {
  accessory: PlatformAccessory
  resolved: ResolvedAccessory
  model: string
}): AccessoryContext {
  const { accessory, resolved, model } = input
  const existing = parseAccessoryContext(accessory.context)
  const context: AccessoryContext = {
    kind: resolved.kind,
    deviceId: resolved.deviceId,
    model,
    serialNumber: existing?.serialNumber ?? newAccessorySerialNumber(),
    adoptedLegacyUuid: existing?.adoptedLegacyUuid ?? false,
  }
  if (existing?.scale !== undefined) {
    context.scale = existing.scale
  }
  updateAccessoryContext(accessory, context)
  return context
}
