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
/** One switching point in a day: at `hh:mm`, the pump turns on or off. */
export interface ScheduleSlot {
    /** Position within the day, from 1. */
    num: number;
    hh: number;
    mm: number;
    /** `1` turns recirculation on at this time, `2` turns it off. */
    flag: number;
}
/** One day of the schedule. */
export interface ScheduleDay {
    /** `1` to `7`. */
    day: number;
    /** How many slots follow. Always equals `schdList.length` once validated. */
    schdCnt: number;
    schdList: ScheduleSlot[];
}
/** A schedule answer that passed every check. */
export interface WeeklySchedule {
    channelNumber: number;
    /** The enable flag as the schedule answer reported it, if it did. */
    weeklyControl: number | undefined;
    /** Seven days, day 7 first, in exactly the shape the write expects. */
    days: ScheduleDay[];
}
/** Either a trustworthy schedule, or every reason it is not one. */
export type ParsedSchedule = {
    ok: true;
    schedule: WeeklySchedule;
} | {
    ok: false;
    problems: string[];
};
/**
 * Read a weekly schedule out of a read answer or a write frame.
 *
 * Returns `ok: false` with every problem found, rather than the first, so a
 * log line says everything that was wrong at once. A single problem is enough
 * to refuse: see the file header.
 */
export declare function parseWeeklySchedule(frame: unknown): ParsedSchedule;
/**
 * Read a weekly schedule out of an answer to a read, and nothing else.
 *
 * {@link parseWeeklySchedule} also reads the app's write, so a test can
 * compare the two. An answer must be shaped as the recorded one is,
 * `response.weeklySchedule.channel.weeklySchdList`: a frame shaped as a
 * write, or a bare list, is not an answer whatever topic it came on.
 */
export declare function parseScheduleAnswer(frame: unknown): ParsedSchedule;
