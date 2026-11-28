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
/** The value as a plain object, or undefined when it is anything else. */
export declare function asRecord(value: unknown): Record<string, unknown> | undefined;
/** The value when it is a non-empty string. */
export declare function asNonEmptyString(value: unknown): string | undefined;
/** The value truncated to an integer when it is a finite number. */
export declare function readInteger(value: unknown): number | undefined;
