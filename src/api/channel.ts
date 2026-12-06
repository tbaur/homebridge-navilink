/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Turning NaviLink status frames into observations.
 *
 * Two frame types carry everything the plugin knows. `channelinfo` is the
 * appliance's description of itself: what family it is, which scale it
 * speaks, what the installer set the setpoint limits to, whether a
 * recirculation pump is fitted. It changes only at commissioning.
 * `channelstatus` is what it is doing now, and arrives continuously.
 *
 * They must be combined, not read separately: a setpoint from `channelstatus`
 * is meaningless without the `temperatureType` from `channelinfo`, because the
 * same integer is 47.5 °C on one appliance and 95 °F on another.
 *
 * Every field name here was read off a live NCB-240E. Where a field's meaning
 * is inferred rather than observed, it says so, and the plugin does not make a
 * decision on it. Where the appliance contradicts the obvious reading of a
 * field, the contradiction is recorded, not resolved. See
 * {@link hasDomesticHotWater} for `DHWUse`.
 */

import { MAX_UNITS } from '../settings'
import type { ApplianceFamily, ChannelObservation, UnitReadings } from '../types'
import { asRecord, readInteger } from '../utils/records'
import {
  decodeWireTemperature,
  scaleFromTemperatureType,
  type TemperatureScale,
} from '../utils/temperature'

/**
 * `unitType` to family.
 *
 * The same table the NaviLink app uses. `CAS_` is a
 * cascade: several appliances presented as one channel.
 */
const FAMILY_BY_UNIT_TYPE: Readonly<Record<number, ApplianceFamily>> = {
  1: 'NPE',
  2: 'NCB',
  3: 'NHB',
  4: 'CAS_NPE',
  5: 'CAS_NHB',
  6: 'NFB',
  7: 'CAS_NFB',
  8: 'NFC',
  9: 'NPN',
  10: 'CAS_NPN',
  11: 'NPE2',
  12: 'CAS_NPE2',
  13: 'NCB_H',
  14: 'NVW',
  15: 'CAS_NVW',
}

/** Families that heat domestic hot water. */
const DHW_FAMILIES: ReadonlySet<ApplianceFamily> = new Set<ApplianceFamily>([
  'NPE', 'NPN', 'NPE2', 'NCB', 'NFC', 'NCB_H', 'NFB', 'NVW',
  'CAS_NPE', 'CAS_NPN', 'CAS_NPE2', 'CAS_NFB', 'CAS_NVW',
])

/** Families that heat a space-heating loop. */
const SPACE_HEAT_FAMILIES: ReadonlySet<ApplianceFamily> = new Set<ApplianceFamily>([
  'NHB', 'CAS_NHB', 'NFB', 'CAS_NFB', 'NCB', 'NFC', 'NCB_H',
])

/**
 * The value meaning "on" or "fitted" in the appliance's flag fields.
 *
 * Confirmed across several unrelated fields on one appliance: `heatControl`,
 * `powerStatus` and `heatStatus` all read `1` while the appliance was on and
 * heating, and `wwsd`, `commercialLock`, `weeklyControl`, `onDemandUse` and
 * `recirculationUse` all read `2` on an installation where none of those
 * features is fitted or enabled. So `1` is on, `2` is off.
 */
const FLAG_ON = 1

/** True for a flag field the appliance set to its "on" value. */
export function isFlagOn(value: unknown): boolean {
  return value === FLAG_ON
}

/**
 * True for a probe reading the appliance is not actually making.
 *
 * Exactly zero is how this firmware reports "no probe fitted": the NCB-240E
 * measured here has no outdoor sensor and sends `outdoorTemperature: 0`, and
 * sends `0` for the recirculation probe it also does not have, while sending
 * real values for the four probes it does have.
 *
 * This does mean a genuine reading of exactly 0 °F or 0 °C is discarded. That
 * is the right trade: these are probes inside a boiler and on its flow and
 * return, so zero is not an operating value, and the alternative is
 * publishing -17.8 °C to HomeKit for a sensor that does not exist. That
 * looks like a fault, and an automation could act on it.
 *
 * Zero is not the only placeholder. A Fahrenheit water heater sends 32 for the
 * heating flow and return it does not have, so on a water heater those two
 * are dropped whatever they say. See {@link decodeChannel}.
 */
function isAbsentProbe(raw: unknown): boolean {
  return raw === 0
}

/** The four probes in the water: hot water out and in, heating flow and return. */
export const WATER_PROBES = ['dhwOutlet', 'dhwInlet', 'heatSupply', 'heatReturn'] as const

/** @see WATER_PROBES */
export type WaterProbe = (typeof WATER_PROBES)[number]

