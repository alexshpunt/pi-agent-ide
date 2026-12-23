# Develop and release Pi Agent IDE

The public `pi-agent-ide` repository owns development and releases. Feature branches merge into `develop`. Ready changes merge into `main`. A versioned release starts from `main` and freezes it until the package is published and `main` has been merged back into `develop`, or the unpublished release is explicitly canceled. `develop` stays open throughout.

## Activate the single repository

Create public `develop` from public `main` before opening a feature PR. Merge the migration feature into `develop` after CI passes, then merge `develop` into `main` through a second reviewed PR. Do not merge or push `pi-agent-ide-dev` history: the migration branch must be based on public `main`, and only reviewed files belong in the PR. Confirm that `develop` passes CI, the nightly workflow runs against it, and main branch protection and release App permissions work on the public repository. Keep npm publishing manual. Archive the private product repository only after these checks; do not delete it as part of the migration.

## Keep develop current

Squash-merging `develop` into `main` makes their histories diverge. The **Synchronize main into develop** workflow merges `main` back into `develop` after every ordinary `main` push; it does not force-push. If a versioned release is active, it waits: the publish or cancel workflow synchronizes `develop` before lifting the freeze. Check the sync job after every main merge. If an ordinary sync fails because develop advances during its push or a merge conflicts, resolve the conflict and rerun the sync workflow manually on `main`. During a release, repair the conflict and retry Publish or Cancel instead; the versioned branch keeps the freeze until synchronization succeeds. Never start another develop-to-main PR before the synchronization succeeds.

## Nightly

See [Develop nightly](nightly.md). Nightlies test a pinned `develop` commit and keep an installable package and test reports in GitHub Actions for 30 days. They do not publish to npm.

## Flaky tests

In CI, Vitest repeats a failed test up to two more times, for unit and integration tests alike. A timing flake, such as a toolchain that starts slowly on a cold runner, passes on a repeat and does not reject a release candidate. A test that fails all three attempts is a real failure and still blocks. The repeats are off outside CI, so a developer sees a flaky test on the first run. Failed steps that run no tests, such as a runner setup, are not repeated; rerun the failed jobs of the run instead.

## Debugger checks

Real debugger integration tests and adapter/platform jobs are required: a failed debugger job fails the CI run and rejects a release candidate. They run in their own jobs and stay outside the shared CI test totals and badges.

## Windows coverage

On native Windows, CI checks:

- `Validate Windows core`: the type check; unit tests for path identity, the Doctor inventory, the debugger (with a mocked adapter) and the AST module, including a structural search with the bundled `ast-grep`; the package check, which installs the packed archive; and two real-Pi integration files, `native-host` from source and from that installation, and `lazy-builtins` from source.
- `Java debugger (windows-latest)`: the Java debugger lifecycle with a real adapter. The public-tool Java test is skipped on Windows.
- `SSH platforms`: file reads, edits, transfers, terminal input and Git changes through SSH from Windows and to Windows. This workflow runs only when the SSH backend, the terminal module or its own tests change.

CI does not check on Windows:

- Non-Java debuggers with a real adapter, such as Python, JavaScript, Go or .NET. The debugger catalog offers these on Windows, but a passing CI run does not show that they work there.
- AST, language server, lint, debugger and diagnostics tools through SSH from or to Windows. `SSH platforms` turns these modules off.
- The tests in `tests/integration/ssh-windows-*.integration.test.ts`. No Windows job includes these files, and CI does not provide the targets and helpers that they need.
- The debugger unit tests that skip on Windows: the breakpoint view test, and the Doctor checks for adapter startup and for the C#, Ruby, PHP, Lua, shell and PowerShell adapters. No AST test skips.

## Reuse full CI evidence

A release has two full test gates: the pinned promotion PR and the versioned candidate PR. Every other PR and every nightly also runs fully. A later push to `main` or `develop` can reuse a successful full CI run only when its exact Git tree, CI workflow, Node/npm/pnpm pins, and Linux/Windows runner image identities match.

A full run records this proof only when its test jobs passed, the debugger jobs included. CI checks the source run and attempt through GitHub, including the actual tested commit and both successful core jobs. Their results must be no older than 24 hours. Missing, failed, expired or incompatible evidence means a full run. A reused run never creates new evidence or extends its lifetime. New develop combinations and changed verification conditions therefore still get fresh tests.

The required `Validate` check and commit-range security scan still run on reused pushes. The CI summary links to the full source run rather than reporting new test counts. Reused pushes do not update test badges. Candidate packaging, installed-runtime tests, branch protection and exact-archive publication checks stay unchanged.

## Start a release

