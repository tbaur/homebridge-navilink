"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Error types and description helpers.
 *
 * Node wraps low-level network failures in `cause` chains, so a bare
 * `error.message` frequently reads "fetch failed" while the useful detail
 * (ENOTFOUND, ETIMEDOUT) sits one level down.
 *
 * Every description produced here is passed through {@link redactSecrets}. That
 * is not belt and braces: this plugin signs in with a password and holds AWS
 * credentials in a query string, and the places an error message comes from
 * (a failed request URL, a rejected sign-in body, a WebSocket close reason) are
 * exactly the places those values live. A credential reaches the log through an
 * error message or it does not reach it at all.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.CircuitBreakerError = exports.GatewayNotFoundError = exports.ControlDeclinedError = exports.ControlRejectedError = exports.ConnectionError = exports.ProtocolError = exports.AuthenticationError = void 0;
exports.describeError = describeError;
const redact_1 = require("./redact");
/** Longest description produced, so a hostile endpoint cannot flood the log. */
const MAX_DESCRIPTION_LENGTH = 300;
function messageOf(error) {
    if (error instanceof Error) {
        const code = error.code;
        return typeof code === 'string' && code.length > 0
            ? `${error.message} (${code})`
            : error.message;
    }
    if (typeof error === 'string') {
        return error;
    }
    try {
        return JSON.stringify(error) ?? String(error);
    }
    catch {
        return String(error);
    }
}
/**
 * Describe an error, including any `cause` chain, for a single log line.
 *
 * Control characters are stripped: an error message can contain remote input,
 * and a newline inside a log line lets an attacker forge log entries. Secrets
 * are removed for the reason given in the file header.
 */
function describeError(error) {
    const parts = [];
    let current = error;
    const seen = new Set();
    while (current !== undefined && current !== null && !seen.has(current)) {
        seen.add(current);
        const text = messageOf(current);
        if (text.length > 0 && !parts.includes(text)) {
            parts.push(text);
        }
        current = current instanceof Error ? current.cause : undefined;
    }
    const joined = parts.length > 0 ? parts.join(': ') : 'unknown error';
    const sanitized = (0, redact_1.redactSecrets)(joined).replace(redact_1.LOG_UNSAFE_CHARACTERS, '\uFFFD');
    return sanitized.length > MAX_DESCRIPTION_LENGTH
        ? `${sanitized.slice(0, MAX_DESCRIPTION_LENGTH)}\u2026`
        : sanitized;
}
/**
 * Raised when the cloud refused the account.
 *
 * Separated from every other failure because it is the one the user can act on
 * and the one that must not be retried in a loop: a wrong password retried
 * every thirty seconds is how an account gets locked. The platform stops
 * signing in when it sees this and says so once.
 */
class AuthenticationError extends Error {
    /** True when the cloud named the credentials rather than failing generically. */
    credentialsRejected;
    constructor(message, options) {
        super(message, options);
        this.name = 'AuthenticationError';
        this.credentialsRejected = options?.credentialsRejected === true;
    }
}
exports.AuthenticationError = AuthenticationError;
/** Raised when the cloud answered, but not with something we can parse. */
class ProtocolError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = 'ProtocolError';
    }
}
exports.ProtocolError = ProtocolError;
/** Raised when the cloud could not be reached at all. */
class ConnectionError extends Error {
    /**
     * True when this plugin closed the socket on purpose.
     *
     * A credential refresh closes the live connection so it can sign in again.
     * That is not an outage: the tiles stay current and the log stays quiet.
     */
    expected;
    constructor(message, options) {
        super(message, options);
        this.name = 'ConnectionError';
        this.expected = options?.expected === true;
    }
}
exports.ConnectionError = ConnectionError;
/**
 * Raised when this plugin refuses a control command before it is sent.
 *
 * Used when it cannot be sent as things are: a session that is not connected,
 * a control lockout, a schedule that could not be read. A rule the user set is
 * the subclass {@link ControlDeclinedError}.
 * A cloud `controlfail` frame cannot be correlated back to the write that
 * caused it (no command id survives the round trip), so those are logged
 * in the session and never thrown as this error.
 */
class ControlRejectedError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = 'ControlRejectedError';
    }
}
exports.ControlRejectedError = ControlRejectedError;
/**
 * Raised when a setting forbids the command: read-only mode, or the power-off
 * guard.
 *
 * Separate from the rest because it is a decision and not a fault. It is
 * explained once rather than warned about on every press, and HomeKit is told
 * the command is not allowed rather than that the appliance did not answer.
 */
class ControlDeclinedError extends ControlRejectedError {
    constructor(message, options) {
        super(message, options);
        this.name = 'ControlDeclinedError';
    }
}
exports.ControlDeclinedError = ControlDeclinedError;
/**
 * The account lists no gateway that any configured appliance belongs to.
 *
 * Separate from a cloud fault because the likely cause is the configuration,
 * which no number of retries will fix. The session still retries, because a
 * cloud that briefly returns a short device list looks the same, but it backs
 * off much further and says so once rather than on every attempt.
 */
class GatewayNotFoundError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = 'GatewayNotFoundError';
    }
}
exports.GatewayNotFoundError = GatewayNotFoundError;
/**
 * The REST circuit breaker is open, so this call was not sent.
 *
 * Callers should wait {@link retryAfterMs} before trying again. The session
 * treats this as a transient outage, not a rejected password.
 */
class CircuitBreakerError extends Error {
    code = 'CIRCUIT_OPEN';
    isRetryable = true;
    resetTime;
    constructor(resetTimeMs, options) {
        const resetTime = new Date(Date.now() + resetTimeMs);
        super(`Circuit breaker is open. Service unavailable until ${resetTime.toISOString()}`, options);
        this.name = 'CircuitBreakerError';
        this.resetTime = resetTime;
    }
    get retryAfterMs() {
        return Math.max(0, this.resetTime.getTime() - Date.now());
    }
}
exports.CircuitBreakerError = CircuitBreakerError;
