# Features

**homebridge-navilink**

This is a checklist of what the plugin can do today. It aims to cover everything about a Navien appliance that works well in HomeKit, so expect this list to grow. The [roadmap](README-DETAILED.md#roadmap) shows what's coming, and [PROTOCOL.md](PROTOCOL.md) describes the interface as far as we know it.

## Built

### Per appliance

- ✅ **Hot water thermostat:** sets the temperature of the domestic hot water, and shows the actual temperature at the outlet. You can only set it within the range that your installer set
- ✅ **Heating thermostat:** sets the flow temperature of the space heating. This is the temperature of the boiler's water, not a room thermostat. It's off until you turn it on, because a heating control that nobody asked for is how a house gets cold
- ✅ **Power switch:** turns the appliance on and off. The plugin refuses to turn it *off* unless `options.allowPowerOff` is on
- ✅ **Recirculation switch:** starts the on-demand pump, so hot water reaches the tap without running it first. The settings page only offers it if the appliance reports HotButton recirculation. The tile turns itself off when the appliance stops the pump
- ✅ **Recirculation schedule switch:** the scheduled-recirculation toggle from the NaviLink app. On follows the weekly schedule, and off recirculates all the time. Off means more recirculation, not less, so leave this switch out of any "turn everything off" scene.

  The settings page only offers it on NPE2 heaters, the one family that the write has been tested on, and only if the heater runs a recirculation pump itself (not None or HotButton). It's meant for a heater set to Weekly. The NaviLink app shows the toggle in Always and Intelligent too, and the write has been tested in both: it changes neither the heater's setting nor the week. Intelligent repeats a week it learned, so the toggle probably works there as well. But nobody has seen yet what the pump does in Intelligent when the toggle is off.

  The plugin reads the schedule and writes it back unchanged. If it can't read the schedule exactly, it sends nothing
- ✅ **Fault sensor:** a contact sensor that opens when the appliance reports an error code, so HomeKit can notify you. The code and sub-code go to the log once each time the code changes (`error 12.3`, then `fault cleared`)
- ✅ **Temperature sensors:** hot water in and out, and heating flow and return, as two separate choices. You don't get the heating pair on a water heater, because it has no heating loop. If the appliance doesn't report a temperature, that sensor disables itself and shows No Response
- ✅ **Outdoor temperature sensor,** if your installation has an outdoor probe for weather compensation
- ✅ The plugin works out the appliance family from `unitType`, so it knows what the appliance can do from the hardware, and doesn't guess from the model number
- ✅ You only get a heating loop if the family, the commissioning flag and the installer's setpoint limits all agree. A water heater that fills its heating fields with placeholders doesn't get a thermostat

### Reliability

- ✅ **Push, not polling.** If you change something in the NaviLink app or at the wall controller, HomeKit shows it in about a second. Some gateways only answer the client that asked, for example the one of an NPE-240A2. There, the plugin watches what the gateway answers to the app on the same account, or if it can't see that, the commands that the app sends. So the change arrives in a few seconds. The poll is only there in case a push gets lost
- ✅ **A rejected password is never retried.** The session stops, and the log says `NaviLink rejected the email address or password; sign-in stopped`
- ✅ **PagerDuty signals** (`options.pagerdutySignals`, off by default): `fault.<name>` when an appliance reports an error code, with the name of that appliance from the config, and `auth-failed` when NaviLink rejects the account and the plugin stops signing in
- ✅ **Credentials are renewed on a timer,** a few minutes before they expire. The plugin doesn't log this as an outage, and the tiles stay up to date
- ✅ **A connection doesn't prove that the appliance is there.** Every reading carries the time it was taken. When it gets too old, the tiles show No Response. The log says `not reporting` once, and `reporting again` when the appliance is back
- ✅ **State:** the tiles show No Response until the plugin has actually read the appliance, and never a value that it can't confirm. After a quick restart, the last reading is used until the first live one arrives, so the Home app doesn't show 32 °F
- ✅ **You don't lose your rooms.** If the config is broken, the plugin turns the platform off but doesn't unregister anything (`platform disabled; cached accessories kept`). If it can't read one entry, the tiles of that entry stay at No Response and aren't removed
- ✅ **You can see when a command didn't happen.** If a write failed, a setting refused it, or it couldn't be sent, the Home app shows an error and the tile keeps its real state
- ✅ Commands to one gateway leave at least a second apart. If several arrive together, the plugin queues them and doesn't send them all at once. When the cloud answers `failCode 2`, the log says `rate limited` and the plugin pauses. The pause goes on even if the credentials are renewed in the meantime
- ✅ When the plugin reconnects, it waits longer after each failure, with some randomness, and never less than a minimum or more than a maximum. If a session drops right after connecting, the wait keeps growing, so the plugin doesn't sign in again every second or two. When a connection really drops, the log says so once, then `reconnect in Ns`
- ✅ A REST circuit breaker for longer cloud outages. While it's open, sign-in attempts fail right away and nothing is sent. After a cooldown, a single request tests whether the cloud is back. The log shows `Circuit breaker CLOSED -> OPEN` (warn) and `HALF_OPEN` / `CLOSED` (info). Reading the firmware version never opens it.
- ✅ An accessory's identity is `{gateway MAC}:{channel}:{kind}`, never the address or the name. So nothing about your network or your names can detach a tile
- ✅ The plugin finds cached accessories again by their identity and never replaces them, so their rooms, scenes and automations stay
- ✅ If the plugin can't use the configuration, it turns the platform off and keeps every accessory registered. It deletes nothing
- ✅ The plugin checks each appliance entry separately. It skips a bad one with a warning, the others carry on, and the tiles of the bad one are kept
- ✅ Read-only mode: every accessory shows its state, and the plugin never sends a command (`readOnly; write ignored`)
- ✅ Power-off guard, on by default, because the power of a combi controls central heating as well as hot water (`power-off disabled (allowPowerOff is off)`)
- ✅ Accessory name prefix (`options.accessoryPrefix`): one word or phrase that every HomeKit tile starts with. It doesn't change the identity of an accessory
- ✅ Optional diagnostics (`options.diagnosticsInterval`, default 0 / off): a regular health line (`Health: healthy | devices n/n | mqtt live | api p50/p95 (req, err)`). It adds `breaker OPEN` / `breaker HALF_OPEN` only when the REST circuit isn't closed. You can also get each report as JSON (`options.structuredLogs`)
- ✅ The plugin removes secrets from every log line, by field name and by shape, so a token can't leak from a response that nobody expected
- ✅ HomeKit serial numbers are random values, never the gateway MAC. If a configured name contains the MAC, the plugin masks it before it reaches a tile or the log
- ✅ Network calls have limits: a time limit for connecting, a time limit overall, a maximum response size, and a maximum MQTT packet size

### Quality

- ✅ **Strict TypeScript,** with `noUncheckedIndexedAccess` and type-aware lint
- ✅ **Tested:** a Jest suite that checks behaviour against fixtures recorded from real hardware. One of the tests fails the build if anything that identifies somebody gets into them
- ✅ **No analytics:** the plugin only talks to Navien's own service
- ✅ **One runtime dependency,** Homebridge's own UI helper. The MQTT client is a small codec in this repository, not a `mqtt.js` dependency tree
- ✅ A settings page in the Homebridge UI that signs in and lists your appliances, and a plain `config.schema.json` form
- ✅ Homebridge v2.0+ support
- ✅ Node.js 22, 24 and 26 support

## Not built yet

These are planned, in roughly this order. None of them has a date:

- ⏳ The recirculation setpoint (`0x02000007`), which isn't implemented yet
- ⏳ A "warming up" recirculation mode, the third value that `onDemand` takes
- ⏳ Hot water flow as a sensor, so that "someone is running a shower" can trigger an automation. This needs a HomeKit service that looks acceptable in the Home app
- ⏳ Gas usage, once there's a way to show a total that keeps growing so that it makes sense in the Home app
- ⏳ One summary accessory for a cascade, where several appliances are behind one gateway
- ⏳ The names of fault codes in the log, so you don't have to look up the number in the manual

## Not planned

- ❌ **Editing weekly schedules and programmes.** The NaviLink app does this properly, and HomeKit can't show a schedule. A second schedule would disagree with the app, and that's worse than having none. You can already turn the schedule on or off, see above.
- ❌ **Commissioning, DIP switches and installer settings.** They're in the protocol, but this plugin only reads them. A home-automation plugin shouldn't write them
- ❌ **Descaling and maintenance reminders.** They belong where the service history is
- ❌ **A local-only mode.** A NaviLink gateway has no local interface. If Navien ships one, this changes.

## Accessories per appliance

| Configuration | HomeKit service |
| --- | --- |
| `dhw` | Thermostat, heat-only. Setpoint is the DHW target; current is the outlet temperature |
| `heating` | Thermostat, heat-only. Setpoint is the flow target (the boiler's water temperature); current is the supply temperature |
| `power` | Switch |
| `recirculation` | Switch |
| `recirculationSchedule` | Switch. On follows the weekly schedule; off recirculates always |
| `fault` | ContactSensor, open on an error code |
| `dhwSensors` | Two TemperatureSensors: hot water out and in |
| `heatingSensors` | Two TemperatureSensors: heating flow and return |
| `outdoorSensor` | TemperatureSensor |

The tiles get their names from the appliance (`Boiler Hot Water`), unless you set `options.accessoryPrefix` (`Zone One Hot Water`). If two appliances share one prefix, the tile names include the appliance name too.

## Protocol surface

[PROTOCOL.md](PROTOCOL.md) describes what the NaviLink cloud actually does.

## Architecture

[DEVELOPMENT.md](../DEVELOPMENT.md) explains how to build and test the plugin, and how to add a capability.
