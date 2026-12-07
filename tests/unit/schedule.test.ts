/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The schedule parser is the guard on a write that replaces the appliance's
 * whole week. What matters is that it passes a real answer through exactly,
 * and that anything short of exact is refused rather than repaired.
 */

import { parseScheduleAnswer, parseWeeklySchedule, type ScheduleDay } from '../../src/api/schedule'
import scheduleFrame from '../fixtures/npe-240a2.weeklyschedule.json'

type Frame = typeof scheduleFrame

/** A deep copy of the recorded answer, edited by the caller. */
function edited(change: (frame: Frame) => void): Frame {
  const copy = structuredClone(scheduleFrame)
  change(copy)
  return copy
}

const list = (frame: Frame): Frame['response']['weeklySchedule']['channel']['weeklySchdList'] => (
  frame.response.weeklySchedule.channel.weeklySchdList
)

function problemsOf(frame: unknown): string[] {
  const parsed = parseWeeklySchedule(frame)
  if (parsed.ok) {
    throw new Error('expected the schedule to be refused')
  }
  return parsed.problems
}

describe('parseWeeklySchedule, on a recorded answer', () => {
  it('accepts the answer an NPE2 actually sent', () => {
    const parsed = parseWeeklySchedule(scheduleFrame)
    expect(parsed.ok).toBe(true)
  })

  it('returns day 7 first, which is the order the app writes', () => {
    const parsed = parseWeeklySchedule(scheduleFrame)
    if (!parsed.ok) {throw new Error(parsed.problems.join('; '))}
    expect(parsed.schedule.days.map((day) => day.day)).toEqual([7, 6, 5, 4, 3, 2, 1])
  })

  it('keeps every slot of every day exactly as received', () => {
    const parsed = parseWeeklySchedule(scheduleFrame)
    if (!parsed.ok) {throw new Error(parsed.problems.join('; '))}
    const byDay = new Map<number, ScheduleDay>(parsed.schedule.days.map((day) => [day.day, day]))
    for (const recorded of list(scheduleFrame)) {
      expect(byDay.get(recorded.day)).toEqual(recorded)
    }
  })

  it('reports the enable flag and channel the answer carried', () => {
    const parsed = parseWeeklySchedule(scheduleFrame)
    if (!parsed.ok) {throw new Error(parsed.problems.join('; '))}
    expect(parsed.schedule.weeklyControl).toBe(1)
    expect(parsed.schedule.channelNumber).toBe(1)
  })

  it('refuses a slot with a key it does not know, rather than drop it on the way back', () => {
    const frame = edited((copy) => {
      Object.assign(list(copy)[0]!.schdList[0]!, { surprise: 9 })
    })
    expect(parseWeeklySchedule(frame).ok).toBe(false)
    expect(problemsOf(frame)).toEqual(['day 1 slot 0: unknown key "surprise"'])
  })

  it('names an unknown key safely: short, and without characters that would bend a log line', () => {
    const frame = edited((copy) => {
      Object.assign(list(copy)[0]!.schdList[0]!, { [`bad\u202Ekey\u0085${'x'.repeat(100)}`]: 1 })
    })
    const [problem] = problemsOf(frame)
    expect(problem).not.toMatch(/[\u0085\u202E]/)
    expect(problem!.length).toBeLessThan(80)
  })

  it('refuses a day with a key it does not know', () => {
    const frame = edited((copy) => {
      Object.assign(list(copy)[1]!, { holiday: 1 })
    })
    expect(problemsOf(frame)).toEqual(['day 2: unknown key "holiday"'])
  })

  it('refuses a channel with a key it does not know', () => {
    const frame = edited((copy) => {
      Object.assign((copy as { response: { weeklySchedule: { channel: object } } }).response.weeklySchedule.channel, { vacation: 1 })
    })
    expect(problemsOf(frame)).toEqual(['channel: unknown key "vacation"'])
  })
})

describe('parseWeeklySchedule, on the app\'s own write', () => {
  it('reads the write spelling and gives the same week as the read answer', () => {
    // The app writes `weeklyScheduleList`, days 7..1, keys in any order.
    const write = {
      request: {
        control: {
          channelNumber: 1,
          weeklyControl: 2,
          weeklyScheduleList: [...list(scheduleFrame)].reverse().map((day) => ({
            schdList: day.schdList.map((slot) => ({ mm: slot.mm, flag: slot.flag, hh: slot.hh, num: slot.num })),
            schdCnt: day.schdCnt,
            day: day.day,
          })),
        },
      },
    }
    const fromWrite = parseWeeklySchedule(write)
    const fromRead = parseWeeklySchedule(scheduleFrame)
    if (!fromWrite.ok || !fromRead.ok) {throw new Error('both should parse')}
    expect(fromWrite.schedule.days).toEqual(fromRead.schedule.days)
    expect(fromWrite.schedule.weeklyControl).toBe(2)
  })
})

