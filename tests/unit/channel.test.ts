/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Decoded against the recorded frames rather than against hand-written
 * objects, so these assertions describe what an NCB-240E actually sends. The
 * appliance behind the fixtures has no recirculation pump and no outdoor
 * sensor, which is what makes it the right one to test absent hardware with.
 *
 * The NHW700-199AE fixtures are a tankless water heater (an NPN) that does
 * have a recirculation button and has no heating loop. It fills the heating
 * fields with placeholders rather than omitting them.
 */

import {
  decodeChannel,
  familyOf,
  formatFamily,
  hasDomesticHotWater,
  hasSpaceHeating,
  isFlagOn,
  isWaterHeater,
  parseChannelInfo,
  parseChannelStatus,
  scaleOf,
} from '../../src/api/channel'
import channelInfoFrame from '../fixtures/ncb-240e.channelinfo.json'
import channelStatusFrame from '../fixtures/ncb-240e.channelstatus.json'
import waterHeaterInfoFrame from '../fixtures/nhw700-199ae.channelinfo.json'
import waterHeaterStatusFrame from '../fixtures/nhw700-199ae.channelstatus.json'

const info = parseChannelInfo(channelInfoFrame)[0]!
const status = parseChannelStatus(channelStatusFrame)!

describe('parseChannelInfo', () => {
  it('finds the channel and its description', () => {
    expect(parseChannelInfo(channelInfoFrame)).toHaveLength(1)
    expect(info.channelNumber).toBe(1)
    expect(info.raw.setupDHWTempMin).toBe(86)
  })

  it('de-duplicates a channel repeated across a frame', () => {
    // A gateway can repeat a channel, and two entries would become two
    // accessories for one appliance.
    const doubled = {
      response: {
        channelInfo: {
          channelList: [
            { channelNumber: 1, channel: { unitType: 2 } },
            { channelNumber: 1, channel: { unitType: 2 } },
          ],
        },
      },
    }

    expect(parseChannelInfo(doubled)).toHaveLength(1)
  })

  it('returns nothing for a frame that is not a channel list', () => {
    expect(parseChannelInfo({})).toEqual([])
    expect(parseChannelInfo(undefined)).toEqual([])
    expect(parseChannelInfo({ response: { channelInfo: { channelList: 'nope' } } })).toEqual([])
  })

  it('skips an entry with no channel number rather than attaching it to channel 1', () => {
    const frame = {
      response: {
        channelInfo: {
          channelList: [
            { channel: { unitType: 2 } },
            { channelNumber: 2, channel: { unitType: 2 } },
          ],
        },
      },
    }

    const parsed = parseChannelInfo(frame)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.channelNumber).toBe(2)
  })
})

describe('parseChannelStatus', () => {
  it('finds the channel state', () => {
    expect(status.channelNumber).toBe(1)
    expect(status.raw.DHWSettingTemp).toBe(120)
  })

  it('returns nothing for a frame with no channel status', () => {
    expect(parseChannelStatus({ response: {} })).toBeUndefined()
  })

  it('returns nothing when the wrapper has no channel number', () => {
    expect(parseChannelStatus({
      response: { channelStatus: { channel: { DHWSettingTemp: 120 } } },
    })).toBeUndefined()
  })
})

describe('family decoding', () => {
  it('reads the NCB family from unitType', () => {
    expect(familyOf(info.raw)).toBe('NCB')
  })

  it('does not invent a family it does not know', () => {
    expect(familyOf({ unitType: 999 })).toBe('UNKNOWN')
    expect(familyOf({})).toBe('UNKNOWN')
  })

  it('spells a family the same way in HomeKit and on the settings page', () => {
    expect(formatFamily('NCB_H')).toBe('NCB-H')
    expect(formatFamily('CAS_NPE2')).toBe('CAS-NPE2')
  })

  it('knows which families do which jobs', () => {
    expect(hasDomesticHotWater('NCB')).toBe(true)
    expect(hasSpaceHeating('NCB')).toBe(true)
    // A tankless water heater has no space-heating loop at all.
    expect(hasSpaceHeating('NPE')).toBe(false)
    expect(hasDomesticHotWater('NPE')).toBe(true)
    // A boiler has no domestic hot water.
    expect(hasDomesticHotWater('NHB')).toBe(false)
    expect(hasSpaceHeating('NHB')).toBe(true)
    // NVW is a tank water heater. A real heat range would otherwise put a
    // heating thermostat on hardware that has no loop.
    expect(hasSpaceHeating('NVW')).toBe(false)
    expect(hasSpaceHeating('CAS_NVW')).toBe(false)
    expect(hasDomesticHotWater('NVW')).toBe(true)
  })
})

