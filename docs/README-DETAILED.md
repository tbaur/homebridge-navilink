# homebridge-navilink: detailed documentation

The [README](../README.md) has the short version. This page has all the details.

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

This plugin gives you the parts of a Navien appliance that work well in HomeKit: as a tile, a scene, an automation or a spoken command. The protocol can do more than that, and we leave the rest out on purpose. The plugin only works with the North American NaviLink service (`nlus`).

The weekly schedule is the best example. The appliance has one, and the protocol has a command to set it, but HomeKit has no way to show or edit a schedule. A second schedule would disagree with the one in the NaviLink app, and that's worse than not having it. What HomeKit *can* show is the app's on/off toggle for that schedule. So you get that toggle as a switch, and the plugin never edits what's in the schedule.

HomeKit is good at telling you that something happened, and the NaviLink app isn't. With a contact sensor that opens when the boiler has a fault, you know about it before your shower goes cold.

## Supported devices

The plugin is made for any Navien appliance that the NaviLink app controls. The cloud interface is the same for all of them. The difference is in what each appliance reports that it can do.

| Verified against | Notes |
| --- | --- |
| **NCB-240E (NG)** | Combi: hot water and space heating, firmware 4352 |
| **NHW700-199AE** | Tankless water heater, family NPN: hot water and the recirculation button, firmware 4352. Reported by a user |

For other families, the plugin uses the same table as the NaviLink app. We expect them to work, but nobody has confirmed them here:

| Family | Expected |
| --- | --- |
| **NPE, NPE2** | Tankless water heaters, like the NPN above. Hot water only. The heating thermostat and the heating flow and return sensors disable themselves |
| **NCB-H** | Combi with a buffer tank |
| **NHB** | Boiler. Space heating only |
| **NFB, NFC** | Boilers with hot water and space heating |
| **NVW** | Water heater with a tank |

