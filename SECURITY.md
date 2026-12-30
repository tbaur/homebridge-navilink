# Security Policy

## Supported Versions

| Version | Supported              |
| ------- | ---------------------- |
| 1.x.x   | ✅ Active support      |
| 0.x.x   | ❌ No longer supported |

## Reporting a Vulnerability

Please don't open a public issue. Use GitHub's [private vulnerability reporting](https://github.com/tbaur/homebridge-navilink/security/advisories/new) instead. Say what you found, how to reproduce it, and what someone could do with it.

## The honest summary

**This plugin needs your NaviLink password and stores it in plain text in the Homebridge configuration file.** Every Homebridge plugin that talks to a cloud service works that way, because Homebridge has no secret store. You should know that before you use it.

This is what it means for you:

- Anyone who can read your Homebridge config can sign in to your NaviLink account, and that account controls your boiler.
- Navien has never published the interface that this plugin uses. Navien can change it or take it away at any time, without notice, and has every right to do that.
- There's no local fallback. A NaviLink gateway has no LAN interface, so the plugin stops working when your internet does.

If you can't accept those, this plugin isn't for you, and that's a reasonable decision.

## Security Measures

- **The password stays in one place.** The plugin reads it from the configuration, uses it to sign in, and keeps it only in memory. It never writes the password to a log or an accessory's cache, never sends it anywhere except to Navien's sign-in endpoint over HTTPS, and never passes it to a script as a command-line argument.
- **Secrets are removed by name and by shape.** `src/utils/redact.ts` removes the values of known credential fields (`password`, `accessToken`, `secretKey`, the signed-URL parameters and so on) wherever the field name is still there. It also removes JWTs and AWS key ids by their *form*, wherever they appear. The list of fields catches a secret no matter what its value looks like. The shapes catch a token in a response that nobody expected. The settings page's server runs the same function a second time on every log line and error message that it gives to the browser.
- **Names and addresses are masked in the log.** A Homebridge log often gets pasted into an issue, so the plugin keeps what identifies you out of it where it can. If you paste a log, paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts.
  - Your account address is only logged at debug level, and it looks like `s…e@example.com`.
  - Lines about an appliance use the name you configured. If there's no name, you see the last four characters of the gateway MAC instead, as `gateway …E5F6`. Both the name and those four characters identify you, so read a log before you paste it, and take out anything private.
  - Warnings from discovery use the masked MAC too. The name that the cloud has for an appliance is often a room, so it stays on the settings page and out of the log.
  - If a configured name contains the gateway's own MAC (an earlier settings page could write one), the plugin masks it to `gateway …E5F6` before it reaches a tile or the log. The settings page no longer uses the id when you leave the name blank.
  - `options.accessoryPrefix` is often the name of a room. The structured diagnostics never contain it, only whether it's set.
- **The accessory cache has identity in it, not credentials.** Homebridge saves `{mac}:{channel}` as `deviceId`, so that a restart finds the same tile again. That file is plain JSON, and diagnostic bundles include it, so it must never hold the password, a token or a signed AWS URL. It does hold the MAC, which is the appliance's address in every MQTT topic.
- **HomeKit serial numbers are random values,** not the gateway MAC. The Home app shows them, so they end up in screenshots.
- **The plugin checks your configuration at startup.** If the account is missing, or `devices` isn't a list, the plugin turns the platform off but doesn't unregister any accessories. It skips an appliance entry that it can't use, for example one whose name has control characters in it or is too long. It takes control characters out of `options.accessoryPrefix` and shortens it if needed, before it reaches a log line or a characteristic.
- **Network calls have limits.** Every request has a time limit for connecting and a time limit overall. HTTP responses and MQTT packets have a maximum size, so a hostile or broken response can't use up the memory.
- **A rejected password stops the session.** Trying a wrong password again and again is how an account gets locked, so the plugin doesn't do it.
- **There's one runtime dependency:** Homebridge's own UI helper. The MQTT client is part of this repository. That's for a protocol reason ([PROTOCOL.md](docs/PROTOCOL.md)), and it also means less third-party code that could be attacked.
- **CI audits the dependencies.** It fails on a runtime advisory that's moderate or worse, or on any advisory in the whole tree that's high or worse. The release workflow's build job runs the runtime audit again. OSV-Scanner scans the whole tree too.
- **A CI step rejects strings that look like credentials** in the docs, source, tests, fixtures, schema, settings UI, scripts, `dist/` and workflow files, so that nobody commits a token by accident. Tests that need something shaped like a credential put it together when they run (`tests/helpers/secrets.ts`), so no committed file contains one.
- **Diagnostics are off by default, and they only go to the log.** `options.diagnosticsInterval` writes a health line at a fixed interval, from counters in memory. It never makes a network call and never shows up in HomeKit. The structured JSON (`options.structuredLogs`) leaves out credentials, appliance names and the text of the accessory prefix.

## The settings page

The settings page runs in its own short-lived process. It's the one place that handles a password that you type.

- The process uses the password only for the sign-in of the request that carried it. It doesn't keep the password between requests, and it doesn't write it to a file.
- Nothing from a sign-in response reaches the browser. The page gets the list of appliances. The tokens and AWS credentials stay in the UI process and are gone when the request ends.
- If something fails, the page gets the plugin's own log, with the secrets already removed. The process filters it a second time on the way out, because a line that reaches a browser can end up in a screenshot in a public issue.

## Captures and fixtures

A raw frame from the NaviLink cloud has your gateway's MAC address and your account's sequence numbers in it. The `device/info` endpoint also returns the **street address and coordinates** of your installation. That's why the plugin reads only the firmware version from it, and no other code can get at the rest.

- Raw captures go to `tests/fixtures/raw/`, which git ignores.
- `scripts/pseudonymise.js` replaces the values that you list, and then checks its own output. It shows you every MAC address, email address, JWT and AWS key that's still there, in whatever field. It doesn't rely on a list of field names, because a MAC appears twice in these frames, in two spellings, and a rewrite that goes by field name misses the second one.
- `tests/unit/fixtures.test.ts` fails the build if there's a MAC, email address, JWT or AWS key in `tests/fixtures/` that isn't the documented example.
- For a bug report, paste the output of `scripts/capture-fixture.js --redact`, never a raw capture. The script removes passwords and tokens, and cuts each gateway's MAC address to its last four characters. It doesn't take out your account's sequence numbers or the time of the capture. Read it before you paste it. The redaction is good, but it's not a guarantee.

## Best Practices for Users

1. Keep Homebridge and this plugin up to date.
2. Run Homebridge with as few privileges as possible, and don't expose it to the internet.
3. Protect the Homebridge configuration file, and every backup of it, like a password file, because there's a password in it.
4. If you only want the readings, turn on `options.readOnly`. Then the plugin can't change anything.
5. Leave `options.allowPowerOff` off unless you've thought about what "turn everything off" means in February.
6. If you'd rather not have your main NaviLink account in a config file, think about using a separate account just for this.

## Response Timeline

- **Acknowledgment**: Within 48 hours
- **Initial assessment**: Within 1 week
- **Fix timeline**: Depends on severity
  - Critical: 24-48 hours
  - High: 1 week
  - Medium: 2 weeks
  - Low: Next release
