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

import type { PluginLogger } from '../types'
import { describeError } from '../utils/errors'
import { MQTT_CHANNEL } from '../utils/labels'
import { MqttConnection, type MqttConnectionOptions } from './mqtt'

/** What one attempt to open a connection needs. */
export interface OpenIotConnectionInput {
  log: PluginLogger
  /** Options for every attempt. This sets `signHostWithPort` itself. */
  options: Omit<MqttConnectionOptions, 'signHostWithPort'>
  /** Injected in tests so no socket is opened. */
  createConnection?: ((options: MqttConnectionOptions) => MqttConnection) | undefined
  /** Wire handlers before connecting, so a message that arrives early is not missed. */
  prepare(connection: MqttConnection): void
  /** Subscribe once connected. A failure here moves on to the next signature. */
  subscribe(connection: MqttConnection): Promise<void>
}

/**
 * Open, connect and subscribe, trying both host signatures.
 *
 * Resolves with the first connection that is connected and subscribed. A
 * connection that fails is closed before the next is tried, so a refused
 * fallback never leaves a socket behind. Rejects with the last failure.
 */
export async function openIotConnection(input: OpenIotConnectionInput): Promise<MqttConnection> {
  let lastError: unknown
  for (const signHostWithPort of [false, true]) {
    const options: MqttConnectionOptions = { ...input.options, signHostWithPort }
    const connection = input.createConnection?.(options) ?? new MqttConnection(options)
    input.prepare(connection)
    try {
      await connection.connect()
      await input.subscribe(connection)
      return connection
    } catch (error) {
      lastError = error
      connection.close()
      input.log.debug(
        `${MQTT_CHANNEL} connect failed with host${signHostWithPort ? ':443' : ''} signature: `
        + describeError(error),
      )
    }
  }
  throw lastError instanceof Error ? lastError : new Error('could not open the MQTT connection')
}