/**
 * Where each water probe is read from: the channel average, else the first
 * unit's own reading. On a cascade the average describes what the
 * installation is doing, which is what a tile should show.
 *
 * The two do not always agree on a single appliance. An idle NCB-240E sent
 * the same numbers in both. The same appliance, firing with hot water
 * flowing, sent 32 in all four averages while its unit entry carried real
 * readings. So an average that is missing or a placeholder falls through to
 * the unit's reading. See {@link decodeChannel}.
 */
const WATER_PROBE_FIELDS: Readonly<Record<WaterProbe, readonly [string, string]>> = {
  dhwOutlet: ['avgOutletTemp', 'currentOutletTemp'],
  dhwInlet: ['avgInletTemp', 'currentInletTemp'],
  heatSupply: ['avgSupplyTemp', 'currentSupplyTemp'],
  heatReturn: ['avgReturnTemp', 'currentReturnTemp'],
}

/** What a frame sent for one water probe, exactly as it sent it. */
export interface WaterProbeWire {
  /** The channel average. */
  average: unknown
  /** The first unit's own reading. */
  unit: unknown
}

/** The wire values a water probe is decoded from. */
export function waterProbeWireValues(
  state: Readonly<Record<string, unknown>>,
  probe: WaterProbe,
): WaterProbeWire {
  const [average, perUnit] = WATER_PROBE_FIELDS[probe]
  return { average: state[average], unit: firstUnitStatus(state)?.[perUnit] }
}

/**
 * True for a water probe reading of exactly 0 °C.
 *
 * Water at 0 °C is ice. A working appliance never reports it at its outlet,
 * its inlet or on its loop, so 0 °C there is a placeholder, not a reading. On
 * a Fahrenheit appliance that is wire value 32: a firing NCB-240E sent 32 in
 * all four channel averages while its unit entry carried real readings, and
 * the NHW700-199AE sends 32 in the heating fields it does not have. On a
 * Celsius appliance it is wire value 0, which {@link isAbsentProbe} already
 * catches. Never applied to the outdoor probe: 0 °C outdoors is weather.
 */
function isFreezingPlaceholder(raw: unknown, scale: TemperatureScale): boolean {
  return raw === (scale === 'fahrenheit' ? 32 : 0)
}

/** A `channelinfo` frame's per-channel description. */
export interface ChannelInfo {
  channelNumber: number
  raw: Readonly<Record<string, unknown>>
}

/** A `channelstatus` frame's per-channel state. */
export interface ChannelStatus {
  channelNumber: number
  raw: Readonly<Record<string, unknown>>
}

/** Read the channel descriptions out of a `channelinfo` frame. */
export function parseChannelInfo(frame: unknown): ChannelInfo[] {
  const list = asRecord(asRecord(asRecord(frame)?.response)?.channelInfo)?.channelList
  if (!Array.isArray(list)) {
    return []
  }
  const found = new Map<number, ChannelInfo>()
  for (const entry of list) {
    const wrapper = asRecord(entry)
    const channel = asRecord(wrapper?.channel) ?? wrapper
    if (channel === undefined) {
      continue
    }
    const channelNumber = readInteger(wrapper?.channelNumber ?? channel.channelNumber)
    if (channelNumber === undefined) {
      continue
    }
    // A Map rather than an array: a gateway can repeat a channel across
    // frames, and two entries for one channel would produce two accessories.
    found.set(channelNumber, { channelNumber, raw: channel })
  }
  return [...found.values()]
}

/** Read the channel state out of a `channelstatus` frame. */
export function parseChannelStatus(frame: unknown): ChannelStatus | undefined {
  const wrapper = asRecord(asRecord(asRecord(frame)?.response)?.channelStatus)
  if (wrapper === undefined) {
    return undefined
  }
  const channel = asRecord(wrapper.channel) ?? wrapper
  const channelNumber = readInteger(wrapper.channelNumber)
  if (channelNumber === undefined) {
    return undefined
  }
  return {
    channelNumber,
    raw: channel,
  }
}

/** The scale an appliance speaks, from its `channelinfo`. */
export function scaleOf(info: ChannelInfo): TemperatureScale | undefined {
  return scaleFromTemperatureType(info.raw.temperatureType)
}

/** The family an appliance belongs to, from either frame. */
export function familyOf(raw: Readonly<Record<string, unknown>>): ApplianceFamily {
  const unitType = readInteger(raw.unitType)
  return (unitType === undefined ? undefined : FAMILY_BY_UNIT_TYPE[unitType]) ?? 'UNKNOWN'
}

/**
 * Spell a family the way HomeKit and the settings page show it.
 *
 * Underscores become hyphens so `NCB_H` is `NCB-H` in both places.
 */
