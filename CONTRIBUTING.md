# Contributing to homebridge-navilink

Thanks for helping out. This page explains how to get started.

## The most useful thing you can contribute

A redacted capture from an appliance that isn't in the NCB family:

```bash
npm run build
node scripts/capture-fixture.js --redact
```

The [supported devices table](docs/README-DETAILED.md#supported-devices) is confirmed on an NCB-240E, and by a user on an NHW700-199AE. For the other families, the plugin uses the same table as the NaviLink app, but nobody has confirmed them. With a capture from one of those, we can confirm it. Read the capture before you post it. [Reporting a bug](scripts/README.md#reporting-a-bug) says what's still in it.

## Getting Started

You need **Node.js 22, 24 or 26**, which is the range that the plugin declares in `engines`. CI runs the tests on all three.

1. Fork the repository
2. Clone your fork:
   ```bash
   git clone https://github.com/YOUR_USERNAME/homebridge-navilink.git
   cd homebridge-navilink
   ```
3. Install dependencies:
   ```bash
   npm install
   ```

## Development Workflow

### Running Tests

```bash
npm test              # Build, then Jest with coverage (NODE_ENV=test)
npm run lint          # Warnings are failures
npm run lint:fix      # Auto-fix style issues
npx tsc --noEmit -p tsconfig.test.json  # src + tests
```

The tests never use the network. They also refuse to run if `NAVILINK_EMAIL` or `NAVILINK_PASSWORD` is set in your environment, so that a half-finished test can't send your own credentials to Navien.

### Code Style

- Use `const`/`let`, never `var`
- Use async/await instead of raw Promises
- Add JSDoc comments for public functions
- Write comments that explain *why*, not *what*
- Follow the patterns in the existing code

### Making Changes

1. Create a feature branch:
   ```bash
   git checkout -b feat/your-feature-name
   ```
2. Make your changes
3. Add or update tests
4. Check that all tests pass: `npm test` (coverage must stay >= 80%)
5. Check that the linter passes: `npm run lint`
6. Build the compiled output with `npm run build`, and commit any changes under `dist/`. We keep `dist/` in git on purpose, so you can install the plugin from a git URL. CI fails if it doesn't match `src/`.
7. Commit with a message that describes the change

### Commit Messages

Use [Conventional Commits](https://www.conventionalcommits.org). release-please reads the PR titles to make the releases, so start yours with one of these prefixes:

- `feat:` - New feature (minor bump)
- `fix:` - Bug fix (patch bump)
- `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer - major bump
- `docs:` / `test:` / `refactor:` / `chore:` / `ci:` - no release

Example: `feat: expose hot water flow as a sensor`

[RELEASING.md](RELEASING.md#version-bumps) has the full table.

## Pull Request Process

1. Update the docs if they need it
2. Make sure that CI passes (build, lint, typecheck, tests, `dist/` in sync)
3. Ask the maintainers for a review

> Leave `CHANGELOG.md` alone, because release-please writes it from your Conventional Commit and PR titles. See [RELEASING.md](RELEASING.md).

### PR Checklist

- [ ] Tests added or updated
- [ ] The linter passes
- [ ] `dist/` rebuilt and committed (`npm run build`)
- [ ] Docs updated
- [ ] No credential, MAC address or real account in any committed file
- [ ] The PR title describes the change (Conventional Commits)

## Adding a Capability

New accessories are welcome. [DEVELOPMENT.md](DEVELOPMENT.md#adding-a-capability) explains the steps, and [docs/PROTOCOL.md](docs/PROTOCOL.md) shows what we already know about the protocol. Read these four points before you start:

- **This plugin controls a gas appliance.** If you guess a command code and get it wrong, you don't just get a wrong colour on a tile. Write down anything new in PROTOCOL.md, and add a fixture that a test checks.
- **What matters is whether it works well in HomeKit, not whether the protocol offers it.** A tile, a scene, an automation trigger or a spoken command is a good fit. Editing a weekly schedule isn't: HomeKit can't show one, and a second schedule that disagrees with the NaviLink app is worse than none. We'll decline a PR that does that, however good the code is. Turning the app's schedule on or off is different, because it's a single on/off. That switch exists, and it never changes what's in the schedule. If you aren't sure whether your idea fits, please open an issue first.
- **Never commit a raw capture.** A frame has your gateway's MAC and your account's sequence numbers in it, and `device/info` has your street address. `scripts/pseudonymise.js` replaces the values you list and then checks its own output. A test also fails the build if a fixture has a real MAC address, email address, token or street address in it, but don't rely on it: take those values out before you commit.
- **Don't break anybody's rooms.** The identity of an accessory is what keeps its tile in its room, scenes and automations. A new capability must not change the identity of an existing accessory. If it has to, say so clearly in the PR, so that we can handle it as a migration and nobody is surprised.

## Reporting Bugs

Please use the GitHub issue template, and include:
- Homebridge version
- Plugin version
- Node.js version
- Appliance model and the `family=` value from the startup log
- Steps to reproduce the problem
- What you expected, and what happened instead
- The log lines around the problem, and the output of `node scripts/capture-fixture.js --redact`

**Never paste your NaviLink email, password, or anything from a sign-in response.** The tokens in that response are live credentials for your account and for AWS IoT. Read the log before you paste it, and take out anything private. Paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts.

## Feature Requests

Open an issue, and tell us:
- What you'd like the plugin to do
- What it would help you with
- Any ideas for how it could work

## Questions?

Look through the [existing issues](https://github.com/tbaur/homebridge-navilink/issues) first. If your question isn't there, open a new one.

---

Thank you for contributing.
