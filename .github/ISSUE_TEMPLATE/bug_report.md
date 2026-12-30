---
name: Bug Report
about: Something doesn't work the way it should
title: '[Bug] '
labels: bug
assignees: ''
---

> **Never paste your NaviLink email, password, or anything from a `sign-in` response.** The tokens in that response are live credentials for your account and for AWS IoT. The plugin removes them from its own logs. Please keep them out of anything you paste here too.

## Description
What's going wrong?

## Environment

- **Plugin version**:
- **Homebridge version**:
- **Node.js version**:
- **Operating system**:
- **Appliance model**: e.g. NCB-240E, NPE-240A2
- **Family reported in the log**: the `family=` value on the `channel` line at startup, e.g. `NCB`
- **Firmware version**: shown in the NaviLink app under the device, or on the startup log line
- **Accessories affected**: hot water thermostat / heating thermostat / power / recirculation / fault / temperature sensor

## Steps to Reproduce

1.
2.
3.

## Expected Behavior
What did you expect to happen?

## Actual Behavior
What happened instead?

## Logs

Run Homebridge in debug mode (`homebridge -D`), and include the lines from startup and everything around the problem. Paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts. Take out passwords, tokens and anything private first. The log has the names of your appliances in it and, in debug mode, part of your email address.

<details>
<summary>Click to expand logs</summary>

```
Paste the log here
```

</details>

## Channel status

If the problem is about a temperature, a setpoint or a missing accessory, the status frame that the appliance itself sends usually gives the answer:

```bash
node scripts/capture-fixture.js --redact
```

That prints a `channelinfo` and `channelstatus` pair. Passwords and tokens are removed, and each gateway's MAC address is cut to its last four characters. Everything else stays as it is: the readings, but also your account's sequence numbers and the time of the capture, if they're in the frame. So read it before you paste it, and take out anything that you don't want to be public. Please paste all the rest, not only the parts that look important, because the field that explains the problem is usually one that nobody thought to copy.

## Additional Context
Anything else that could help. If the NaviLink app shows something different from HomeKit, tell us what the app shows.
