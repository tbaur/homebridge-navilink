"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Plugin-wide constants and the plugin version reader.
 *
 * NaviLink has no published specification, so every number here came from one
 * of two places: a measurement against a real appliance, or a judgement call
 * about how hard to lean on a vendor's cloud. Each says which, so a future
 * reader can tell an observed fact from a policy we chose and are free to
 * change. Protocol constants (topics, command codes, payload shapes) live in
 * `api/protocol.ts` instead, next to the code that builds the frames.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_NAME_LENGTH = exports.MAX_LOG_FIELD_LENGTH = exports.MAX_UNITS = exports.MAX_CHANNEL = exports.MIN_CHANNEL = exports.STALE_OBSERVATION_INTERVALS = exports.SCHEDULE_WRITE_RECHECK_MS = exports.SWITCH_SETTLE_MS = exports.SETPOINT_COALESCE_MS = exports.HOMEKIT_WRITE_BUDGET_MS = exports.CONTROL_LOCKOUT_MS = exports.CONTROL_INTERVAL_FAIL_CODE = exports.FOREIGN_COMMAND_RECHECK_MS = exports.FOREIGN_COMMAND_MAX_WAIT_MS = exports.FOREIGN_COMMAND_REFRESH_MS = exports.CONTROL_RATE_LIMIT_MS = exports.DESCRIBE_RETRY_SEC = exports.DISCOVERY_BUDGET_MS = exports.UNREACHABLE_REWARN_MS = exports.MIN_REFRESH_DELAY_MS = exports.CREDENTIAL_REFRESH_MARGIN_MS = exports.MQTT_DOWN_GRACE_SEC = exports.MAX_DIAGNOSTICS_INTERVAL_SEC = exports.MIN_DIAGNOSTICS_INTERVAL_SEC = exports.DEFAULT_DIAGNOSTICS_INTERVAL_SEC = exports.MAX_STATUS_INTERVAL_SEC = exports.MIN_STATUS_INTERVAL_SEC = exports.DEFAULT_STATUS_INTERVAL_SEC = exports.GATEWAY_NOT_FOUND_BACKOFF_MAX_MS = exports.RECONNECT_STABLE_SESSION_MS = exports.RECONNECT_BACKOFF_FLOOR_MS = exports.RECONNECT_BACKOFF_MAX_MS = exports.RECONNECT_BACKOFF_BASE_MS = exports.MQTT_PING_TIMEOUT_MS = exports.MQTT_KEEPALIVE_SEC = exports.STATUS_RESPONSE_TIMEOUT_MS = exports.MQTT_SUBSCRIBE_TIMEOUT_MS = exports.MQTT_CONNECT_TIMEOUT_MS = exports.MAX_REST_BYTES = exports.REST_TIMEOUT_MS = exports.CONNECT_TIMEOUT_MS = exports.IOT_REGION = exports.IOT_ENDPOINT = exports.API_BASE = exports.DEFAULT_MODEL = exports.MANUFACTURER = exports.UNKNOWN_PLUGIN_VERSION = exports.UUID_PREFIX = exports.PLATFORM_NAME = exports.PLUGIN_NAME = void 0;
exports.MAX_PASSWORD_LENGTH = void 0;
exports.maxObservationAgeMs = maxObservationAgeMs;
exports.readPluginVersion = readPluginVersion;
/** npm package name. Must match `package.json` `name` for Homebridge to load us. */
exports.PLUGIN_NAME = 'homebridge-navilink';
/** Platform alias used in `config.json` and `config.schema.json`. */
exports.PLATFORM_NAME = 'NaviLink';
/**
 * Namespace for generated accessory UUIDs.
 *
 * Deliberately does not include the account: a user who changes their NaviLink
 * email address, or moves an appliance to a second account, must not lose
 * every room, scene and automation built on these accessories.
 */
exports.UUID_PREFIX = 'homebridge-navilink:';
/** Reported when `package.json` cannot be read. */
exports.UNKNOWN_PLUGIN_VERSION = '0.0.0';
/** Manufacturer shown in Accessory Information. */
exports.MANUFACTURER = 'Navien';
/** Model shown when the cloud does not name one. */
exports.DEFAULT_MODEL = 'NaviLink appliance';
// --- Cloud endpoints -------------------------------------------------------
/**
 * REST base for the North American service.
 *
 * `nlus` is the region prefix. Navien runs separate stacks per region and the
 * others use different hostnames; this plugin has only been verified against
 * the US one, which is why the host is a constant rather than a setting. A
 * setting would imply a choice that has been tested.
 */