describe('parseScheduleAnswer', () => {
  it('accepts the answer an NPE2 actually sent', () => {
    expect(parseScheduleAnswer(scheduleFrame).ok).toBe(true)
  })

  it.each([
    ['the app\'s write', { request: { control: { channelNumber: 1, weeklyControl: 2, weeklyScheduleList: [] } } }],
    ['a bare list', { weeklySchdList: [] }],
    ['a response with the write spelling', { response: { weeklySchedule: { channelNumber: 1, channel: { weeklyScheduleList: [] } } } }],
  ])('refuses %s, which is not shaped as an answer', (_label, frame) => {
    const parsed = parseScheduleAnswer(frame)
    expect(parsed.ok ? [] : parsed.problems).toEqual(['not shaped as a weekly schedule answer'])
  })
})

describe('parseWeeklySchedule refuses rather than repairs', () => {
  it('refuses a frame with no schedule in it', () => {
    expect(problemsOf({ response: {} })).toEqual(['no weekly schedule list in the frame'])
    expect(problemsOf(undefined)).toHaveLength(1)
  })

  it('refuses a week with a day missing', () => {
    const frame = edited((copy) => {
      list(copy).pop()
      copy.response.weeklySchedule.channel.totalDayCount = 6
    })
    expect(problemsOf(frame)).toEqual(['expected 7 days, got 6'])
  })

  it.each([
    ['missing', undefined],
    ['a string', '1'],
    ['zero', 0],
    ['a fraction', 1.5],
  ])('refuses an answer whose channelNumber is %s, since the read is matched by channel', (_label, value) => {
    const frame = edited((copy) => {
      (copy.response.weeklySchedule as { channelNumber?: unknown }).channelNumber = value
    })
    expect(problemsOf(frame)).toEqual(['channelNumber missing or not a positive integer'])
  })

  it('refuses an answer that names two different channels', () => {
    const frame = edited((copy) => {
      Object.assign(copy.response.weeklySchedule.channel, { channelNumber: 2 })
    })
    expect(problemsOf(frame)).toEqual(['two different channelNumbers'])
  })

  it('refuses a totalDayCount that is an object, without throwing on it', () => {
    // String() on a parsed object whose toString is not a function throws.
    const frame = edited((copy) => {
      (copy.response.weeklySchedule.channel as { totalDayCount: unknown }).totalDayCount = { toString: 1, valueOf: 1 }
    })
    expect(problemsOf(frame)).toEqual(['totalDayCount object but 7 days listed'])
  })

  it('refuses a day with more slots than any week the app writes', () => {
    const frame = edited((copy) => {
      const day = list(copy)[0]!
      day.schdList = Array.from({ length: 49 }, (_unused, index) => ({ num: index + 1, hh: 6, mm: 0, flag: 1 }))
      day.schdCnt = 49
    })
    expect(problemsOf(frame)).toEqual(['day 1: 49 slots, more than 48'])
  })

  it('refuses slots that are not numbered 1, 2, 3 in order', () => {
    const frame = edited((copy) => {
      list(copy)[1]!.schdList[0]!.num = 2
    })
    expect(problemsOf(frame)).toEqual(['day 2 slot 0: num 2 out of sequence'])
  })

  it('refuses when totalDayCount disagrees with the list', () => {
    const frame = edited((copy) => {
      copy.response.weeklySchedule.channel.totalDayCount = 6
    })
    expect(problemsOf(frame)).toEqual(['totalDayCount 6 but 7 days listed'])
  })

  it('refuses a repeated day', () => {
    const frame = edited((copy) => {
      list(copy)[1]!.day = 1
    })
    expect(problemsOf(frame)).toContain('day 1 repeated')
  })

  it('refuses a day whose slot count disagrees with its slots', () => {
    const frame = edited((copy) => {
      list(copy)[2]!.schdCnt = 5
    })
    expect(problemsOf(frame)).toEqual(['day 3: schdCnt 5 but 6 slots'])
  })

  it.each([
    ['an hour of 24', { hh: 24 }],
    ['a minute of 60', { mm: 60 }],
    ['a flag of 3', { flag: 3 }],
    ['a fractional hour', { hh: 7.5 }],
    ['a string slot number', { num: '1' }],
  ])('refuses %s', (_label, change) => {
    const frame = edited((copy) => {
      Object.assign(list(copy)[0]!.schdList[0]!, change)
    })
    expect(problemsOf(frame)).toHaveLength(1)
    expect(problemsOf(frame)[0]).toMatch(/^day 1 slot 0: (num|hh|mm|flag) missing or out of range$/)
  })

  it('reports every problem at once, so one log line says everything', () => {
    const frame = edited((copy) => {
      list(copy)[0]!.schdCnt = 9
      list(copy)[3]!.schdList[1]!.flag = 0
    })
    expect(problemsOf(frame)).toHaveLength(2)
  })

  it('refuses a day that is not an object', () => {
    const frame = edited((copy) => {
      (list(copy) as unknown[])[4] = 'Thursday'
    })
    expect(problemsOf(frame)).toContain('entry 4: not an object')
  })

  it('refuses a day number outside 1-7', () => {
    const frame = edited((copy) => {
      list(copy)[0]!.day = 8
    })
    expect(problemsOf(frame)).toContain('entry 0: day 8 is not 1-7')
  })

  it('refuses a day with no slot list', () => {
    const frame = edited((copy) => {
      delete (list(copy)[2] as { schdList?: unknown }).schdList
    })
    expect(problemsOf(frame)).toContain('day 3: no slot list')
  })
})
