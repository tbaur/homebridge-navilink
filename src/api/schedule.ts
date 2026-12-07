/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The weekly recirculation schedule, read so it can be written
 * back unchanged.
 *
 * The appliance has one flag, `weeklyControl`, that decides whether the
 * recirculation pump follows the weekly schedule (`1`) or runs all the time
 * (`2`). The NaviLink app shows it as a toggle. But the protocol has no
 * command that sets that flag alone: `0x02000006` carries the flag *and the
 * whole week's schedule* together. Sniffed from the app on an NPE2.
 *
 * So flipping the toggle means reading the schedule, changing nothing in it,
 * and sending it back with the new flag. Everything here exists to make
 * "changing nothing" certain. A schedule that does not parse exactly is
 * rejected, never repaired, because a repaired schedule written back is the
 * user's schedule silently rewritten.
 *
 * The read and the write spell the list differently, and order the days
 * differently:
 *
 * | | Key | Days |
 * | --- | --- | --- |
 * | Read answer (`res/weeklyschedule`) | `weeklySchdList`, plus `totalDayCount` | 1..7 |
 * | Write (`control/weeklyschedule`) | `weeklyScheduleList` | 7..1 |
 *
 * Both are accepted on the way in, and the write's spelling and order are what
 * {@link parseWeeklySchedule} returns, so a frame this plugin sends matches the
 * app's.
 *
 * A key this file does not know is a reason to refuse, not to drop it. A
 * firmware that adds a field to a slot would otherwise lose it on the way
 * back, which is the schedule rewritten. Problems name the day, the slot and
 * the key, never a time: they reach the log, and logs get pasted into issues.
 */

import { asRecord, readInteger } from '../utils/records'
import { LOG_UNSAFE_CHARACTERS } from '../utils/redact'

/** One switching point in a day: at `hh:mm`, the pump turns on or off. */
export interface ScheduleSlot {
  /** Position within the day, from 1. */
  num: number
  hh: number
  mm: number
  /** `1` turns recirculation on at this time, `2` turns it off. */
  flag: number
}

/** One day of the schedule. */
export interface ScheduleDay {
  /** `1` to `7`. */
  day: number
  /** How many slots follow. Always equals `schdList.length` once validated. */
  schdCnt: number
  schdList: ScheduleSlot[]
}

/** A schedule answer that passed every check. */
export interface WeeklySchedule {
  channelNumber: number
  /** The enable flag as the schedule answer reported it, if it did. */
  weeklyControl: number | undefined
  /** Seven days, day 7 first, in exactly the shape the write expects. */
  days: ScheduleDay[]
}

/** Either a trustworthy schedule, or every reason it is not one. */
export type ParsedSchedule =
  | { ok: true; schedule: WeeklySchedule }
  | { ok: false; problems: string[] }

const DAYS_IN_WEEK = 7

/**
 * The most slots one day may have. The recorded week has six; this is far
 * above anything the app offers, and only bounds a frame that would
 * otherwise be copied into a write whatever its size.
 */
const MAX_SLOTS_PER_DAY = 48

/** The keys each level may carry, as recorded on an NPE-240A2 and as the app writes them. */
const KNOWN_KEYS = {
  /** `response.weeklySchedule` in a read answer. */
  wrapper: new Set(['channelNumber', 'channel']),
  /** The channel: the read answer's, or the write's `request.control`. */
  channel: new Set(['channelNumber', 'weeklyControl', 'totalDayCount', 'weeklySchdList', 'weeklyScheduleList']),
  day: new Set(['day', 'schdCnt', 'schdList']),
  slot: new Set(['num', 'hh', 'mm', 'flag']),
}

/** Each key of a record that is not in `known`. */
function unknownKeys(record: Readonly<Record<string, unknown>>, known: ReadonlySet<string>): string[] {
  return Object.keys(record).filter((key) => !known.has(key))
}

/** A problem line for each key not in `known`. Names the key only, never its value. */
function reportUnknown(
  problems: string[],
  where: string,
  record: Readonly<Record<string, unknown>> | undefined,
  known: ReadonlySet<string>,
): void {
  if (record === undefined) {
    return
  }
  for (const key of unknownKeys(record, known)) {
    problems.push(`${where}: unknown key ${shown(key)}`)
  }
}

/**
 * Read a weekly schedule out of a read answer or a write frame.
 *
 * Returns `ok: false` with every problem found, rather than the first, so a
 * log line says everything that was wrong at once. A single problem is enough
 * to refuse: see the file header.
 */
