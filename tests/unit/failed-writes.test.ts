/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * A write that did not happen must say so.
 *
 * HomeKit stores the value it asked for as soon as a write handler returns, so
 * the only way to report a command that failed, was declined or was never sent
 * is to throw. The other half is the opposite mistake: a command the plugin
 * decided not to send, because it believed the appliance was already there.
 */

import { DomesticHotWaterAccessory } from '../../src/devices/dhw-accessory'
import { SpaceHeatingAccessory } from '../../src/devices/heating-accessory'
import { PowerAccessory } from '../../src/devices/power-accessory'
import { RecirculationAccessory } from '../../src/devices/recirculation-accessory'
import { RecirculationScheduleAccessory } from '../../src/devices/recirculation-schedule-accessory'
import { HOMEKIT_WRITE_BUDGET_MS, SETPOINT_COALESCE_MS, SWITCH_SETTLE_MS } from '../../src/settings'
import { ControlDeclinedError, ControlRejectedError } from '../../src/utils'
import {
  characteristics,
  type FakeCharacteristic,
  harness,
  type Harness,
  initFrom,
  NOT_ALLOWED_IN_CURRENT_STATE,
  observation,
  SERVICE_COMMUNICATION_FAILURE,
} from '../helpers/hap'

const { HEAT, OFF } = characteristics.TargetHeatingCoolingState as unknown as { HEAT: number; OFF: number }

const notConnected = (): Error => new ControlRejectedError('the appliance is not connected')
const guard = (): Error => new ControlDeclinedError('power-off disabled (allowPowerOff is off)')
const noResponse = { hapStatus: SERVICE_COMMUNICATION_FAILURE }
const notAllowed = { hapStatus: NOT_ALLOWED_IN_CURRENT_STATE }

const warnings = (built: Harness): string[] => built.log.calls.filter((line) => line.startsWith('warn '))

interface Tile<T> {
  built: Harness
  accessory: T
  /** The characteristic a person presses. */
  press: FakeCharacteristic
}

function power(overrides: Parameters<typeof harness>[0] = {}): Tile<PowerAccessory> {
  const built = harness({ kind: 'power', displayName: 'Boiler Power', observation: observation(), ...overrides })
  const accessory = new PowerAccessory(initFrom(built))
  return { built, accessory, press: built.service('Switch').getCharacteristic(characteristics.On) }
}

function heating(overrides: Parameters<typeof harness>[0] = {}): Tile<SpaceHeatingAccessory> {
  const built = harness({ kind: 'heating', displayName: 'Boiler Heating', observation: observation(), ...overrides })
  const accessory = new SpaceHeatingAccessory(initFrom(built))
  const press = built.service('Thermostat').getCharacteristic(characteristics.TargetHeatingCoolingState)
  return { built, accessory, press }
}

function hotWater(overrides: Parameters<typeof harness>[0] = {}): Tile<DomesticHotWaterAccessory> {
  const built = harness({ kind: 'dhw', displayName: 'Boiler Hot Water', observation: observation(), ...overrides })
  const accessory = new DomesticHotWaterAccessory(initFrom(built))
  const press = built.service('Thermostat').getCharacteristic(characteristics.TargetHeatingCoolingState)
  return { built, accessory, press }
}

function recirculation(overrides: Parameters<typeof harness>[0] = {}): Tile<RecirculationAccessory> {
  const built = harness({ kind: 'recirculation', displayName: 'Boiler Recirculation', observation: observation(), ...overrides })
  const accessory = new RecirculationAccessory(initFrom(built))
  return { built, accessory, press: built.service('Switch').getCharacteristic(characteristics.On) }
}

function schedule(overrides: Parameters<typeof harness>[0] = {}): Tile<RecirculationScheduleAccessory> {
  const built = harness({ kind: 'recirculationSchedule', displayName: 'Boiler Schedule', observation: observation(), ...overrides })
  const accessory = new RecirculationScheduleAccessory(initFrom(built))
  return { built, accessory, press: built.service('Switch').getCharacteristic(characteristics.On) }
}

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
})