describe('isFlagOn', () => {
  it('treats 1 as on and everything else as off', () => {
    // Confirmed across several unrelated fields on one appliance: 1 while on,
    // 2 for every feature that is not fitted or not enabled.
    expect(isFlagOn(1)).toBe(true)
    expect(isFlagOn(2)).toBe(false)
    expect(isFlagOn(0)).toBe(false)
    expect(isFlagOn(undefined)).toBe(false)
  })
})

describe('scaleOf', () => {
  it('reads Fahrenheit from the fixture', () => {
    expect(scaleOf(info)).toBe('fahrenheit')
  })
})

describe('decodeChannel', () => {
  const observation = decodeChannel({ info, status, now: 1_700_000_000_000 })!

  it('produces an observation', () => {
    expect(observation).toBeDefined()
    expect(observation.channelNumber).toBe(1)
    expect(observation.family).toBe('NCB')
    expect(observation.scale).toBe('fahrenheit')
    expect(observation.observedAt).toBe(1_700_000_000_000)
  })

  it('reads the power and heating flags', () => {
    expect(observation.power).toBe(true)
    expect(observation.heating).toBe(true)
  })

  it('recognises a real space-heating loop on this combi', () => {
    expect(observation.heatingSupported).toBe(true)
  })

  it('rejects the placeholder heating range a water heater reports', () => {
    // An NPE-2 answers the same frames as a combi and fills the heating
    // fields rather than omitting them, reporting min and max both as 32.
    // Reading that as a one-degree range puts a working-looking heating
    // thermostat on an appliance with no radiators attached to it.
    const placeholder = decodeChannel({
      info: { ...info, raw: { ...info.raw, setupHeatTempMin: 32, setupHeatTempMax: 32 } },
      status,
      now: 1_700_000_000_000,
    })

    expect(placeholder?.heatingSupported).toBe(false)
  })

  it('rejects a loop the installer never commissioned', () => {
    const uncommissioned = decodeChannel({
      info: { ...info, raw: { ...info.raw, heatControl: 2 } },
      status,
      now: 1_700_000_000_000,
    })

    expect(uncommissioned?.heatingSupported).toBe(false)
  })

  it('rejects a heating loop on a family that cannot have one', () => {
    const tankless = decodeChannel({
      info: { ...info, raw: { ...info.raw, unitType: 1 } },
      status: { ...status, raw: { ...status.raw, unitType: 1 } },
      now: 1_700_000_000_000,
    })

    expect(tankless?.heatingSupported).toBe(false)
  })

  it('reads both setpoints and both installer ranges', () => {
    expect(observation.dhwSetpoint).toBe(120)
    expect(observation.dhwMin).toBe(86)
    expect(observation.dhwMax).toBe(140)
    expect(observation.heatSetpoint).toBe(110)
    expect(observation.heatMin).toBe(90)
    expect(observation.heatMax).toBe(140)
  })

  it('reads the four probes this appliance has', () => {
    expect(observation.dhwOutlet).toBe(88)
    expect(observation.dhwInlet).toBe(84)
    expect(observation.heatSupply).toBe(95)
    expect(observation.heatReturn).toBe(97)
  })

  it('reports the absent outdoor sensor as absent, not as zero', () => {
    // The appliance sends 0 for a probe it does not have. Publishing that
    // would put -17.8 °C on a HomeKit tile for a sensor that is not fitted,
    // and an automation could act on it.
    expect(observation.outdoor).toBeUndefined()
    expect('outdoor' in observation).toBe(false)
  })

  it('reports no recirculation pump on hardware that has none', () => {
    expect(observation.recirculationEquipped).toBe(false)
    expect(observation.recirculationOn).toBe(false)
  })

  it('reads the fault codes', () => {
    expect(observation.readings.errorCode).toBe(0)
    expect(observation.readings.subErrorCode).toBe(0)
    expect(observation.readings.controllerVersion).toBe(3587)
  })

  it('refuses to decode before the appliance has reported its scale', () => {
    // Every temperature in a status frame is unreadable without the scale, so
    // a partial observation would be wrong rather than incomplete.
    const unknownScale = { channelNumber: 1, raw: { ...info.raw, temperatureType: 0 } }

    expect(decodeChannel({ info: unknownScale, status })).toBeUndefined()
  })

  it('reads a Celsius appliance in half-degree ticks', () => {
    const celsius = { channelNumber: 1, raw: { ...info.raw, temperatureType: 1 } }

    // 120 ticks is 60.0 °C, not 120 °C.
    expect(decodeChannel({ info: celsius, status })?.dhwSetpoint).toBe(60)
  })

  it('bounds a unit count a malformed frame could inflate', () => {
    // It decides how many units a status request asks for.
    const huge = { channelNumber: 1, raw: { ...info.raw, unitCount: 100_000 } }

    expect(decodeChannel({ info: huge, status })?.unitCount).toBeLessThanOrEqual(32)
  })

  it('recognises a recirculation pump when one is fitted', () => {
    const equipped = { channelNumber: 1, raw: { ...info.raw, onDemandUse: 1 } }
    const running = { channelNumber: 1, raw: { ...status.raw, onDemandUseFlag: 1 } }

    const decoded = decodeChannel({ info: equipped, status: running })!

    expect(decoded.recirculationEquipped).toBe(true)
    expect(decoded.recirculationOn).toBe(true)
  })

  it('surfaces a fault code', () => {
    const faulted = {
      channelNumber: 1,
      raw: {
        ...status.raw,
        unitInfo: { unitStatusList: [{ errorCode: 3, subErrorCode: 12 }] },
      },
    }

    const decoded = decodeChannel({ info, status: faulted })!

    expect(decoded.readings.errorCode).toBe(3)
    expect(decoded.readings.subErrorCode).toBe(12)
  })

  it('opens the fault on a later cascade unit, not only the first', () => {
    const cascade = {
      channelNumber: 1,
      raw: {
        ...status.raw,
        unitInfo: {
          unitStatusList: [
            { errorCode: 0, subErrorCode: 0, controllerVersion: 3587 },
            { errorCode: 21, subErrorCode: 2, controllerVersion: 3588 },
          ],
        },
      },
    }

    const decoded = decodeChannel({ info, status: cascade })!

    expect(decoded.readings.errorCode).toBe(21)
    expect(decoded.readings.subErrorCode).toBe(2)
    expect(decoded.readings.controllerVersion).toBe(3587)
  })

  it('falls back to the per-unit probes when the averages are missing', () => {
    // A cascade reports averages; a single appliance has been seen reporting
    // only the per-unit values on some firmware.
    const perUnitOnly = {
      channelNumber: 1,
      raw: {
        ...status.raw,
        avgOutletTemp: undefined,
        unitInfo: { unitStatusList: [{ errorCode: 0, subErrorCode: 0, currentOutletTemp: 91 }] },
      },
    }

    expect(decodeChannel({ info, status: perUnitOnly })?.dhwOutlet).toBe(91)
  })
})

