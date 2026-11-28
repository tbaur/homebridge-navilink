"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The NaviLink REST surface: sign in, and list what the account
 * owns.
 *
 * Three calls, and they do very little. Everything that changes arrives over
 * MQTT: a temperature, a setpoint, a fault. REST exists to get the credentials
 * that make MQTT possible and to learn which appliances the account has.
 *
 * This is an unofficial API. There is no specification, no versioning promise
 * and no deprecation notice; it is the interface the NaviLink mobile app uses.
 * Everything here therefore treats an unexpected response as a protocol error
 * with a readable message. It does not reach into a shape it assumes is there.
 * When Navien changes something, the plugin should say what it did not
 * recognise.
 *
 * **Every value on this path is a credential or personal data.** The request
 * body carries the password; the response carries a JWT pair, temporary AWS
 * IAM credentials, the account holder's name, and, from `device/info`, the
 * street address and coordinates of the installation. Nothing from a response
 * is logged, and the fields the plugin does not need are never read out of it.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.NaviLinkRest = void 0;
exports.readFirmwareFor = readFirmwareFor;
const settings_1 = require("../settings");
const errors_1 = require("../utils/errors");
const records_1 = require("../utils/records");
const circuit_breaker_1 = require("./circuit-breaker");
const http_1 = require("./http");
/**
 * How long a session lasts when the cloud's answer is not believable.
 *
 * The sign-in response reports two lifetimes, and neither their unit nor which
 * one governs the AWS credentials is documented. They are read as seconds and
 * sanity-checked; anything outside a plausible band falls back to this, which
 * is short enough to be safe against a much shorter real lifetime and long
 * enough not to be a sign-in loop.
 */