describe('a command that fails', () => {
  const tiles: [string, () => Tile<unknown>, unknown, unknown][] = [
    ['power off', power, false, true],
    ['heating off', heating, OFF, HEAT],
    ['hot water off', hotWater, OFF, HEAT],
    ['recirculation on', recirculation, true, false],
    ['the schedule off', schedule, false, true],
  ]

  it.each(tiles)('%s: tells HomeKit, and leaves the tile where the appliance is', async (_name, make, asked, actual) => {
    const { built, press } = make()
    built.failNextControl(notConnected())

    await expect(press.write(asked)).rejects.toMatchObject(noResponse)

    expect(press.value).toBe(actual)
    expect(press.read()).toBe(actual)
  })

  it('says so at warn every time, not once as a setting would be', async () => {
    const { built, press } = power()
    built.failNextControl(notConnected())
    await expect(press.write(false)).rejects.toMatchObject(noResponse)
    built.failNextControl(notConnected())
    await expect(press.write(false)).rejects.toMatchObject(noResponse)

    expect(warnings(built)).toEqual([
      'warn Boiler Power: power failed: the appliance is not connected',
      'warn Boiler Power: power failed: the appliance is not connected',
    ])
  })

  it('puts the tile back when the failure comes after HomeKit was answered', async () => {
    const { built, press } = power()
    const settle = built.holdNextControl()
    const write = press.write(false)
    await jest.advanceTimersByTimeAsync(HOMEKIT_WRITE_BUDGET_MS)
    await write
    expect(press.value).toBe(false)

    settle(notConnected())
    await jest.advanceTimersByTimeAsync(0)

    expect(press.value).toBe(true)
    expect(press.read()).toBe(true)
  })

  it('refuses a mode change on an appliance with no heating loop', async () => {
    const { built, press } = heating({ observation: observation({ heatingSupported: false }) })
    await expect(press.write(HEAT)).rejects.toMatchObject(noResponse)
    expect(built.control.heating).toEqual([])
  })

  it('refuses a press on an appliance with no pump', async () => {
    const { built, press } = recirculation({ observation: observation({ recirculationEquipped: false }) })
    await expect(press.write(true)).rejects.toMatchObject(noResponse)
    expect(built.control.recirculation).toEqual([])
  })
})

describe('a command a setting forbids', () => {
  it('is an error in HomeKit, and the switch keeps its state', async () => {
    const { built, press } = power()
    built.failNextControl(guard())
    await expect(press.write(false)).rejects.toMatchObject(notAllowed)
    expect(press.value).toBe(true)
    expect(warnings(built)).toEqual([])
  })

  it('is an error on the hot water tile too, for "turn off the hot water"', async () => {
    const { built, press } = hotWater()
    built.failNextControl(guard())
    await expect(press.write(OFF)).rejects.toMatchObject(notAllowed)
    expect(press.value).toBe(HEAT)
  })

  it('is not an error when the appliance is already off, so a scene still runs', async () => {
    const { built, press } = hotWater({ observation: observation({ power: false }) })
    built.failNextControl(guard())
    await expect(press.write(OFF)).resolves.toBeUndefined()
  })

  it.each<[string, () => Tile<unknown>, unknown, unknown]>([
    ['power', () => power({ readOnly: true }), false, true],
    ['heating', () => heating({ readOnly: true }), OFF, HEAT],
    ['recirculation', () => recirculation({ readOnly: true }), true, false],
    ['the schedule', () => schedule({ readOnly: true }), false, true],
  ])('read-only, %s: refuses a change and accepts the state it is already in', async (_name, make, change, same) => {
    const { press } = make()
    await expect(press.write(change)).rejects.toMatchObject(notAllowed)
    await expect(press.write(same)).resolves.toBeUndefined()
  })
})

describe('a command before the appliance has been heard from', () => {
  it.each<[string, () => Tile<unknown>, unknown]>([
    ['power', () => power({ observation: undefined }), false],
    ['heating', () => heating({ observation: undefined }), OFF],
    ['hot water', () => hotWater({ observation: undefined }), HEAT],
    ['recirculation', () => recirculation({ observation: undefined }), true],
    ['the schedule', () => schedule({ observation: undefined }), true],
  ])('%s: is refused and not sent, since nothing could confirm it', async (_name, make, asked) => {
    const { built, press } = make()
    await expect(press.write(asked)).rejects.toMatchObject(noResponse)
    expect(Object.values(built.control).flat()).toEqual([])
  })
})