describe('decodeChannel on a tankless water heater', () => {
  const heaterInfo = parseChannelInfo(waterHeaterInfoFrame)[0]!
  const heaterStatus = parseChannelStatus(waterHeaterStatusFrame)!
  const heater = decodeChannel({
    info: heaterInfo,
    status: heaterStatus,
    now: 1_700_000_000_000,
  })!

  it('decodes the family and scale', () => {
    expect(heater.family).toBe('NPN')
    expect(heater.scale).toBe('fahrenheit')
  })

  it('reads the hot water probes it has', () => {
    expect(heater.dhwOutlet).toBe(113)
    expect(heater.dhwInlet).toBe(92)
  })

  it('reports the heating flow and return it does not have as absent, not as 32', () => {
    // The frame carries 32 for both, which is 0 °C. Publishing that would put
    // a frozen heating loop on a HomeKit tile for an appliance with no loop.
    expect(heaterStatus.raw.avgSupplyTemp).toBe(32)
    expect(heaterStatus.raw.avgReturnTemp).toBe(32)
    expect('heatSupply' in heater).toBe(false)
    expect('heatReturn' in heater).toBe(false)
  })

  it('ignores the per-unit flow and return as well', () => {
    const perUnitOnly = {
      channelNumber: 1,
      raw: { ...heaterStatus.raw, avgSupplyTemp: undefined, avgReturnTemp: undefined },
    }

    const decoded = decodeChannel({ info: heaterInfo, status: perUnitOnly })!

    expect(decoded.heatSupply).toBeUndefined()
    expect(decoded.heatReturn).toBeUndefined()
  })

  it('offers no heating thermostat, even though heatControl reads on', () => {
    // This appliance reports `heatControl: 1` with no loop behind it, so the
    // family is what keeps the thermostat off.
    expect(isFlagOn(heaterInfo.raw.heatControl)).toBe(true)
    expect(heater.heatingSupported).toBe(false)
  })

  it('recognises the recirculation button', () => {
    expect(heater.recirculationEquipped).toBe(true)
    expect(heater.recirculationOn).toBe(false)
  })

  it('reads the hot water setpoint and range', () => {
    expect(heater.dhwSetpoint).toBe(120)
    expect(heater.dhwMin).toBe(98)
    expect(heater.dhwMax).toBe(140)
  })

  it('reports the absent outdoor sensor as absent', () => {
    expect('outdoor' in heater).toBe(false)
  })
})

