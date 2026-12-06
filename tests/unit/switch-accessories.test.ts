/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The switches, the fault sensor and the probes. Three of these can be
 * configured on hardware that cannot do the thing they name, because whether
 * a pump or a probe exists is only knowable from a live frame that arrives
 * after the accessory is registered. What they do in that case is the point
 * of most of what follows: a tile that silently accepts presses that do
 * nothing is worse than one that says it cannot.
 */

import { FaultAccessory } from '../../src/devices/fault-accessory'
import { PowerAccessory } from '../../src/devices/power-accessory'
import { ProbeAccessory } from '../../src/devices/probe-accessory'
import { RecirculationAccessory } from '../../src/devices/recirculation-accessory'
import { SWITCH_SETTLE_MS } from '../../src/settings'
import { ControlRejectedError } from '../../src/utils'
import {
  characteristics,
  FakeHapStatusError,
  harness,
  type FakeAccessory,
  type FakeCharacteristic,
  initFrom,
  observation,
  type Harness,
} from '../helpers/hap'

/** Let a write's budget race and its inner promise settle. */
async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('the power switch', () => {
  function build(overrides: Parameters<typeof harness>[0] = {}): {
    built: Harness
    accessory: PowerAccessory
  } {
    const built = harness({
      kind: 'power',
      displayName: 'Boiler Power',
      observation: observation(),
      ...overrides,
    })
    return { built, accessory: new PowerAccessory(initFrom(built)) }
  }

  it('reports the appliance power state', () => {
    const { built } = build()
    expect(built.service('Switch').getCharacteristic(characteristics.On).read()).toBe(true)
  })

  it('shows No Response before the appliance has said anything', () => {
    const { built } = build({ observation: undefined })
    expect(() => built.service('Switch').getCharacteristic(characteristics.On).read())
      .toThrow(FakeHapStatusError)
  })

  it('switches the appliance on', async () => {
    const { built } = build({ observation: observation({ power: false }) })
    await built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    expect(built.control.power).toEqual([true])
    expect(built.log.calls).toContain('info Boiler Power: POWER ON')
  })

  it('adopts the new state at once, so the tile does not flick back', async () => {
    const { built } = build({ observation: observation({ power: false }) })
    await built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    expect(built.optimistic).toEqual([{ power: true }])
  })

  it('springs back and explains once when the power-off guard refuses', async () => {
    const { built } = build()
    const guard = new ControlRejectedError(
      'switching the appliance off from HomeKit is disabled',
    )
    const on = built.service('Switch').getCharacteristic(characteristics.On)

    built.failNextControl(guard)
    await on.write(false)
    await settle()
    built.failNextControl(guard)
    await on.write(false)
    await settle()

    expect(built.control.power).toEqual([])
    expect(on.value).toBe(true)
    // A scene that sweeps everything off would otherwise write this line on
    // every press, for a decision the user already read about.
    const explained = built.log.calls.filter((line) => line.startsWith('info Boiler Power:'))
    expect(explained).toHaveLength(1)
  })

  it('warns rather than explains when the appliance itself failed', async () => {
    const { built } = build()
    built.failNextControl(new Error('the appliance is not connected'))
    await built.service('Switch').getCharacteristic(characteristics.On).write(false)
    await settle()
    expect(built.log.calls.some((line) => line.includes('warn Boiler Power: power failed')))
      .toBe(true)
  })

  it('does not send a power command the appliance is already in', async () => {
    const { built } = build()
    await built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    expect(built.control.power).toEqual([])
  })

  it('declines a write in read-only with the same sentence as the thermostats', async () => {
    const { built } = build({ readOnly: true, observation: observation({ power: false }) })
    await built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    expect(built.control.power).toEqual([])
    expect(built.log.calls.some((line) => line.includes('readOnly; write ignored'))).toBe(true)
  })

  it('publishes a changed state and stays quiet about an unchanged one', () => {
    const { built, accessory } = build()
    const on = built.service('Switch').getCharacteristic(characteristics.On)
    accessory.applyObservation(observation({ power: false }), 'push')
    const after = on.updates.length
    accessory.applyObservation(observation({ power: false }), 'push')
    expect(on.updates).toHaveLength(after)
  })

  describe('right after a press', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    /** Switch the appliance on, then deliver a first frame that still says off. */
    async function pressThenStaleFrame(): Promise<{ built: Harness; accessory: PowerAccessory }> {
      const { built, accessory } = build({ observation: observation({ power: false }) })
      built.loopback(accessory)
      await built.service('Switch').getCharacteristic(characteristics.On).write(true)
      await settle()
      const stale = observation({ power: false })
      built.setObservation(stale)
      accessory.applyObservation(stale, 'push')
      return { built, accessory }
    }

    it('holds the tile through a frame still showing the state from before it', async () => {
      const { built } = await pressThenStaleFrame()
      const on = built.service('Switch').getCharacteristic(characteristics.On)

      expect(on.updates).not.toContain(false)
      expect(on.read()).toBe(true)
    })

    it('ends the hold on the first frame that agrees', async () => {
      const { built, accessory } = await pressThenStaleFrame()

      accessory.applyObservation(observation({ power: true }), 'push')
      expect(built.service('Switch').lastValue(characteristics.On)).toBe(true)

      accessory.applyObservation(observation({ power: false }), 'push')
      expect(built.service('Switch').lastValue(characteristics.On)).toBe(false)
    })

    it('shows what the appliance last said once the window passes without agreement', async () => {
      const { built } = await pressThenStaleFrame()

      jest.advanceTimersByTime(SWITCH_SETTLE_MS)

      expect(built.service('Switch').lastValue(characteristics.On)).toBe(false)
    })

    it('holds nothing when the power-off guard refuses the press', async () => {
      const { built, accessory } = build()
      built.failNextControl(new ControlRejectedError('switching the appliance off from HomeKit is disabled'))
      await built.service('Switch').getCharacteristic(characteristics.On).write(false)
      await settle()

      accessory.applyObservation(observation({ power: true }), 'push')

      expect(built.service('Switch').lastValue(characteristics.On)).toBe(true)
      expect(jest.getTimerCount()).toBe(0)
    })

    it('leaves no timer behind when the accessory stops', async () => {
      const { accessory } = await pressThenStaleFrame()

      accessory.stop()

      expect(jest.getTimerCount()).toBe(0)
    })
  })
})

