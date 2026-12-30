# Releasing

Releases are automated with [release-please](https://github.com/googleapis/release-please). Versions, `CHANGELOG.md`, git tags, GitHub Releases and `npm publish` all come from commit messages. None of them are edited or run by hand.

## Shipping a release

1. **Branch and commit.** Include the `dist/` build with the source. CI fails if the two have drifted.
2. **Open a PR with a Conventional Commit title.** The title picks the next version. See [Version bumps](#version-bumps).
3. **Let the checks pass, then squash-merge to `main`.** The PR title becomes the commit release-please reads. GitHub will not merge a PR whose required checks have not passed; see [Setup that is already done](#setup-that-is-already-done).
4. **release-please opens a Release PR** titled `chore(main): release X.Y.Z`. Several merged PRs are batched into one.
5. **Read its diff.** It must change exactly four files. See [Read the Release PR diff](#read-the-release-pr-diff).
6. **Approve its checks.** They are held and will not run on their own. See [Approve the Release PR checks](#approve-the-release-pr-checks).
7. **Merge it.** `release.yml` then tags `vX.Y.Z`, publishes the GitHub Release, and runs the `build`, `verify` and `publish` jobs described in [Release jobs](#release-jobs).
8. **Confirm it landed:** `npm view homebridge-navilink version`. The registry can lag a few minutes behind a successful publish.

## Before a release

The test suite never touches the network, so it cannot tell you the cloud still behaves the way this plugin assumes. Against a real account, read-only:

```bash
npm run build
node scripts/smoke.js
node scripts/pseudonymise.js --in tests/fixtures --check
```

`smoke.js` exercises the whole path end to end: sign-in, the AWS credential exchange, the SigV4 URL, the MQTT handshake, identity uniqueness, the subscription and both read commands. An interface nobody publishes can change without warning. This is the only check that would notice. `pseudonymise.js --check` confirms that nothing identifying has crept into the committed fixtures. Use `node scripts/capture-fixture.js --redact` when filing a bug report, not as the pre-release recipe.

Do not edit `CHANGELOG.md` by hand. release-please writes it on the Release PR.

## Release jobs

A release runs in three jobs in `release.yml`, so that no development tool runs where it could change or publish the package:

- **`build`** installs with `--ignore-scripts`, audits the runtime dependencies, builds with `tsc`, checks the build against the committed `dist/`, and packs the tarball. Only npm and the TypeScript compiler run here. The `dist/` check makes the published files exactly the ones in git.
- **`verify`** runs the code checks and the tests on the same commit. It cannot publish and never touches the tarball.
- **`publish`** downloads that tarball and publishes it with provenance. It is the only job with `id-token: write`, and publishing a tarball runs none of the package's scripts.

`publish` runs only when `build` and `verify` both pass. The runtime audit in `build` is what stops a release when an advisory was published between the merge and the release.

### If a release job fails

release-please has already tagged `vX.Y.Z` and published the GitHub Release by the time these jobs run, so a failure leaves a release that never reached npm. The likeliest cause is the runtime audit, when an advisory was published after the Release PR merged.

1. Fix the cause on a branch. For an advisory, bump the affected runtime dependency. Dependabot's `fix:` prefix does this on its own.
2. Merge it. release-please opens the next Release PR, `vX.Y.Z+1`, and that release publishes normally.
3. Edit the GitHub Release for `vX.Y.Z` to say it was never published to npm. Do not delete or move the tag: release-please reads it.

## Approve the Release PR checks

The Release PR is authored by `github-actions[bot]`, because `release.yml` passes `github.token` to release-please. GitHub creates its Tests and OSV-Scanner runs but holds them until a user with write access approves.

**Approve the held runs before merging.** Either click "Approve and run" on the Release PR's Checks tab, or approve them from the CLI:

```bash
sha=$(gh pr view <PR> --json headRefOid --jq .headRefOid)
gh api "repos/tbaur/homebridge-navilink/actions/runs?head_sha=$sha" --jq '.workflow_runs[] | select(.conclusion=="action_required" or .status=="action_required") | .id'
gh api -X POST repos/tbaur/homebridge-navilink/actions/runs/<RUN_ID>/approve
```

- Approve each run id that the list returns. A Release PR usually has two.
- The approval does not stick. It is needed on every release, and again whenever release-please updates an open Release PR.
- **A Release PR cannot be merged until they pass.** The required checks wait on the held runs, so an unapproved Release PR shows them as expected and the Merge button stays disabled. A run that finalises as `failure` with zero jobs and no logs means nobody approved it, not that anything broke.

The only way to remove this step is to author the Release PR as a different identity, which needs a GitHub App or a PAT. Neither is set up here, and approving each release is cheaper.

## Read the Release PR diff

A healthy Release PR changes exactly four files: `package.json`, `package-lock.json`, `CHANGELOG.md` and `.release-please-manifest.json`. Every change is a version number or changelog text.

**Anything else means the release branch was cut before some of the commits it is releasing, and merging it will *undo* them.** Close the Release PR, delete its branch (`release-please--branches--main--components--homebridge-navilink`), and let the next push to `main` open a fresh one.

## Version bumps

| PR title prefix | Example | Version bump |
|---|---|---|
| `fix:` | `fix: treat a zero outdoor reading as no sensor` | patch (1.0.0 → 1.0.1) |
| `feat:` | `feat: expose hot water flow as a sensor` | minor (1.0.0 → 1.1.0) |
| `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer | `feat!: drop Node 22` | major (1.0.0 → 2.0.0) |
| `chore:`, `docs:`, `refactor:`, `test:`, `ci:` | `docs: fix typo` | no release |

A `Release-As: X.Y.Z` footer on the squash commit forces that version. The 1.0.0 line was opened that way. After 1.0.0, `feat:` is a minor and a breaking change is a major. The `bump-patch-for-minor-pre-major` and `bump-minor-pre-major` flags in `release-please-config.json` only affect a 0.x line.

Dependabot titles runtime bumps `fix:` and development bumps `chore:` (see `.github/dependabot.yml`), so a dependency users install cuts a patch release on its own while a test dependency waits for the next release to carry it.

## Setup that is already done

- **Publishing** uses npm Trusted Publishing (OIDC), so there is no `NPM_TOKEN`. The package is linked on npmjs.com to this repo's `release.yml`, under Settings → Trusted Publisher. This is not reconfigured per release.
- **Actions may create pull requests** (Settings → Actions → General → Workflow permissions). Without it, release-please writes the branch but cannot open the PR.
- **`main` is protected** by the repository ruleset `main branch` (Settings → Rules → Rulesets): a PR is required (0 approvals), history stays linear, force-pushes and deletions are blocked, and six checks from GitHub Actions must pass before a PR can merge: `test (22.x)`, `test (24.x)`, `test (26.x)`, `security`, `secrets` and `scan-pr / osv-scan`. The branch has to be up to date with `main` first: when `main` has moved, run `gh pr update-branch <PR>` and wait for the checks again. Nobody is on the bypass list, so a red check cannot be merged past, by the maintainer either. Renaming one of those jobs means updating the ruleset in the same change, or every PR waits on a check that never reports. OSV-Scanner also runs on every push to `main`, so a fixed alert closes on merge. Release also starts on a push to `main`. The `publish` job re-runs build, lint and test before `npm publish`, so nothing ships untested.

## Notes

- **Version source of truth** is `.release-please-manifest.json`. The `package.json` version belongs to release-please and is never hand-edited.
- **Behaviour** is configured in `release-please-config.json`.
- **A change to a control command deserves a changelog note.** That changes what the plugin will actually do to somebody's boiler. Say so in the PR description.
- **Accessory-affecting releases** deserve a note too. Anything that changes an accessory's identity re-creates it in HomeKit and costs the user its room and automations. Prefer adopting, not re-keying, and say so in the PR when it cannot be avoided.

## Manual fallback

Rarely needed, and it bypasses CI provenance and manifest syncing. If unavoidable:

```bash
npm run clean && npm run build && npm run lint && npm test
npm publish --dry-run   # verify contents
npm publish             # requires npm login + OTP
```