const FALLBACK_SESSION_MS = 50 * 60 * 1_000;
/** Page size `device/list` requires. */
const DEVICE_LIST_PAGE_SIZE = 20;
/** Hard stop so a cloud that always returns a full page cannot loop forever. */
const MAX_DEVICE_LIST_PAGES = 10;
/** Shortest lifetime believed from the cloud. Below this, use the fallback. */
const MIN_BELIEVABLE_SESSION_MS = 5 * 60 * 1_000;
/** Longest lifetime believed from the cloud. Above this, use the fallback. */
const MAX_BELIEVABLE_SESSION_MS = 24 * 60 * 60 * 1_000;
/** Talks to the NaviLink REST service. */
class NaviLinkRest {
    log;
    post;
    now;
    signal;
    metrics;
    onCircuitOpen;
    circuitBreaker;
    constructor(options) {
        this.log = options.log;
        this.post = options.post ?? http_1.postJson;
        this.now = options.now ?? Date.now;
        this.signal = options.signal;
        this.metrics = options.metrics;
        this.onCircuitOpen = options.onCircuitOpen;
        this.circuitBreaker = new circuit_breaker_1.CircuitBreaker({
            onStateChange: (from, to) => {
                this.logCircuitTransition(from, to);
            },
        });
    }
    /** Live breaker status for diagnostics. Never reads the network. */
    getCircuitBreakerStatus() {
        return this.circuitBreaker.getStatus();
    }
    /**
     * Exchange an email and password for a session.
     *
     * Distinguishes a rejected account from an unreachable cloud, because the
     * two need opposite responses: a wrong password must stop the plugin
     * retrying, and a cloud outage must not.
     */
    async signIn(email, password) {
        if (typeof email !== 'string' || typeof password !== 'string') {
            // A JS caller that passes `{ email, password }` as one argument would
            // otherwise POST that object as `userId`. The cloud answers
            // COMMON_BAD_REQUEST, which looks like a credential problem.
            throw new TypeError('sign-in needs an email and a password as two strings');
        }
        return this.guarded(async () => {
            const response = await this.call('/user/sign-in', { userId: email, password });
            const body = this.readBody(response.body, 'sign-in');
            const data = (0, records_1.asRecord)(body.data);
            const token = (0, records_1.asRecord)(data?.token);
            const accessToken = (0, records_1.asNonEmptyString)(token?.accessToken);
            if (accessToken === undefined || token === undefined || data === undefined) {
                // Deliberately not keyed on the status code. **This API answers a
                // rejected password with HTTP 200** and an error in the body, so a
                // status check alone classifies a wrong password as a transient
                // protocol fault, and then retries it every few seconds until the
                // account is locked. The presence of a token is the only reliable
                // discriminator, so that is what decides success here.
                throw this.signInFailure(response.status, body);
            }
            const accessKeyId = (0, records_1.asNonEmptyString)(token.accessKeyId);
            const secretKey = (0, records_1.asNonEmptyString)(token.secretKey);
            const sessionToken = (0, records_1.asNonEmptyString)(token.sessionToken);
            if (accessKeyId === undefined || secretKey === undefined || sessionToken === undefined) {
                throw new errors_1.ProtocolError('the sign-in response carried no AWS IoT credentials, so live status is not available');
            }
            const userSeq = readUserSeq(data);
            if (userSeq === undefined) {
                throw new errors_1.ProtocolError('the sign-in response carried no account identifier');
            }
            return {
                userSeq,
                accessToken,
                refreshToken: (0, records_1.asNonEmptyString)(token.refreshToken),
                credentials: {
                    accessKeyId,
                    secretKey,
                    sessionToken,
                    endpoint: settings_1.IOT_ENDPOINT,
                    region: settings_1.IOT_REGION,
                },
                expiresAt: this.now() + this.sessionLifetimeMs(token),
            };
        });
    }
    /**
     * List the gateways on the account.
     *
     * `count` is a page size the API requires rather than a limit worth
     * configuring. Pages are walked until a short one arrives, so a 21st
     * gateway is not dropped. A cloud that never sends a short page is capped.
     */
    async listDevices(input) {
        const found = [];
        for (let page = 0; page < MAX_DEVICE_LIST_PAGES; page += 1) {
            const { entries, isFull } = await this.listDevicePage(input, page * DEVICE_LIST_PAGE_SIZE);
            found.push(...entries);
            if (!isFull) {
                return found;
            }
        }
        this.log.warn(`device list capped at ${MAX_DEVICE_LIST_PAGES * DEVICE_LIST_PAGE_SIZE}`);
        return found;
    }
    /** One page of the device list, already parsed. */
    async listDevicePage(input, offset) {
        return this.guarded(async () => {
            const response = await this.call('/device/list', { offset, count: DEVICE_LIST_PAGE_SIZE, userId: input.email }, input.accessToken);
            const body = this.readBody(response.body, 'device list');
            if (response.status === 401 || response.status === 403) {
                throw new errors_1.AuthenticationError('the cloud rejected the session token when listing devices');
            }
            if (response.status !== 200) {
                throw new errors_1.ProtocolError(`the device list failed: ${describeApiFailure(response.status, body)}`);
            }
            // Two shapes have been seen: a bare array, and an object wrapping one.
            // Both are accepted rather than one being declared correct, because there
            // is no specification to be right about.
            const data = body.data;
            const raw = Array.isArray(data)
                ? data
                : ((0, records_1.asRecord)(data)?.deviceList ?? (0, records_1.asRecord)(data)?.devices);
            if (!Array.isArray(raw)) {
                throw new errors_1.ProtocolError('the device list response did not contain a list of devices');
            }
            return {
                entries: raw.flatMap((entry) => {
                    const device = this.readListedDevice(entry);
                    return device === undefined ? [] : [device];
                }),
                isFull: raw.length >= DEVICE_LIST_PAGE_SIZE,
            };
        });
    }
    /**
     * Read a single device's detail.
     *
     * Used only to learn the firmware revision, which is worth having in
     * Accessory Information and in a bug report. **The response also carries the
     * installation's street address and coordinates**; those fields are never
     * read, so they cannot reach a log, an accessory context or a capture.
     */
    async readFirmware(input) {
        // Not behind the breaker. Firmware is optional, the session swallows
        // failures, and a flaky device/info must not trip OPEN after MQTT is live.
        const response = await this.call('/device/info', {
            macAddress: input.macAddress,
            additionalValue: input.additionalValue,
            userId: input.email,
        }, input.accessToken);
        if (response.status !== 200) {
            // Not fatal, and deliberately quiet: firmware is a nicety, and this
            // endpoint has been observed answering 403 on accounts where the device
            // list works perfectly well.
            this.log.debug(`device/info HTTP ${response.status}; firmware unknown`);
            return undefined;
        }
        const body = this.readBody(response.body, 'device info');
        const info = (0, records_1.asRecord)((0, records_1.asRecord)(body.data)?.deviceInfo);
        return (0, records_1.asNonEmptyString)(info?.fwVersion);
    }
    async call(path, body, accessToken) {
        // The path, never the body: the body of the very first call is the
        // password.
        this.log.debug(`POST ${path}`);
        const started = this.now();
        try {
            const response = await this.post(`${settings_1.API_BASE}${path}`, body, {
                connectTimeoutMs: settings_1.CONNECT_TIMEOUT_MS,
                totalTimeoutMs: settings_1.REST_TIMEOUT_MS,
                maxBytes: settings_1.MAX_REST_BYTES,
                // No `Bearer` prefix. The API wants the raw token, and sending a
                // correctly-formed bearer header gets a 401.
                ...(accessToken === undefined ? {} : { headers: { authorization: accessToken } }),
                ...(this.signal === undefined ? {} : { signal: this.signal }),
            });
            this.metrics?.({ durationMs: this.now() - started, ok: true });
            return response;
        }
        catch (error) {
            this.metrics?.({ durationMs: this.now() - started, ok: false });
            throw error;
        }
    }
    /**
     * Run one REST logical attempt behind the circuit breaker.
     *
     * Pre-flight OPEN rejections do not count as API samples: nothing was sent.
     * Connection and protocol errors trip the breaker; a rejected password does
     * not. HALF_OPEN treats every terminal rejection as a failed probe so the
     * slot cannot wedge.
     */
    async guarded(work) {
        return this.circuitBreaker.execute(work, isCircuitBreakerFailure);
    }
    /**
     * Surface circuit-breaker transitions so operators can see when NaviLink
     * REST is being treated as unavailable and when it recovers. OPEN is warn;
     * HALF_OPEN (probe) and CLOSED (recovery) are info.
     */
    logCircuitTransition(from, to) {
        const message = `Circuit breaker ${from} -> ${to}`;
        if (to === circuit_breaker_1.CircuitState.OPEN) {
            this.log.warn(message);
            this.onCircuitOpen?.();
        }
        else {
            this.log.info(message);
        }
    }
    readBody(text, what) {
        const parsed = (0, http_1.parseJsonBody)(text);
        const record = (0, records_1.asRecord)(parsed);
        if (record === undefined) {
            throw new errors_1.ProtocolError(`the ${what} response was not a JSON object`);
        }
        return record;
    }
    /**
     * Turn a failed sign-in into the right kind of error.
     *
     * The distinction is the point. `AuthenticationError` with
     * `credentialsRejected` stops the plugin trying again, because repeating a
     * wrong password is how an account gets locked out. Anything else is
     * transient and must be retried, because a cloud that is briefly unwell is
     * not a reason to require the user to restart Homebridge.
     */
    signInFailure(status, body) {
        const message = (0, records_1.asNonEmptyString)(body.msg)?.toUpperCase() ?? '';
        if (message.includes('USER_NOT_FOUND')) {
            return new errors_1.AuthenticationError('NaviLink does not recognise that email address', { credentialsRejected: true });
        }
        // `USER_INFO_NOT_MATCHED` is what a live account answered for a wrong
        // password: the same address signed in on the next attempt. It arrives
        // with `code: 503` in the body, which reads like an outage and is not one.
        // Left retryable, a mistyped password was retried until the account locked.
        if (message.includes('PASSWORD')
            || message.includes('INVALID_USER')
            || message.includes('USER_INFO_NOT_MATCHED')) {
            return new errors_1.AuthenticationError('NaviLink rejected the email address or password', { credentialsRejected: true });
        }
        if (message.length > 0) {
            // The cloud named a fault we do not have a mapping for. Not treated as
            // a rejected credential, because guessing that would stop the plugin
            // retrying something that may well be transient.
            return new errors_1.ProtocolError(`sign-in failed: ${describeApiFailure(status, body)}`);
        }
        return new errors_1.ProtocolError(`sign-in did not return a token: ${describeApiFailure(status, body)}`);
    }
    /**
     * Decide how long this session is good for.
     *
     * The response reports `authorizationExpiresIn` and
     * `authenticationExpiresIn`. Neither is documented, the unit is not stated,
     * and which one governs the AWS credentials rather than the JWT is not
     * obvious from the names. So: read both as seconds, take the shorter, and
     * only believe it if it lands in a plausible band. A value outside that band
     * means the reading is wrong, and a wrong reading in the optimistic
     * direction is a session that dies mid-winter without reconnecting.
     */
    sessionLifetimeMs(token) {
        const candidates = [token.authorizationExpiresIn, token.authenticationExpiresIn]
            .map((value) => (typeof value === 'number' && Number.isFinite(value) ? value * 1_000 : undefined))
            .filter((value) => value !== undefined)
            .filter((value) => value >= MIN_BELIEVABLE_SESSION_MS && value <= MAX_BELIEVABLE_SESSION_MS);
        if (candidates.length === 0) {
            this.log.debug(`session lifetime missing; assuming ${Math.round(FALLBACK_SESSION_MS / 60_000)}m`);
            return FALLBACK_SESSION_MS;
        }
        return Math.min(...candidates);
    }
    /**
     * Read one device-list entry, skipping anything unusable.
     *
     * Skipped rather than thrown on: an account with one unrecognised gateway
     * and one good one should expose the good one.
     */
    readListedDevice(entry) {
        // Both a wrapped and a bare shape have been seen in the wild.
        const record = (0, records_1.asRecord)((0, records_1.asRecord)(entry)?.deviceInfo) ?? (0, records_1.asRecord)(entry);
        const macAddress = (0, records_1.asNonEmptyString)(record?.macAddress)?.toLowerCase();
        if (record === undefined || macAddress === undefined) {
            this.log.debug('skipping device-list entry: no MAC');
            return undefined;
        }
        return {
            macAddress,
            additionalValue: typeof record.additionalValue === 'string' ? record.additionalValue : '',
            deviceType: typeof record.deviceType === 'number' ? record.deviceType : 1,
            homeSeq: String(record.homeSeq ?? ''),
            deviceName: (0, records_1.asNonEmptyString)(record.deviceName) ?? 'NaviLink',
            connected: typeof record.connected === 'number' ? record.connected : 0,
        };
    }
}
exports.NaviLinkRest = NaviLinkRest;
/**
 * Read the firmware of each gateway, skipping any that will not say.
 *
 * Firmware is a nicety, so one gateway's failure is a debug line and not a
 * reason to lose the others'. Shared by the session and by discovery, which
 * both want the same map.
 */
