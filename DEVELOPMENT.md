# Development

HomeKit talks to the platform. The platform decides which accessories exist, and starts one session for the whole account. The session signs in, keeps the MQTT connection open, and passes each observation on to the accessories. Each accessory then shows the last observation in HomeKit.

```mermaid
flowchart LR
  HomeKit --> platform
  platform --> session
  session --> rest["api/rest"]
  session --> mqtt["api/mqtt"]
  mqtt --> cloud["NaviLink cloud"]
  rest --> cloud
  ui["Settings page"] --> uiApi["ui-api"]
  uiApi --> discovery
  discovery --> rest
  discovery --> mqtt
```

- `src/api/` is everything that talks to the cloud.
- `src/devices/` is everything that talks to HomeKit.
- `src/platform.ts` connects the two.
- `src/session.ts` handles everything between the plugin and the cloud. It uses two helpers. `src/control-gate.ts` leaves a gap between two commands to the same gateway, and stops sending for a while after the cloud has refused one for coming too soon. `src/api/iot-connection.ts` tries the second signature if the first one fails, and discovery uses it too.
- `src/diagnostics/` is the optional health line.

Facts about the protocol are in [docs/PROTOCOL.md](docs/PROTOCOL.md), not here.

**There's one session, not one for each device.** That's not to keep the code simple. If the plugin signed in twice, there would be two sets of AWS credentials, and two clients competing for the same topics. So every accessory shares the one session.

We commit `dist/`, so that you can install the plugin straight from git. CI fails if it doesn't match `src/`, so run `npm run build` and commit `dist/` with every source change. There's no `prepare` script, because it would change files on every `npm install`. A release builds `dist/` again from nothing, and fails if the result differs from the committed one.

## Invariants

These are the things that must stay true. If you break one, somebody can lose their rooms or get locked out of their account, or the plugin can send a guess to a gas appliance.

- **Identity is `{MAC}:{channel}:{kind}`, never the address or the name.** If an accessory is removed and added again, HomeKit sees a *different* accessory, and its room, scenes and automations are gone. So if a cached accessory has the same identity, keep using it and don't replace it. `options.accessoryPrefix` only changes the name that HomeKit shows. It must not be part of the identity key.
- **A rejected password is never retried.** `AuthenticationError` with `credentialsRejected` stops the session for good. Every other error is temporary, and the plugin tries again after a wait. If you get this wrong, you lock users out of their own accounts, and the API makes it easy to get wrong: **a wrong password comes back as HTTP 200**, with the error in the body. Check whether a token arrived, and never go by the status code. A rejected password doesn't open the REST circuit breaker.
- **During a REST outage, requests fail right away.** After five connection or protocol failures in a minute, the breaker opens (`Circuit breaker CLOSED -> OPEN` at warn). The plugin then sends no sign-in requests until the cooldown is over. After that, one test request goes out (`HALF_OPEN`), and if it works, the breaker closes (`CLOSED`). Both of those lines are at info. MQTT isn't behind this breaker. The session's own reconnect loop handles it. Reading the firmware version (`device/info`) is optional and must not open the breaker, so the session ignores those errors.
- **A planned close isn't an outage.** When it's time to renew the credentials, the plugin closes the MQTT socket on purpose (`ConnectionError.expected`). Don't log `reconnect in Ns` or `Publish-subscribe (mqtt) recovered` for that. When the connection really drops, log the close once, and then the wait.
- **The wait only starts from the beginning again after a session that stayed up.** If the connection drops within `RECONNECT_STABLE_SESSION_MS` of connecting, the wait keeps growing. If you reset it on every connect, and a broker accepts the connection and then drops it at once, the plugin signs in every second or two. The REST breaker never sees a failure, so it can't stop that.
- **Control commands go through `ControlGate`.** It reserves a gateway's next slot before it waits, so commands that arrive together are queued and don't all leave at the same moment. It also outlives the connection, so the plugin doesn't forget a lockout when it renews the credentials.
- **Every promise that nobody waits for has a `.catch`.** If a call from a socket event or a timer fails, there's nobody to handle the error, and an unhandled rejection ends the Homebridge process. `no-floating-promises` runs with `ignoreVoid: false`, so writing `void` doesn't get around it.
- **Nothing ever logs the password.** That includes how long it is, how it starts, and a message such as "you typed a trailing space" with the value in it. `src/utils/redact.ts` removes known credential fields by name, and tokens by *shape*, so it also catches a token in a response that nobody expected. Before you add a log line near a credential, read that file again.
- **If a value isn't known, the tile shows No Response,** not zero.
  - Until a status frame arrives, and again when the reading gets too old, the read handlers throw `SERVICE_COMMUNICATION_FAILURE`. A subclass can only get state through `requireObservedState` in `BaseAccessory`, so that decision is made in one place.
  - HAP sends no event for an error, so don't push one with `updateValue`. No controller would see a difference, and on a characteristic without a read handler (`Name`), every later read would fail.
  - Zero is a real temperature, but in several fields it means "no probe fitted". If the plugin published it, somebody's Home app would show a hard freeze all the time.
