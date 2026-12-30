# The NaviLink cloud: what this plugin relies on

Navien doesn't publish this interface. These notes describe what the NaviLink app and the cloud send each other, as far as this plugin uses it. The fixtures come from an NCB-240E, an NHW700-199AE and an NPE-240A2.

## Transport

The plugin uses two protocols, one after the other.

**REST over HTTPS** for the sign-in and the device list, at `https://nlus.naviensmartcontrol.com/api/v2`. The AWS credentials come from here too.

**MQTT 3.1.1 over WebSockets** to AWS IoT Core at `a1t30mldyslmuq-ats.iot.us-east-1.amazonaws.com`. The plugin authenticates with SigV4, using the temporary credentials from the REST sign-in. All state and all commands go through this connection.

There is **no local interface.** The gateway only connects to the cloud, and nothing on your LAN answers.

### The authorization header has no `Bearer`

```
authorization: eyJraWQiOi...
```

The header name is in lower case, and the value is only the token. Almost every other API wants a `Bearer` prefix, but here it gets you a 401.

### Sign-in failures arrive as HTTP 200

```json
{ "code": 1001, "msg": "INVALID_USER_PASSWORD" }
```

A rejected password is **not** a 401. It's a 200 with the error in the body. If code goes by the status code, it treats a wrong password as a temporary problem and tries again, and that's how an account gets locked. This plugin checks whether a token came back, and never goes by the status.

`src/api/rest.ts` treats the account as rejected if `msg` contains `USER_NOT_FOUND`, `INVALID_USER`, `PASSWORD` or `USER_INFO_NOT_MATCHED`. That error stops the session for good. The plugin looks for those words and not for whole codes, so it also catches variants such as `INVALID_USER_PASSWORD`.

`USER_INFO_NOT_MATCHED` is a special case, because its code looks like an outage:

```json
{ "code": 503, "msg": "USER_INFO_NOT_MATCHED" }
```

A real account got this answer for a mistyped password, and the same address signed in on the next try. Before 1.1.4, the plugin thought this was temporary and tried again, and that's the loop that locks an account. The plugin still retries every other error. If it guessed that an unknown error means a bad password, it couldn't recover from a temporary problem.

Retrying doesn't mean sending requests without a break. A circuit breaker protects the sign-in and the device list. After five connection or protocol failures in a minute, it opens (`Circuit breaker CLOSED -> OPEN`). Later calls then fail right away until a cooldown is over, and after that a single request tests the cloud. A rejected password doesn't open the breaker.

Reading the firmware (`device/info`) isn't behind the breaker either. That read is optional and the session ignores its failures, so an unreliable info endpoint must not open the breaker when MQTT is already connected.

### There is no usable token refresh

The sign-in response has a `refreshToken`, and `/auth/refresh` exists on the v2.1 path. Neither helps, because the MQTT connection needs the AWS IoT credentials, and nobody has found a way to refresh those.

So the plugin signs in again from the start before the credentials expire. The timer is `min(authorizationExpiresIn, authenticationExpiresIn)` minus five minutes, and never less than 60 seconds. If the cloud reports a lifetime that can't be right (outside 5 minutes to 24 hours), the plugin uses 50 minutes instead.

A full sign-in is the only way we know to get working credentials. A short reconnect at a time that we choose is better than credentials that expire when we don't expect it. The plugin plans that close, so the tiles stay up to date, and the log doesn't show it as an outage.

### SigV4 is signed with the bare host

The plugin signs the WebSocket URL with the bare `host`, without `:443`. You can read the SigV4 rule for a default port either way. If you choose the wrong one, the server refuses the connection without saying why, and it looks exactly like a bad password. This endpoint wants the bare host. The plugin tries the other form second, so nobody has to guess.

### The MQTT client is hand-rolled, for a reason

`mqtt.js` doesn't work here. It builds the WebSocket path again when it opens the connection, and **loses the signed query string**. The server then refuses the connection, and it closes without an error that tells you why.