describe('decodeChannel on a family the table does not list', () => {
  it('still reads heating flow and return', () => {
    // Nothing is known about an unlisted family, so its probes are passed
    // through as before rather than hidden as if it were a water heater.
    const unlisted = decodeChannel({
      info: { ...info, raw: { ...info.raw, unitType: 99 } },
      status,
      now: 1_700_000_000_000,
    })!

    expect(unlisted.family).toBe('UNKNOWN')
    expect(unlisted.heatSupply).toBe(95)
    expect(unlisted.heatReturn).toBe(97)
  })
})

describe('isWaterHeater', () => {
  it('is true only for families that heat hot water and have no loop', () => {
    expect(isWaterHeater('NPN')).toBe(true)
    expect(isWaterHeater('CAS_NPE2')).toBe(true)
    expect(isWaterHeater('NVW')).toBe(true)
    expect(isWaterHeater('NCB')).toBe(false)
    expect(isWaterHeater('NHB')).toBe(false)
    expect(isWaterHeater('UNKNOWN')).toBe(false)
  })
})

describe('decodeChannel on a water probe reading 0 °C', () => {
  /** The NCB-240E's status frame with some channel fields replaced. */
  function decodeWith(
    channel: Record<string, unknown>,
    description: Record<string, unknown> = {},
  ): ReturnType<typeof decodeChannel> {
    return decodeChannel({
      info: { ...info, raw: { ...info.raw, ...description } },
      status: { ...status, raw: { ...status.raw, ...channel } },
      now: 1_700_000_000_000,
    })
  }

  /** Channel fields that replace some of the recorded unit's own readings. */
  function unitWith(fields: Record<string, unknown>): Record<string, unknown> {
    const recorded = channelStatusFrame.response.channelStatus.channel.unitInfo
    const [first, ...rest] = recorded.unitStatusList
    return { unitInfo: { ...recorded, unitStatusList: [{ ...first, ...fields }, ...rest] } }
  }

  const ALL_AVERAGES_32 = {
    avgOutletTemp: 32,
    avgInletTemp: 32,
    avgSupplyTemp: 32,
    avgReturnTemp: 32,
  }

  it('reads the unit\'s own readings when every channel average sends 32', () => {
    // The shape a firing NCB-240E sent: 32 in all four averages, real
    // readings in its unit entry. Before, every tile showed 32 °F or nothing.
    const decoded = decodeWith(ALL_AVERAGES_32)!

    expect(decoded.dhwOutlet).toBe(88)
    expect(decoded.dhwInlet).toBe(84)
    expect(decoded.heatSupply).toBe(95)
    expect(decoded.heatReturn).toBe(97)
  })

  it('reads the unit\'s own reading when an average sends 0', () => {
    expect(decodeWith({ avgInletTemp: 0 })?.dhwInlet).toBe(84)
  })

  it('keeps a real average when the unit\'s own reading is the placeholder', () => {
    const decoded = decodeWith({ avgOutletTemp: 120, ...unitWith({ currentOutletTemp: 32 }) })!

    expect(decoded.dhwOutlet).toBe(120)
  })

  it('treats 32 in both copies of a hot water probe as no reading', () => {
    // Water at 0 °C is ice.
    const decoded = decodeWith({
      avgOutletTemp: 32,
      avgInletTemp: 32,
      ...unitWith({ currentOutletTemp: 32, currentInletTemp: 32 }),
    })!

    expect(decoded.dhwOutlet).toBeUndefined()
    expect(decoded.dhwInlet).toBeUndefined()
  })

  it('treats 32 in both copies of a heating probe the same way', () => {
    const decoded = decodeWith({
      avgSupplyTemp: 32,
      avgReturnTemp: 32,
      ...unitWith({ currentSupplyTemp: 32, currentReturnTemp: 32 }),
    })!

    expect(decoded.heatSupply).toBeUndefined()
    expect(decoded.heatReturn).toBeUndefined()
  })

  it('treats a placeholder average with no unit reading as no reading', () => {
    expect(decodeWith({ avgOutletTemp: 32, unitInfo: undefined })?.dhwOutlet).toBeUndefined()
  })

  it('keeps a reading one degree above freezing', () => {
    expect(decodeWith({ avgInletTemp: 33 })?.dhwInlet).toBe(33)
  })

  it('reads 32 °F from the outdoor probe as weather, not a placeholder', () => {
    expect(decodeWith({ outdoorTemperature: 32 })?.outdoor).toBe(32)
  })

  it('keeps wire value 32 on a Celsius appliance, where it means 16 °C', () => {
    expect(decodeWith({ avgInletTemp: 32 }, { temperatureType: 1 })?.dhwInlet).toBe(16)
  })

  it('reads the unit\'s own reading on a Celsius appliance whose average sends 0', () => {
    expect(decodeWith({ avgInletTemp: 0 }, { temperatureType: 1 })?.dhwInlet).toBe(42)
  })
})
