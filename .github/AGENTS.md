# CI and publishing notes

## npm Trusted Publishing (OIDC)

- Requires Node 24+ (ships npm 11.5.1+). npm 10.x only supports provenance signing via OIDC, not tokenless publishing.
- `NODE_AUTH_TOKEN: ""` in the publish step is critical. `actions/setup-node` injects a placeholder token (`XXXXX-XXXXX-XXXXX-XXXXX`) that overrides OIDC. Setting it to empty string clears it so npm falls through to OIDC auth.
- The 404 error from npm on publish with an invalid token is misleading — it looks like a missing package, not an auth failure. npm returns 404 instead of 401 on PUT with bad tokens.
- `publishConfig.provenance: true` in package.json makes provenance automatic. No `--provenance` flag needed in CI.
- Trusted publisher config on npmjs.com must match exactly: owner, repo, workflow filename. No environment field.

## Workflows

- `ci.yml`, `codeql.yml`, `dependency-review.yml`, `scorecard.yml` and `vuln-scan.yml` are thin callers of reusable workflows in `actualyze-ai/oss-workflows`. `ci.yml` calls `node-ci.yml` and the others call the workflow of the same name. Each pins the workflow by full commit SHA with its tag in a comment, sets `permissions: {}` at the top and grants the calling job only what the oss-workflows README lists for that workflow. Move every pin to the same commit together.
- `ci.yml` runs on pull requests, merge groups and pushes to `main`. Its jobs are `ci / check (node 24)` (`npm ci`, `npm run check`, `npm audit signatures`) and `ci / workflow lint` (actionlint and zizmor over every workflow, `release.yml` included). Node 22 is not in the matrix because the E2E lane's embedded OpenCode host (`@opencode/util`) uses `await using`, which Node 22 cannot parse. It also calls `load-test.yml`.
- `load-test.yml` lives in this repository. `ci.yml` and `release.yml` call it, so pull requests prove the steps a release depends on. Its `package` job packs the plugin once, uploads `package.tgz` as an artifact and outputs its SHA-256 checksum. Its `load` jobs check that checksum and run `scripts/load-test.mjs` on the file with the oldest supported and the newest OpenCode. The newest one is not pinned, so those jobs hold no credential and pass nothing on.
- `dependency-review.yml` fails a pull request that adds a dependency with a moderate or worse advisory or a license outside the shared allow list. Exempt a package from the license check (`allow-dependencies-licenses`) only with its reason recorded beside the entry.
- `vuln-scan.yml` runs daily and on `workflow_dispatch`. Its job needs `actions: read`, `contents: read` and `issues: write`, or the run fails to start, which shows only on the next scheduled or dispatched run. It audits the full tree (development dependencies included) against `.github/audit-exceptions.txt`, verifies the registry signatures of the installed dependencies and checks this package's published versions for provenance, apart from those `.github/provenance-baseline.txt` lists. Every change to `.github/audit-exceptions.txt` needs a review from `oss-release-approvers`. The oss-workflows README ("Audit exceptions") says which advisories may be excepted.
- `release.yml` runs on a `v*` tag push: check and load test, then npm publish and GitHub Release. Only the `release` job holds `id-token: write` and `contents: write`. It checks out and builds nothing. It downloads the artifact the load test ran on, compares its checksum with the `package` job's output and the tag with the package's version, and publishes that file. Keep the `release.yml` filename: the npm trusted publisher names it. Its actions are pinned by SHA. `package-manager-cache: false` keeps `actions/setup-node` from restoring an Actions cache into the release build.
- `persist-credentials: false` on `release.yml` and `load-test.yml`: no job pushes to git.
- The `prepack` lifecycle script runs `compile` (tsup) on `npm pack`, so packing needs no separate build step. Publishing a tarball runs no lifecycle script, so nothing is rebuilt after the load test.

## Tag Rules

- Organization rulesets on `actualyze-ai` apply to every tag. Only maintainers can create one, and tags cannot be moved or deleted.
- No workflow may move, delete, or recreate a tag, so there is no rolling `latest` snapshot release.
- A pushed version tag is final. When its release run fails because of the code, fix it and release the next version.