describe('the recirculation switch', () => {
  function build(overrides: Parameters<typeof harness>[0] = {}): {
    built: Harness
    accessory: RecirculationAccessory
  } {
    const built = harness({
      kind: 'recirculation',
      displayName: 'Boiler Recirculation',
      observation: observation(),
      ...overrides,
    })
    return { built, accessory: new RecirculationAccessory(initFrom(built)) }
  }

  it('starts the pump', async () => {
    const { built } = build()
    await built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    expect(built.control.recirculation).toEqual([true])
    expect(built.log.calls).toContain('info Boiler Recirculation: RECIRCULATE')
  })

  it('follows the appliance when the pump stops itself, which it will', () => {
    const { built, accessory } = build()
    accessory.applyObservation(observation({ recirculationOn: true }), 'push')
    accessory.applyObservation(observation({ recirculationOn: false }), 'push')
    expect(built.service('Switch').lastValue(characteristics.On)).toBe(false)
  })

  it('reports No Response on an appliance with no pump, rather than a made-up false', () => {
    const { built } = build({ observation: observation({ recirculationEquipped: false }) })
    expect(() => built.service('Switch').getCharacteristic(characteristics.On).read())
      .toThrow(FakeHapStatusError)
  })

  it('says once that no pump is fitted, however many frames arrive', () => {
    const { built, accessory } = build({
      observation: observation({ recirculationEquipped: false }),
    })
    accessory.applyObservation(observation({ recirculationEquipped: false }), 'startup')
    accessory.applyObservation(observation({ recirculationEquipped: false }), 'push')
    const warned = built.log.calls.filter((line) => line.includes('no recirculation pump'))
    expect(warned).toHaveLength(1)
  })

  it('refuses a write before the appliance has said whether a pump is fitted', async () => {
    const { built } = build({ observation: undefined })
    await expect(built.service('Switch').getCharacteristic(characteristics.On).write(true))
      .rejects.toBeInstanceOf(FakeHapStatusError)
    expect(built.control.recirculation).toEqual([])
  })

  it('sends nothing once a frame has shown there is no pump to start', async () => {
    const { built, accessory } = build({
      observation: observation({ recirculationEquipped: false }),
    })
    accessory.applyObservation(observation({ recirculationEquipped: false }), 'startup')
    await built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    expect(built.control.recirculation).toEqual([])
    expect(built.service('Switch').lastValue(characteristics.On)).toBe(false)
  })

  it('puts the tile back when the appliance refuses', async () => {
    const { built } = build()
    built.failNextControl(new Error('the appliance is not connected'))
    await built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    expect(built.service('Switch').lastValue(characteristics.On)).toBe(false)
  })

  describe('right after a press', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    /** Press the tile, then deliver the frame the appliance sends straight after. */
    async function pressThenStaleFrame(): Promise<{ built: Harness; accessory: RecirculationAccessory }> {
      const { built, accessory } = build({ observation: observation({ recirculationOn: false }) })
      built.loopback(accessory)
      await built.service('Switch').getCharacteristic(characteristics.On).write(true)
      await settle()
      // What the platform does with the appliance's first frame after the
      // command, which has been seen still saying off.
      const stale = observation({ recirculationOn: false })
      built.setObservation(stale)
      accessory.applyObservation(stale, 'push')
      return { built, accessory }
    }

    function on(built: Harness): FakeCharacteristic {
      return built.service('Switch').getCharacteristic(characteristics.On)
    }

    it('holds the tile through a frame still showing the state from before it', async () => {
      // Reported on an NHW700-199AE: the switch flicked off for a few seconds
      // after every press, then came back on.
      const { built } = await pressThenStaleFrame()

      expect(on(built).updates).not.toContain(false)
      expect(on(built).read()).toBe(true)
    })

    it('holds the tile through a stale frame that lands while the command is still sending', async () => {
      const { built, accessory } = build({ observation: observation({ recirculationOn: false }) })
      built.loopback(accessory)
      let sent = (): void => {}
      const intent = built.host.control('a1b2c3d4e5f6:1')
      built.host.control = () => ({
        ...intent,
        setRecirculation: () => new Promise<void>((resolve) => {
          sent = resolve
        }),
      })

      const write = on(built).write(true)
      await settle()
      accessory.applyObservation(observation({ recirculationOn: false }), 'push')
      sent()
      await settle()
      await write

      expect(on(built).updates).not.toContain(false)
      expect(on(built).read()).toBe(true)
    })

    it('ends the hold on the first frame that agrees, and follows the appliance after it', async () => {
      const { built, accessory } = await pressThenStaleFrame()

      accessory.applyObservation(observation({ recirculationOn: true }), 'push')
      expect(built.service('Switch').lastValue(characteristics.On)).toBe(true)

      // The pump stopping on its own is shown as soon as it happens.
      accessory.applyObservation(observation({ recirculationOn: false }), 'push')
      expect(built.service('Switch').lastValue(characteristics.On)).toBe(false)
    })

    it('shows what the appliance last said once the window passes without agreement', async () => {
      // A press that did nothing must still show as nothing.
      const { built } = await pressThenStaleFrame()

      jest.advanceTimersByTime(SWITCH_SETTLE_MS)

      expect(built.service('Switch').lastValue(characteristics.On)).toBe(false)
      expect(on(built).read()).toBe(false)
    })

    it('drops the hold when the press fails', async () => {
      const { built, accessory } = build({ observation: observation({ recirculationOn: false }) })
      built.failNextControl(new Error('the appliance is not connected'))
      await built.service('Switch').getCharacteristic(characteristics.On).write(true)
      await settle()

      accessory.applyObservation(observation({ recirculationOn: false }), 'push')

      expect(on(built).read()).toBe(false)
      expect(jest.getTimerCount()).toBe(0)
    })

    it('leaves no timer behind when the accessory stops', async () => {
      const { accessory } = await pressThenStaleFrame()

      accessory.stop()

      expect(jest.getTimerCount()).toBe(0)
    })
  })
})