exports.API_BASE = 'https://nlus.naviensmartcontrol.com/api/v2';
/** AWS IoT data endpoint for the same stack, and the region that signs it. */
exports.IOT_ENDPOINT = 'a1t30mldyslmuq-ats.iot.us-east-1.amazonaws.com';
/** @see IOT_ENDPOINT */
exports.IOT_REGION = 'us-east-1';
// --- Timing ----------------------------------------------------------------
/** Connect timeout for a REST call. Short, so an outage fails startup quickly. */
exports.CONNECT_TIMEOUT_MS = 5_000;
/** Total timeout for a REST call. */
exports.REST_TIMEOUT_MS = 30_000;
/** Largest REST response accepted. A device list for a large account is a few KiB. */
exports.MAX_REST_BYTES = 262_144;
/** How long to wait for the WebSocket upgrade and CONNACK. */
exports.MQTT_CONNECT_TIMEOUT_MS = 15_000;
/** How long to wait for a SUBACK before treating the session as broken. */
exports.MQTT_SUBSCRIBE_TIMEOUT_MS = 10_000;
/**
 * How long to wait for the status frame that answers a request.
 *
 * Generous because the round trip is phone-to-cloud-to-gateway-to-appliance
 * and back, over whatever the appliance's wifi is doing. Measured at roughly
 * 1.2 s on a healthy connection; this is the point at which we stop believing
 * an answer is coming.
 */
exports.STATUS_RESPONSE_TIMEOUT_MS = 20_000;
/**
 * MQTT keepalive.
 *
 * The NaviLink app uses 30 s, and the broker's idle policy is the vendor's
 * rather than something we can read, so matching the app is the conservative
 * choice. A PINGREQ every 30 s over a WebSocket costs nothing.
 */
exports.MQTT_KEEPALIVE_SEC = 30;
/**
 * How long to wait for a PINGRESP before deciding the connection is dead.
 *
 * A WebSocket can stay open with nothing behind it: a NAT that dropped the
 * mapping, or a broker that went away without a close frame. The only way to
 * notice is an unanswered ping. Without this a session can appear healthy for
 * hours while every accessory quietly goes stale.
 */
exports.MQTT_PING_TIMEOUT_MS = 10_000;
/** First reconnect delay after a dropped session. Doubles up to the ceiling. */
exports.RECONNECT_BACKOFF_BASE_MS = 2_000;
/**
 * Ceiling for reconnect backoff.
 *
 * Five minutes, which is longer than a LAN plugin would use. The far end is a
 * vendor's shared service: if it is down, every installation in the region is
 * retrying at once, and a short ceiling makes us part of the problem rather
 * than shortening the outage.
 */
exports.RECONNECT_BACKOFF_MAX_MS = 300_000;
/**
 * Shortest reconnect delay jitter may draw.
 *
 * Full jitter over `[0, ceiling]` can pick a delay of a few milliseconds,
 * which is a full sign-in straight after a drop. Half the base delay keeps the
 * spread and removes the near-zero end of it. A policy choice.
 */
exports.RECONNECT_BACKOFF_FLOOR_MS = 1_000;
/**
 * How long a session must stay up before a drop starts backoff afresh.
 *
 * Without this, a broker that accepts the connection and then drops it at
 * once (a NAT that kills WebSockets, a policy disconnect) would reset the
 * backoff on every connect, and the plugin would sign in again every second or
 * two for as long as that lasted. Every one of those sign-ins succeeds, so the
 * REST circuit breaker never sees a failure to trip on. Two keepalive periods:
 * a session that has answered a ping is a working session. A policy choice.
 */
exports.RECONNECT_STABLE_SESSION_MS = 2 * exports.MQTT_KEEPALIVE_SEC * 1_000;
/**
 * Ceiling for backoff when the account lists none of the configured gateways.
 *
 * Usually a configuration mistake, which retrying cannot fix, but a cloud
 * that briefly returns a short device list looks identical. So the early
 * retries stay quick and the ceiling is much higher than for an outage: half
 * an hour rather than five minutes, instead of a full sign-in every five
 * minutes for as long as the typo stays in the file. A policy choice.
 */
exports.GATEWAY_NOT_FOUND_BACKOFF_MAX_MS = 30 * 60 * 1_000;
/**
 * Default gap between unprompted status requests.
 *
 * The gateway pushes state changes without being asked, so this is a floor on
 * staleness rather than how state normally arrives. Two minutes is unhurried
 * on purpose: it is someone else's cloud, and the push path is the one that
 * matters.
 */
exports.DEFAULT_STATUS_INTERVAL_SEC = 120;
/** Shortest configurable status interval. */
exports.MIN_STATUS_INTERVAL_SEC = 30;
/** Longest configurable status interval. */
exports.MAX_STATUS_INTERVAL_SEC = 3_600;
/**
 * Default diagnostics heartbeat interval.
 *
 * Off. A health line every two minutes would bury the lines that say what
 * actually happened. Turn it on when you are diagnosing a problem.
 */
