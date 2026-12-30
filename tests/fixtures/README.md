# Fixtures

These are recorded responses from real installations, with every identifying value replaced. With them, we test the parser against what the cloud actually sends, not against what we'd expect from `docs/PROTOCOL.md`.

## What is here

| File | Recorded from |
| --- | --- |
| `ncb-240e.channelinfo.json` | An NCB-240E (NG) combi, gateway firmware 4352, on an account with one appliance |
| `ncb-240e.channelstatus.json` | The same appliance, idle: hot water enabled, space heating enabled, nothing firing |
| `nhw700-199ae.channelinfo.json` | An NHW700-199AE tankless water heater (family NPN, `unitType: 9`), gateway firmware 4352. From a user's redacted bug report |
| `nhw700-199ae.channelstatus.json` | The same appliance, idle, with hot water at 113 °F out and 92 °F in |
| `npe-240a2.channelinfo.<setting>.json` | An NPE-240A2 tankless water heater (family NPE2, `unitType: 11`, gateway `deviceType: 2`) with a recirculation pump. There's one capture for each recirculation setting on the heater: `none`, `internal-always`, `internal-intelligent`, `internal-weekly`, `external-always`, `external-intelligent`, `external-weekly`, `external-hotbutton` |
| `npe-240a2.channelstatus.external-weekly.json` | The same appliance set to External with Weekly, idle, with the NaviLink app's schedule toggle on (`weeklyControl: 1`) |
| `npe-240a2.channelstatus.external-weekly-schedule-off.json` | The same setting with the app's schedule toggle off (`weeklyControl: 2`), recorded a few minutes after the file above, in the same session |
| `npe-240a2.app-change.json` | A log of frames, not the frames themselves. It shows what four listeners on an NPE-240A2's gateway received while somebody opened the NaviLink app and used it to change the power, the setpoint and the schedule toggle. It has the topics, `clientID`, command, mode, and the few status fields that show the change. Times are seconds from the start |
| `npe-240a2.app-change-announce.json` | The same kind of log, for a setpoint change made after the first listener announced `app-connection` status 1 |
| `npe-240a2.weeklyschedule.json` | The `res/weeklyschedule` answer to a `0x01000006` read, from an NPE-240A2 tankless heater (family NPE2, `unitType: 11`, gateway `deviceType: 2`) with scheduled recirculation enabled (`weeklyControl: 1`). The structure is as recorded: seven days listed 1 to 7, two slots on days 1 and 7 and six on the others, alternating on and off, with `totalDayCount`. It comes from a test week in which every day was different, so you can see it if a day is written back to the wrong day. The **times** are made up, and none of them matches a recorded one, because a recirculation schedule shows quite well when a household is at home |
| `npe-240a2.weeklyschedule-control.app.json` | The NaviLink app's own `0x02000006` write, turning the schedule toggle off. It was recorded in the same session as the file above and has the same week, with the same made-up times. The keys are in the order in which the app sent them, and that order changes from one write to the next. The app's `clientID` is replaced with `navilink-app-client` |

Some of the NCB-240E's readings only make sense if you know the appliance. It has **no recirculation pump** (`onDemandUse` and `recirculationUse` both read `2`) and **no outdoor sensor** (`outdoorTemperature` reads `0`). That makes it the right fixture to test that the plugin notices missing hardware and doesn't report it as zero. It reports in **Fahrenheit** (`temperatureType: 2`), which is the harder of the two scales to convert for HomeKit.

The NHW700-199AE is the opposite case. It's a water heater with **no heating loop**, but it still fills in every heating field. Its heating flow and return read `32`, not `0`, and it reports `heatControl: 1`. It has the **recirculation button** (`onDemandUse: 1`) that the NCB-240E doesn't have. The redacted report only had the last four digits of the MAC. `additionalValue` is left empty, as in the NCB-240E fixtures, because we don't know what it means.

The NPE-240A2 is a water heater with a recirculation pump. It's the only appliance here that was recorded in every recirculation setting that the heater offers.

- **`onDemandUse` isn't a plain flag on this heater.** It's `2` for no recirculation, `1` for a HotButton (the same as on the NHW700-199AE), and `3` for a pump that the heater runs itself.
- **Internal and External say where the water recirculates,** not where the pump is. Internal is through the heater only, and External is through a loop around the house. All of these captures use the heater's built-in pump.
- **`panelDipSwitchInfo` tells the two apart.** In the pump modes, `1` is internal and `2` is external. The heater also asks whether a separate external pump is connected to its PCB, and answering yes adds `4`. External Weekly then reads `6`, and that's the only field that changes, in `npe-240a2.channelinfo.external-weekly-pcb-pump.json`. The field reads `0` for None and for External HotButton, and the NHW700-199AE reports `4`.
- **Within Internal, and within External, the Always, Intelligent and Weekly captures are the same in every field except one.** `DHWUse` reads `1` in the Internal Always capture and in no other. That capture was taken while water was flowing (its status showed `operationMode: 32` and a flow rate of 17). So the field probably shows what was happening at that moment, not the setting. Nobody has taken an idle Internal Always capture to confirm that.
- **Like the NHW700-199AE, it reports `heatControl: 1`,** with `setupHeatTempMin` and `setupHeatTempMax` both at `32`. That's a placeholder, not a range.

## The values that were replaced

Every fixture uses the same replacements, and the documentation uses them too:

| Real value | In a fixture |
| --- | --- |
| Gateway MAC | `a1b2c3d4e5f6` |
| Account sequence number | `100000` |
| Home sequence number | `200000` |
| Device name | `Zone One` |
| Email address | `someone@example.com` |
| `sessionID` | A made-up value starting from `1700000000`, in the same format as the recorded one |
| Another client's `clientID` (a UUID) | `navilink-app-client`, or `listener-a` to `listener-d` for the recording's own listeners. They aren't hex, so no part of one can look like a MAC |

`sessionID` is the time of the request, which the gateway sends back. So a real one tells you when the capture was taken, to the second. Keep its format when you replace it. The gateway cuts it from milliseconds to seconds (see `docs/PROTOCOL.md`), and that's why it has ten digits in the NPE-240A2 files. `pseudonymise.js` doesn't replace it, because it isn't a fixed value that you could put in a map. Replace it by hand.

**Never commit a raw capture.** It has the gateway MAC in it, which is the appliance's address in every MQTT topic. So it doesn't only identify the appliance, it also helps somebody to reach it. A capture from `device/info` also has the installation's street address and coordinates in it. `scripts/capture-fixture.js` writes to `tests/fixtures/raw/`, which git ignores. `scripts/pseudonymise.js` then replaces the values in your map and checks that none of them is left.

`clientID` contains the gateway MAC in a different form from `response.macAddress`. That's why the pseudonymiser checks its own output and doesn't rely on the list of fields it was told about. `tests/unit/fixtures.test.ts` fails the build if there's a MAC anywhere in this directory that isn't the documented example.