export function parseWeeklySchedule(frame: unknown): ParsedSchedule {
  const root = asRecord(frame)
  const body = asRecord(root?.response) ?? asRecord(asRecord(root?.request)?.control) ?? root
  // The read answer nests the channel: response.weeklySchedule.channel.
  const wrapper = asRecord(body?.weeklySchedule)
  const channel = asRecord(wrapper?.channel) ?? body
  const raw = channel?.weeklySchdList ?? channel?.weeklyScheduleList
  if (!Array.isArray(raw)) {
    return { ok: false, problems: ['no weekly schedule list in the frame'] }
  }

  const problems: string[] = []
  reportUnknown(problems, 'schedule', wrapper, KNOWN_KEYS.wrapper)
  reportUnknown(problems, 'channel', channel, KNOWN_KEYS.channel)
  const totalDayCount = channel?.totalDayCount
  if (totalDayCount !== undefined && totalDayCount !== raw.length) {
    problems.push(`totalDayCount ${shown(totalDayCount)} but ${raw.length} days listed`)
  }
  if (raw.length !== DAYS_IN_WEEK) {
    problems.push(`expected ${DAYS_IN_WEEK} days, got ${raw.length}`)
  }

  const seen = new Set<number>()
  const days: ScheduleDay[] = []
  raw.forEach((entry, index) => {
    const day = asRecord(entry)
    if (day === undefined) {
      problems.push(`entry ${index}: not an object`)
      return
    }
    const dayNumber = day.day
    if (!isIntegerIn(dayNumber, 1, DAYS_IN_WEEK)) {
      problems.push(`entry ${index}: day ${shown(dayNumber)} is not 1-7`)
      return
    }
    if (seen.has(dayNumber)) {
      problems.push(`day ${dayNumber} repeated`)
      return
    }
    seen.add(dayNumber)
    reportUnknown(problems, `day ${dayNumber}`, day, KNOWN_KEYS.day)
    if (!Array.isArray(day.schdList)) {
      problems.push(`day ${dayNumber}: no slot list`)
      return
    }
    if (day.schdList.length > MAX_SLOTS_PER_DAY) {
      problems.push(`day ${dayNumber}: ${day.schdList.length} slots, more than ${MAX_SLOTS_PER_DAY}`)
      return
    }
    if (day.schdCnt !== day.schdList.length) {
      problems.push(
        `day ${dayNumber}: schdCnt ${shown(day.schdCnt)} but ${day.schdList.length} slots`,
      )
    }
    const slots: ScheduleSlot[] = []
    day.schdList.forEach((candidate, slotIndex) => {
      const where = `day ${dayNumber} slot ${slotIndex}`
      const slot = asRecord(candidate)
      if (slot === undefined) {
        problems.push(`${where}: not an object`)
        return
      }
      const before = problems.length
      reportUnknown(problems, where, slot, KNOWN_KEYS.slot)
      const ranges: [keyof ScheduleSlot, number, number][] = [
        ['num', 1, 99],
        ['hh', 0, 23],
        ['mm', 0, 59],
        ['flag', 1, 2],
      ]
      for (const [key, min, max] of ranges) {
        if (!isIntegerIn(slot[key], min, max)) {
          problems.push(`${where}: ${key} missing or out of range`)
        }
      }
      if (problems.length > before) {
        return
      }
      // Numbered from 1 in order, as every recorded day is. Anything else is
      // not a week the app wrote.
      if (slot.num !== slotIndex + 1) {
        problems.push(`${where}: num ${String(slot.num)} out of sequence`)
        return
      }
      // Copied field by field, so nothing the appliance added rides along
      // into a frame we send, and the shape is exactly the app's.
      slots.push({
        num: slot.num as number,
        hh: slot.hh as number,
        mm: slot.mm as number,
        flag: slot.flag as number,
      })
    })
    days.push({ day: dayNumber, schdCnt: day.schdList.length, schdList: slots })
  })

  const channelNumber = readChannelNumber(wrapper, channel, problems)
  if (problems.length > 0 || channelNumber === undefined) {
    return { ok: false, problems }
  }
  // Day 7 first, as the app writes it. Whole days move; no slot does.
  days.sort((a, b) => b.day - a.day)
  return {
    ok: true,
    schedule: {
      channelNumber,
      weeklyControl: readInteger(channel?.weeklyControl),
      days,
    },
  }
}

/**
 * Read a weekly schedule out of an answer to a read, and nothing else.
 *
 * {@link parseWeeklySchedule} also reads the app's write, so a test can
 * compare the two. An answer must be shaped as the recorded one is,
 * `response.weeklySchedule.channel.weeklySchdList`: a frame shaped as a
 * write, or a bare list, is not an answer whatever topic it came on.
 */
export function parseScheduleAnswer(frame: unknown): ParsedSchedule {
  const channel = asRecord(asRecord(asRecord(asRecord(frame)?.response)?.weeklySchedule)?.channel)
  if (channel === undefined || !Array.isArray(channel.weeklySchdList)) {
    return { ok: false, problems: ['not shaped as a weekly schedule answer'] }
  }
  return parseWeeklySchedule(frame)
}

/**
 * The channel the frame names, or undefined with the problem recorded.
 *
 * An answer is matched to its read by channel, so it must say which one. The
 * read answer can name it twice, outside and inside the channel record, and
 * the two must agree.
 */
function readChannelNumber(
  wrapper: Readonly<Record<string, unknown>> | undefined,
  channel: Readonly<Record<string, unknown>> | undefined,
  problems: string[],
): number | undefined {
  const named = [wrapper?.channelNumber, channel?.channelNumber].filter((value) => value !== undefined)
  const first = named[0]
  if (!isIntegerIn(first, 1, Number.MAX_SAFE_INTEGER)) {
    problems.push('channelNumber missing or not a positive integer')
    return undefined
  }
  if (named.some((value) => value !== first)) {
    problems.push('two different channelNumbers')
    return undefined
  }
  return first
}

/**
 * A value from the frame, short and safe to put in a reason.
 *
 * Not `String()`, which throws on a parsed object whose `toString` is not a
 * function, and not `JSON.stringify()` of the whole value, which a crafted
 * frame can make as long as it likes. A string is scrubbed of the characters
 * a log line must not carry, since a reason is logged wherever it ends up.
 */
function shown(value: unknown): string {
  if (typeof value === 'string') {
    const short = value.length > SHOWN_LENGTH ? `${value.slice(0, SHOWN_LENGTH)}\u2026` : value
    return JSON.stringify(short.replace(LOG_UNSAFE_CHARACTERS, '\uFFFD'))
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value)
  }
  return typeof value
}

/** Longest string {@link shown} quotes. */
const SHOWN_LENGTH = 40

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

