# Releasing

[release-please](https://github.com/googleapis/release-please) makes the releases. It works out the version, `CHANGELOG.md`, the git tag, the GitHub Release, and `npm publish` from the commit messages, so don't edit or run any of those by hand.

## Shipping a release

1. **Branch and commit.** Commit the `dist/` build together with the source. CI fails if they don't match.
2. **Open a PR with a Conventional Commit title.** The title decides the next version. See [Version bumps](#version-bumps).
3. **Let the checks pass, then squash-merge to `main`.** The PR title becomes the commit that release-please reads. GitHub won't merge a PR until its required checks have passed. See [Setup that is already done](#setup-that-is-already-done).
4. **release-please opens a Release PR** titled `chore(main): release X.Y.Z`. If you merge several PRs, they all go into the same one.
5. **Read its diff.** It must change exactly four files. See [Read the Release PR diff](#read-the-release-pr-diff).
6. **Approve its checks.** GitHub holds them, so they won't run on their own. See [Approve the Release PR checks](#approve-the-release-pr-checks).
7. **Merge it.** `release.yml` then tags `vX.Y.Z`, publishes the GitHub Release, and runs the `build`, `verify` and `publish` jobs described in [Release jobs](#release-jobs).
8. **Confirm it landed:** `npm view homebridge-navilink version`. It can take a few minutes for a new version to show up there.

## Before a release

The test suite never uses the network, so it can't tell you whether the cloud still behaves the way this plugin expects. Before a release, run this with a real account. It only reads:

```bash
npm run build
node scripts/smoke.js
node scripts/pseudonymise.js --in tests/fixtures --check
```

`smoke.js` runs through the whole path: sign-in, the AWS credential exchange, the SigV4 URL, the MQTT handshake, unique identities, the subscription and both read commands. Navien doesn't publish this interface, so it can change without warning, and this is the only check that would notice.

`pseudonymise.js --check` lists every MAC address, email address, JWT and AWS key in the committed fixtures. It doesn't fail when it finds one, so read the list and make sure that none of them is real. `node scripts/capture-fixture.js --redact` is for bug reports, not for this check.

Don't edit `CHANGELOG.md` by hand. release-please writes it on the Release PR.

## Release jobs

A release has three jobs in `release.yml`. They're separate so that no development tool ever runs in a place where it could change or publish the package:

- **`build`** installs with `--ignore-scripts`, audits the runtime dependencies, builds with `tsc`, checks the build against the committed `dist/`, and packs the tarball. Only npm and the TypeScript compiler run here. The `dist/` check makes sure that the published files are exactly the ones in git.
- **`verify`** runs the code checks and the tests on the same commit. It can't publish, and it never touches the tarball.
- **`publish`** downloads that tarball and publishes it with provenance. It's the only job with `id-token: write`, and publishing a tarball doesn't run any of the package's scripts.

`publish` only runs if `build` and `verify` both pass. If an advisory comes out between the merge and the release, the runtime audit in `build` stops the release.

### If a release job fails

release-please has already tagged `vX.Y.Z` and published the GitHub Release by the time these jobs run, so if one fails, you have a release that never reached npm. The most likely cause is the runtime audit, because an advisory came out after the Release PR was merged.

1. Fix the cause on a branch. For an advisory, update the runtime dependency it's about. Dependabot's `fix:` pull requests do this for you.
2. Merge it. release-please opens the next Release PR, `vX.Y.Z+1`, and that one publishes as usual.
3. Edit the GitHub Release for `vX.Y.Z` to say it was never published to npm. Don't delete or move the tag, because release-please reads it.

## Approve the Release PR checks

`github-actions[bot]` opens the Release PR, because `release.yml` passes `github.token` to release-please. GitHub creates its Tests and OSV-Scanner runs, but holds them until someone with write access approves them.

**Approve them before you merge.** Click "Approve and run" on the Release PR's Checks tab, or do it from the command line:

```bash
sha=$(gh pr view <PR> --json headRefOid --jq .headRefOid)
gh api "repos/tbaur/homebridge-navilink/actions/runs?head_sha=$sha" --jq '.workflow_runs[] | select(.conclusion=="action_required" or .status=="action_required") | .id'
gh api -X POST repos/tbaur/homebridge-navilink/actions/runs/<RUN_ID>/approve
```

- Approve each run id that the list returns. A Release PR usually has two.
- You have to do this for every release, and again each time release-please updates an open Release PR.
- **You can't merge a Release PR until they pass.** The required checks wait for the held runs. Until you approve them, the Release PR shows those checks as expected, and the Merge button stays disabled. If a run ends as `failure` with zero jobs and no logs, nothing is broken. It means that nobody approved it.

The only way around this step is to open the Release PR as somebody else, which needs a GitHub App or a PAT. Neither is set up here, and approving each release is less work.

## Read the Release PR diff

A good Release PR changes exactly four files: `package.json`, `package-lock.json`, `CHANGELOG.md` and `.release-please-manifest.json`. Every change is a version number or changelog text.

**If it changes anything else, the release branch was made before some of the commits it's releasing, and merging it would *undo* them.** Close the Release PR, delete its branch (`release-please--branches--main--components--homebridge-navilink`), and let the next push to `main` open a fresh one.

## Version bumps

| PR title prefix | Example | Version bump |
|---|---|---|
| `fix:` | `fix: treat a zero outdoor reading as no sensor` | patch (1.0.0 → 1.0.1) |
| `feat:` | `feat: expose hot water flow as a sensor` | minor (1.0.0 → 1.1.0) |
| `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer | `feat!: drop Node 22` | major (1.0.0 → 2.0.0) |
| `chore:`, `docs:`, `refactor:`, `test:`, `ci:` | `docs: fix typo` | no release |

To choose the version yourself, add a `Release-As: X.Y.Z` footer to the squash commit. That's how 1.0.0 was made. Since 1.0.0, `feat:` is a minor and a breaking change is a major. The `bump-patch-for-minor-pre-major` and `bump-minor-pre-major` flags in `release-please-config.json` only matter for 0.x versions.

Dependabot titles runtime bumps `fix:` and development bumps `chore:` (see `.github/dependabot.yml`), so an update to something that users install makes a patch release by itself, while an update to a test tool waits for the next release.

## Setup that is already done

- **Publishing** uses npm Trusted Publishing (OIDC), so there's no `NPM_TOKEN`. On npmjs.com, the package is linked to this repo's `release.yml`, under Settings → Trusted Publisher. You don't have to do this again for each release.
- **Actions may create pull requests** (Settings → Actions → General → Workflow permissions). Without it, release-please makes the branch but can't open the PR.
- **`main` is protected** by the repository ruleset `main` (Settings → Rules → Rulesets).
  - A PR is required (0 approvals), history stays linear, force-pushes and deletions are blocked, and two checks from GitHub Actions must pass before a PR can merge: `Tests passed` and `scan-pr / osv-scan`. `Tests passed` is green only when the whole `test` matrix, `security` and `secrets` are.
  - The branch also has to be up to date with `main`. If `main` has moved, run `gh pr update-branch <PR>` and wait for the checks again.
  - Nobody is on the bypass list, so not even the maintainer can merge past a red check.
  - If you rename `Tests passed` or the job of the OSV scan, update the ruleset at the same time, or every PR waits for a check that never comes. If you add a job to `test.yml` that has to pass, add it to the `needs` of `tests-passed`.
  - OSV-Scanner also runs on every push to `main`, so an alert that's been fixed closes when you merge.
  - Release starts on a push to `main` too. The `build` and `verify` jobs run the runtime audit, build, lint and tests before `publish` starts, so nothing reaches npm untested.

## Notes

- **The version comes from `.release-please-manifest.json`.** release-please also sets the one in `package.json`, so don't edit either by hand.
- **release-please settings** are in `release-please-config.json`.
- **If you change a control command, say so in the PR title and description,** because that changes what the plugin really does to somebody's boiler. The title becomes the changelog entry.
- **If you change how an accessory is identified, say so too.** Anything that changes an accessory's identity creates it again in HomeKit, and the user loses its room and automations. If you can, take over the existing accessory instead. If you can't, explain why in the PR.

## Manual fallback

You'll rarely need this. It skips the provenance from CI and doesn't update the manifest. If there's no other way:

```bash
npm run clean && npm run build && npm run lint && npm test
npm publish --dry-run   # verify contents
npm publish             # requires npm login + OTP
```
