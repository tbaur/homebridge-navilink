# homebridge-navilink: detailed documentation

Everything the [README](../README.md) summarises, in full.

## Table of Contents

- [Scope](#scope)
- [Supported devices](#supported-devices)
- [Accessories in detail](#accessories-in-detail)
- [Reliability in detail](#reliability-in-detail)
- [Full configuration reference](#full-configuration-reference)
- [Accessory identity](#accessory-identity)
- [Reading the log](#reading-the-log)
- [Apple Shortcuts](#apple-shortcuts)
- [Roadmap](#roadmap)
- [PagerDuty](#pagerduty)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [Quality](#quality)
- [More](#more)

## Scope

This plugin exposes the parts of a Navien appliance that HomeKit can express as a tile, a scene, an automation or a spoken command. That set is smaller than the protocol, on purpose. It talks to the North American NaviLink stack (`nlus`) only.

Scheduling is the clearest example. The appliance has a weekly programme and the protocol has a command to set it, but HomeKit has no way to render a schedule and no vocabulary for one. A second scheduler would disagree with the one in the NaviLink app. That is worse than not having it. What HomeKit *can* express is the app's on/off toggle for that schedule, so that is offered as a switch, and the schedule's contents are never edited here.

HomeKit is good at noticing. The NaviLink app is not. A contact sensor that opens when the boiler faults will tell you before the shower does.

## Supported devices

Any Navien appliance that the NaviLink app controls. The cloud interface is the same for all of them; what differs is which capabilities an appliance reports.

| Verified against | Notes |
| --- | --- |
| **NCB-240E (NG)** | Combi: hot water and space heating, firmware 4352 |
| **NHW700-199AE** | Tankless water heater, family NPN: hot water and the recirculation button, firmware 4352. Reported by a user |

Other families are decoded from the same table the NaviLink app uses and are expected to work, but nobody has confirmed them here:

| Family | Expected |
| --- | --- |
| **NPE, NPE2** | Tankless water heaters, like the NPN above. Hot water only; the heating thermostat and the heating flow and return sensors disable themselves |
| **NCB-H** | Combi with a buffer tank |
| **NHB** | Boiler. Space heating only |
| **NFB, NFC** | Boilers with hot water and space heating |
| **NVW** | Water heater with a tank |

If yours is not listed, it will most likely work. Please open an issue with the output of `node scripts/capture-fixture.js --redact` either way, so the table can say so with confidence.

## Accessories in detail

Each tile is named from the appliance (`Boiler Hot Water`) unless you set `options.accessoryPrefix`. Then every tile uses that stem instead (`Zone One Hot Water`). Two appliances on one prefix keep the appliance name in the tile so Siri can tell them apart.

### Hot water thermostat (`dhw`)

A heat-only HomeKit thermostat.

- **Target temperature** is the DHW setpoint, clamped to the range your installer configured, which the appliance reports as `setupDHWTempMin` and `setupDHWTempMax`
- **Current temperature** is the outlet temperature, which is what is actually coming out
- **Current state** shows Heating while the appliance is powered, Off when it is not. There is no per-demand enable for hot water on the families this plugin supports, so the tile cannot show a draw in progress

Setting it to **Off is declined unless `options.allowPowerOff` is on.** On a combi that would stop central heating too, so the request is refused: the Home app says that it did not work, the tile stays at Heat, and the log explains it once. A scene that turns everything off reports the same for this tile. With the option on, Off on this tile powers the whole appliance down, the same as the power switch. Setting it to Heat while the appliance is off turns the unit on, including the heating side.

After you switch either thermostat between Off and Heat, the mode holds where you put it for up to 10 seconds, until a status frame confirms the change. The appliance's first frame after a command can still show the state from before it.

Dragging the slider sends one command. Writes are coalesced over a short window. The dial stays where you left it until the appliance confirms. If nothing confirms it within ten seconds, the dial goes back to the setpoint the appliance last reported. A setpoint outside the installer's range snaps to the limit, so you can see the clamp.

### Heating thermostat (`heating`)

A heat-only HomeKit thermostat for the **space-heating flow temperature**. This is the boiler's water temperature, not a room thermostat.

It sets how hot the water going to your radiators or underfloor loop is. Your existing room thermostat still decides *when* heat is called for. Raising this makes the house warm up faster and costs more. Lowering it is usually the efficiency win people are after.

- **Target temperature** is the flow setpoint, clamped to `setupHeatTempMin` and `setupHeatTempMax`
- **Current temperature** is the supply temperature
- **Off** disables the space-heating loop, which is a real thing the appliance supports and is not the same as switching it off

Off by default in configuration. An appliance with no heating loop disables this accessory on its first status frame and logs `no heating loop`.

### Power switch (`power`)

The appliance's own power state.

Switching it **on** works. Switching it **off** is refused unless `options.allowPowerOff` is on. The Home app then says that it did not work, and the first refusal logs `power-off disabled (allowPowerOff is off)`. The guard exists because "turn off the water heater", said to Siri or swept up by a scene that turns everything off, would stop central heating in a house that may be empty and freezing.

Like the recirculation switch, it holds where you put it for up to 10 seconds after a press, until a status frame confirms the change.

### Recirculation switch (`recirculation`)

Starts the on-demand hot water recirculation pump, so hot water reaches a distant tap without running it first. The appliance runs the pump for a fixed period and then stops; the tile turns itself off when that happens.

The appliance's first status frame after a press can still show the state from before it. For up to 10 seconds after a press, the tile ignores a frame that disagrees and stays where you put it, until a frame confirms the press. If none does, it shows what the appliance last reported.

The settings page offers this only where the appliance reports HotButton recirculation (`onDemandUse` or `recirculationUse` reads `1`). That leaves out an appliance with no pump, and one whose pump it runs itself, such as an NPE-240A2 set to Always, Intelligent or Weekly, where a HotButton press is ignored. If you configure it by hand on such an appliance, it disables itself and logs `no HotButton recirculation`.

### Recirculation schedule switch (`recirculationSchedule`)

The NaviLink app's scheduled-recirculation toggle, with the same meaning. **On**: the pump follows the weekly schedule you set in the app. **Off**: it recirculates all the time. Useful for "always hot" while guests are staying, then back to the schedule, without opening the app.

**Off is not "save energy".** It is the app's meaning, kept on purpose so the tile and the app never disagree: off means the pump runs all the time. Leave this switch out of any "turn everything off" or "leaving home" scene, or such a scene will start recirculating around the clock.

The schedule's contents are never edited. The protocol has no command for the toggle alone: the write that flips it carries the whole week. So each change reads the schedule from the appliance, checks it is complete and well formed, and sends it back unchanged with only the toggle flipped. Each press also asks the heater to describe itself again first, because the recirculation setting can be changed at the heater at any time. A schedule answer is taken only if it answers that press's own read (matched by `sessionID`), so a late answer to an earlier read, which might predate an edit in the app, is never written back. A field the plugin does not recognise anywhere in the schedule is a reason to refuse, not to drop it. If the schedule cannot be read exactly, nothing is sent, the Home app says that it did not work, and the log says why (`schedule change failed: weekly schedule did not arrive; nothing sent`). If the schedule is saved in the NaviLink app while a press is reading it, the press sends nothing and says so (`another client wrote the schedule during this press; nothing sent`), because the week it read may be the one that save replaced; press again. A press for the state the tile already shows is checked too, because the app may have changed it since: the plugin reads the schedule and writes nothing if it is already right. Presses made in quick succession are written one at a time, and the last one wins. Like the other switches, a press holds the tile for a few seconds until the appliance agrees.

**For an NPE2 heater whose recirculation is a pump it runs itself: Always, Intelligent or Weekly.** The write replaces the whole week, and it has only been tested on an NPE-240A2, so no other family is sent one; a capture from another family is welcome. The settings page offers it on an NPE2 whose recirculation is a pump it runs itself (`onDemandUse: 3`): Internal (through the heater only) or External (through a loop around the house), and whether or not a separate pump is connected to its PCB. It is not offered for None or HotButton or on other families; configured by hand on such a heater, it logs `not available: needs an NPE2 heater with recirculation set to Always, Intelligent or Weekly` once, reads as No Response, and sends nothing. The heater does not report whether that pump is set to Always, Intelligent or Weekly: every frame the cloud sends is the same in all three, and the NaviLink app looks the same in all three too, its schedule toggle included. So the plugin cannot hide the switch in any of them. It has been tested in all three on an NPE-240A2: each write was accepted, the heater stayed on the setting chosen at its panel, and the week in the app was unchanged. What the toggle means depends on the setting:

- **Weekly:** on follows the schedule you set in the app; off recirculates all the time. Confirmed on an NPE-240A2.
- **Intelligent:** Navien's user guide says the heater will "detect DHW use for a week and repeat the detected cycle". That is a weekly schedule of its own making, so the toggle presumably turns it on and off as it does in Weekly. The schedule the plugin reads and writes back here is the one the app shows, and it is left unchanged. Not yet observed: what the pump does with the toggle off.
- **Always:** the setting already recirculates all the time, so the toggle is expected to make no difference to the pump. Flipping it changes neither the setting nor the schedule.

Tick it if yours is set to Weekly. In Intelligent it is safe and expected to work the same way; if you watch what the pump does with it off, please open an issue with what you see. Attach only redacted output (`node scripts/capture-fixture.js --redact`), never a raw capture or your NaviLink email or password: see [Reporting Bugs](../CONTRIBUTING.md#reporting-bugs).

Its state comes from `weeklyControl`. The HotButton switch's check (`onDemandUse: 1`) is a different setting, which is why that switch is not offered on a heater in a pump mode.

### Fault sensor (`fault`)

A ContactSensor that reads **open** when the appliance reports a non-zero error code, and closed otherwise. Contact sensors are the right shape for this because the Home app will notify on them without any setup.

The code and sub-code go to the log once per change (`error 12.3`, then `fault cleared`). Look the number up in your installation manual; naming them in the plugin is on the [roadmap](#roadmap).

Paging this condition through homebridge-pagerduty does not require this tile. See [PagerDuty](#pagerduty).

### Temperature sensors (`dhwSensors`, `heatingSensors`)

Two ticks, two sensors each:

| Option | Sensor | Field |
| --- | --- | --- |
| `dhwSensors` | Hot Water Out | `avgOutletTemp`, else the unit's `currentOutletTemp` |
| `dhwSensors` | Hot Water In | `avgInletTemp`, else the unit's `currentInletTemp` |
| `heatingSensors` | Heating Flow | `avgSupplyTemp`, else the unit's `currentSupplyTemp` |
| `heatingSensors` | Heating Return | `avgReturnTemp`, else the unit's `currentReturnTemp` |

Each one disables itself and reports No Response if the appliance does not report it (`no outlet temp`, `no inlet temp`, `no flow temp`, `no return temp`).

A reading of exactly 0 °C (32 °F) counts as no reading, because water at 0 °C is ice. An NCB-240E has been seen sending 32 in the channel averages while firing, with the real readings in its unit entry, so a sensor whose average is missing or 0 °C reads the unit's own value instead. If neither has a reading, a sensor that was reporting keeps its last reading for as long as a live reading counts as current (three poll intervals), instead of dropping out.

After a sign-in, the settings page does not offer the heating pair on a water heater (NPE, NPE2, NPN, NVW and their cascades). A water heater has no heating loop, and the values it sends in those fields are placeholders, so the plugin ignores them even if the pair is turned on by hand: both sensors report No Response and the log says `no heating loop on a water heater`. The flow-and-return pair is genuinely useful on a boiler or combi: the difference between them is how much heat the system is actually delivering.

Before version 1.2.0 one option, `temperatureSensors`, turned on all four. A configuration that still has it keeps all four sensors for any pair whose own key is absent. The settings page writes `dhwSensors` and `heatingSensors` in its place the next time it is opened.

### Outdoor sensor (`outdoorSensor`)

The outdoor probe, on an installation with one fitted for weather compensation. Most do not have one, which is why this is separate from the four above and off by default.

An appliance with no probe reports `0`. The plugin treats that as absent, not as 0 °F, and logs `no outdoor sensor`. The heuristic is wrong for an installation that really is at 0 °F. The trade is deliberate: a missing sensor is common, an exact zero is rare, and a permanent hard freeze in the Home app is worse than a missing tile.

## Reliability in detail

**Push, not polling.** The plugin subscribes to the gateway's own topics, not only to answers addressed to itself. On an NCB-240E a setpoint changed in the NaviLink app or at the wall controller therefore reaches HomeKit in about a second. Some gateways, an NPE-240A2's among them, send their answers only to the client that asked; there the plugin also watches the answers the gateway sends the app on the same account, so a change made in the app arrives in a few seconds, and the plugin asks once more a few seconds later in case that answer was out of date. A change made from another NaviLink account shows up as the app's command, and then the plugin asks for status itself five seconds later, and again five seconds after that in case the first answer was out of date. The poll interval is a backstop for a push that was missed, not the normal path.

**A rejected password is fatal, once.** NaviLink answers a wrong password with HTTP 200 and the error in the body. A plugin that checks the status code treats that as transient and retries every few seconds until the account locks. This one decides on whether a token came back, stops for good on a rejected credential, and logs `NaviLink rejected the email address or password; sign-in stopped`. Any error it does not recognise stays retryable.

**Credentials are renewed on a clock.** The AWS credentials behind the MQTT connection are temporary and there is no working refresh endpoint, so the plugin signs in again from the top a few minutes before they expire. That close is expected: the tiles stay current and the log stays at debug. A brief reconnect at a time we choose is better than an expiry we do not control at three in the morning.

**A connected socket is not a live appliance.** The broker will hold a connection open for a gateway that has gone offline. Observations carry the time they were taken. One older than three poll intervals stops being reported as current: the tiles go to No Response instead of showing yesterday's setpoint, and the log says `Boiler: not reporting; No Response until it does` once, then `Boiler: reporting again` when it is back.

**State is No Response** until the appliance has actually been read, and not a value it cannot confirm. That includes a setpoint you just dragged to: it is shown while the write is settling, and not once the appliance is out of reach. HomeKit has no event for No Response, so a controller sees it on its next read.

**A restart does not show 32 °F.** When the Home app loads its accessory list, HAP-NodeJS answers 0 °C, which the app shows as 32 °F, for any temperature it cannot read, not No Response. So the plugin keeps each appliance's last reading in the accessory cache. After a restart that reading answers reads until the first live frame, and only while it is younger than three poll intervals, the same limit a live reading has. Writes never use it: a setpoint or switch change waits for a live reading. After a longer stop, or while the cloud cannot be reached, there is no reading to give, and the Home app can still show 32 °F for a few seconds until the appliance reports.

**Never loses your rooms.** A broken config disables the platform without unregistering anything (`platform disabled; cached accessories kept`). If only part of `devices` cannot be read, the rest keeps working, and tiles that may belong to the unreadable part stay at No Response until you fix it (`keeping ... at No Response until the device settings above are fixed`). Their rooms, scenes and automations are kept.

**A command that did not happen says so.** When a command fails, is refused by a setting, or cannot be sent because the appliance has not been heard from, the Home app shows an error and the tile keeps its real state. If the cloud takes longer than 2.5 seconds, HomeKit is answered first, and the tile goes back if the command then fails. A command for the state a tile already shows is sent anyway, because someone may have used the wall controller or the app since the last reading.

**Control is rate-limited, and the cloud's own limit is honoured.** Commands to one gateway leave at least a second apart. Commands that arrive together, from a scene that touches several tiles, are queued in order, not sent together. When the cloud refuses one for arriving too soon, the log is `rate limited` and the plugin pauses for 30 seconds. It does not keep sending to a channel that is already refusing, and a credential refresh in the middle of that pause does not cut it short.

**Backoff has jitter.** Reconnects use exponential backoff with full jitter above a one-second floor, to a five-minute ceiling, so a regional outage does not produce a synchronised stampede when it ends. A session has to stay up for a minute before a drop starts the backoff from the beginning again. A broker that accepts the connection and then drops it at once therefore gets longer and longer gaps, not a sign-in every second or two. A real drop logs the close, then `reconnect in Ns`, then `Publish-subscribe (mqtt) recovered` when the session is up again.

**A configured gateway the account does not list is a configuration problem.** The log says `session failed: the account has no gateway matching any configured device; check each appliance id in the settings` once. The plugin keeps retrying, in case the cloud briefly returned a short list, but backs off to half an hour rather than five minutes.

**REST outages fail fast.** After five connection or protocol failures in a minute, the REST circuit breaker opens (`Circuit breaker CLOSED -> OPEN` at warn). Sign-in is not sent again until a cooldown, then a single probe: `HALF_OPEN` and `CLOSED` at info if the cloud answers. A rejected password does not trip it, and a firmware read does not either. MQTT stays on the session reconnect loop.

## Full configuration reference

Only one `NaviLink` platform block is supported. It can hold as many appliances as the account owns.

### Platform options

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `platform` | string | — | Must be `NaviLink` |
| `name` | string | `NaviLink` | Shown in the Homebridge log |
| `email` | string | — | Your NaviLink account address |
| `password` | string | — | Your NaviLink password |
| `options.statusIntervalSec` | integer | `120` | Backstop refresh, 30–3600. Clamped with a warning if out of range |
| `options.readOnly` | boolean | `false` | Report everything, send nothing |
| `options.allowPowerOff` | boolean | `false` | Let HomeKit switch the appliance off |
| `options.diagnosticsInterval` | integer | `0` | Health heartbeat in the log, in seconds. `0` is off; otherwise `30`–`3600` |
| `options.structuredLogs` | boolean | `false` | With diagnostics, also emit each report as JSON |
| `options.accessoryPrefix` | string | *(blank)* | HomeKit names become `Prefix Hot Water`, `Prefix Heating`, and so on. Blank uses each appliance's name. Two appliances with the same prefix keep the appliance name in the tile so Siri can tell them apart |
| `options.pagerdutySignals` | boolean | `false` | Write `fault.<name>` and `auth-failed` to homebridge-pagerduty. See [PagerDuty](#pagerduty) |

A trailing space on the password is trimmed. A password manager will happily paste one. The trim is mentioned once in the log. Without that, the cloud rejects a password that looks right and the failure is unexplainable.

### `devices[]` entries

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | string | — | `{12 hex}:{channel}`, written by the settings page |
| `name` | string | — | The appliance's name. Accessories are named from it unless `options.accessoryPrefix` is set |
| `channel` | integer | `1` | Channel on the gateway. A cascade uses one per appliance |
| `dhw` | boolean | `true` | Hot water thermostat |
| `heating` | boolean | `false` | Space-heating thermostat |
| `power` | boolean | `false` | Power switch |
| `recirculation` | boolean | `false` | Recirculation switch |
| `recirculationSchedule` | boolean | `false` | Recirculation schedule switch: on follows the schedule, off recirculates always |
| `fault` | boolean | `false` | Fault contact sensor |
| `dhwSensors` | boolean | `false` | Hot water in and out sensors |
| `heatingSensors` | boolean | `false` | Heating flow and return sensors. Only for an appliance with a heating loop |
| `outdoorSensor` | boolean | `false` | Outdoor probe |

Hot water is the only one on by default. Everything else is opt-in, including space heating.

### A complete example

```json
{
  "platforms": [
    {
      "platform": "NaviLink",
      "name": "NaviLink",
      "email": "you@example.com",
      "password": "your-navilink-password",
      "options": {
        "statusIntervalSec": 120,
        "readOnly": false,
        "allowPowerOff": false
      },
      "devices": [
        {
          "id": "a1b2c3d4e5f6:1",
          "name": "Boiler",
          "channel": 1,
          "dhw": true,
          "heating": true,
          "power": true,
          "recirculation": false,
          "fault": true,
          "dhwSensors": true,
          "heatingSensors": true,
          "outdoorSensor": false
        }
      ]
    }
  ]
}
```

That produces eight accessories: two thermostats, a power switch, a fault sensor and four temperature sensors. Leave `options.accessoryPrefix` unset unless you want one stem on every tile. Leave `options.diagnosticsInterval` at `0` unless you want a periodic `Health:` line.

## Accessory identity

An accessory's identity is `{gateway MAC}:{channel}:{kind}`, hashed into its HomeKit UUID.

Nothing about your account, your network or your naming is in it. That is the point: renaming an appliance, changing `options.accessoryPrefix`, moving house, changing router or re-pairing the gateway all leave your tiles attached to their rooms, scenes and automations.

**Changing `id` by hand detaches everything.** HomeKit treats the result as new hardware, in no room, in no automation. The settings page writes `id` for you; there is no reason to edit it.

Serial numbers shown in the Home app are opaque generated values, not the gateway MAC. The Home app displays them, so they end up in screenshots and bug reports.

## Reading the log

Startup, in order. The first lines come before sign-in; the rest arrive as the cloud answers:

```
adding Boiler Hot Water
adding Boiler Heating
1 appliance(s), 2 accessory(ies)
Boiler firmware 4352
Publish-subscribe (mqtt) up
Boiler channel 1 family=NCB
```

`family=` is once, when the gateway first describes the channel. A later channelinfo (poll, reconnect, credential refresh) stays at debug.

`adding` and `removing` name each accessory, the same way the other plugins in this family do. A rename is a line of its own (`Boiler Hot Water is now named Downstairs Hot Water`). That keeps the tile in its room; a remove-and-add would not.

The account address is debug only, and masked. Appliance lines use the name you configured. A gateway with no name is logged as `gateway …E5F6` (last four of the MAC), only as a fallback. A configured name that contains the gateway's own address is masked the same way, with one warning at startup.

A HomeKit write that was accepted:

```
Boiler Hot Water: SET 120°F
```

(The number and unit are whatever the appliance speaks. A Celsius unit would log `SET 49°C`.)

A write that was declined by a rule rather than by the appliance:

```
Boiler Hot Water: readOnly; write ignored
```

A write that failed. The Home app shows an error for it too:

```
Boiler Power: power failed: the appliance is not connected
Boiler Power: power change not sent; no reading from the appliance yet
```

An outage, and its recovery. Every outage warns on the way in so that it gets a matching line on the way out; without one, a log shows the cloud failing and never recovering:

```
NaviLink broker closed the connection (code 1006)
reconnect in 2s
Publish-subscribe (mqtt) up
Publish-subscribe (mqtt) recovered
```

A continuing outage repeats at most hourly, at debug in between.

One appliance going quiet while the connection stays up, and coming back:

```
Boiler: not reporting; No Response until it does
Boiler: reporting again
```

A REST cloud outage, as opposed to a broker drop:

```
Circuit breaker CLOSED -> OPEN
reconnect in 30s
Circuit breaker OPEN -> HALF_OPEN
Circuit breaker HALF_OPEN -> CLOSED
```

The OPEN line is the warn. While the breaker is open, sign-in is not sent. Diagnostics, if on, add `breaker OPEN` to the heartbeat until the probe succeeds.

A credential refresh is not an outage. The plugin closes the socket itself a few minutes before the AWS credentials expire, signs in again, and the tiles stay current. That is debug only. `family=`, firmware and `Publish-subscribe (mqtt) up` do not repeat at info.

### Diagnostics (optional)

Set `options.diagnosticsInterval` to a value between `30` and `3600` seconds to turn on an opt-in health heartbeat. It is **off by default** (`0`) and is **logs only — nothing is exposed in HomeKit**. It reads in-memory state; it never makes a network call.

It pairs with `options.structuredLogs: true`, which adds a JSON line next to the human one.

```
Health: healthy | devices 1/1 | mqtt live | api p50 80ms p95 120ms (req 3, err 0)
```

When the REST breaker is not closed, it appears on that line:

```
Health: degraded [circuitBreakerOpen] | devices 1/1 | breaker OPEN | mqtt connecting | api p50 80ms p95 120ms (req 3, err 5)
```

| `msg` | Level | When |
| --- | --- | --- |
| `diagnostics.start` / `diagnostics.stop` | info | Boot and shutdown, with a redacted config echo |
| `health` | info | Every `diagnosticsInterval` seconds |
| `health.degraded` / `health.recovered` | warn / info | When the rollup flips |

Health is `degraded` when the MQTT session has been down for more than a minute, the account was rejected, the REST circuit breaker is open or probing (`circuitBreakerOpen`), or recent REST calls are failing at a high rate. A non-CLOSED breaker also appears on the human line as `breaker OPEN` or `breaker HALF_OPEN`. Counters on a `health` line are per-interval deltas; the start/stop snapshots are session totals. Credentials, appliance names and the accessory prefix are never in the JSON (the prefix is a boolean: set or not).

## Apple Shortcuts

Everything here is an ordinary HomeKit accessory, so it works in Shortcuts and in Home automations without anything special.

Combinations worth knowing:

- **"Set hot water to 49"**: a spoken command the NaviLink app cannot offer
- **Fault sensor → notification**, which is the single most useful thing here. You find out the boiler has stopped when it stops, not when the shower runs cold
- **Away scene lowers the heating flow temperature.** That is cheaper and safer in winter than switching heating off entirely
- **Recirculation on a morning schedule**, so the tap is hot when you get up, without the pump running all night
- **Heating flow and return into a chart**, via any accessory-logging app, which shows how hard your system is working

## Roadmap

In rough order, matching [FEATURES.md](FEATURES.md#not-built-yet):

1. Recirculation setpoint (`0x02000007`)
2. A "warming up" recirculation mode, the third value `onDemand` takes
3. Hot water flow as a sensor, so "someone is showering" can trigger an automation
4. Gas usage, once there is a way to present a cumulative counter that the Home app does not render as nonsense
5. A cascade-aware summary accessory
6. Fault-code names in the log instead of a number to look up

Editing weekly schedules, commissioning settings and descaling reminders are [not planned](FEATURES.md#not-planned).

## PagerDuty

This plugin can page through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when something needs attention. It needs Node 22.13 or later.

1. Turn on **Send Signals to PagerDuty** (`options.pagerdutySignals`) in this plugin's settings.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-navilink to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step and what else you can set for each signal.

Each condition below then opens a PagerDuty alert while it is present, and resolves it when it clears.

| Signal | Severity | Active when |
| --- | --- | --- |
| `fault.<name>` | critical | That appliance's latest status frame has a non-zero error code. `<name>` is the appliance's name from the configuration, in lowercase. A space, or any other character the signal store does not allow, becomes a hyphen. One signal per configured appliance, whether or not the HomeKit fault tile is on. The error code stays in the Homebridge log |
| `auth-failed` | error | NaviLink rejected the email or password and sign-in has stopped. A network failure, an open circuit breaker, or a rejected session token does not turn this on |

A fault is written when the first status frame for that appliance arrives, and again when it opens or clears. A change from one error code to another is not a new page; the code is in the Homebridge log. It is not written clear before that frame, so a restart during a lockout does not resolve the page and open it again. Shutdown does not clear a signal. Turning the setting off does: the next start writes every active signal clear, so a page does not stay open after you stop sending them. An appliance removed from the configuration is cleared on the next start with the setting on. A configuration that fails validation does not change the store.

The signal follows the name in the configuration. `NCB-240E` is `fault.ncb-240e`. Renaming the appliance clears the old signal on the next start and opens a new one. homebridge-pagerduty stores your message and severity under the signal name, so the new name starts from the defaults. Two appliances whose names reduce to the same signal get the channel appended, as in `fault.boiler.1`.

An appliance whose configured name contained its own gateway address (an earlier settings page wrote the id as the name when the name was left blank) is shown as `gateway …E5F6` instead. On the first start after that change its tiles are renamed, which keeps their rooms and automations, and its fault signal changes name once, as for any rename. If that appliance is faulted at the time, the new signal opens a new page.

## Troubleshooting

**1. "NaviLink rejected the email address or password."**
The plugin has stopped trying on purpose, so the account is not locked out. Sign in to the NaviLink app with the same credentials to confirm, then fix the password in the plugin settings and restart Homebridge.

**2. "NaviLink does not recognise that email address."**
The account does not exist. Check for a typo, and note that the plugin trims surrounding whitespace but cannot fix a wrong address.

**3. Everything shows No Response and stays that way.**
Look for `platform disabled` in the log. That means the configuration could not be read; the error above it says which part. `Circuit breaker CLOSED -> OPEN` is a cloud outage, not a config error; see 13.

**4. Accessories exist but never get a reading.**
Check the gateway shows as connected in the NaviLink app. The plugin cannot see anything the app cannot.

To see what the appliance actually sends, turn on Homebridge debug mode. Each status frame is then logged as one line, for example `Boiler: status push: power on, recirculation off, setpoint 120°F, out 113°F, in 92°F, flow -, return -`. A water probe that kept an earlier reading, or has no reading, is named again at the end of the line with the two values the frame sent for it, for example `no reading for flow (frame sent average 32, unit 0)`. The first is the channel average and the second is the unit's own reading. Those two values are what to include in an issue.

**5. The heating thermostat reports no loop.**
Look for `no heating loop` in the log. Your appliance is a water heater, or it reports `heatControl` off or an empty setpoint range, which is a combi whose heating side was never commissioned. Turn the accessory off in the settings.

**6. The heating thermostat accepts a change and nothing happens.**
Check the gateway still shows as connected in the NaviLink app, and look at the log around the write. Please open an issue with the surrounding lines if it stays stuck.

**7. The hot water thermostat will not turn the appliance off.**
By default. On a combi that stops central heating too. Turn on `options.allowPowerOff` if that is genuinely what you want: Off on the hot-water tile then powers the whole appliance down, and Heat while it is off turns it back on.

**8. `rate limited`**
The cloud rate-limits control, usually after a scene touched several tiles at once. The plugin pauses for 30 seconds; press again after that.

**9. A temperature sensor shows No Response.**
The appliance is not reporting that probe. The first observation logs which one (`no outlet temp`, `no inlet temp`, `no flow temp`, `no return temp`, `no outdoor sensor`).

**10. The outdoor sensor never works.**
Most installations have no outdoor probe. An appliance without one reports `0`, which is treated as absent (`no outdoor sensor`).

**11. Setpoints snap to a different value.**
Expected. The appliance clamps to the range your installer set, and a Fahrenheit appliance only accepts whole degrees, so HomeKit's Celsius value lands on the nearest one. The plugin adopts what the appliance reports, not what was asked for.

**12. A tile lost its room after an update.**
Should not happen; identity is stable by design. If `id` was edited by hand, that will do it. Otherwise please open an issue, because it is a bug.

**13. `Circuit breaker CLOSED -> OPEN`**
NaviLink REST is being treated as down. Sign-in is paused until the cooldown; tiles stay No Response. When the cloud answers again the log is `HALF_OPEN` then `CLOSED`. A firmware line that never arrives is not this: firmware is optional and does not trip the breaker.

**14. `Boiler: not reporting`**
The connection to NaviLink is up, but this appliance has stopped answering. Check the gateway in the NaviLink app. The tiles come back on their own with `reporting again`.

After a power cut the line can be `Boiler: has not described itself yet; asking again every 120s` instead. Homebridge came back before the appliance's gateway did. The plugin keeps asking, and the tiles start working when it answers.

**15. `the account has no gateway matching any configured device`**
Every configured `id` names a gateway that the account does not list. Sign in on the settings page to rewrite the ids, or check that the appliance is still on this NaviLink account.

**16. It all stops when the internet does.**
There is no local interface on a NaviLink gateway. Nothing can be done about this from here.

## Security

The plugin needs your NaviLink password and stores it in the Homebridge configuration file, as every Homebridge credential is stored. It is never written to the log, never placed in an accessory's cache, and redacted from anything the plugin prints, by field name and by shape. An unfamiliar response that carries an unexpected token is still redacted.

See [SECURITY.md](../SECURITY.md) for the detail, including what a raw capture contains and why the fixtures here are pseudonymised.

## Quality

- **Strict TypeScript,** with `noUncheckedIndexedAccess` and type-aware lint; warnings are failures
- **Tested:** a behavioural Jest suite against fixtures recorded from real hardware, gated at 80% of statements, with a guard that fails the build if a MAC address, email or token that is not the documented example appears in `tests/fixtures/`
- A CI step that rejects credential-shaped strings in the docs, source, tests, fixtures, schema, settings UI, scripts, `dist/` and workflow files. Tests that need a credential's shape assemble it at runtime (`tests/helpers/secrets.ts`), so no committed file holds one
- `npm audit` on every PR, runtime dependencies at moderate and the full tree at high, and the runtime audit again before each publish; OSV-Scanner on the full tree, on every PR, on every push to `main`, and weekly
- **No analytics:** nothing is sent anywhere except Navien's own service
- **One runtime dependency:** Homebridge's own UI helper. The MQTT client is a small in-repo codec, not a `mqtt.js` dependency tree

## More

- [Features](FEATURES.md)
- [Protocol reference](PROTOCOL.md)
- [Development](../DEVELOPMENT.md)
- [Security policy](../SECURITY.md)
- [Contributing](../CONTRIBUTING.md)
