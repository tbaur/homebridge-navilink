"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Reading and writing accessory context.
 *
 * Homebridge persists `PlatformAccessory.context` to disk and hands it back as
 * `any` on the next start. Everything in it is therefore untrusted input: it
 * may have been written by an older version of this plugin, hand-edited, or
 * restored from a backup taken before a field existed.
 *
 * Parsing it in one place means the rest of the plugin can hold a typed value,
 * and means there is a single answer to "what happens when the cache is from
 * two versions ago".
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.readContextScale = readContextScale;
exports.readContextObservation = readContextObservation;
exports.updateAccessoryContext = updateAccessoryContext;
exports.parseAccessoryContext = parseAccessoryContext;
exports.bindAccessoryContext = bindAccessoryContext;
const channel_1 = require("../api/channel");
const settings_1 = require("../settings");
const types_1 = require("../types");
const records_1 = require("./records");
const serial_1 = require("./serial");
/**
 * The scale a cached context last recorded, if it recorded a valid one.
 *
 * Read on every status frame and on display-unit reads, so it narrows the one
 * field rather than parsing (and minting a serial number for) the whole
 * context.
 */
function readContextScale(value) {
    const scale = (0, records_1.asRecord)(value)?.scale;
    return scale === 'celsius' || scale === 'fahrenheit' ? scale : undefined;
}
/**
 * The observation a cached context saved, if every field in it is usable.
 *
 * All or nothing. A partial observation would answer some reads and not
 * others, from one frame, and a field of the wrong type would reach HomeKit
 * as a reading. Anything this version did not write is rejected rather than
 * repaired.
 */
function readContextObservation(value) {
    const saved = (0, records_1.asRecord)((0, records_1.asRecord)(value)?.lastObservation);
    if (saved === undefined) {
        return undefined;
    }
    const { channelNumber, unitCount, observedAt } = saved;
    const scale = readContextScale(saved);
    const family = readFamily(saved.family);
    const readings = readUnitReadings(saved.readings);
    const flags = readFlags(saved);
    if (!isPositiveInteger(channelNumber)
        || !isPositiveInteger(unitCount)
        || typeof observedAt !== 'number'
        || !Number.isFinite(observedAt)
        || scale === undefined
        || family === undefined
        || readings === undefined
        || flags === undefined) {
        return undefined;
    }
    const observation = {
        channelNumber,
        family,
        scale,
        unitCount,
        ...flags,
        readings,
        observedAt,
    };
    for (const key of channel_1.OPTIONAL_READINGS) {
        const reading = saved[key];
        if (reading === undefined) {
            continue;
        }
        if (typeof reading !== 'number' || !Number.isFinite(reading)) {
            return undefined;
        }
        observation[key] = reading;
    }
    return observation;
}
/** The boolean fields of a saved observation, or undefined if any is missing. */
function readFlags(saved) {
    const { power, heating, heatingActive, heatingSupported, recirculationEquipped, recirculationOn, } = saved;
    if (typeof power !== 'boolean'
        || typeof heating !== 'boolean'
        || typeof heatingActive !== 'boolean'
        || typeof heatingSupported !== 'boolean'
        || typeof recirculationEquipped !== 'boolean'
        || typeof recirculationOn !== 'boolean') {
        return undefined;
    }
    return { power, heating, heatingActive, heatingSupported, recirculationEquipped, recirculationOn };
}
function readFamily(value) {
    return types_1.APPLIANCE_FAMILIES.find((family) => family === value);
}
function readUnitReadings(value) {
    const saved = (0, records_1.asRecord)(value);
    const errorCode = saved?.errorCode;
    const subErrorCode = saved?.subErrorCode;
    if (!isInteger(errorCode) || !isInteger(subErrorCode)) {
        return undefined;
    }
    const readings = { errorCode, subErrorCode };
    const controllerVersion = saved?.controllerVersion;
    if (controllerVersion !== undefined) {
        if (!isInteger(controllerVersion)) {
            return undefined;
        }
        readings.controllerVersion = controllerVersion;
    }
    return readings;
}
function isInteger(value) {
    return typeof value === 'number' && Number.isInteger(value);
}
function isPositiveInteger(value) {
    return isInteger(value) && value >= 1;
}
/**
 * Write fields into an accessory's persisted context.
 *
 * The one place a typed patch meets Homebridge's untyped context object, so
 * no caller needs a cast to write it.
 */
function updateAccessoryContext(accessory, patch) {
    Object.assign(accessory.context, patch);
}
/** A cached context, or undefined when it is unusable. */
function parseAccessoryContext(value) {
    const context = (0, records_1.asRecord)(value);
    if (context === undefined || !(0, types_1.isAccessoryKind)(context.kind) || typeof context.deviceId !== 'string') {
        return undefined;
    }
    const parsed = {
        kind: context.kind,
        deviceId: context.deviceId,
        model: typeof context.model === 'string' && context.model.length > 0
            ? context.model
            : settings_1.DEFAULT_MODEL,
        // Regenerated rather than rejected. A cache written before serial numbers
        // were persisted is still a valid accessory, and discarding it would cost
        // the user the room and automations attached to it.
        serialNumber: typeof context.serialNumber === 'string' && context.serialNumber.length > 0
            ? context.serialNumber
            : (0, serial_1.newAccessorySerialNumber)(),
        adoptedLegacyUuid: context.adoptedLegacyUuid === true,
    };
    const scale = readContextScale(context);
    if (scale !== undefined) {
        parsed.scale = scale;
    }
    return parsed;
}
/**
 * Write a resolved accessory's identity into its context.
 *
 * Returns the context it wrote, so a caller can use the same object it just
 * persisted rather than reading it back and re-parsing.
 */
function bindAccessoryContext(input) {
    const { accessory, resolved, model } = input;
    const existing = parseAccessoryContext(accessory.context);
    const context = {
        kind: resolved.kind,
        deviceId: resolved.deviceId,
        model,
        serialNumber: existing?.serialNumber ?? (0, serial_1.newAccessorySerialNumber)(),
        adoptedLegacyUuid: existing?.adoptedLegacyUuid ?? false,
    };
    if (existing?.scale !== undefined) {
        context.scale = existing.scale;
    }
    updateAccessoryContext(accessory, context);
    return context;
}
