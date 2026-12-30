# Maintenance scripts

CI can't talk to a real NaviLink account or to real hardware, so that's what these scripts are for. They aren't in the published package (`files` in `package.json` leaves this directory out), and they aren't part of the test suite.

`smoke.js` and `capture-fixture.js` use the compiled plugin in `dist/`, not their own version of the protocol, so what you see is what the published code really does. Run `npm run build` first.

No script has an account built in. The email and password come from `NAVILINK_EMAIL` and `NAVILINK_PASSWORD`, or the script asks you for them and doesn't show the password while you type. **No script takes a password as a command-line argument**, because it would end up in your shell history and, on most systems, in the process list, where any other user on the machine can see it.

| Script | Writes to the appliance? | What it's for |
| --- | --- | --- |
| `smoke.js` | No | A check of the whole path before a release: sign-in, MQTT handshake, unique identities, a redacted `channelinfo` / `channelstatus` pair |
| `capture-fixture.js` | No | Records raw `channelinfo` and `channelstatus` frames, or prints a redacted pair for a bug report |
| `pseudonymise.js` | No | Replaces the real values in a capture, then checks that none of them is left |

The two scripts that use the network never publish to the control topic, so they can't change a setpoint, the power or recirculation. `pseudonymise.js` never talks to the cloud. If you want to capture a particular state, set it in the NaviLink app first.

There's no script that sends a control command, and that's on purpose. The appliance heats a house and burns gas. A tool that only exists to send it commands from a terminal would cause an accident sooner or later, and it isn't worth that. Use the Home app to change something, and read the result here.

## Before a release

```bash
npm run build
node scripts/smoke.js
node scripts/pseudonymise.js --in tests/fixtures --check
```

`smoke.js` checks that the whole path still works with a live account: sign-in, the AWS credential exchange, the MQTT handshake, unique identities, and both read commands. `pseudonymise.js --check` lists every MAC address, email address, JWT and AWS key in the committed fixtures. It doesn't fail when it finds one, so read the list and make sure that none of them is real.

## Reporting a bug

```bash
node scripts/capture-fixture.js --redact
```

This prints both frames. Passwords and tokens are removed, each gateway's MAC address is cut to its last four characters, and nothing else is changed. That last part matters: the field that explains a problem is usually one that nobody thought to copy by hand. So paste all of it, not only a part.

It also means that your account's sequence numbers and the time of the capture are still there, if they're in the frame. If you don't want them to be public, take out only those by hand.

Read it before you paste it. The redaction is good, but it's not a guarantee.

## Capturing a fixture

```bash
# Put the appliance in the state you want to record first, in the NaviLink app.
node scripts/capture-fixture.js --label recirculating
node scripts/pseudonymise.js --map ~/navilink.map.json
```

Captures go to `tests/fixtures/raw/`. Git ignores that directory, because an unredacted frame has your gateway's MAC address and your account's sequence numbers in it. Only pseudonymised files belong in `tests/fixtures/`.

### The substitution map

This is a JSON file with *your* real values in it, so you must never commit it. Keep it outside the repository, or name it `*.map.json` here, which git ignores.

```json
{
  "substitutions": [
    ["<your gateway's MAC, 12 hex characters>", "a1b2c3d4e5f6"],
    ["<your account sequence number>", "100000"],
    ["<your home sequence number>", "200000"],
    ["<your appliance's name>", "Zone One"]
  ],
  "rename": [
    ["navilink-ch1.channelinfo.json", "ncb-240e.channelinfo.json"]
  ]
}
```

The values on the left are the exact strings from your own capture. The example only has placeholders there because this file is public, and your values must not be.

The script replaces the longest values first, so a short value can't replace a part of a longer one. It looks for each value in both upper and lower case, and there's a good reason for that. The REST device list writes a MAC in upper case, and the MQTT topics write the same MAC in lower case. If the script only looked for one of them, the other would stay in the file.

Replace each value with one of the same kind: a MAC with a MAC, a six-digit sequence number with a six-digit sequence number. That way the parser is still tested against realistic values.

### Read the audit

At the end, the script lists every MAC, email address, JWT and AWS key that's still in the output. It fails if one of the values in your map is still there. Only you can tell whether the other values on the list are made up, so read the list. Don't rely on the exit code alone.

The list can't show you a name, a sequence number or the time of the capture, because the script doesn't recognise those. Put the names and sequence numbers in your map, and replace the time by hand. The [fixtures page](../tests/fixtures/README.md#the-values-that-were-replaced) explains how.

The script checks the *output*. It doesn't go by the list of fields it was told about, and that difference matters. A NaviLink frame has the gateway MAC in it twice, in two spellings: once in `response.macAddress`, and again inside `clientID` and both topic strings. If you only replace it by field name, you miss the second one. `tests/unit/fixtures.test.ts` fails the build if there's a MAC anywhere in `tests/fixtures/` that isn't the documented example.

```bash
# Audit what is already committed, without rewriting anything:
node scripts/pseudonymise.js --in tests/fixtures --check
```

## Note on output

`smoke.js` prints the names of your appliances and masked MACs. `capture-fixture.js` writes files with the real addresses in them, unless you use `--redact`. Either way, the output describes your home and your account, so read it before you attach it to a public issue.