describe('the fault sensor', () => {
  function build(overrides: Parameters<typeof harness>[0] = {}): {
    built: Harness
    accessory: FaultAccessory
  } {
    const built = harness({
      kind: 'fault',
      displayName: 'Boiler Fault',
      observation: observation(),
      ...overrides,
    })
    return { built, accessory: new FaultAccessory(initFrom(built)) }
  }

  it('rests closed, which is what stops it notifying when nothing is wrong', () => {
    const { built } = build()
    expect(built.service('ContactSensor')
      .getCharacteristic(characteristics.ContactSensorState).read())
      .toBe(characteristics.ContactSensorState.CONTACT_DETECTED)
  })

  it('opens on an error code, which is what raises the HomeKit notification', () => {
    const { built } = build({
      observation: observation({ readings: { errorCode: 12, subErrorCode: 3 } }),
    })
    expect(built.service('ContactSensor')
      .getCharacteristic(characteristics.ContactSensorState).read())
      .toBe(characteristics.ContactSensorState.CONTACT_NOT_DETECTED)
  })

  it('logs the code and its sub-code, so the log says what to look up', () => {
    const { built, accessory } = build()
    accessory.applyObservation(
      observation({ readings: { errorCode: 12, subErrorCode: 3 } }),
      'push',
    )
    expect(built.log.calls.some((line) => line.includes('error 12.3'))).toBe(true)
  })

  it('omits a sub-code of zero rather than printing a bare full stop', () => {
    const { built, accessory } = build()
    accessory.applyObservation(
      observation({ readings: { errorCode: 12, subErrorCode: 0 } }),
      'push',
    )
    expect(built.log.calls.some((line) => line.includes('error 12'))).toBe(true)
  })

  it('reports a standing fault once rather than on every frame', () => {
    const { built, accessory } = build()
    const faulted = observation({ readings: { errorCode: 12, subErrorCode: 0 } })
    accessory.applyObservation(faulted, 'startup')
    accessory.applyObservation(faulted, 'poll')
    accessory.applyObservation(faulted, 'poll')
    expect(built.log.calls.filter((line) => line.includes(': error '))).toHaveLength(1)
  })

  it('says when the fault clears, so the log is not left showing a dead boiler', () => {
    const { built, accessory } = build()
    accessory.applyObservation(
      observation({ readings: { errorCode: 12, subErrorCode: 0 } }),
      'push',
    )
    accessory.applyObservation(observation(), 'push')
    expect(built.log.calls).toContain('info Boiler Fault: fault cleared')
  })

  it('does not say the fault has cleared on the first healthy frame', () => {
    const { built, accessory } = build()
    accessory.applyObservation(observation({ readings: { errorCode: 0, subErrorCode: 0 } }), 'startup')
    expect(built.log.calls.some((line) => line.includes('fault cleared'))).toBe(false)
  })
})