exports.DEFAULT_DIAGNOSTICS_INTERVAL_SEC = 0;
/** Shortest configurable diagnostics interval when diagnostics are on. */
exports.MIN_DIAGNOSTICS_INTERVAL_SEC = 30;
/** Longest configurable diagnostics interval. */
exports.MAX_DIAGNOSTICS_INTERVAL_SEC = 3_600;
/**
 * How long MQTT may be down before diagnostics call health degraded.
 *
 * Startup and a brief reconnect both take seconds. A minute is long enough
 * that a flap is not a health event, and short enough that a real outage
 * shows on the next heartbeat.
 */
exports.MQTT_DOWN_GRACE_SEC = 60;
/**
 * Refresh the session this long before its credentials expire.
 *
 * The sign-in response says how long the AWS credentials last. Reconnecting on
 * the deadline itself would mean a window where the signature is already
 * invalid, so the timer is pulled forward by this much.
 */
exports.CREDENTIAL_REFRESH_MARGIN_MS = 300_000;
/**
 * Floor on how soon a refresh may be scheduled.
 *
 * Guards against a cloud that reports a very short or zero lifetime, which
 * would otherwise turn the refresh timer into a sign-in loop.
 */
exports.MIN_REFRESH_DELAY_MS = 60_000;
/**
 * How often a continuing outage is allowed to warn again.
 *
 * The first failure warns and the recovery answers it. In between, an outage
 * that lasts a week must not write a warning every reconnect attempt: the
 * log is the thing a user reads to find the *next* problem, and an hour is
 * often enough to show an outage is ongoing without burying anything.
 */
exports.UNREACHABLE_REWARN_MS = 60 * 60 * 1_000;
/**
 * How long the settings page waits for the whole account to describe itself.
 *
 * Generous, because it covers a sign-in, an MQTT handshake and one round trip
 * per gateway against someone else's cloud. Bounded all the same: this runs
 * inside a page a user is looking at, and a spinner that never stops is worse
 * than a list that came back short.
 */
exports.DISCOVERY_BUDGET_MS = 45_000;
/**
 * Longest wait before asking an appliance that has not described itself again.
 *
 * Nothing it sends can be read until it has, so an answer lost at connect would
 * leave its tiles at No Response until the next sign-in. That happens after a
 * power cut, when Homebridge and the router are back before the appliance's
 * gateway. Polling status more often than this shortens the wait too; polling
 * less often does not lengthen it.
 */
exports.DESCRIBE_RETRY_SEC = 120;
/** Minimum gap between two control commands to one appliance. */
exports.CONTROL_RATE_LIMIT_MS = 1_000;
/**
 * How long after another client's command to ask for status.
 *
 * Some gateways (an NPE-240A2's, for one) answer only the client that asked,
 * so a change made in the NaviLink app never reaches this plugin until its
 * next poll. Seeing the app's command is the cue to ask for ourselves. Not at
 * once: the app sends bursts, and an appliance's first frame after a change
 * has been seen carrying the old value. Every command in the window resets
 * it, so a burst is answered once, after its last command.
 *
 * Five seconds, because the gateway's own answer to the app usually arrives
 * within four (two to four seconds on an NPE-240A2), and when the plugin sees
 * that answer it does not need to ask at all.
 */
exports.FOREIGN_COMMAND_REFRESH_MS = 5_000;
/**
 * The longest a burst of another client's commands can put that ask off.
 *
 * Without it, a steady stream of commands (a slider dragged in the app) would
 * reset {@link FOREIGN_COMMAND_REFRESH_MS} for as long as it lasted.
 */
exports.FOREIGN_COMMAND_MAX_WAIT_MS = 10_000;
/**
 * How long after that first ask to ask again.
 *
 * One answer is not enough when it can be the stale one, and a stale answer
 * would otherwise stand until the next poll. Ten seconds after the last
 * command in all, the same window a switch holds a press for
 * (`SWITCH_SETTLE_MS`).
 */
exports.FOREIGN_COMMAND_RECHECK_MS = 5_000;
/**
 * The `failCode` meaning "you sent that too soon after the last one".
 *
 * The only value the vendor's own app branches on, and the only one whose
 * meaning is established. Everything else is logged with its number.
 */
exports.CONTROL_INTERVAL_FAIL_CODE = 2;
/**
 * How long to stop sending after the appliance reports a control lockout.
 *
 * The cloud does not say how long its own lockout lasts, so this is a policy
 * choice rather than a measurement. Thirty seconds is long enough to clear a
 * burst from a HomeKit scene and short enough that a deliberate press a
 * moment later still works.
 */
