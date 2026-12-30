# homebridge-navilink

[![Tests](https://github.com/tbaur/homebridge-navilink/actions/workflows/test.yml/badge.svg)](https://github.com/tbaur/homebridge-navilink/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/homebridge-navilink?style=flat-square)](https://www.npmjs.com/package/homebridge-navilink)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-navilink?label=downloads&style=flat-square)](https://www.npmjs.com/package/homebridge-navilink)
[![Node.js](https://img.shields.io/badge/node-22%20%7C%7C%2024%20%7C%7C%2026-green)](https://nodejs.org)
[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-navilink.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Homebridge](https://img.shields.io/badge/homebridge-2.x-purple)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**Navien combi boilers and water heaters in Apple HomeKit.** You get thermostats for hot water and space heating, recirculation, faults and temperature sensors. Changes show up as they happen, instead of at the next poll. Tested with an NCB-240E (firmware 4352).

Scheduling, weekly programmes and commissioning stay in the NaviLink app, which does them properly. This plugin adds the tile, the scene, the automation and the spoken command. It also adds a fault sensor, so you can find out that the boiler has stopped before your shower goes cold.

## Features

- **Hot water thermostat:** sets the temperature of the domestic hot water, and shows the actual temperature at the outlet
- **Heating thermostat:** sets the flow temperature of the space heating. This is the temperature of the boiler's water, not of a room
- **Power switch:** turns the appliance on and off. By default, the plugin refuses to turn it *off*, because that stops central heating
- **Recirculation switch:** starts the on-demand pump, so hot water reaches the tap without running it first. You only get this switch if the appliance reports HotButton recirculation
- **Recirculation schedule switch:** the schedule toggle from the NaviLink app. On follows your weekly schedule, and off recirculates all the time, as in the app. So leave it out of any "turn everything off" scene: off here means that the pump runs more, not less.

  It's for a heater whose recirculation follows a schedule: Weekly, and probably Intelligent, which repeats a week it learned. In Always it's harmless. For now, it only works on NPE2 heaters. The plugin never changes the schedule itself
- **Fault sensor:** a contact sensor that opens when the appliance reports an error code, so HomeKit can notify you. The code goes to the log
- **Temperature sensors:** hot water in and out, heating flow and return on a boiler or combi, and the outdoor probe if you have one. You choose the hot water pair and the heating pair separately
- **Push, not polling.** If you change something at the wall controller or in the NaviLink app, HomeKit shows it within seconds
- **A rejected password is never retried,** because trying it again and again can lock your account
- **No analytics.** The plugin only talks to Navien's own service
- **PagerDuty** *(optional)*: pages you through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when the boiler has a fault or Navien rejects the sign-in. See [setup](docs/README-DETAILED.md#pagerduty)

The [detailed documentation](docs/README-DETAILED.md) describes every accessory, setting and log line.

## Quick Start

### 1. Install

**Homebridge UI** (recommended): Plugins → Search `homebridge-navilink` → Install

```bash
npm install -g homebridge-navilink
```

### 2. Prepare your appliance

Your NaviLink gateway has to be connected and show as online in the NaviLink app. You don't have to turn anything on, because the plugin uses the same service as the app. If the app can't see the appliance, the plugin can't either.

### 3. Configure

**Homebridge UI** (recommended): open the plugin settings, enter your NaviLink email and password, and press **Sign in**. You then see every appliance on the account, with the accessories it can actually support. For example, you can only choose the recirculation switch if the appliance reports HotButton recirculation. Tick what you want, and press the Homebridge Save button.

Or in `config.json`:

```json
{
  "platforms": [
    {
      "platform": "NaviLink",
      "name": "NaviLink",
      "email": "you@example.com",
      "password": "your-navilink-password",
      "devices": [
        {
          "id": "a1b2c3d4e5f6:1",
          "name": "Boiler",
          "dhw": true,
          "heating": true,
          "fault": true
        }
      ]
    }
  ]
}
```

The `id` is your gateway's MAC address and the channel. The settings page writes it for you. The [configuration reference](docs/README-DETAILED.md#full-configuration-reference) lists every option.

### 4. Restart Homebridge

After the restart, the accessories appear in the Home app. They show No Response for the few seconds that the plugin needs to sign in and read the first status frame.

## Supported devices

The plugin is made for any Navien appliance that the NaviLink app controls. It's confirmed on an NCB-240E (firmware 4352), and by a user on an NHW700-199AE water heater. For other families, it uses the same table as the app. The [device table](docs/README-DETAILED.md#supported-devices) shows what to expect from each family.

## Not Working?

1. **"NaviLink rejected the email address or password."** Sign in to the NaviLink app with the same email and password. The plugin has stopped trying on purpose, so correct the password and restart Homebridge
2. **Everything shows No Response.** Look for `platform disabled` in the log. It means that the plugin couldn't use the configuration
3. **The heating thermostat says it has no loop.** Your appliance reports no space-heating circuit
4. **You can't choose the recirculation switch.** The appliance reports no HotButton recirculation. Either it has no pump, or recirculation is set to something other than HotButton on the heater
5. **`rate limited`.** The cloud limits how fast you can send commands. The plugin pauses for a short time. After that, press again
6. **`Circuit breaker CLOSED -> OPEN`.** The NaviLink cloud failed several times within a minute, so the plugin has paused signing in. The tiles stay at No Response until the cloud is back
7. **`Boiler: not reporting`.** The cloud is up, but that appliance has stopped answering. Check the gateway in the NaviLink app. The tiles come back by themselves, and the log says `reporting again`
8. **`Boiler: has not described itself yet`.** You often see this after a power cut, when Homebridge is back before the appliance. The plugin keeps asking, so you don't have to do anything unless it lasts

The [full troubleshooting list](docs/README-DETAILED.md#troubleshooting) has more, including what Off on the hot water tile does if you allow the plugin to turn the power off.

## Security

This plugin needs your NaviLink password. It stores the password in the Homebridge configuration file, in plain text, as Homebridge does for every plugin, and sends it to Navien to sign in. It never writes the password to the Homebridge log or to an accessory's cache, and it removes passwords and tokens from anything it prints. [SECURITY.md](SECURITY.md) has the details, including what a capture contains and why the fixtures in this repository are pseudonymised.

## Requirements

- Homebridge 2.x
- Node.js 22, 24 or 26, the same versions that Homebridge 2.x supports
- A North American NaviLink account (`nlus`). Other Navien regions use different hosts, so with an account from another region it looks as if your password was rejected
- At least one gateway on that account that's online
- A working internet connection

## More Info

- [Detailed documentation](docs/README-DETAILED.md)
- [Features](docs/FEATURES.md)
- [Protocol reference](docs/PROTOCOL.md): what the NaviLink cloud actually does
- [Development](DEVELOPMENT.md)
- [Report Issues](https://github.com/tbaur/homebridge-navilink/issues)
- [Changelog](CHANGELOG.md)

## Trademarks

homebridge-navilink is an independent project. It is not affiliated with or endorsed by Navien. Navien and NaviLink are trademarks of Kyungdong Navien Co., Ltd.

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) file for details.