describe('a temperature probe', () => {
  function build(
    kind: 'dhwOutlet' | 'heatSupply' | 'outdoor',
    overrides: Parameters<typeof harness>[0] = {},
  ): { built: Harness; accessory: ProbeAccessory } {
    const built = harness({
      kind,
      displayName: 'Boiler Outdoor',
      observation: observation(),
      ...overrides,
    })
    return { built, accessory: new ProbeAccessory({ ...initFrom(built), kind }) }
  }

  it('reports its own field and not another probe', () => {
    const { built } = build('heatSupply')
    expect(built.service('TemperatureSensor')
      .getCharacteristic(characteristics.CurrentTemperature).read())
      .toBe(35)
  })

  it('reports No Response rather than the -17.8 °C that an absent probe would publish', () => {
    const { built } = build('outdoor')
    expect(() => built.service('TemperatureSensor')
      .getCharacteristic(characteristics.CurrentTemperature).read())
      .toThrow(FakeHapStatusError)
  })

  it('marks itself inactive when there is nothing behind it', () => {
    const { built, accessory } = build('outdoor')
    accessory.applyObservation(observation(), 'startup')
    expect(built.service('TemperatureSensor').lastValue(characteristics.StatusActive)).toBe(false)
  })

  it('names the missing probe once, so the reason is in the log exactly once', () => {
    const { built, accessory } = build('outdoor')
    accessory.applyObservation(observation(), 'startup')
    accessory.applyObservation(observation(), 'poll')
    const warned = built.log.calls.filter((line) => line.includes('no outdoor sensor'))
    expect(warned).toHaveLength(1)
  })

  it('says a water heater has no heating loop rather than calling the probe missing', () => {
    const heater = observation({ family: 'NPN', heatSupply: undefined })
    const { built, accessory } = build('heatSupply', { observation: heater })
    accessory.applyObservation(heater, 'startup')
    expect(built.log.calls.some((line) => line.includes('no heating loop on a water heater')))
      .toBe(true)
    expect(built.log.calls.some((line) => line.includes('no flow temp'))).toBe(false)
  })

  it('still calls a missing flow probe missing on a combi', () => {
    const combi = observation({ heatSupply: undefined })
    const { built, accessory } = build('heatSupply', { observation: combi })
    accessory.applyObservation(combi, 'startup')
    expect(built.log.calls.some((line) => line.includes('no flow temp'))).toBe(true)
  })

  it('comes back to life if the probe starts reporting', () => {
    const { built, accessory } = build('outdoor')
    accessory.applyObservation(observation(), 'startup')
    accessory.applyObservation(observation({ outdoor: 41 }), 'push')
    const service = built.service('TemperatureSensor')
    expect(service.lastValue(characteristics.StatusActive)).toBe(true)
    expect(service.lastValue(characteristics.CurrentTemperature)).toBe(5)
  })
})