exports.CONTROL_LOCKOUT_MS = 30_000;
/**
 * How long a HomeKit write may block before HAP gives up on it.
 *
 * HAP-NodeJS warns at `Accessory.TIMEOUT_WARNING` (3 s) and abandons the write
 * at 9 s total, returning `OPERATION_TIMED_OUT` and discarding whatever the
 * handler eventually returns. A set therefore has to answer well inside that
 * window and finish any slower work in the background. That matters more
 * here than on a LAN, because a cloud round trip can legitimately outlast it.
 */
exports.HOMEKIT_WRITE_BUDGET_MS = 2_500;
/**
 * Window for coalescing the writes HomeKit sends when a thermostat is adjusted.
 *
 * Dragging the Home app's temperature dial emits a write per step. Sending
 * each one would be a burst of control commands at a vendor cloud for a single
 * gesture, and the appliance would chase the intermediate values. Waiting
 * briefly lets the last one win.
 */
exports.SETPOINT_COALESCE_MS = 800;
/**
 * How long a switch press holds the tile against a frame that disagrees.
 *
 * The appliance's first status frame after a command has been seen still
 * carrying the state from before it, and the tile flicked back for the second
 * or two until the next frame. Used by the power and recirculation switches.
 * A recirculation run lasts minutes, so ten seconds cannot hide the pump
 * stopping on its own, and a press that did nothing still shows as nothing
 * once it passes. See `devices/press-hold.ts`.
 */
exports.SWITCH_SETTLE_MS = 10_000;
/**
 * How long after a schedule write to ask for status a second time.
 *
 * Other controls are answered with a status frame of their own; the schedule
 * write is answered on `res/weeklyschedule` instead, about two seconds later
 * on an NPE-240A2. So the ask sent right after the write is the only status
 * the press would otherwise get, and the first status after a change can
 * still carry the old value. Five seconds lands after the write's answer and
 * inside the switch's hold (`SWITCH_SETTLE_MS`), so a fresh answer settles
 * the tile before the hold would put the old state back.
 */
exports.SCHEDULE_WRITE_RECHECK_MS = 5_000;
/**
 * How stale an observation may be before it stops being reported as truth.
 *
 * A cloud session can stay connected while the *appliance* behind it has gone
 * offline. The gateway stops answering but the broker does not care. Without
 * this the plugin would report a setpoint from yesterday as the current state,
 * which is the failure mode that makes a HomeKit integration untrustworthy.
 * Three missed status intervals, computed at runtime from the configured one.
 */
exports.STALE_OBSERVATION_INTERVALS = 3;
/** The age at which an observation stops counting as current, in ms. */
function maxObservationAgeMs(statusIntervalSec) {
    return statusIntervalSec * 1_000 * exports.STALE_OBSERVATION_INTERVALS;
}
// --- Limits ----------------------------------------------------------------
/** Lowest channel number on a gateway. */
exports.MIN_CHANNEL = 1;
/**
 * Highest channel number accepted.
 *
 * A single appliance is channel 1. A cascade exposes one channel per group of
 * units, and the protocol's channel list is bounded by the frame it arrives
 * in; this is a sanity cap on configuration, not a protocol limit.
 */
exports.MAX_CHANNEL = 32;
/** Most units accepted in one channel, bounding how many probes we iterate. */
exports.MAX_UNITS = 32;
/** Longest untrusted string interpolated into a log line. */
exports.MAX_LOG_FIELD_LENGTH = 100;
/** Longest accepted HomeKit display name. */
exports.MAX_NAME_LENGTH = 64;
/**
 * Longest accepted password.
 *
 * Not a security control. The cloud enforces whatever it enforces. This is a
 * guard against a configuration file that has had a whole certificate pasted
 * into the field, which would otherwise be sent to the vendor verbatim.
 */
exports.MAX_PASSWORD_LENGTH = 256;
let cachedVersion;
/**
 * Read this plugin's version from `package.json`.
 *
 * Reported to HomeKit as FirmwareRevision, which makes the version visible in
 * the Home app and therefore in bug reports.
 */
function readPluginVersion(log) {
    if (cachedVersion !== undefined) {
        return cachedVersion;
    }
    try {
        const pkg = require('../package.json');
        cachedVersion = typeof pkg.version === 'string' && pkg.version.length > 0
            ? pkg.version
            : exports.UNKNOWN_PLUGIN_VERSION;
    }
    catch (error) {
        log?.debug(`could not read plugin version: ${String(error)}`);
        cachedVersion = exports.UNKNOWN_PLUGIN_VERSION;
    }
    return cachedVersion;
}
