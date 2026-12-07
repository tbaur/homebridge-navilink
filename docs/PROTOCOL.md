# The NaviLink cloud: what this plugin relies on

Navien publishes no interface. This is the wire the NaviLink app uses, as this plugin talks to it. Fixtures come from an NCB-240E.

## Transport

Two protocols, in sequence.

**REST over HTTPS** for sign-in and the device list, at `https://nlus.naviensmartcontrol.com/api/v2`. This is also where the AWS credentials come from.

**MQTT 3.1.1 over WebSockets** to AWS IoT Core at `a1t30mldyslmuq-ats.iot.us-east-1.amazonaws.com`, authenticated with SigV4 using the temporary credentials the sign-in returned. This carries all state and all control.

There is **no local interface.** The gateway is a cloud client; nothing on the LAN answers.

### The authorization header has no `Bearer`

```
authorization: eyJraWQiOi...
```

Lower-case, and the bare token. Adding the `Bearer` prefix that every other API in the world wants gets a 401.

### Sign-in failures arrive as HTTP 200

```json
{ "code": 1001, "msg": "INVALID_USER_PASSWORD" }
```

A rejected password is **not** a 401. It is a 200 with the failure in the body. Code that branches on the status code treats a wrong password as a transient fault and retries it. That is how an account gets locked out. This plugin decides on whether a token came back, never on the status.

`src/api/rest.ts` treats a `msg` containing `USER_NOT_FOUND`, `INVALID_USER`, `PASSWORD` or `USER_INFO_NOT_MATCHED` as a rejected account: a fatal error that stops the session for good. Matching on those words, not on whole codes, also catches variants such as `INVALID_USER_PASSWORD`.

`USER_INFO_NOT_MATCHED` needs its own mention, because its code looks like an outage:

```json
{ "code": 503, "msg": "USER_INFO_NOT_MATCHED" }
```

A live account answered this for a mistyped password, and the same address signed in on the next attempt. Before 1.1.4 the plugin read it as transient and retried it, which is the loop that locks an account. Anything else stays retryable, because guessing that an unfamiliar error is a bad credential would stop the plugin recovering from something temporary.

Retryable is not the same as hammering. Sign-in and the device list sit behind a circuit breaker: five connection or protocol failures in a minute open it (`Circuit breaker CLOSED -> OPEN`), later calls fail fast until a cooldown, then a single probe. A rejected password does not trip it. Firmware (`device/info`) is not behind it either: that read is optional, the session swallows failures, and a flaky info endpoint must not open the breaker after MQTT is already live.

### There is no usable token refresh

The sign-in response carries a `refreshToken`, and `/auth/refresh` exists on the v2.1 path. Neither helps: the AWS IoT credentials are what the MQTT connection actually needs, and no refresh path has been found that reissues them.

So the plugin re-signs in from the top before the credentials expire. The timer is `min(authorizationExpiresIn, authenticationExpiresIn)` minus five minutes, with a 60-second floor. If the cloud's lifetime is not believable (outside 5 minutes to 24 hours), it falls back to 50 minutes. A full sign-in is the only sequence known to produce a working credential set. A brief reconnect on a clock we choose is better than an expiry we do not control. That close is expected: tiles stay current and the operator log does not treat it as an outage.

### SigV4 is signed with the bare host

The pre-signed WebSocket URL signs `host` without `:443`. Both readings of the SigV4 rule for a default port are defensible. The wrong one fails as a silently rejected upgrade that looks exactly like a bad password. The bare host is what this endpoint wants. The plugin tries the other form second, so a user does not have to guess.

### The MQTT client is hand-rolled, for a reason

`mqtt.js` does not work here. It rebuilds the WebSocket path when it opens the connection and **drops the signed query string**, so the upgrade is rejected and the connection closes without a diagnosable error.

`src/api/mqtt-codec.ts` is a minimal MQTT 3.1.1 encoder and decoder over Node's built-in `WebSocket`. It is a small in-repo codec, it is fully tested, and it keeps the signed URL intact.

## Topics

Two prefixes, and which one a message uses is not arbitrary.