describe('accessory information', () => {
  it('publishes the generated serial number, never the gateway MAC', () => {
    const built = harness({ kind: 'power', observation: observation() })
    new PowerAccessory(initFrom(built))
    const info = built.service('AccessoryInformation')
    expect(info.lastValue(characteristics.SerialNumber)).toBe(built.context.serialNumber)
    expect(String(info.lastValue(characteristics.SerialNumber))).not.toContain('a1b2c3d4e5f6')
  })

  it('publishes the plugin version as the firmware revision', () => {
    const built = harness({ kind: 'power', observation: observation() })
    const accessory = new PowerAccessory(initFrom(built))
    expect(built.service('AccessoryInformation')
      .lastValue(characteristics.FirmwareRevision)).toBe('0.1.0')
    accessory.updateIdentity({ model: 'Navien NCB', firmware: '4352' })
    expect(built.service('AccessoryInformation').lastValue(characteristics.Model))
      .toBe('Navien NCB')
    expect(built.service('AccessoryInformation').lastValue(characteristics.HardwareRevision))
      .toBe('4352')
  })

  it('reuses a restored service rather than adding a second one', () => {
    const built = harness({ kind: 'power', observation: observation() })
    new PowerAccessory(initFrom(built))
    new PowerAccessory(initFrom(built))
    const switches = (built.accessory as unknown as { services: { UUID: string }[] })
      .services.filter((service) => service.UUID === 'Switch')
    // A second service would be unbound to any handler, and the user's room
    // assignment lives on the first.
    expect(switches).toHaveLength(1)
  })
})

describe('an outage or absent hardware', () => {
  /** True when any characteristic on any service was handed a HAP error. */
  function anyErrorPushed(built: Harness): boolean {
    // The harness builds a FakeAccessory and hands it over typed as HAP's.
    const accessory = built.accessory as unknown as FakeAccessory
    return accessory.services.some((service) => service.characteristics.some((characteristic) => (
      characteristic.updates.some((value) => value instanceof FakeHapStatusError)
    )))
  }

  it('pushes no error into a characteristic, including Name, when the appliance goes away', () => {
    // HAP sends no event for an error, so pushing one changes nothing a
    // controller sees. On Name, which has no read handler, it did change
    // something: every later read of the name failed, and HAP answered the
    // accessory database with an empty one, until Homebridge restarted.
    const built = harness({ kind: 'power', displayName: 'Boiler Power', observation: observation() })
    const accessory = new PowerAccessory(initFrom(built))
    built.setObservation(undefined)
    accessory.noteUnreachable(new Error('gone'))

    expect(anyErrorPushed(built)).toBe(false)
    expect(() => built.service('Switch').getCharacteristic(characteristics.On).read())
      .toThrow(FakeHapStatusError)
  })

  it('leaves a probe that reports nothing as No Response with StatusActive off', () => {
    const built = harness({
      kind: 'outdoor',
      displayName: 'Boiler Outdoor',
      observation: observation({ outdoor: undefined }),
    })
    const accessory = new ProbeAccessory({ ...initFrom(built), kind: 'outdoor' })
    accessory.applyObservation(observation({ outdoor: undefined }), 'push')
    const sensor = built.service('TemperatureSensor')

    expect(anyErrorPushed(built)).toBe(false)
    expect(sensor.lastValue(characteristics.StatusActive)).toBe(false)
    expect(() => sensor.getCharacteristic(characteristics.CurrentTemperature).read())
      .toThrow(FakeHapStatusError)
  })

  it('leaves a recirculation switch with no pump as No Response, without pushing an error', () => {
    const built = harness({
      kind: 'recirculation',
      displayName: 'Boiler Recirculation',
      observation: observation({ recirculationEquipped: false }),
    })
    const accessory = new RecirculationAccessory(initFrom(built))
    accessory.applyObservation(observation({ recirculationEquipped: false }), 'push')

    expect(anyErrorPushed(built)).toBe(false)
    expect(() => built.service('Switch').getCharacteristic(characteristics.On).read())
      .toThrow(FakeHapStatusError)
  })
})

describe('a write that fails after the accessory has stopped', () => {
  it('is logged at debug, not warn, so a restart does not log a warning per tile', async () => {
    const built = harness({ kind: 'recirculation', displayName: 'Boiler Recirculation', observation: observation() })
    const accessory = new RecirculationAccessory(initFrom(built))
    let fail = (): void => {}
    const intent = built.host.control('a1b2c3d4e5f6:1')
    built.host.control = () => ({
      ...intent,
      setRecirculation: () => new Promise<void>((_resolve, reject) => {
        fail = () => reject(new ControlRejectedError('session stopped'))
      }),
    })
    const write = built.service('Switch').getCharacteristic(characteristics.On).write(true)
    await settle()
    accessory.stop()
    fail()
    await settle()
    await write

    expect(built.log.calls.some((line) => line.startsWith('warn '))).toBe(false)
    expect(built.log.calls).toContain('debug Boiler Recirculation: recirculation failed: session stopped')
  })
})