async function readFirmwareFor(rest, log, input) {
    const byMac = new Map();
    for (const gateway of input.gateways) {
        try {
            const firmware = await rest.readFirmware({
                email: input.email,
                accessToken: input.accessToken,
                macAddress: gateway.macAddress,
                additionalValue: gateway.additionalValue,
            });
            if (firmware !== undefined) {
                byMac.set(gateway.macAddress, firmware);
            }
        }
        catch (error) {
            log.debug(`could not read gateway firmware: ${(0, errors_1.describeError)(error)}`);
        }
    }
    return byMac;
}
/**
 * Errors that should count against the circuit breaker: the cloud could not
 * be reached, or it answered with something we cannot parse. A rejected
 * password is the user's problem, not service health.
 */
function isCircuitBreakerFailure(error) {
    return error instanceof errors_1.ConnectionError || error instanceof errors_1.ProtocolError;
}
/** Describe an API failure without quoting a body that may hold a token. */
function describeApiFailure(status, body) {
    const message = (0, records_1.asNonEmptyString)(body.msg);
    const code = typeof body.code === 'number' ? body.code : undefined;
    if (message !== undefined) {
        return `${message}${code === undefined ? '' : ` (code ${code})`}`;
    }
    return `HTTP ${status}`;
}
/**
 * The account identifier, wherever this response happens to put it.
 *
 * Observed under `userInfo.userSeq`. Read defensively because it is not
 * optional: it appears in every MQTT response topic, and a session without it
 * can subscribe to nothing.
 */
function readUserSeq(data) {
    const direct = data.userSeq;
    if (typeof direct === 'string' || typeof direct === 'number') {
        return String(direct);
    }
    const nested = (0, records_1.asRecord)(data.userInfo)?.userSeq;
    if (typeof nested === 'string' || typeof nested === 'number') {
        return String(nested);
    }
    return undefined;
}