If yours isn't listed, it'll most likely work. Either way, please open an issue with the output of `node scripts/capture-fixture.js --redact`, so that we can add it to the table. Read the output before you post it. [Reporting a bug](../scripts/README.md#reporting-a-bug) says what's still in it.

## Accessories in detail

Each tile gets its name from the appliance (`Boiler Hot Water`). If you set `options.accessoryPrefix`, every tile starts with that instead (`Zone One Hot Water`). If two appliances share one prefix, the tile names include the appliance name too, so that Siri can tell them apart.

### Hot water thermostat (`dhw`)

A HomeKit thermostat that can only heat.

- **Target temperature** is the hot water setpoint. You can only set it within the range that your installer configured, which the appliance reports as `setupDHWTempMin` and `setupDHWTempMax`
- **Current temperature** is the temperature at the outlet, so it's the water that's actually coming out
- **Current state** shows Heating while the appliance is on, and Off when it isn't. On the families that this plugin supports, hot water can't be turned on and off separately, so the tile can't show whether somebody is using hot water right now

**The plugin refuses to set it to Off unless `options.allowPowerOff` is on.** On a combi, that would stop central heating too. The Home app says that it didn't work, the tile stays at Heat, and the log explains it once. A scene that turns everything off gives the same error for this tile.

If you turn `options.allowPowerOff` on, Off on this tile powers the whole appliance down, just like the power switch. If you set the tile to Heat while the appliance is off, the whole unit turns on, including the heating side.

When you switch either thermostat between Off and Heat, the tile stays where you put it for up to 10 seconds, until a status frame confirms the change. It does that because the appliance's first frame after a command can still show the old state.

If you drag the slider, the plugin waits a moment and sends one command with the last value. The dial stays where you left it until the appliance confirms it. If nothing confirms it within ten seconds, the dial goes back to the setpoint that the appliance last reported. If you choose a setpoint outside the installer's range, the dial jumps to the limit, so you can see what was really set.

### Heating thermostat (`heating`)

A HomeKit thermostat for the **space-heating flow temperature**. It can only heat. This is the temperature of the boiler's water, not a room thermostat.

It sets the temperature of the water that goes to your radiators or underfloor loop. Your existing room thermostat still decides *when* the house needs heat. If you raise the flow temperature, the house warms up faster and heating costs more. If you want to save energy, lowering the flow temperature is usually the way to do it.

- **Target temperature** is the flow setpoint, kept between `setupHeatTempMin` and `setupHeatTempMax`
- **Current temperature** is the supply temperature
- **Off** disables the space-heating loop. The appliance really supports that, and it's not the same as switching the appliance off

This accessory is off by default. If the appliance has no heating loop, the accessory disables itself on the first status frame, and the log says `no heating loop`.

### Power switch (`power`)

This switch shows and changes the power of the appliance itself.

You can switch it **on**. The plugin refuses to switch it **off** unless `options.allowPowerOff` is on. The Home app then says that it didn't work, and the first time, the log says `power-off disabled (allowPowerOff is off)`.

There's a good reason for that guard. If you tell Siri to "turn off the water heater", or a scene turns everything off, it would stop central heating in a house that may be empty and freezing.

Like the recirculation switch, it stays where you put it for up to 10 seconds after a press, until a status frame confirms the change.

### Recirculation switch (`recirculation`)

This switch starts the on-demand recirculation pump, so hot water reaches a distant tap without running it first. The appliance runs the pump for a fixed time and then stops it, and the tile turns itself off when that happens.

The appliance's first status frame after a press can still show the old state. So for up to 10 seconds after a press, the tile ignores a frame that disagrees and stays where you put it, until a frame confirms the press. If none does, the tile shows what the appliance last reported.

The settings page only offers this switch if the appliance reports HotButton recirculation (`onDemandUse` or `recirculationUse` reads `1`). You don't get it if the appliance has no pump, or if it runs the pump itself. For example, an NPE-240A2 set to Always, Intelligent or Weekly ignores a HotButton press. If you add the switch by hand for such an appliance, it disables itself and the log says `no HotButton recirculation`.

### Recirculation schedule switch (`recirculationSchedule`)

This is the scheduled-recirculation toggle from the NaviLink app, and it means the same. **On**: the pump follows the weekly schedule that you set in the app. **Off**: it recirculates all the time. That's useful if you want hot water right away while guests are staying, and then go back to the schedule, without opening the app.

**Off doesn't save energy.** Off means that the pump runs all the time. We kept the meaning from the app on purpose, so that the tile and the app never disagree. Leave this switch out of any "turn everything off" or "leaving home" scene. Otherwise that scene starts recirculating around the clock.

**The plugin never edits what's in the schedule.** The protocol has no command for the toggle alone. The write that changes it carries the whole week. So for each change, the plugin reads the schedule from the appliance, checks that it's complete and well formed, and sends it back unchanged, with only the toggle flipped. These are the rules it follows:

- Each press first asks the heater to describe itself again, because somebody can change the recirculation setting at the heater at any time.
- The plugin only takes an answer to the read that this press sent (it compares the `sessionID`). A late answer to an earlier read could be older than an edit in the app, so the plugin never writes that one back.
- If there's a field anywhere in the schedule that the plugin doesn't know, it refuses the change. It doesn't leave the field out.
- If it can't read the schedule exactly, it sends nothing. The Home app says that it didn't work, and the log says why (`schedule change failed: weekly schedule did not arrive; nothing sent`).
- If somebody saves the schedule in the NaviLink app while a press is reading it, the press sends nothing and says so (`another client wrote the schedule during this press; nothing sent`). The week that it read may be the one that was just replaced. Press again.
- If you press for the state that the tile already shows, the plugin still checks, because somebody may have changed it in the app since. It reads the schedule, and writes nothing if the toggle is already right.
- If you press several times quickly, the plugin writes the presses one at a time, and the last one wins.
- As with the other switches, the tile stays where you put it for a few seconds, until the appliance agrees.

**This switch is for an NPE2 heater that runs its own recirculation pump: Always, Intelligent or Weekly.** The write replaces the whole week, and it has only been tested on an NPE-240A2. So the plugin doesn't send it to any other family. If you have one, a redacted capture is welcome.

The settings page offers the switch on an NPE2 that runs its own recirculation pump (`onDemandUse: 3`). That can be Internal (through the heater only) or External (through a loop around the house), with or without a separate pump connected to its PCB. It isn't offered for None or HotButton, or on other families. If you add it by hand for such a heater, it logs `not available: needs an NPE2 heater with recirculation set to Always, Intelligent or Weekly` once, shows No Response, and sends nothing.

**The plugin can't tell Always, Intelligent and Weekly apart.** The heater doesn't report which one is set, and every frame that the cloud sends is the same in all three. The NaviLink app looks the same in all three as well, and shows its schedule toggle in each. So the plugin can't hide the switch in any of them. It has been tested in all three on an NPE-240A2. The heater accepted each write and stayed on the setting chosen at its panel, and the week in the app didn't change. What the toggle does depends on the setting:

- **Weekly:** on follows the schedule that you set in the app, and off recirculates all the time. Confirmed on an NPE-240A2.
- **Intelligent:** Navien's user guide says the heater will "detect DHW use for a week and repeat the detected cycle". That's a weekly schedule that the heater makes itself, so the toggle probably turns it on and off as it does in Weekly. The schedule that the plugin reads and writes back here is the one that the app shows, and it stays unchanged. Nobody has seen yet what the pump does with the toggle off.
- **Always:** this setting already recirculates all the time, so we don't expect the toggle to make a difference to the pump. Flipping it changes neither the setting nor the schedule.

Tick this switch if your heater is set to Weekly. In Intelligent it's safe, and we expect it to work the same way. If you watch what the pump does there with the toggle off, please open an issue and tell us what you see. Only attach redacted output (`node scripts/capture-fixture.js --redact`), never a raw capture or your NaviLink email or password. See [Reporting Bugs](../CONTRIBUTING.md#reporting-bugs).

The state of this switch comes from `weeklyControl`. The HotButton switch checks a different setting (`onDemandUse: 1`), and that's why you don't get the HotButton switch on a heater that runs its own pump.

### Fault sensor (`fault`)

A ContactSensor that's **open** while the appliance reports an error code other than zero, and closed the rest of the time. We use a contact sensor because the Home app will notify you about it without any setup.

The code and sub-code go to the log once each time the code changes (`error 12.3`, then `fault cleared`). Look up the number in your installation manual. Showing the name of the fault in the log is on the [roadmap](#roadmap).

You don't need this tile to get a page through homebridge-pagerduty, but without it the error code isn't in the log. See [PagerDuty](#pagerduty).

### Temperature sensors (`dhwSensors`, `heatingSensors`)

There are two boxes to tick, and each one gives you two sensors:

| Option | Sensor | Field |
| --- | --- | --- |
| `dhwSensors` | Hot Water Out | `avgOutletTemp`, else the unit's `currentOutletTemp` |
| `dhwSensors` | Hot Water In | `avgInletTemp`, else the unit's `currentInletTemp` |
| `heatingSensors` | Heating Flow | `avgSupplyTemp`, else the unit's `currentSupplyTemp` |
| `heatingSensors` | Heating Return | `avgReturnTemp`, else the unit's `currentReturnTemp` |

If the appliance doesn't report one of these temperatures, that sensor disables itself and shows No Response (`no outlet temp`, `no inlet temp`, `no flow temp`, `no return temp`).

If a reading is exactly 0 °C (32 °F), the plugin treats it as no reading, because water at 0 °C is ice. An NCB-240E has sent 32 in the channel averages while it was firing, with the real readings in its unit entry. So if an average is missing or 0 °C, the sensor uses the unit's own value instead. If neither has a reading, a sensor that was working keeps its last reading for as long as a live one counts as current (three poll intervals), and doesn't drop out right away.

Once you've signed in, the settings page doesn't offer the heating pair on a water heater (NPE, NPE2, NPN, NVW and their cascades). A water heater has no heating loop, and the values that it sends in those fields are placeholders. The plugin ignores them even if you turn the pair on by hand. Both sensors then show No Response, and the log says `no heating loop on a water heater`. On a boiler or combi, the flow and return pair is really useful, because the difference between the two shows how much heat the system is delivering.

Before version 1.2.0, a single option called `temperatureSensors` turned on all four. If your configuration still has it, you keep all four sensors. If a pair also has its own key, that key decides for the pair. The next time you open the settings page and press Save, the page replaces the old option with `dhwSensors` and `heatingSensors`.

### Outdoor sensor (`outdoorSensor`)

This is the outdoor probe, if your installation has one for weather compensation. Most don't, so this sensor is separate from the four above and off by default.

An appliance without a probe reports `0`. The plugin treats that as "no probe", not as 0 °F, and logs `no outdoor sensor`. That's wrong for an installation where it really is 0 °F outside, and we accept that on purpose. Many installations have no probe, and a reading of exactly zero is rare. A tile that always shows a hard freeze is worse than a missing one.

## Reliability in detail

**Push, not polling.** The plugin subscribes to the gateway's own topics, not only to the answers to its own requests. So on an NCB-240E, a setpoint that somebody changes in the NaviLink app or at the wall controller reaches HomeKit in about a second.

Some gateways only answer the client that asked, for example the one of an NPE-240A2. There, the plugin also watches the answers that the gateway sends to the app on the same account. A change made in the app then arrives in a few seconds, and the plugin asks once more a few seconds later, in case that answer was out of date. If somebody makes a change from another NaviLink account, the plugin only sees the command that the app sends. It then asks for the status itself five seconds later, and again five seconds after that, in case the first answer was out of date.

The poll interval is only there in case a push gets lost. It's not how changes normally arrive.

**A rejected password stops the plugin for good.** If the password is wrong, NaviLink answers with HTTP 200 and puts the error in the body. A plugin that goes by the status code thinks the problem is temporary, and tries again every few seconds until the account locks. This plugin checks whether it got a token. If NaviLink rejected the password, it stops for good and logs `NaviLink rejected the email address or password; sign-in stopped`. If it doesn't recognise an error, it keeps trying.

**Credentials are renewed on a timer.** The AWS credentials for the MQTT connection are temporary, and there's no working way to refresh them. So the plugin signs in again from the start, a few minutes before they expire. This is planned, so the tiles stay up to date and the log only mentions it at debug level. A short reconnect at a time that we choose is better than credentials that run out at three in the morning.

**A connection doesn't prove that the appliance is there.** The broker keeps a connection open even if the gateway behind it has gone offline. So every observation carries the time it was taken. When it's older than three poll intervals, the plugin no longer treats it as current. The tiles then show No Response instead of yesterday's setpoint. The log says `Boiler: not reporting; No Response until it does` once, and `Boiler: reporting again` when it's back.

**State is No Response** until the plugin has actually read the appliance, and the plugin never shows a value that it can't confirm. That includes a setpoint you've just dragged to. You see it while the write is in progress, but not once the plugin has lost contact with the appliance. HomeKit has no event for No Response, so the Home app finds out the next time it reads the tile.

**A restart doesn't show 32 °F.** When the Home app loads its accessory list, HAP-NodeJS doesn't answer No Response for a temperature that it can't read. It answers 0 °C, and the app shows that as 32 °F. So the plugin keeps each appliance's last reading in the accessory cache. After a restart, it uses that reading until the first live frame arrives, but only while it's younger than three poll intervals, the same limit that a live reading has.

Writes never use the saved reading. If you change a setpoint or a switch, the plugin needs a live reading first. If Homebridge was stopped for longer, or the plugin can't reach the cloud, there's no reading to use, and the Home app can still show 32 °F for a few seconds until the appliance reports.

**You don't lose your rooms.** If the config is broken, the plugin turns the platform off but doesn't unregister anything (`platform disabled; cached accessories kept`). If it can't read a part of `devices`, the rest keeps working. Tiles that may belong to the part it couldn't read stay at No Response until you fix it (`keeping ... at No Response until the device settings above are fixed`). They keep their rooms, scenes and automations.

**You can see when a command didn't happen.** If a command fails, a setting refuses it, or the plugin can't send it because it hasn't heard from the appliance, the Home app shows an error and the tile keeps its real state. If the cloud takes longer than 2.5 seconds, the plugin answers HomeKit first, and the tile goes back if the command then fails. If a tile already shows the state you ask for, the plugin sends the command anyway, because somebody may have used the wall controller or the app since the last reading. Only the recirculation schedule switch checks first.

**Commands are spaced out, and the plugin respects the cloud's own limit.** Commands to one gateway leave at least a second apart. If several arrive together, for example from a scene that changes several tiles, the plugin queues them in order and doesn't send them all at once. When the cloud refuses one because it came too soon, the log says `rate limited` and the plugin pauses for 30 seconds. It doesn't keep sending to a gateway that's already refusing commands. If the credentials are renewed during that pause, the pause doesn't get shorter.

**The wait between reconnects grows, and it's partly random.** The plugin uses exponential backoff with full jitter, between one second and five minutes. That way, when an outage in a whole region ends, not everybody reconnects at the same moment. The wait only starts from the beginning again after a session that stayed up for a minute. So if a broker accepts the connection and then drops it at once, the gaps get longer and longer, and the plugin doesn't sign in every second or two. When a connection really drops, the log shows the close, then `reconnect in Ns`, and then `Publish-subscribe (mqtt) recovered` when the session is up again.

**If none of the configured gateways is on the account, that's usually a problem with the configuration.** The log says `session failed: the account has no gateway matching any configured device; check each appliance id in the settings` once. The plugin keeps trying, in case the cloud just left something out of its list for a short time, but the wait grows up to half an hour, not five minutes.

**During a REST outage, sign-in fails right away.** After five connection or protocol failures in a minute, the REST circuit breaker opens (`Circuit breaker CLOSED -> OPEN` at warn). The plugin doesn't try to sign in again until a cooldown is over, and then it sends a single test request. If the cloud answers, the log shows `HALF_OPEN` and `CLOSED` at info. A rejected password doesn't open the breaker, and neither does a failed firmware read. MQTT isn't part of this. It has its own reconnect loop.

## Full configuration reference

You can only have one `NaviLink` platform block. It can hold all the appliances on the account.

### Platform options

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `platform` | string | — | Must be `NaviLink` |
| `name` | string | `NaviLink` | Shown in the Homebridge log |
| `email` | string | — | Your NaviLink account address |
| `password` | string | — | Your NaviLink password |
| `options.statusIntervalSec` | integer | `120` | How often to ask for the status in case a push got lost, 30–3600. If you enter less or more, the plugin uses the nearest limit and logs a warning |
| `options.readOnly` | boolean | `false` | Show everything, send nothing |
| `options.allowPowerOff` | boolean | `false` | Let HomeKit switch the appliance off |
| `options.diagnosticsInterval` | integer | `0` | How many seconds to wait between health lines in the log. `0` is off; otherwise `30`–`3600` |
| `options.structuredLogs` | boolean | `false` | If diagnostics are on, also log each report as JSON |
| `options.accessoryPrefix` | string | *(blank)* | HomeKit names become `Prefix Hot Water`, `Prefix Heating`, and so on. Blank uses each appliance's name. If two appliances have the same prefix, the tile names include the appliance name too, so Siri can tell them apart |
| `options.pagerdutySignals` | boolean | `false` | Write `fault.<name>` and `auth-failed` to homebridge-pagerduty. See [PagerDuty](#pagerduty) |

If there's a space at the start or end of the password, the plugin removes it and says so once in the log. Password managers sometimes paste one. The cloud would then reject a password that looks right, and you couldn't tell why.

### `devices[]` entries

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | string | — | `{12 hex}:{channel}`, written by the settings page |
| `name` | string | — | The appliance's name. The tiles get their names from it, unless `options.accessoryPrefix` is set |
| `channel` | integer | `1` | The channel on the gateway. A cascade uses one for each appliance |
| `dhw` | boolean | `true` | Hot water thermostat |
| `heating` | boolean | `false` | Space-heating thermostat |
| `power` | boolean | `false` | Power switch |
| `recirculation` | boolean | `false` | Recirculation switch |
| `recirculationSchedule` | boolean | `false` | Recirculation schedule switch: on follows the schedule, off recirculates always |
| `fault` | boolean | `false` | Fault contact sensor |
| `dhwSensors` | boolean | `false` | Hot water in and out sensors |
| `heatingSensors` | boolean | `false` | Heating flow and return sensors. Only for an appliance with a heating loop |
| `outdoorSensor` | boolean | `false` | Outdoor probe |

Only the hot water thermostat is on by default. You turn on everything else yourself, including space heating.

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

That gives you eight accessories: two thermostats, a power switch, a fault sensor and four temperature sensors. Only set `options.accessoryPrefix` if you want every tile to start with the same words. Leave `options.diagnosticsInterval` at `0` unless you want a regular `Health:` line.

## Accessory identity

An accessory's identity is `{gateway MAC}:{channel}:{kind}`. The plugin makes the HomeKit UUID from it.

Your account, your network and your names aren't part of it, and that's on purpose. You can rename an appliance, change `options.accessoryPrefix`, move house, change your router or pair the gateway again, and your tiles stay in their rooms, scenes and automations.

**If you change `id` by hand, your tiles lose their rooms, scenes and automations.** HomeKit thinks the result is new hardware, in no room and no automation. The settings page writes `id` for you, so you never have to edit it.

The serial numbers in the Home app are random values, not the gateway MAC. The Home app shows them, so they end up in screenshots and bug reports.

## Reading the log

These are the lines at startup, in order. The first ones come before the plugin signs in, and the rest arrive as the cloud answers:

```
adding Boiler Hot Water
adding Boiler Heating
1 appliance(s), 2 accessory(ies)
Boiler firmware 4352
Publish-subscribe (mqtt) up
Boiler channel 1 family=NCB
```

You see `family=` once, when the gateway first describes the channel. If it describes the channel again later (after a poll, a reconnect or a credential refresh), that only shows at debug level.

`adding` and `removing` name each accessory. A new name has its own line (`Boiler Hot Water is now named Downstairs Hot Water`). The tile stays in its room, which it wouldn't if the plugin removed it and added it again.

Your account address only shows at debug level, and it's masked. Lines about an appliance use the name you configured. If a gateway has no name, you see `gateway …E5F6` instead, with the last four characters of the MAC. If a name you configured contains the gateway's own address, the plugin masks it in the same way and warns you once at startup.

When HomeKit changes something and the plugin sent it:

```
Boiler Hot Water: SET 120°F
```

(The number and unit are the ones that the appliance uses. A Celsius unit would log `SET 49°C`.)

When a setting refuses the change, not the appliance:

```
Boiler Hot Water: readOnly; write ignored
```

When a change fails. The Home app shows an error for it too:

```
Boiler Power: power failed: the appliance is not connected
Boiler Power: power change not sent; no reading from the appliance yet
```

An outage, and the end of it. The plugin warns when an outage starts, and logs a line when it ends. Without that second line, it would look as if the cloud never came back:

```
NaviLink broker closed the connection (code 1006)
reconnect in 2s
Publish-subscribe (mqtt) up
Publish-subscribe (mqtt) recovered
```

While an outage lasts, the plugin repeats the first warning at most once an hour, and logs it at debug level in between. Each new attempt that fails still logs `session failed: …` and `reconnect in Ns`. While the circuit breaker is open, nothing is sent, and you only see `reconnect in Ns`.

When one appliance goes quiet while the connection stays up, and then comes back:

```
Boiler: not reporting; No Response until it does
Boiler: reporting again
```

When the REST part of the cloud is down, which is different from a dropped broker connection:

```
Circuit breaker CLOSED -> OPEN
reconnect in 30s
Circuit breaker OPEN -> HALF_OPEN
Circuit breaker HALF_OPEN -> CLOSED
```

The OPEN line is a warning. While the breaker is open, the plugin doesn't try to sign in. If diagnostics are on, the health line shows `breaker OPEN` until the test request works.

A credential refresh isn't an outage. A few minutes before the AWS credentials expire, the plugin closes the socket itself and signs in again, and the tiles stay up to date. You only see that at debug level. `family=`, the firmware and `Publish-subscribe (mqtt) up` don't show again at info.

### Diagnostics (optional)

If you set `options.diagnosticsInterval` to a value between `30` and `3600` seconds, the plugin logs a health line at that interval. It's **off by default** (`0`), and **it only writes to the log, so nothing shows up in HomeKit**. It uses numbers that the plugin already has in memory, and never makes a network call.

With `options.structuredLogs: true`, you also get a line of JSON next to the readable one.

```
Health: healthy | devices 1/1 | mqtt live | api p50 80ms p95 120ms (req 3, err 0)
```

If the REST breaker isn't closed, you see it on that line:

```
Health: degraded [circuitBreakerOpen] | devices 1/1 | breaker OPEN | mqtt connecting | api p50 80ms p95 120ms (req 3, err 5)
```

| `msg` | Level | When |
| --- | --- | --- |
| `diagnostics.start` / `diagnostics.stop` | info | At startup and shutdown, with your settings but no secrets |
| `health` | info | Every `diagnosticsInterval` seconds |
| `health.degraded` / `health.recovered` | warn / info | When the health changes |

Health is `degraded` in these cases:

- The MQTT session has been down for more than a minute.
- NaviLink rejected the account.
- The REST circuit breaker is open or is testing the cloud (`circuitBreakerOpen`). The readable line then also shows `breaker OPEN` or `breaker HALF_OPEN`.
- Many of the recent REST calls failed.

The counts on a `health` line are for the time since the last one. The start and stop reports show the totals for the session. The JSON never has credentials, appliance names or the text of the accessory prefix in it. It only says whether a prefix is set.

## Apple Shortcuts

These are all ordinary HomeKit accessories, so they work in Shortcuts and in Home automations without anything special.

Some ideas:

- **"Set hot water to 49"**: a spoken command that you don't get from the NaviLink app
- **Fault sensor → notification.** This is the most useful one. You find out that the boiler has stopped when it stops, not when your shower runs cold
- **A scene for when you're away that lowers the heating flow temperature.** In winter, that's cheaper and safer than switching the heating off completely
- **Recirculation on a morning schedule**, so that the tap is hot when you get up, but the pump doesn't run all night
- **Heating flow and return in a chart**, with any app that logs accessories. It shows you how hard your system is working

## Roadmap

This is roughly the order, the same as in [FEATURES.md](FEATURES.md#not-built-yet):

1. The recirculation setpoint (`0x02000007`)
2. A "warming up" recirculation mode, the third value that `onDemand` takes
3. Hot water flow as a sensor, so that "someone is showering" can trigger an automation
4. Gas usage, once there's a way to show a total that keeps growing so that it makes sense in the Home app
5. One summary accessory for a cascade
6. The names of fault codes in the log, so you don't have to look up a number

Editing weekly schedules, commissioning settings and descaling reminders are [not planned](FEATURES.md#not-planned).

## PagerDuty

The plugin can page you through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when something needs your attention. It needs Node 22.13 or later.

1. Turn on **Send Signals to PagerDuty** (`options.pagerdutySignals`) in this plugin's settings.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-navilink to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step, and what else you can set for each signal.

Each of these then opens a PagerDuty alert when it starts, and resolves the alert when it's over:

| Signal | Severity | Active when |
| --- | --- | --- |
| `fault.<name>` | critical | The latest status frame of that appliance has an error code other than zero. `<name>` is the appliance's name from the configuration, in lowercase. A space, or any other character that the signal store doesn't allow, becomes a hyphen. Each configured appliance has one signal, whether or not its HomeKit fault tile is on. The error code isn't in the page. It's only in the Homebridge log, and only if the fault tile (`fault`) is on |
| `auth-failed` | error | NaviLink rejected the email or password, and the plugin has stopped signing in. A network failure, an open circuit breaker, or a rejected session token doesn't turn this on |

The plugin writes a fault signal when the first status frame for that appliance arrives, and again when the fault starts or clears. If one error code changes to another, you don't get a new page.

- **A restart doesn't resolve a page.** The plugin doesn't write "clear" before the first status frame. So if you restart while the appliance has a fault, the page isn't resolved and opened again. Shutting down doesn't clear a signal either.
- **Turning the setting off does.** At the next start, the plugin clears every active signal, so that no page stays open after you stop using signals.
- **If you remove an appliance from the configuration,** its signal clears at the next start with the setting on.
- **If the configuration isn't valid,** nothing in the store changes.

The signal uses the name from the configuration, so `NCB-240E` is `fault.ncb-240e`. If you rename the appliance, the next start clears the old signal and opens a new one. homebridge-pagerduty stores your message and severity under the signal name, so the new name starts with the defaults. If two appliances have names that become the same signal, the channel is added, as in `fault.boiler.1`.

If the name you configured had the appliance's own gateway address in it, the plugin shows `gateway …E5F6` instead. (An earlier settings page used the id as the name when you left the name blank.) On the first start after that change, the plugin renames the tiles, and they keep their rooms and automations. The fault signal gets a new name once, as with any rename. If that appliance has a fault at that moment, the new signal opens a new page.

## Troubleshooting

If you open an issue and paste a log, take out passwords, tokens and anything private first. Paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts.

**1. "NaviLink rejected the email address or password."**
The plugin has stopped trying on purpose, so that your account doesn't get locked. Sign in to the NaviLink app with the same email and password to check them. Then correct the password in the plugin settings and restart Homebridge.

**2. "NaviLink does not recognise that email address."**
There's no account with that address. Check it for a typo. The plugin removes spaces around the address, but it can't fix a wrong one.

**3. Everything shows No Response and stays that way.**
Look for `platform disabled` in the log. It means that the plugin couldn't use the configuration, and the error above it says which part. `Circuit breaker CLOSED -> OPEN` means that the cloud is down, not that your config is wrong. See 13.

**4. Accessories exist but never get a reading.**
Check that the gateway shows as connected in the NaviLink app. The plugin can't see anything that the app can't see.

To see what the appliance really sends, turn on Homebridge debug mode. You then get one line for each status frame, for example `Boiler: status push: power on, recirculation off, setpoint 120°F, out 113°F, in 92°F, flow -, return -`. If a water probe kept an earlier reading or has no reading, the end of the line names it again, with the two values that the frame had for it, for example `no reading for flow (frame sent average 32, unit 0)`. The first value is the channel average, and the second is the unit's own reading. If you open an issue, include those two values.

**5. The heating thermostat reports no loop.**
Look for `no heating loop` in the log. Either your appliance is a water heater, or it reports that `heatControl` is off or that the setpoint range is empty. The last two mean that it's a combi whose heating side was never commissioned. Turn the accessory off in the settings.

**6. The heating thermostat accepts a change and nothing happens.**
Check that the gateway still shows as connected in the NaviLink app, and look at the log lines around the change. If it stays stuck, please open an issue with those lines.

**7. The hot water thermostat will not turn the appliance off.**
That's the default, because on a combi it would stop central heating too. If that's really what you want, turn on `options.allowPowerOff`. Off on the hot water tile then powers the whole appliance down, and Heat turns it back on.

**8. `rate limited`**
The cloud limits how fast you can send commands. This usually happens after a scene changes several tiles at once. The plugin pauses for 30 seconds. After that, press again.

**9. A temperature sensor shows No Response.**
The appliance isn't reporting that temperature. The first time, the log says which one (`no outlet temp`, `no inlet temp`, `no flow temp`, `no return temp`, `no outdoor sensor`).

**10. The outdoor sensor never works.**
Most installations have no outdoor probe. An appliance without one reports `0`, and the plugin treats that as no probe (`no outdoor sensor`).

**11. Setpoints snap to a different value.**
That's normal. The appliance keeps the value within the range that your installer set, and a Fahrenheit appliance only accepts whole degrees. So HomeKit's Celsius value moves to the nearest one. The plugin shows what the appliance reports, not what you asked for.

**12. A tile lost its room after an update.**
This shouldn't happen, because an accessory keeps its identity. It does happen if somebody edited `id` by hand. If that isn't the reason, it's a bug, so please open an issue.

**13. `Circuit breaker CLOSED -> OPEN`**
The plugin can't use the NaviLink REST service at the moment. It doesn't sign in until the cooldown is over, and the tiles stay at No Response. When the cloud answers again, the log shows `HALF_OPEN` and then `CLOSED`. If you only miss the firmware line, this isn't the reason. The firmware is optional and never opens the breaker.

**14. `Boiler: not reporting`**
The connection to NaviLink works, but this appliance has stopped answering. Check the gateway in the NaviLink app. The tiles come back by themselves, and the log says `reporting again`.

After a power cut, you may see `Boiler: has not described itself yet; asking again every 120s` instead. That means that Homebridge came back before the appliance's gateway did. The plugin keeps asking, and the tiles start to work when the gateway answers.

**15. `the account has no gateway matching any configured device`**
None of the `id` values in your configuration belongs to a gateway on this account. Sign in on the settings page, which lists the appliances that the account has now with the right ids, tick them, and save. Or check that the appliance is still on this NaviLink account.

**16. It all stops when the internet does.**
A NaviLink gateway has no local interface, so the plugin can't do anything about this.

## Security

The plugin needs your NaviLink password. It stores the password in the Homebridge configuration file, in plain text, as Homebridge does for every plugin. It never writes the password to the log or to an accessory's cache, and it removes secrets from anything it prints, by field name and by shape. If a response has a token in it that nobody expected, the plugin removes that too.

[SECURITY.md](../SECURITY.md) has the details, including what a raw capture contains and why the fixtures here are pseudonymised.

## Quality

- **Strict TypeScript,** with `noUncheckedIndexedAccess` and type-aware lint. Warnings are failures
- **Tested:** a Jest suite that checks behaviour against fixtures recorded from real hardware. At least 80% of statements, branches, functions and lines must be covered. One of the tests fails the build if there's a MAC address, email or token in `tests/fixtures/` that isn't the documented example
- A CI step rejects strings that look like credentials in the docs, source, tests, fixtures, schema, settings UI, scripts, `dist/` and workflow files. Tests that need something shaped like a credential put it together when they run (`tests/helpers/secrets.ts`), so no committed file contains one
- `npm audit` runs on every PR, for runtime dependencies at moderate and for the full tree at high. The runtime audit runs again before each publish. OSV-Scanner scans the full tree on every PR, on every push to `main`, and once a week
- **No analytics:** the plugin only talks to Navien's own service
- **One runtime dependency:** Homebridge's own UI helper. The MQTT client is a small codec in this repository, not a `mqtt.js` dependency tree

## More

- [Features](FEATURES.md)
- [Protocol reference](PROTOCOL.md)
- [Development](../DEVELOPMENT.md)
- [Security policy](../SECURITY.md)
- [Contributing](../CONTRIBUTING.md)
