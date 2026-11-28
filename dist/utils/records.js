"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Narrowing helpers for data that arrives as `unknown`.
 *
 * Everything the cloud sends, and everything Homebridge restores from its
 * cache, starts untyped. These are the checks every reader uses to get from
 * there to a value it can trust, so a frame that is `null`, an array or a
 * string where an object was expected is skipped rather than dereferenced.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.asRecord = asRecord;
exports.asNonEmptyString = asNonEmptyString;
exports.readInteger = readInteger;
/** The value as a plain object, or undefined when it is anything else. */
function asRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
/** The value when it is a non-empty string. */
function asNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
/** The value truncated to an integer when it is a finite number. */
function readInteger(value) {
    return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}
