/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The hold both switches use after a press. The appliance's first frame after
 * a command can still show the state from before it, and a switch that showed
 * it flicked back for a second or two.
 */

import { PressHold } from '../../src/devices/press-hold'
import { SWITCH_SETTLE_MS } from '../../src/settings'

describe('PressHold', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('holds nothing until a press', () => {
    const hold = new PressHold(jest.fn())

    expect(hold.value).toBeUndefined()
    expect(hold.accepts(false)).toBe(true)
  })

  it('refuses a frame that disagrees with the press, and keeps holding', () => {
    const hold = new PressHold(jest.fn())
    hold.start(true)

    expect(hold.accepts(false)).toBe(false)
    expect(hold.value).toBe(true)
  })

  it('tells an older press that a newer one replaced it', () => {
    const hold = new PressHold(jest.fn())
    const first = hold.start(false)
    expect(hold.isLatest(first)).toBe(true)
    const second = hold.start(true)

    expect(hold.isLatest(first)).toBe(false)
    expect(hold.isLatest(second)).toBe(true)
    // Still the newest press after its hold has ended.
    hold.end()
    expect(hold.isLatest(second)).toBe(true)
  })

  it('ends on the first frame from the appliance that agrees', () => {
    const onExpire = jest.fn()
    const hold = new PressHold(onExpire)
    hold.start(true)

    expect(hold.accepts(true)).toBe(true)
    expect(hold.value).toBeUndefined()
    jest.advanceTimersByTime(SWITCH_SETTLE_MS)
    expect(onExpire).not.toHaveBeenCalled()
  })

  it('says so when the window passes with nothing agreeing', () => {
    const onExpire = jest.fn()
    const hold = new PressHold(onExpire)
    hold.start(true)

    jest.advanceTimersByTime(SWITCH_SETTLE_MS - 1)
    expect(onExpire).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)

    expect(onExpire).toHaveBeenCalledTimes(1)
    expect(hold.value).toBeUndefined()
  })

  it('keeps one timer when pressed again, holding at the newer press', () => {
    const hold = new PressHold(jest.fn())
    hold.start(true)
    hold.start(false)

    expect(hold.value).toBe(false)
    expect(jest.getTimerCount()).toBe(1)
  })

  it('leaves no timer behind once ended', () => {
    const hold = new PressHold(jest.fn())
    hold.start(true)

    hold.end()

    expect(hold.value).toBeUndefined()
    expect(jest.getTimerCount()).toBe(0)
  })
})