- **A bad config turns the platform off. It doesn't unregister anything.** A typo must not cost anybody their rooms and automations. The plugin skips a bad `devices[]` entry, and only stops if it can't use the config at all. After it has skipped an entry, it unregisters nothing: because of `hasUnusableEntry`, the platform keeps the tiles that no entry asks for, at No Response, and leaves the PagerDuty faults alone.
- **Read-only mode and the power-off guard are in `platform.control()`.** An accessory says what it wants, and one place decides whether it happens. Waiting for the last value while somebody drags a setpoint is only for thermostats, so that's in `ThermostatAccessory`.
- **A write that didn't happen throws.** When a write handler returns, HAP stores the requested value, even if the handler pushed another one, and sends it to the other controllers. So if you put the old value back and return, HomeKit shows the new one. Every write goes through `settle` and `answerWithinBudget` in `BaseAccessory`. They put the tile back and then throw: `NOT_ALLOWED_IN_CURRENT_STATE` if a setting refused the write (`ControlDeclinedError`), and `SERVICE_COMMUNICATION_FAILURE` for everything else. The fake HAP in `tests/helpers/hap.ts` stores the value in the same way, so a test catches a handler that forgets this.
- **A command that isn't confirmed is never written into an observation.** It stays in a `PressHold` until a frame agrees or ten seconds have passed, and then the tile shows the last real frame. Don't skip a command because the last frame already shows that state. That frame can be minutes old.
- **If the hardware and the documentation disagree, the hardware is right.** Write down what you measured in PROTOCOL.md, and add a fixture that a test checks. Never commit a raw capture. [scripts/README.md](scripts/README.md) explains how to pseudonymise one, and `tests/unit/fixtures.test.ts` only allows the documented example values.

We add a capability if HomeKit can show it as a tile, a scene, an automation or a spoken command. It can't do that with a weekly schedule, so the schedule stays in the NaviLink app.

## Commands

Use Node 22, 24 or 26, the versions in `engines`. CI runs 22 / 24 / 26 and `npm audit` (runtime dependencies at moderate, the full tree at high).

`@types/node` follows the newest version in that range, not the oldest. So if you use an API that Node 22 doesn't have, the Node 22 job is what catches it. Dependabot doesn't propose a new major version of `@types/node`, because we change the range and the types together.

```bash
npm install
npm run build                          # commit dist/ with the source
npm run lint                           # warnings are failures
npx tsc --noEmit -p tsconfig.test.json # src + tests
npm test                               # jest with coverage (NODE_ENV=test)
```

The tests never use the network. `tests/setup.js` stops the run if `NAVILINK_EMAIL` or `NAVILINK_PASSWORD` is set. Without that, a half-finished test that reads `process.env` could send your own credentials to Navien from an `npm test`.

Before a release, run this with a real account. It only reads:

```bash
npm run build
node scripts/smoke.js
node scripts/pseudonymise.js --in tests/fixtures --check
```

The tests use stand-ins: `tests/helpers/hap.ts` for HAP, and `tests/helpers/socket.ts` for the MQTT transport. The transport has its own clock, so the tests can check keepalives and timeouts without really waiting. Coverage includes `homebridge-ui/` and must stay at 80% or more.

## The MQTT client is ours

`src/api/mqtt-codec.ts` is an MQTT 3.1.1 encoder and decoder that we wrote ourselves. We did that on purpose.

When `mqtt.js` opens a connection, it builds the WebSocket path again and loses the signed query string that AWS IoT requires. The server then refuses the connection, and it looks exactly like a bad password. We couldn't work around that from outside the library. Our codec is small and fully tested, and it replaces a large dependency tree in something that runs unattended in people's homes.

If you'd like to replace it with a library, read `docs/PROTOCOL.md` first.

## Adding a capability

1. **Find out how the appliance behaves.** Read PROTOCOL.md to see what we already know.
2. Decode it in `src/api/channel.ts`, and extend `ChannelObservation`. If an appliance might not report a field, make it optional. A missing value must not become zero.
3. Add the command to `src/api/protocol.ts`, with a named builder.
4. Add a `BaseAccessory` subclass under `src/devices/`. For a thermostat, extend `ThermostatAccessory`. That class already waits for the last value of a drag, keeps it within the limits, holds it until the appliance confirms it, and converts the scale.
5. Extend `config.schema.json`, `NaviLinkDeviceConfig`, and `validateConfig` / `resolveAccessories`. The names of accessories go through `resolveAccessories`, so that `options.accessoryPrefix` is applied once. The schema should only allow what the plugin accepts. `required` must be an array of property names on the object (draft-07). A boolean on a field breaks the settings UI.
6. Connect `createHandler` in `platform.ts`, and add the intent to `ControlIntent` and `control()`. Only extend the identity key if the accessory needs more than `kind`.
7. If some appliances don't have the hardware, read that from `channelinfo` as a capability, and let the settings page offer the accessory only where it exists. An accessory that always shows No Response looks like a broken plugin.
8. Add tests for the decoder, the command frame, the accessory and the config. If the response has a new shape, record a fixture for it and pseudonymise it.
9. Update PROTOCOL.md and [docs/FEATURES.md](docs/FEATURES.md).
10. Run `npm run build` and commit `dist/`.