| Prefix | Shape | Carries |
| --- | --- | --- |
| Gateway | `cmd/{deviceType}/navilink-{mac}/...` | Every request *to* an appliance, and, below `res/`, its answers |
| Session | `cmd/{deviceType}/{homeSeq}/{userSeq}/{clientId}/res/...` | The response topic a request nominates, private to one client |

```
cmd/1/navilink-a1b2c3d4e5f6/status/start            channel info request
cmd/1/navilink-a1b2c3d4e5f6/status/channelstatus    status request
cmd/1/navilink-a1b2c3d4e5f6/control                 every control command (subscribed, separately)
cmd/1/navilink-a1b2c3d4e5f6/control/#               commands below it, such as control/weeklyschedule (subscribed, separately)
cmd/1/navilink-a1b2c3d4e5f6/status/weeklyschedule   weekly schedule request
cmd/1/navilink-a1b2c3d4e5f6/control/weeklyschedule  weekly schedule write (see below)
cmd/1/navilink-a1b2c3d4e5f6/res/channelinfo         channel descriptions (where answers arrive)
cmd/1/navilink-a1b2c3d4e5f6/res/channelstatus       state (where answers arrive)
cmd/1/navilink-a1b2c3d4e5f6/res/controlfail         a refused command
cmd/1/navilink-a1b2c3d4e5f6/connection              a gateway connection event
cmd/1/200000/100000/{clientId}/res/channelinfo      nominated response topic
cmd/1/200000/100000/{clientId}/res/channelstatus    nominated response topic
cmd/1/200000/100000/{clientId}/res/controlfail      nominated response topic
cmd/1/200000/100000/+/res/channelstatus             every client's status answers on this account (subscribed, separately)
evt/1/navilink-a1b2c3d4e5f6/app-connection          this client's last will
```