export function formatFamily(family: ApplianceFamily): string {
  return family.replaceAll('_', '-')
}

/**
 * True when this family heats domestic hot water.
 *
 * Decided from the family table, not from `DHWUse`. The verified NCB-240E
 * reports `DHWUse: 2` while it is a working combi with a usable DHW setpoint
 * range. Reading that flag as "DHW absent" would hide the accessory this
 * plugin exists to offer. Family membership is the only signal that has
 * matched the hardware so far.
 */
export function hasDomesticHotWater(family: ApplianceFamily): boolean {
  return DHW_FAMILIES.has(family)
}

/** True when this family heats a space-heating loop. */
export function hasSpaceHeating(family: ApplianceFamily): boolean {
  return SPACE_HEAT_FAMILIES.has(family)
}

/**
 * True for a family known to heat hot water and nothing else.
 *
 * A water heater has no heating loop, so the flow and return fields in its
 * frames are placeholders. `UNKNOWN` is not one: nothing is known about an
 * appliance the table does not list, so what it reports is passed through.
 */
export function isWaterHeater(family: ApplianceFamily): boolean {
  return hasDomesticHotWater(family) && !hasSpaceHeating(family)
}

/**
 * True when this particular appliance has a space-heating loop worth
 * exposing.
 *
 * The family is necessary but not sufficient. A tankless water heater answers
 * exactly the same frames as a combi and fills the heating fields with
 * placeholders rather than omitting them: an NPE-2 has been observed
 * reporting `setupHeatTempMin` and `setupHeatTempMax` both as 32, which is
 * not a one-degree range, it is "there is nothing here".
 *
 * So three things have to agree. The family must be one that can heat a
 * loop, the commissioning flag must say heating is configured, and the
 * installer's bounds must describe a real range. Any one of them alone would
 * put a heating thermostat on a water heater.
 */
export function hasUsableHeatingLoop(
  description: Readonly<Record<string, unknown>>,
): boolean {
  if (!hasSpaceHeating(familyOf(description))) {
    return false
  }
  if (!isFlagOn(description.heatControl)) {
    return false
  }
  const min = readInteger(description.setupHeatTempMin)
  const max = readInteger(description.setupHeatTempMax)
  return min !== undefined && max !== undefined && max > min
}

/**
 * Combine a description and a state into one observation.
 *
 * Returns undefined when the pair cannot be read as a coherent appliance,
 * which in practice means `channelinfo` has not arrived yet or reported
 * `temperatureType: 0`. Every temperature in a status frame is unreadable
 * without the scale, so producing a partial observation would mean publishing
 * numbers that are wrong by a factor of two.
 */
export function decodeChannel(input: {
  info: ChannelInfo
  status: ChannelStatus
  now?: number
}): ChannelObservation | undefined {
  const { info, status, now = Date.now() } = input
  const scale = scaleOf(info)
  if (scale === undefined) {
    return undefined
  }

  const description = info.raw
  const state = status.raw
  const family = familyOf(description)
  const unit = firstUnitStatus(state)
  const faulted = firstFaultedUnit(state)
  const temperature = (raw: unknown): number | undefined => (
    decodeWireTemperature(raw, scale)
  )
  const probe = (raw: unknown): number | undefined => (
    isAbsentProbe(raw) ? undefined : decodeWireTemperature(raw, scale)
  )
  // A placeholder is not a reading wherever it appears, so a placeholder
  // average falls through to the unit's own reading rather than ending there.
  const waterReading = (raw: unknown): number | undefined => (
    isFreezingPlaceholder(raw, scale) ? undefined : probe(raw)
  )
  const waterProbe = (key: WaterProbe): number | undefined => {
    const sent = waterProbeWireValues(state, key)
    return waterReading(sent.average) ?? waterReading(sent.unit)
  }
  // A water heater has no heating loop, so its flow and return fields hold a
  // placeholder, not a reading. An NPN in Fahrenheit sends 32 for both, not
  // the 0 that marks an absent probe elsewhere in the same frame. Deciding on
  // the family catches whatever placeholder a firmware chooses. A family the
  // table does not list is read as before.
  const loopProbe = (key: WaterProbe): number | undefined => (
    isWaterHeater(family) ? undefined : waterProbe(key)
  )

  const observation: ChannelObservation = {
    channelNumber: status.channelNumber,
    family,
    scale,
    unitCount: clampUnitCount(readInteger(description.unitCount) ?? readInteger(state.unitCount)),
    power: isFlagOn(state.powerStatus),
    heating: isFlagOn(state.heatStatus),
    // The enable flag, not the burner. No field in this frame distinguishes
    // "heating is switched on" from "the burner is firing right now":
    // `operationMode` read 0 on an appliance that was on and warm, so
    // nothing is decided on it. HomeKit is
    // therefore told the appliance is heating whenever heating is enabled,
    // which is the honest reading of what we can see.
    heatingActive: isFlagOn(state.heatStatus),
    heatingSupported: hasUsableHeatingLoop(description),
    recirculationEquipped: isFlagOn(description.onDemandUse)
      || isFlagOn(description.recirculationUse),
    recirculationOn: isFlagOn(state.onDemandUseFlag),
    readings: readUnitReadings(unit, faulted),
    observedAt: now,
  }

  assignDefined(observation, {
    dhwSetpoint: temperature(state.DHWSettingTemp),
    dhwMin: temperature(description.setupDHWTempMin),
    dhwMax: temperature(description.setupDHWTempMax),
    heatSetpoint: temperature(state.heatSettingTemp),
    heatMin: temperature(description.setupHeatTempMin),
    heatMax: temperature(description.setupHeatTempMax),
    dhwOutlet: waterProbe('dhwOutlet'),
    dhwInlet: waterProbe('dhwInlet'),
    heatSupply: loopProbe('heatSupply'),
    heatReturn: loopProbe('heatReturn'),
    outdoor: probe(state.outdoorTemperature),
  })

  return observation
}