`src/api/mqtt-codec.ts` is a minimal MQTT 3.1.1 encoder and decoder that uses Node's built-in `WebSocket`. It's small, it's fully tested, and it doesn't change the signed URL.

## Topics

There are two prefixes, and it matters which one a message uses.

| Prefix | Shape | Carries |
| --- | --- | --- |
| Gateway | `cmd/{deviceType}/navilink-{mac}/...` | Every request *to* an appliance, and, below `res/`, its answers |
| Session | `cmd/{deviceType}/{homeSeq}/{userSeq}/{clientId}/res/...` | The response topic that a request asks for, private to one client |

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

The plugin subscribes to seven of these topics together: the `res/` topics of the gateway and of its own session, and `connection`. Separately, it subscribes to `control`, `control/#` and the status answers for the whole account (see [Not every gateway answers on its prefix](#not-every-gateway-answers-on-its-prefix)). If a frame is directly under `res/`, the last part of its topic says what it is. Anything under `control` is another client's command.

### Answers arrive on the gateway prefix, for requests you did not make

Every request asks for the answer on a topic with the session prefix. On an NCB-240E, the answers came on the **gateway** prefix instead. A client that only subscribed to the topic it asked for would connect, subscribe, and then wait forever.

The gateway prefix doesn't say which client asked. So every client that watches an appliance sees every answer, including the answers to the NaviLink app. That's how a setpoint that somebody changes **in the NaviLink app or at the wall controller** reaches HomeKit in about a second, without a poll.

A topic with the session prefix has no MAC in it, but an answer names its appliance in `response.macAddress`, and the plugin goes by that. The subscription for the whole account gets the app's answers for every gateway of that type in the home, including one that isn't configured here. So this is what the plugin does with a frame on a session topic:

- If a frame names an appliance that the plugin doesn't control, the plugin drops it.
- If a frame names no appliance, the plugin only accepts it on its own session topic, where it answers the plugin's own request, and only if exactly one gateway is configured. In any other case it could be about any gateway in the home, so the plugin drops it.

### Not every gateway answers on its prefix

The gateway of an NPE-240A2 doesn't. It only answers the client that asked, on that client's session topic. If the plugin did nothing about that, it would only see a change made in the app at its next poll, up to `statusIntervalSec` later.

`tests/fixtures/npe-240a2.app-change.json` shows what four listeners saw, each on its own connection. Meanwhile, somebody used the app to turn the power off and on, move the hot water setpoint up and back, and turn the schedule toggle off and on. `tests/unit/npe-240a2-app-change.test.ts` checks each of these observations.

| Listener | Subscribed to | Saw |
| --- | --- | --- |
| A | `cmd/{dt}/navilink-{mac}/#` and `evt/{dt}/navilink-{mac}/#` | The app's requests and commands. **No answer** on the gateway prefix, and no `app-connection` event from the app |
| B | `cmd/{dt}/navilink-{mac}/control` | The power and setpoint commands, not the schedule writes |
| C | `cmd/{dt}/navilink-{mac}/control/#` | The schedule writes to `control/weeklyschedule`, not the power and setpoint commands |
| D | `cmd/{dt}/{homeSeq}/{userSeq}/+/res/#` | Every answer the gateway sent the app, on the app's session topic |

So the plugin subscribes to two more things, separately.

**The app's answers.** `cmd/{dt}/{homeSeq}/{userSeq}/+/res/channelstatus` covers every client that's signed in to the same account, including the app. The broker allowed it.

- The gateway answered each power and setpoint change 2.6 to 4.0 seconds after the command, and the answer already had the new value. While the app is open, it asks for the status every 20 seconds. Those answers keep HomeKit up to date without any extra requests.
- The plugin only subscribes to `channelstatus`, because another client's `controlfail` is about that client's command.
- A change made from a different NaviLink account, under another `userSeq`, isn't covered.
- The plugin's own answers match both this topic and its own one, so it drops the second copy.

**The app's commands.** `cmd/{dt}/navilink-{mac}/control` and `cmd/{dt}/navilink-{mac}/control/#`. It needs both. The MQTT spec says that `control/#` also matches `control` itself, but the NaviLink broker doesn't do that (listeners B and C).

When another client sends a command (the plugin compares the `clientID`), the plugin asks for the status itself, unless it first sees the gateway's answer to somebody else. It asks five seconds after the last command in a burst, or ten seconds after the first one if the app keeps sending. It asks again five seconds after that, because the first answer after a change can still have the old value. The plugin doesn't take the command itself as the new state. The command says what the app asked for, and the status frames after it say what the appliance did.

**When the plugin sees the answer to another client.** The gateway can send that status frame on the gateway prefix (the NCB-240E), or on another session topic of this account (the NPE-240A2). The plugin then shows it at once, and doesn't ask about that channel any more. Five seconds later it checks once, because that frame may be the answer to a poll that the app sent just before the change, still with the old value. Nothing in the frame shows which of the two it is.

- The plugin still asks about any other channel that the command could have changed. A later frame doesn't cancel a check that's already planned.
- The plugin's own session topic doesn't count, because an answer to its own request says nothing about what anybody else got.
- So if the plugin can see the answer to a change, that costs one status request. If it can't (the change came from another account, or the broker refused the subscription for the whole account), it costs two.
- A schedule toggle is answered with `res/weeklyschedule`, not with a status frame. So the plugin asks for the status itself, unless it first sees an answer to one of the app's status polls.

**Announcing didn't help.** The plugin registers an `app-connection` will with `status: 0` and never announces `status: 1`. `tests/fixtures/npe-240a2.app-change-announce.json` shows a listener that published `status: 1` first. The gateway still only answered the app, on the app's topic. It sent nothing to the client that had announced itself, and nothing on its own prefix.

**The plugin can work without these subscriptions.** Both are separate, and a failure doesn't stop the session.

- If the broker refuses one with a failure code, the plugin only loses that one. It logs a warning that says what you lose, and doesn't ask for it again until Homebridge restarts.
- If the connection drops during the SUBSCRIBE, that may be the broker's answer, or just chance. The broker had accepted the connection, so the signature was right. The plugin connects again at once with the same one, leaves those topics out, and doesn't treat it as an outage. The next connect after that (normally the hourly credential refresh) asks again. Only a second drop in a row over those topics counts as a refusal.
- If the broker just doesn't confirm a SUBSCRIBE in time, that's not a refusal either. The plugin carries on without those topics on that connection, says so once, and asks again on every connect.

**How the plugin tells an answer from a command.** Now that it gets other clients' frames, the topic of a request can end in the same word as the topic of an answer. So the plugin only accepts an answer directly under `res/`. Anything on a gateway's `control` topic or below it is a command and never an answer, even if the topic ends in `control/res/channelstatus`, because any client on the account can publish there. The plugin recognises a gateway's own topics by their third part, `navilink-{mac}`, as a whole. It doesn't look for that text anywhere else in the topic, because another client's session topic can have it in its client id.

### The last will says the app went away

The plugin registers `evt/{deviceType}/navilink-{mac}/app-connection` as its MQTT last will, with `connection.status: 0`. The broker only publishes it if the plugin disappears without a DISCONNECT. The gateway uses that to decide whether anybody is watching. One connection has one will, so on an account with several gateways, only the first one gets it.

This is why changes show up quickly in the plugin, so be careful not to break it.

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

The cloud sends it back **cut from milliseconds to seconds**. If a client checks whether the two are equal, they never match, and nothing tells you why. For most answers, the plugin goes by the topic instead. It does use `sessionID` to match the weekly-schedule read. It checks that the value that came back is the start of the one it sent, and has at least ten digits. See below.

### `additionalValue` is a string, and it matters

On one gateway it was a short string of digits, and on another it was an empty string (the example above has a placeholder). Every request sends it back exactly as the gateway sent it.

## Reading state

There are three commands.

| Command | Code | Answered on |
| --- | --- | --- |
| Channel info | `0x01000001` (16777217) | `res/channelinfo` |
| Channel status | `0x01000004` (16777220) | `res/channelstatus` |
| Weekly schedule | `0x01000006` (16777222) | `res/weeklyschedule`, on the requester's session topic only |

**The order matters.** `channelinfo` has `temperatureType` in it. Without that, the plugin can't decode a status frame at all, because every temperature could be wrong by a factor of two. So the plugin asks for `channelinfo` first. If it gets a status frame for a channel that hasn't been described yet, it asks for the description again.

### Temperatures are scaled by the unit's own setting

| `temperatureType` | Wire value | Means |
| --- | --- | --- |
| 1 | half-degrees Celsius | `95` is 47.5 °C |
| 2 | whole degrees Fahrenheit | `120` is 120 °F |

So a Celsius appliance has twice the resolution of a Fahrenheit one. HomeKit only uses Celsius, so a Fahrenheit appliance moves in steps of 0.56 °C. The plugin tells HomeKit that the step is 0.5 °C, and then shows whatever the appliance answers with. It doesn't pretend that the appliance has exactly the value you asked for.

### Booleans are 1 and 2, not 1 and 0

`1` is on, `2` is off, and **`0` means unknown**. On the test appliance, every feature that was off reported `2`. A command with `0` in it asks for nothing.

### Zero is a real temperature

On the test appliance, `outdoorTemperature: 0` means that there's no sensor, not that it's 0 °F. Several probe fields do this. The plugin treats a zero in a probe field as "no probe", and disables that sensor with one line in the log that explains it. Otherwise, somebody's Home app would show a hard freeze all the time.

This is an assumption, and for an installation where it really is 0 °F, it's wrong. We accept that on purpose, because many installations have no sensor, and a reading of exactly zero is rare.

**Zero isn't the only placeholder.** In the four water probes (hot water out and in, heating flow and return), a reading of exactly 0 °C also means that there's no reading. On a Fahrenheit appliance, that's the wire value 32. In one captured frame, an NCB-240E was firing and hot water was flowing. All **four channel averages read 32** (`avgOutletTemp`, `avgInletTemp`, `avgSupplyTemp`, `avgReturnTemp`), while its unit entry had real readings in `currentOutletTemp` and the others. Water at 0 °C is ice, so a working appliance never reports that there. This doesn't apply to the outdoor probe, because 0 °C outdoors is just weather.

For each water probe, the plugin uses the channel average. If the average is missing or a placeholder, it uses the reading of the first unit instead. The probe only has no reading if neither of them has one. If the probe was working before that, it keeps its last reading for as long as a live one would count as current. No captured frame has shown both of them empty for a working probe. The next section explains the heating flow and return on a water heater.

### A water heater fills in the heating fields anyway

An NPE-2 sends the same frames as a combi, and reports `setupHeatTempMin` and `setupHeatTempMax` **both as 32**. That isn't a range of one degree. It means "there is nothing here".

An NPN (an NHW700-199AE, in Fahrenheit) does the same. It also sends **32 for `avgSupplyTemp` and `avgReturnTemp`**, and for `currentSupplyTemp` and `currentReturnTemp` of each unit. In the same frame, it sends `0` for the outdoor probe that it doesn't have. So the placeholder isn't the same in every field.

That's why the plugin goes by the family here, not by the value. If it knows that a family is a water heater, it ignores heating flow and return. If a family isn't in the table, it reads those two as usual. The same NPN reports `heatControl: 1`, so that flag alone doesn't prove that there's a heating loop.

So three things have to agree before the plugin shows a heating thermostat: the family can heat a loop, `heatControl` is on, and the installer's limits are a real range. If the plugin only checked one of them, an appliance without any radiators could get a thermostat that looks as if it works.

### Field names, as observed

| Field | Meaning |
| --- | --- |
| `DHWSettingTemp` | Hot water setpoint |
| `heatSettingTemp` | Space-heating flow setpoint |
| `avgOutletTemp`, `avgInletTemp` | Hot water out and in |
| `avgSupplyTemp`, `avgReturnTemp` | Heating flow and return |
| `powerStatus`, `heatStatus` | Power, and whether space heating is enabled. `heatStatus` doesn't mean that the burner is firing. No field in the frames we checked shows the difference between "heating is on" and "the burner is firing" |
| `onDemandUseFlag` | Recirculation running now |
| `weeklyControl` | On an NPE-240A2, the NaviLink app's schedule toggle: recirculation follows the weekly schedule (`1`) or runs all the time (`2`). We confirmed that by flipping it and comparing captures. The heater reports it in every recirculation setting, including None and HotButton. The NCB-240E and NHW700-199AE report `2` although they have no scheduled pump, so on other appliances it may mean nothing |
| `errorCode`, `subErrorCode` | One for each unit, inside `unitInfo.unitStatusList` |

The `avg*` fields are the average of all units in the channel. The `current*` fields inside each unit entry are that unit's own readings. On an NCB-240E with a single unit, they were the same while it was idle. While it was firing, the averages had the placeholder 32 and the unit entry had real readings. So the plugin uses the unit's reading if an average is missing or a placeholder.

### Recirculation settings, as an NPE-240A2 reports them

You set an NPE-240A2 to one of eight recirculation modes on the heater itself. Internal and External don't say where the pump is. Internal recirculates only through the heater, to keep it warm. External recirculates through a loop of pipes around the house. Either way, the heater runs its built-in pump. During setup, the heater also asks whether a separate external pump is connected to its PCB.

We captured each setting. Two fields in `channelinfo` change:

| Setting on the heater | `onDemandUse` | `panelDipSwitchInfo` |
| --- | --- | --- |
| None | 2 | 0 |
| Internal: Always, Intelligent or Weekly | 3 | 1 |
| External: Always, Intelligent or Weekly | 3 | 2 |
| External: Weekly, separate pump connected to the PCB | 3 | 6 |
| External: HotButton | 1 | 0 |

For every row except the PCB one, the answer to that question was no. When it was yes, only `panelDipSwitchInfo` changed, from `2` to `6`. That looks like a bitmask: `1` for internal, `2` for an external loop, `4` for a separate pump on the PCB. Nothing that the plugin reads changes with it.

So `onDemandUse` isn't a plain flag on this family. `1` is a HotButton, `3` is a pump that the heater runs itself, and `2` is none. The recirculation switch checks for `onDemandUse: 1` or `recirculationUse: 1`, so it only works with a HotButton installation. The NHW700-199AE fixture matches that. `recirculationUse` read `2` in all eight settings, as it does on the NCB-240E. No capture has shown it as `1` yet, so we don't know which setting does that.

**You can't tell Always, Intelligent and Weekly apart.** We captured each of them. `channelinfo` is the same in all three except for `DHWUse`, which only read `1` in the Internal Always capture. Water was flowing at the time, so that's probably what was happening at that moment, not the setting. `channelstatus` only differs in live readings. The NaviLink app shows no difference either: it has the same screens in all three, including the schedule toggle. Navien's user guide says that Intelligent detects hot-water use "for a week and repeat[s] the detected cycle". That sounds like a weekly schedule that the heater learned, and that `weeklyControl` turns on and off as it does in Weekly.

**The schedule write in Always and Intelligent.** We set an NPE-240A2 to each of them in turn, at the heater. The plugin then flipped `weeklyControl` off and back on, with a read and a whole-week write each time, as in Weekly. In both settings, the heater accepted each write and answered with the new flag. Nothing else changed:

- The heater stayed on the setting chosen at its panel.
- Every `0x01000006` answer in the session had the same week in it as the writes.
- `channelinfo` was the same the whole time.
- The NaviLink app still showed the complete week after each change.

So the write is safe in all three settings. In Intelligent, `0x01000006` returns the same week that the app shows, not a separate one that the heater learned. We haven't seen what the pump does in Intelligent and Always when the toggle is off.

## Control

The plugin publishes commands to `cmd/{deviceType}/navilink-{mac}/control`. It sets `responseTopic` to the topic for **channel status**, because the appliance answers a command with a status frame, not with a confirmation.

| Command | Code | `mode` | Param |
| --- | --- | --- | --- |
| Power | `0x02000001` (33554433) | `power` | `[1]` on, `[2]` off |
| Heating enable | `0x02000002` (33554434) | `heat` | `[1]` on, `[2]` off |
| Hot water setpoint | `0x02000003` (33554435) | `DHWTemperature` | `[value]` |
| Heating setpoint | `0x02000004` (33554436) | `heatTemperature` | `[value]` |
| Recirculation | `0x02000005` (33554437) | `onDemand` | `[1]` on, `[2]` off, `[3]` warm up |
| Weekly schedule and its enable flag | `0x02000006` (33554438) | none | none; see below |
| Recirculation setpoint | `0x02000007` (33554439) | `recirculation` | `[value]` (not implemented) |

The high byte is the kind of command: `0x01` reads and `0x02` writes. The low byte is a number from a list that's older than MQTT. The TCP version before it had the same operations, numbered 1 to 7 in the same order.

### The mode string is not derivable from the command

It's `DHWTemperature` but `heatTemperature`, and `power` but not `Power`. The gateway goes by that string, and the capital letters follow no pattern, so the table above has each one written out.

### `param` is always an array

Even if there's only one value. The gateway reads the field as a list, and refuses a plain number.

### The schedule toggle is written with the whole schedule

We recorded this from the NaviLink app on an NPE-240A2. When you flip the app's scheduled-recirculation toggle, it publishes this to `control/weeklyschedule`, not to `control`, without a `mode` or a `param`:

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

`flag` is `1` for "on at this time" and `2` for "off". The app sends every day, every time, even if only the toggle changed. **You can't send the toggle alone.** A client that wants to flip it has to send the schedule too, and if it gets the schedule wrong, it replaces the user's week.

So the plugin never sends a schedule that it remembered or made up, and it only writes to NPE2, the one family where this has been tested. This is what happens on each press:

1. **It asks for `channelinfo` again.** It refuses the press unless that answer describes the channel, as an NPE2 with `onDemandUse: 3`. Somebody can change the setting at the heater, so what the plugin learned when it connected isn't enough.
2. **It reads the schedule** (`0x01000006`, `request.status: { channelNumber }`). It only uses an answer that passes all of these checks:
   - It has the `sessionID` of this read (cut to seconds, as above).
   - It has the same shape as the recorded answer (`response.weeklySchedule.channel.weeklySchdList`), and isn't a write.
   - It names this gateway as its sender (`clientID: navilink-{mac}`), and this gateway's appliance (`macAddress`).
   - It names the channel that the read was for.
   - It has exactly seven different days. The slot counts match, there are at most 48 slots a day, they're numbered 1, 2, 3 in order, and the times are in range.
   - It has no key, at any level, that the plugin doesn't know.
3. **It writes the schedule back,** with only `weeklyControl` changed.

The answer to a read and the write use different names for the list. The answer has `weeklySchdList` with `totalDayCount`, and days 1 to 7. The write has `weeklyScheduleList`, and days 7 to 1. The plugin writes the name and the order that the app uses. See `src/api/schedule.ts`.

We recorded the plugin's write and the app's write next to each other on an NPE-240A2, with a test week in which every day was different. The two frames are the same except for `clientID`, `sessionID` and `responseTopic`, which name the sender. A test compares them (`npe-240a2.weeklyschedule-control.app.json`). The order of the keys in the app's frame changes from one write to the next, so the gateway doesn't depend on it.

About two seconds after each write, from the app or the plugin, the gateway answers with a `res/weeklyschedule`. Only the client that sent the write gets it, and it has the week as it was written. When we read the schedule again after that, we got the same week, with every day in its place.

**Where the answer to a read arrives.** We never saw it on the gateway prefix, even with a client that was subscribed to `cmd/{dt}/navilink-{mac}/#`. It arrives on the session topic that the read asks for, and the plugin only accepts it there. The week in that answer gets written back, and the gateway prefix would be one more place where another client could put a frame.

The plugin only subscribes to that topic if you've configured the switch, and it does so in a SUBSCRIBE of its own. So if an account isn't allowed to subscribe to it, only this switch is lost. The topic names no gateway, so one subscription is enough for every gateway with the switch. The plugin tells the answers apart by their `macAddress`. That way, on an account with several gateways, it never writes the week of one gateway to another.

**What happens to an answer that fails a check.** The `sessionID` that comes back is only the current second, so a frame that matches it proves little. If an answer fails any check, the plugin logs that, puts the answer aside, and keeps waiting for the real one. If that never comes, the press fails, and the error says why the plugin refused the other one.

**How a press fits in with other commands.** The first two steps aren't control commands, so they don't take a slot in the control gate and don't hold anything else up. The write takes a slot just before it goes out, like any other command. It keeps its distance from the commands around it, and it isn't sent if the cloud has reported a lockout since the press began. Other commands can go out between the read and the write, but none of them changes the week.

**If somebody saves the schedule in the app at the same moment.** A schedule write from another client does change the week. So if the plugin sees one on the gateway's control topic after the press began, it stops the press before it writes. That makes it less likely that the plugin overwrites an edit made in the app, but it can't rule it out:

- The app's write can reach the gateway between the plugin's read and its write, but only reach the plugin after its own write has gone out.
- If an account isn't allowed to subscribe to the control topics, the plugin never sees the app's writes. It says so once, at the first press, and the press goes ahead.

**After the write.** The gateway answers with a `res/weeklyschedule`, not a status frame. So the plugin asks for the status right after the write, and again five seconds later. Each gateway has its own queue of presses, and the last press for a channel wins.

The topic of the app's write and the topic of the appliance's answer end in the same word (`control/weeklyschedule`, `res/weeklyschedule`). Only the one under `res/` is an answer. So the plugin can never take the app's own write, which it sees on the gateway's control topic, for the schedule that it's about to write back.

### Setpoints encode exactly as they decode

The scale is the same in both directions. If the two ever disagreed, a setpoint of 120 would come back as 60, and the thermostat would seem to cut itself in half on every write.

## `res/controlfail`

```json
{ "response": { "failCode": 2 } }
```

### `failCode` 2 means "too soon"

This is the only value that we know the meaning of, and the only one that Navien's own app checks for. If commands are sent too quickly one after another, the gateway refuses them, and then accepts no commands on that channel for a while.

The plugin then sends no commands for 30 seconds. Nobody has documented how long the lockout really lasts. 30 seconds is long enough for the commands of a HomeKit scene to pass, and short enough that it works if you press again a moment later.

### A failure cannot be routed back to the command that caused it

The frame doesn't say which command failed. The plugin could match a `sessionID` that was cut short by its start (see above), but no recorded failure frame shows that it has one, and nobody could tell apart two commands sent in the same second. So the plugin logs a refusal and doesn't throw an error. That's why the log line matters. Without it, you couldn't find out why a command did nothing.

## What this plugin does not use

- **Editing weekly schedules.** The plugin only uses `0x02000006` to flip `weeklyControl`, and sends the schedule back exactly as it read it. To change the schedule itself, use the NaviLink app, which does it properly. HomeKit has no way to show it
- **Energy and water usage.** The appliance sends `accumulatedGasUsage` and `DHWFlowRate`. The plugin doesn't keep them or show them, because neither looks right in the Home app
- **Commissioning and DIP-switch settings.** They're in `channelinfo`. The plugin only reads them, and a home-automation plugin shouldn't let you change them
- **`device/firmware/info`.** It answers 403 on the test account. The firmware version comes from `device/info` instead

The fixtures are in [`tests/fixtures/`](../tests/fixtures/), pseudonymised. They come from an NCB-240E, an NHW700-199AE and an NPE-240A2. [`scripts/README.md`](../scripts/README.md) explains how to record and publish one safely.