The plugin subscribes to all seven `res/` and `connection` topics, and separately to `control`, `control/#` and the account-wide status wildcard (see [Not every gateway answers on its prefix](#not-every-gateway-answers-on-its-prefix)). A frame directly under `res/` is classified by its last path segment; anything under `control` is another client's command.

### Answers arrive on the gateway prefix, for requests you did not make

Every request nominates a session-prefix response topic. Measured against an NCB-240E, the answers arrived on the **gateway** prefix instead. A client that subscribed only to its nominated topic would connect, subscribe, and then wait forever.

The gateway prefix carries no client identity, so every client watching an appliance sees every answer, including answers to the NaviLink app's requests. That is how a setpoint changed **in the NaviLink app or at the wall controller** reaches HomeKit in about a second without being polled for. A session-prefix topic carries no MAC, but an answer names its appliance in `response.macAddress`, and the plugin goes by that: the account-wide subscription receives the app's answers for every gateway of the type in the home, including one not configured here, and a frame naming an appliance the plugin does not drive is dropped. A frame that names none is attributed to the gateway only on the plugin's own session topic, where it answers the plugin's own request, and only when one gateway is configured. Anywhere else, or with several gateways, it is dropped: through the account-wide subscription it could be about any gateway in the home.

### Not every gateway answers on its prefix

An NPE-240A2's gateway does not: it answers only the client that asked, on that client's session topic. Left alone, the plugin would see a change made in the app at its next poll, up to `statusIntervalSec` later.

`tests/fixtures/npe-240a2.app-change.json` records what four listeners, each on its own connection, saw while the app was opened and used to turn the power off and on, move the hot water setpoint up and back, and turn the schedule toggle off and on. `tests/unit/npe-240a2-app-change.test.ts` pins each observation below.

| Listener | Subscribed to | Saw |
| --- | --- | --- |
| A | `cmd/{dt}/navilink-{mac}/#` and `evt/{dt}/navilink-{mac}/#` | The app's requests and commands. **No answer** on the gateway prefix, and no `app-connection` event from the app |
| B | `cmd/{dt}/navilink-{mac}/control` | The power and setpoint commands, not the schedule writes |
| C | `cmd/{dt}/navilink-{mac}/control/#` | The schedule writes to `control/weeklyschedule`, not the power and setpoint commands |
| D | `cmd/{dt}/{homeSeq}/{userSeq}/+/res/#` | Every answer the gateway sent the app, on the app's session topic |

So the plugin subscribes, separately, to two more things.

**The app's answers.** `cmd/{dt}/{homeSeq}/{userSeq}/+/res/channelstatus` covers every client signed in to the same account, the app included. The broker allowed it. Each power and setpoint change was answered 2.6 to 4.0 seconds after the command, already carrying the new value, and while the app is open it asks for status every 20 seconds, so those answers keep HomeKit current at no cost. Only `channelstatus` is subscribed: another client's `controlfail` is about its command, not the plugin's. A change made from a different NaviLink account, under another `userSeq`, is not covered. This session's own answers match both this and its own topic, and the second copy is dropped.

**The app's commands.** `cmd/{dt}/navilink-{mac}/control` and `cmd/{dt}/navilink-{mac}/control/#`. Both are needed: the MQTT spec says `control/#` also matches `control` itself, but the NaviLink broker does not deliver it that way (listeners B and C). A command from any client but this one (told apart by `clientID`) is the cue to ask for status itself, unless the gateway's answer to someone else shows up first: five seconds after the last command in a burst, or ten seconds after the first if the app keeps sending, and again five seconds after that, because the first answer after a change can still carry the old value. The command is not trusted as state: it says what the app asked for, and the status frames that follow say what the appliance did.

A status frame for a commanded channel that the gateway sent another client, on the gateway prefix (the NCB-240E) or on another session topic of this account (the NPE-240A2), takes that channel out of the ask: the plugin shows it at once. It is confirmed once, five seconds later, rather than trusted, because it may be the answer to the app's poll sent just before the change, still carrying the old value, and nothing in the frame tells the two apart. A channel the frame is not about is still asked for, and a later frame does not cancel a recheck already due. The plugin's own session topic does not count, because an answer to its own request says nothing about what anyone else was sent. So a change the plugin can see answered costs one status request, and one it cannot see (made from another account, or with the account-wide subscription refused) costs two. A schedule toggle is answered with `res/weeklyschedule`, not a status frame, so unless one of the app's status polls shows up first, it goes through the ask.

**Announcing did not help.** The plugin registers an `app-connection` will with `status: 0` and never announces `status: 1`. `tests/fixtures/npe-240a2.app-change-announce.json` records a listener that published `status: 1` first: the gateway still answered only the app, on the app's topic, and sent nothing to the announcing client or on its prefix.

Both subscriptions are separate and not fatal. A policy that refused one with a failure code would lose only that, with a warning saying what it costs, and the plugin does not ask for it again until Homebridge restarts. A dropped connection during the SUBSCRIBE may be the broker's answer or chance. The connection had been accepted, so the signature was right: the plugin connects again at once with the same one, leaving those topics out, and does not treat it as an outage. The connect after that (the hourly credential refresh, normally) asks again, and only a second drop over them in a row is taken as a refusal. A SUBSCRIBE that is simply not acknowledged in time is not a refusal either: the plugin goes without those topics on that connection, says so once, and asks again on every connect.

With other clients' frames arriving, a request can end in the same segment as an answer. Answers are therefore recognised only directly under `res/`, and anything on a gateway's `control` topic or below it is a command, never an answer, even a topic ending `control/res/channelstatus`: any client on the account can publish there. A gateway's own topics are recognised by their third segment, `navilink-{mac}`, as a whole, not by that text appearing anywhere in the topic, since another client's session topic can carry it in its client id.

### The last will says the app went away

The plugin registers `evt/{deviceType}/navilink-{mac}/app-connection` as its MQTT last will, with `connection.status: 0`. The broker publishes it only if the plugin disappears without a DISCONNECT, which is what the gateway uses to decide whether anyone is watching. One connection has one will, so on a multi-gateway account only the first gateway gets it.

This is why the plugin feels live, not laggy. It is worth not breaking.

## The request envelope

```json
{
  "clientID": "a-uuid",
  "protocolVersion": 1,
  "sessionID": "1700000000000",
  "requestTopic": "cmd/1/navilink-a1b2c3d4e5f6/control",
  "responseTopic": "cmd/1/200000/100000/{clientId}/res/channelstatus",
  "request": {
    "additionalValue": "SERIAL-0001",
    "command": 33554435,
    "deviceType": 1,
    "macAddress": "a1b2c3d4e5f6",
    "control": { "channelNumber": 1, "mode": "DHWTemperature", "param": [120] }
  }
}
```

### `sessionID` comes back truncated

The cloud echoes it back **truncated from milliseconds to seconds**. A client that compares it for equality silently never matches. Most responses are attributed by topic instead. The weekly-schedule read is matched on it, by comparing the echo as a prefix of what was sent (at least ten digits): see below.

### `additionalValue` is a string, and it matters

Observed as a short numeric string on one gateway and as an empty string on another (the example above uses a placeholder). It is echoed in every request as the string the gateway sent.

## Reading state

Two commands.

| Command | Code | Answered on |
| --- | --- | --- |
| Channel info | `0x01000001` (16777217) | `res/channelinfo` |
| Channel status | `0x01000004` (16777220) | `res/channelstatus` |
| Weekly schedule | `0x01000006` (16777222) | `res/weeklyschedule`, on the requester's session topic only |

**Order matters.** `channelinfo` carries `temperatureType`. Without it a status frame cannot be decoded at all: every temperature in it is ambiguous by a factor of two. The plugin asks for `channelinfo` first and treats a status frame for an undescribed channel as a prompt to ask again.

### Temperatures are scaled by the unit's own setting

| `temperatureType` | Wire value | Means |
| --- | --- | --- |
| 1 | half-degrees Celsius | `95` is 47.5 °C |
| 2 | whole degrees Fahrenheit | `120` is 120 °F |

A Celsius appliance therefore has twice the resolution of a Fahrenheit one. HomeKit is Celsius-only, so a Fahrenheit appliance moves in 0.56 °C steps. The plugin publishes a 0.5 °C step and adopts whatever the appliance answers with. It does not pretend it landed on the requested value.

### Booleans are 1 and 2, not 1 and 0

`1` is on, `2` is off, and **`0` means unknown**. Every disabled feature on the test appliance reported `2`. A command carrying `0` is asking for nothing.

### Zero is a real temperature

`outdoorTemperature: 0` on the test appliance means no sensor is fitted, not 0 °F. Several probe fields do this. The plugin treats a zero in a probe field as absent and disables that sensor with one explanatory line, because publishing it would put a permanent hard freeze on somebody's Home app.

This is a heuristic and it is wrong for an installation that really is at 0 °F. That trade is deliberate: a missing sensor is common and a reading of exactly zero is rare.

Zero is not the only placeholder. In the four water probes (hot water out and in, heating flow and return), a reading of exactly 0 °C also means no reading: wire value 32 on a Fahrenheit appliance. A captured frame from an NCB-240E that was firing, with hot water flowing, carried **32 in all four channel averages** (`avgOutletTemp`, `avgInletTemp`, `avgSupplyTemp`, `avgReturnTemp`) while its unit entry carried real readings in `currentOutletTemp` and the rest. Water at 0 °C is ice, so a working appliance never reports it there. The outdoor probe is not included, because 0 °C outdoors is weather.

Each water probe is read from the channel average, and from the first unit's own reading when the average is missing or a placeholder. Only when both copies have no reading does the probe have none. A probe that was reporting then keeps its last reading, for as long as a live reading would count as current. No captured frame has shown both copies empty for a working probe. See the next section for the heating flow and return on a water heater.

### A water heater fills in the heating fields anyway

An NPE-2 answers the same frames as a combi and reports `setupHeatTempMin` and `setupHeatTempMax` **both as 32**. That is not a one-degree range, it is "there is nothing here".

An NPN (an NHW700-199AE, in Fahrenheit) does the same, and also sends **32 for `avgSupplyTemp` and `avgReturnTemp`** and for the per-unit `currentSupplyTemp` and `currentReturnTemp`. In the same frame it sends `0` for the outdoor probe it does not have, so the placeholder differs from field to field. The plugin therefore drops heating flow and return on a family known to be a water heater, and does not try to recognise the placeholder value. A family the table does not list is read as before. The same NPN reports `heatControl: 1`, so that flag alone does not show that a heating loop exists.

So the plugin requires three things to agree before it exposes a heating thermostat: the family can heat a loop, `heatControl` is on, and the installer's bounds describe a real range. Any one of those alone would put a working-looking thermostat on an appliance with no radiators attached to it.

### Field names, as observed

| Field | Meaning |
| --- | --- |
| `DHWSettingTemp` | Hot water setpoint |
| `heatSettingTemp` | Space-heating flow setpoint |
| `avgOutletTemp`, `avgInletTemp` | Hot water out and in |
| `avgSupplyTemp`, `avgReturnTemp` | Heating flow and return |
| `powerStatus`, `heatStatus` | Power, and whether space heating is enabled. `heatStatus` is not a burner-firing signal; no field on the verified frame distinguishes "heating is on" from "the burner is firing" |
| `onDemandUseFlag` | Recirculation running now |
| `weeklyControl` | On an NPE-240A2, the NaviLink app's schedule toggle: recirculation follows the weekly schedule (`1`) or runs all the time (`2`). Confirmed there by flipping it and diffing captures, and reported in every recirculation setting, None and HotButton included. The NCB-240E and NHW700-199AE report `2` with no scheduled pump, so on other appliances it may mean nothing |
| `errorCode`, `subErrorCode` | Per unit, inside `unitInfo.unitStatusList` |

Note that `avg*` fields are the channel average across units, while `current*` inside each unit entry is that unit's own reading. On a single-unit NCB-240E they agreed while it was idle. While it was firing, the averages sent the 32 placeholder and the unit entry sent real readings, so the plugin falls back to the unit's reading when an average is missing or a placeholder.

### Recirculation settings, as an NPE-240A2 reports them

An NPE-240A2 is set, on the heater, to one of eight recirculation modes. Internal and External are not about where the pump is: Internal recirculates only through the heater, to keep it warm, and External through a recirculation loop plumbed around the house. Either way the heater runs its built-in pump. Setting it up, the heater also asks whether a separate external pump is connected to its PCB. Captured in each, two `channelinfo` fields change:

| Setting on the heater | `onDemandUse` | `panelDipSwitchInfo` |
| --- | --- | --- |
| None | 2 | 0 |
| Internal: Always, Intelligent or Weekly | 3 | 1 |
| External: Always, Intelligent or Weekly | 3 | 2 |
| External: Weekly, separate pump connected to the PCB | 3 | 6 |
| External: HotButton | 1 | 0 |

All but the PCB row were captured with that question answered no. Answering yes changed `panelDipSwitchInfo` alone, from `2` to `6`, which fits a bitmask: `1` internal, `2` external loop, `4` a separate pump on the PCB. Nothing the plugin reads changes with it.

So `onDemandUse` is not a plain flag on this family: `1` is a HotButton, `3` a pump the heater runs itself, `2` none. The recirculation switch's check, `onDemandUse: 1` or `recirculationUse: 1`, therefore means a HotButton installation specifically, which matches the NHW700-199AE fixture. `recirculationUse` read `2` in all eight settings, as it does on the NCB-240E; no capture has yet shown it as `1`, so which setting gives that is not known.

**Always, Intelligent and Weekly cannot be told apart.** Captured in each, `channelinfo` is identical apart from `DHWUse`, which read `1` only in the Internal Always capture, taken while water was flowing (likely a reading of the moment, not the setting), and `channelstatus` differs only in live readings. The NaviLink app shows no difference between them either: the same screens, schedule toggle included, in all three. Navien's user guide describes Intelligent as detecting hot-water use "for a week and repeat[ing] the detected cycle", which suggests a learned weekly schedule that `weeklyControl` turns on and off as it does in Weekly.

**The schedule write in Always and Intelligent.** On an NPE-240A2 set at the heater to each in turn, the plugin flipped `weeklyControl` off and back on, with a read and a whole-week write each time, as in Weekly. In both, the heater accepted each write and answered with the new flag. Nothing else changed: the heater stayed on the setting chosen at its panel, every `0x01000006` answer in the session carried the same week as the writes, `channelinfo` was identical throughout, and the NaviLink app showed the week intact after each change. So the write is safe in all three settings. In Intelligent, `0x01000006` returns the same week the app shows, not a separately learned one. What the pump does in Intelligent and Always when the toggle is off was not observed.

## Control

Published to `cmd/{deviceType}/navilink-{mac}/control`, with `responseTopic` set to the **channel-status** response topic: a control is answered with a status frame, not an acknowledgement.

| Command | Code | `mode` | Param |
| --- | --- | --- | --- |
| Power | `0x02000001` (33554433) | `power` | `[1]` on, `[2]` off |
| Heating enable | `0x02000002` (33554434) | `heat` | `[1]` on, `[2]` off |
| Hot water setpoint | `0x02000003` (33554435) | `DHWTemperature` | `[value]` |
| Heating setpoint | `0x02000004` (33554436) | `heatTemperature` | `[value]` |
| Recirculation | `0x02000005` (33554437) | `onDemand` | `[1]` on, `[2]` off, `[3]` warm up |
| Weekly schedule and its enable flag | `0x02000006` (33554438) | none | none; see below |
| Recirculation setpoint | `0x02000007` (33554439) | `recirculation` | `[value]` (not implemented) |

The high byte is the class: `0x01` reads, `0x02` writes. The low byte is an index into an enumeration that survived a protocol generation. The pre-MQTT TCP implementation numbered the same operations 1 through 7 in the same order.

### The mode string is not derivable from the command

`DHWTemperature` but `heatTemperature`. `power` but not `Power`. The gateway dispatches on the string and the capitalisation is inconsistent between them, so this table spells each one out.

### `param` is always an array

Even for a single scalar. The gateway parses the field as a list and rejects a bare number.

### The schedule toggle is written with the whole schedule

Sniffed from the NaviLink app on an NPE-240A2. Flipping the app's scheduled-recirculation toggle publishes this to `control/weeklyschedule`, not to `control`, with no `mode` and no `param`:

```json
"request": {
  "additionalValue": "…", "command": 33554438, "deviceType": 2, "macAddress": "…",
  "control": {
    "channelNumber": 1,
    "weeklyControl": 2,
    "weeklyScheduleList": [
      { "day": 7, "schdCnt": 2, "schdList": [
        { "num": 1, "hh": 6, "mm": 0, "flag": 1 },
        { "num": 2, "hh": 23, "mm": 0, "flag": 2 } ] },
      "… days 6 to 1 …"
    ]
  }
}
```

`flag` is `1` for "on at this time" and `2` for "off". The app sends every day, every time, even when only the toggle changed. **There is no flag-only form**, so a client that wants to flip the toggle must send the schedule as well, and a schedule it got wrong replaces the user's week.

So the plugin never sends one it remembered or built, and writes only to NPE2, the one family it has been tested on. Each press first asks for `channelinfo` again and refuses unless that answer describes the channel, as NPE2 with `onDemandUse: 3`: the setting can be changed at the heater, so connect-time knowledge is not enough. It then reads the schedule (`0x01000006`, `request.status: { channelNumber }`), refuses unless the answer echoes the read's `sessionID` (truncated, as above), is shaped as the recorded answer (`response.weeklySchedule.channel.weeklySchdList`, not a write), names this gateway as its sender (`clientID: navilink-{mac}`) and its appliance (`macAddress`), names the channel it is for, is exactly seven distinct days with matching slot counts, at most 48 slots a day numbered 1, 2, 3 in order, and in-range times, and carries no key the plugin does not know at any level, and writes it back with only `weeklyControl` changed. The read answer and the write spell the list differently: `weeklySchdList` with `totalDayCount`, days 1 to 7, on the way in; `weeklyScheduleList`, days 7 to 1, on the way out. The plugin writes the app's spelling and order. See `src/api/schedule.ts`.

Recorded side by side on an NPE-240A2, over a test week in which every day was different, the plugin's write and the app's are the same frame apart from `clientID`, `sessionID` and `responseTopic`, which name the sender; a test compares them (`npe-240a2.weeklyschedule-control.app.json`). The app's key order changes from one write to the next, so the gateway does not depend on it. Each write, the app's or the plugin's, is answered about two seconds later with a `res/weeklyschedule` to the writer alone, carrying the week as written; reading the schedule again afterwards returned the same week, every day in its place.

The answer to the read was never seen on the gateway prefix, even by a client subscribed to `cmd/{dt}/navilink-{mac}/#`. It arrives on the session topic the read nominates, and only there is it accepted: the week in it is written back, and the gateway prefix would be one more place another client could put a frame. That topic is subscribed only when the switch is configured, in its own SUBSCRIBE, so an account whose policy refused it would lose only this switch. It names no gateway, so one subscription serves every gateway with the switch, and an answer is told apart by the `macAddress` it names. The echoed `sessionID` is only the current second, so a frame that matches it proves little: an answer that fails any check is logged and set aside, and the read waits for the real one. If none comes, the press fails saying why the refused one was refused. The describe and the read are not control commands and take no control-gate slot, so they hold nothing else up. The write takes one just before it goes out, like any other command: it is spaced from the commands around it, and not sent if a lockout has been reported since the press began. Another command can go out between the read and the write; none of them changes the week. A schedule write from another client does, so one seen on the gateway's control topic after the press began stops the press before it writes. That narrows the window in which an edit made in the app is overwritten, but cannot close it: the app's write can reach the gateway between the plugin's read and its write and still reach the plugin only after its own write has gone out, and an account whose policy refused the control topics sees none; the plugin says so once, at the first press, and the press goes ahead. The write is answered with a `res/weeklyschedule`, not a status frame, so the plugin asks for status right after it and again five seconds later. Presses queue per gateway, the last press per channel winning. An answer on a session topic is attributed by the `macAddress` it names, so on an account with several gateways one gateway's week is never written to another.

The app's write and the appliance's answer end in the same segment (`control/weeklyschedule`, `res/weeklyschedule`). Only the one under `res/` is an answer, so the app's own write, seen on the gateway's control topic, can never be taken for the schedule a write of ours is built from.

### Setpoints encode exactly as they decode

Same scaling as the read side. If the two ever disagree, a setpoint written as 120 reads back as 60 and the thermostat appears to halve itself on every write.

## `res/controlfail`

```json
{ "response": { "failCode": 2 } }
```

### `failCode` 2 means "too soon"

The one value whose meaning is established, and the only one the vendor app branches on. Commands sent in quick succession are refused and the channel is locked out of control for a while afterwards.

The plugin answers this by pausing control for 30 seconds. The lockout's real duration is not documented anywhere; 30 seconds is long enough to clear a burst from a HomeKit scene and short enough that a deliberate press a moment later still works.

### A failure cannot be routed back to the command that caused it

The frame names no command. A truncated `sessionID` can be matched by prefix (see above), but no failure frame has been recorded to show that it carries one, and two commands sent in the same second could not be told apart. So a refusal is logged, not thrown. That is why the log line matters: a control that silently did nothing is otherwise undiagnosable.

## What this plugin does not use

- **Editing weekly schedules.** `0x02000006` is used only to flip `weeklyControl`, carrying the schedule back exactly as read. Changing the schedule itself is left to the NaviLink app, which does it properly; HomeKit has no vocabulary for it
- **Energy and water usage.** `accumulatedGasUsage` and `DHWFlowRate` are present on the wire. They are not copied onto the observation and are not exposed; the Home app renders neither well
- **Commissioning and DIP-switch settings.** Present in `channelinfo`, read-only here, and not something a home-automation plugin should offer
- **`device/firmware/info`.** Answers 403 on the test account. Firmware comes from `device/info` instead

Fixtures recorded from an NCB-240E, and a weekly-schedule answer from an NPE-240A2, are in [`tests/fixtures/`](../tests/fixtures/), pseudonymised. See [`scripts/README.md`](../scripts/README.md) for how to record and publish one safely.
