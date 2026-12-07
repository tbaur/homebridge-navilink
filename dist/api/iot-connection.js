"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Opening an AWS IoT connection, with the signature fallback.
 *
 * The SigV4 rule for a default port has two defensible readings: sign the
 * bare host, or sign `host:443`. The wrong one fails as a silently rejected
 * upgrade that looks exactly like a bad password. The bare host is what the
 * verified endpoint wants, so it is tried first, and `host:443` second.
 *
 * The session and discovery both need this, and they used to carry a copy
 * each. One copy means the order, the logging and the clean-up on failure
 * cannot drift apart.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.openIotConnection = openIotConnection;
const errors_1 = require("../utils/errors");
const labels_1 = require("../utils/labels");
const mqtt_1 = require("./mqtt");
/**
 * Open, connect and subscribe, trying both host signatures.
 *
 * Resolves with the first connection that is connected and subscribed. A
 * wrong signature fails at connect, so only a failed connect moves on to the
 * other one; a connection that was accepted and then failed to subscribe
 * rejects with that failure. A connection that fails is closed first, so a
 * refused fallback never leaves a socket behind. Rejects with the last
 * failure.
 */
async function openIotConnection(input) {
    let lastError;
    for (const signHostWithPort of [false, true]) {
        const options = { ...input.options, signHostWithPort };
        const connection = input.createConnection?.(options) ?? new mqtt_1.MqttConnection(options);
        input.prepare(connection);
        let connected = false;
        try {
            await connection.connect();
            connected = true;
            await input.subscribe(connection);
            return connection;
        }
        catch (error) {
            lastError = error;
            connection.close();
            input.log.debug(`${labels_1.MQTT_CHANNEL} ${connected ? 'subscribe' : 'connect'} failed with host${signHostWithPort ? ':443' : ''} signature: `
                + (0, errors_1.describeError)(error));
            if (connected) {
                throw error instanceof Error ? error : new Error((0, errors_1.describeError)(error));
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error('could not open the MQTT connection');
}