describe('a command for the state the plugin last saw', () => {
  it.each<[string, () => Tile<unknown>, unknown, keyof Harness['control']]>([
    ['power', power, true, 'power'],
    ['heating', heating, HEAT, 'heating'],
    ['hot water', hotWater, HEAT, 'power'],
    ['the schedule', schedule, true, 'recirculationSchedule'],
  ])('%s: is still sent, because the last reading can be minutes old', async (_name, make, asked, bucket) => {
    const { built, press } = make()
    await press.write(asked)
    expect(built.control[bucket]).toEqual([true])
  })

  it('heating off is sent while the power is off, so it stays off when the power returns', async () => {
    const { built, press } = heating({ observation: observation({ power: false }) })
    await press.write(OFF)
    expect(built.control.heating).toEqual([false])
  })
})

describe('two presses in quick succession', () => {
  it('sends the second one while the frame still shows the state from before the first', async () => {
    const { built, accessory, press } = heating()
    await press.write(OFF)
    // The appliance's first answer has been seen still carrying the old state.
    accessory.applyObservation(observation({ heating: true }))
    await press.write(HEAT)
    expect(built.control.heating).toEqual([false, true])
    expect(press.read()).toBe(HEAT)
  })

  it('keeps showing the newer press when the older one fails late', async () => {
    const { built, press } = power()
    const settle = built.holdNextControl()
    const off = press.write(false)
    const on = press.write(true)
    await on
    settle(notConnected())
    await expect(off).rejects.toMatchObject(noResponse)

    expect(built.control.power).toEqual([false, true])
    expect(press.read()).toBe(true)
  })
})

describe('a command the appliance never confirms', () => {
  it('goes back to what the appliance last said, not to what was asked for', async () => {
    const { press } = power()
    await press.write(false)
    expect(press.read()).toBe(false)

    await jest.advanceTimersByTimeAsync(SWITCH_SETTLE_MS)

    expect(press.value).toBe(true)
    expect(press.read()).toBe(true)
  })
})

describe('a setpoint', () => {
  function dial(overrides: Parameters<typeof harness>[0] = {}): Tile<DomesticHotWaterAccessory> {
    const tile = hotWater(overrides)
    return { ...tile, press: tile.built.service('Thermostat').getCharacteristic(characteristics.TargetTemperature) }
  }

  it('is an error in HomeKit when it could not be sent', async () => {
    const { built, press } = dial()
    built.failNextControl(notConnected())
    const write = expect(press.write(55)).rejects.toMatchObject(noResponse)
    await jest.advanceTimersByTimeAsync(SETPOINT_COALESCE_MS)
    await write
    expect(press.read()).toBeCloseTo(48.9, 1)
  })

  it('answers every step of a drag with how the last one went', async () => {
    const { built, press } = dial()
    built.failNextControl(notConnected())
    const steps = [50, 52, 54].map((celsius) => expect(press.write(celsius)).rejects.toMatchObject(noResponse))
    await jest.advanceTimersByTimeAsync(SETPOINT_COALESCE_MS)
    await Promise.all(steps)
    expect(warnings(built)).toHaveLength(1)
  })

  it('is refused before the appliance has given its limits', async () => {
    const { built, press } = dial({ observation: undefined })
    await expect(press.write(50)).rejects.toMatchObject(noResponse)
    expect(built.control.dhwSetpoint).toEqual([])
  })

  it('is refused in read-only', async () => {
    const { press } = dial({ readOnly: true })
    await expect(press.write(55)).rejects.toMatchObject(notAllowed)
  })

  it('stays where the dial was left through a frame from before the command', async () => {
    const { accessory, press } = dial()
    const write = press.write(55)
    await jest.advanceTimersByTimeAsync(SETPOINT_COALESCE_MS)
    await write
    accessory.applyObservation(observation({ dhwSetpoint: 120 }))
    expect(press.read()).toBeCloseTo(55, 0)

    // 55 °C is 131 °F, which is what the appliance now reports.
    accessory.applyObservation(observation({ dhwSetpoint: 131 }))
    expect(press.value).toBeCloseTo(55, 1)
  })

  it('goes back to the appliance\'s own setpoint when nothing confirms it', async () => {
    const { press } = dial()
    const write = press.write(55)
    await jest.advanceTimersByTimeAsync(SETPOINT_COALESCE_MS)
    await write
    await jest.advanceTimersByTimeAsync(SWITCH_SETTLE_MS)
    expect(press.value).toBeCloseTo(48.9, 1)
    expect(press.read()).toBeCloseTo(48.9, 1)
  })
})