/** Every unit status the frame named, skipping entries that are not objects. */
function unitStatusList(
  state: Readonly<Record<string, unknown>>,
): Record<string, unknown>[] {
  const list = asRecord(state.unitInfo)?.unitStatusList
  if (!Array.isArray(list)) {
    return []
  }
  return list.flatMap((entry) => {
    const record = asRecord(entry)
    return record === undefined ? [] : [record]
  })
}

/**
 * The first unit's non-fault readings.
 *
 * A cascade reports one entry per appliance. Controller firmware is taken
 * from the first unit; the error code is taken from the first unit that is
 * actually faulted, so a later burner opening a lockout still opens the
 * contact sensor.
 */
function firstUnitStatus(state: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  return unitStatusList(state)[0]
}

/** The first unit reporting a non-zero error, or the first unit if none is. */
function firstFaultedUnit(state: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const units = unitStatusList(state)
  return units.find((unit) => (readInteger(unit.errorCode) ?? 0) !== 0) ?? units[0]
}

function readUnitReadings(
  unit: Record<string, unknown> | undefined,
  faulted: Record<string, unknown> | undefined = unit,
): UnitReadings {
  const readings: UnitReadings = {
    errorCode: readInteger(faulted?.errorCode) ?? 0,
    subErrorCode: readInteger(faulted?.subErrorCode) ?? 0,
  }
  const controllerVersion = readInteger(unit?.controllerVersion)
  if (controllerVersion !== undefined) {
    readings.controllerVersion = controllerVersion
  }
  return readings
}

/**
 * Bound the reported unit count.
 *
 * It decides how many units a status request asks for, so a malformed or
 * hostile frame must not be able to turn one request into an enormous one.
 */
function clampUnitCount(value: number | undefined): number {
  if (value === undefined || value < 1) {
    return 1
  }
  return Math.min(value, MAX_UNITS)
}

/**
 * How many units a channel description reports, bounded to {@link MAX_UNITS}.
 *
 * The only reader of `unitCount` for a request. The status request asks for
 * units `1..unitCount`, so the bound has to apply here, where the request is
 * built, and not only where an observation is decoded.
 */
export function unitCountOf(description: Readonly<Record<string, unknown>> | undefined): number {
  return clampUnitCount(readInteger(description?.unitCount))
}

/** The readings an appliance may or may not report, set only when it does. */
export const OPTIONAL_READINGS = [
  'dhwSetpoint',
  'dhwMin',
  'dhwMax',
  'heatSetpoint',
  'heatMin',
  'heatMax',
  'dhwOutlet',
  'dhwInlet',
  'heatSupply',
  'heatReturn',
  'outdoor',
] as const

/** @see OPTIONAL_READINGS */
type OptionalReading = (typeof OPTIONAL_READINGS)[number]

/**
 * Copy only the defined entries.
 *
 * `exactOptionalPropertyTypes` is not on, but the distinction still matters at
 * runtime: an explicit `dhwSetpoint: undefined` and an absent `dhwSetpoint`
 * behave identically to a reader using `?.`, and differently to one using
 * `in`. Assigning only what is present keeps the observation honest about
 * what the appliance actually reported.
 */
function assignDefined(
  target: ChannelObservation,
  values: Readonly<Record<OptionalReading, number | undefined>>,
): void {
  for (const key of OPTIONAL_READINGS) {
    const value = values[key]
    if (value !== undefined) {
      target[key] = value
    }
  }
}