Choose a release cut by its full commit SHA. If that commit is not yet on main, promote it through a separate pinned branch such as `chore/promote-X.Y.Z`, not a PR whose head is the moving `develop` branch. The branch is the cut plus one empty commit of its own (`git commit --allow-empty`), so its head is never a commit of develop. A develop commit has a push run on develop, a later develop push cancels that run, and the cancelled required `Validate` check blocks the merge even when the PR run passed; `Validate` fails a PR into `main` whose head is a develop commit. Keep that promotion head unchanged while CI runs. New develop merges do not join the release unless its scope is explicitly changed. After promotion and main-to-develop synchronization succeed, start the versioned release below. See `.pi/skills/publish-pi-agent-ide/SKILL.md` for the agent runbook.

Run **Start release** on `main` with an unused `X.Y.Z` and finished release notes. The repository's default branch is `develop`, so choose `main` in **Run workflow** for this and the other release workflows; they refuse to run from any other branch. The workflow checks that no other release branch or registry version exists, creates `release/X.Y.Z` with the version and changelog update, and opens a PR to `main`. The App needs Contents and Pull requests write access to this public repository. Configure `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` as Actions secrets; never commit the key. A release branch is the freeze marker. The `Validate` check is required on PRs to `main`; it rejects `develop` while a release branch exists. It admits only the matching release PR or a `fix/release-*` PR labeled `release-fix`. Review the fix itself: a label is not proof that a change is a fix.
Only a branch named exactly `release/X.Y.Z` is an active release marker; older `release/v*` and `release/official-*` branches do not block a new release. Remove merged or abandoned release branches when no open PR, running workflow, or worktree still needs them. Delete with an expected-head lease and keep all release tags. Active release branches stay until publication and synchronization, or confirmed cancellation, finish.

During the freeze, fix defects in `main` through a labeled fix PR. Rebase `release/X.Y.Z` onto the updated `main` using `--force-with-lease` and wait for the release PR's new CI run. A changed base, head or archive requires fresh candidate evidence. Do not merge features into `main` while a release is active.

The release PR runs the full CI matrix. Its candidate step builds twice, compares archive bytes, scans and installs the package and tests the installed runtime. Do not merge a failed candidate. Squash-merge the verified PR into `main`; the protected `Validate` check must pass for the current head and base. Keep the release branch until publication and develop synchronization are complete.

## Refresh after failed CI/CD

Before publication, diagnose and verify the fix for a failed release check, then inspect the latest develop changes. Cancel the active unpublished candidate through the workflow, confirm synchronization, and prepare any remaining fixes in develop. Capture a fresh develop SHA, update the notes for the new scope, and promote it through a new pinned branch. Start a new candidate with the same unused version number. Do not reuse the old candidate's run or archive evidence. A watcher network error alone does not trigger a refresh, and a published or tagged version cannot be replaced.

## Verify, publish, finish

Run **Publish to npm** on `main` with the merged release PR number and its successful CI run ID. Leave `publish: false` to verify the PR, tree and artifact without publishing. For publication set it to `true` and approve the protected `npm` environment after examining that same verified archive. The workflow downloads the CI archive; it does not rebuild it. npm Trusted Publishing publishes only its exact bytes. A retry cannot replace a tag or overwrite an existing version with different bytes. Do not approve a stale or expired candidate: rerun validation instead.

After npm publication, **Synchronize develop and lift release freeze** checks the registry integrity, merges `main` into `develop`, pushes that merge, and deletes the unchanged release branch with a lease. If the merge conflicts or develop advances during the push, the branch stays in place and `main` remains frozen; resolve the conflict and retry the same verified release. The optional paid benchmark runs separately after npm publication; its failure is reported but does not undo publication. Set the Publish workflow's `benchmark` input to `false` when a paid run is not authorized; this does not skip candidate verification or synchronization. `PI_AUTH_JSON` and `HF_TOKEN` stay in Actions secrets for that benchmark.

To abandon an **unpublished** release, run **Cancel release** on `main` with its version and confirmation `cancel`. This closes its PR and deletes only the matching release branch if no registry version or tag exists. If the release PR was already merged, revert it on `main` through normal review, verify that its product and version changes are gone, then cancel. A package already published or tagged cannot be canceled.

## Protection and limits

Protect `main` against direct pushes and require the `Validate` check on PRs. The release-freeze check runs inside that required check; GitHub administrators who can bypass branch protection can also bypass the freeze. Review branch-protection permissions before relying on the freeze as a hard guarantee. GitHub's scheduler can delay nightly runs beyond the Berlin midnight hour; use manual dispatch to retry a skipped night. Verify the workflow on public branches before calling the migration complete. The existing public Git history and published tags are never rewritten or replaced. No old private repository code or history is needed for normal publication.
