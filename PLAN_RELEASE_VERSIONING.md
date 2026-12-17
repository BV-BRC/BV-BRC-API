# Plan: release versioning and a version endpoint

Status: decisions made 2026-12-17 (§2); implementation not started. Modelled on BV-BRC-Web's release workflows, which have worked
well. Copy that process, fix the two known weaknesses in it, and add one thing the website
does not have: an endpoint that reports exactly which release is running.

## 1. Where things stand

**API repository (BV-BRC/BV-BRC-API):**
- **Tags:** three, all without a `v` prefix.
  - `1.9.1` (2022-10) and `1.9.2` (2023-03).
  - `3.25.0` (2022-09), with a GitHub Release page "Production 3.25.0": *"Data API release to
    match website production release 3.25.0."* It marks API merge #120 (`670a2fba`). It was a
    deliberate marker that borrowed the website's version number, and it sorts above every
    real API version.
- **`package.json`:** says `1.9.3` on both `master` and `alpha`; that version was never
  tagged. Since `1.9.2` there are hundreds of commits and no release marker.
- **Workflows:** none besides `dependabot.yml`. No CI runs the offline suite on pull requests.

**Version reporting today:**
- `lib/userAgent.js` resolves a version once at startup, in this order:
  `BVBRC_API_VERSION` env var → `git describe --tags --always --dirty` → `package.json`.
  On alpha that gives `1.9.2-563-ga1bcc8c8` (563 commits past the 2023 tag).
- `GET /capabilities` returns it as `version`, documented as informational only.
- `GET /health` returns `OK (<package.json version>)`, i.e. `OK (1.9.3)` on both
  deployments. It cannot tell alpha from production.
- The same string goes out as `User-Agent: bvbrc-api/<version>`. Cloudflare allowlists the
  `bvbrc-*` form.

**BV-BRC-Web (the model):**
- **Release** (`workflow_dispatch` on `alpha`, input: patch/minor/major + message) runs
  `npm version`, pushes `release/vX.Y.Z`, and opens a PR to `alpha`.
- **Tag Release** runs when a `release/v*` PR merges to `alpha`. It pushes an annotated tag
  `vX.Y.Z` and deletes the branch.
- **Hotfix** (`workflow_dispatch` on `master`) computes master's patch + 1 and refuses
  anything at or above alpha's version. It opens a `hotfix/vX.Y.Z` PR to `master`.
- **Tag Hotfix** runs when that PR merges. It tags the commit and cherry-picks to
  `alpha`/`beta` (skipping if a `Cherry-picked-from:` trailer shows the fix is already
  there, and never carrying the version bump).
- **Lane invariant:** `master` is on a lower version line than `alpha` (website: `3.59.x` on
  master, `3.60.x` on alpha). That lets a production hotfix take a number that alpha will
  never reuse.
- **`check-workflow-shell.js`** runs `bash -n` on every `run:` block in CI, because
  hand-dispatched workflows otherwise fail only on the day they are needed.

## 2. Decisions (made 2026-12-17)

1. **The alpha → master merge (#239) is released as `v2.0.0`.** It is a major bump because
   this release changes client-visible behaviour:
   - `limit(0)` now returns zero rows;
   - malformed values and bare apostrophes now get a 400 where they used to return every row;
   - GenBank downloads are accepted only from `/genome/`;
   - over-broad joins are refused;
   - contig FASTA headers have a new format.
2. **Tags use the `v` prefix** (`v2.0.0`), as the website does. `git describe` treats the old
   bare tags and the new ones alike.
3. **The `3.25.0` tag and its release page are deleted** (done 2026-12-17). It is harmless to `git describe`
   (that picks the nearest tag, not the highest), but anything that picks the "latest" tag by
   version number would pick it. It is removed before the first `v2.0.0` release so no tooling
   ever sees it. For the record: tag `3.25.0` → `670a2fba` (merge of #120, 2022-09-28); the
   release "Production 3.25.0" was published 2022-10-19 by olsonanl, with no assets and the
   body quoted in §1.
4. **Every tag gets a GitHub Release page**, created by the tag workflows
   (`gh release create vX.Y.Z --title … --notes-file …`), with the body taken from the
   release or hotfix PR. `v2.0.0`'s page carries `Docs/RELEASE_NOTES_alpha_to_master.md` as
   its notes.

## 3. Phase 1: workflows (copied from BV-BRC-Web, with two fixes)

Add `.github/workflows/`:

| workflow | trigger | does |
|---|---|---|
| `release.yml` | dispatch: `version_type` (patch/minor/major), `release_message` | from `alpha`, run `npm version <type> --no-git-tag-version`, push `release/vX.Y.Z`, open a PR to `alpha` |
| `release-tag.yml` | `release/v*` PR merged into `alpha` | annotated tag `vX.Y.Z` on the merge commit, GitHub Release, delete the branch |
| `hotfix.yml` | dispatch: `hotfix_message`, optional explicit version | from `master`: version = master patch + 1, which must be below alpha's; open a `hotfix/vX.Y.Z` PR to `master` |
| `hotfix-tag.yml` | `hotfix/v*` PR merged into `master` | tag + GitHub Release; cherry-pick to `alpha` via PR, skipping if a `Cherry-picked-from:` trailer shows it is already there; manifest conflicts resolved in alpha's favour |
| `ci.yml` | every PR to `alpha`/`master` | `npm ci`, the offline suite (975 tests today), the CORS security suite, `bash -n` on every workflow `run:` block |

Differences from the website, both deliberate:
- **No `${{ inputs.* }}` or `${{ github.event.* }}` inside `run:` scripts.** The website's
  `release.yml` puts `${{ inputs.release_message }}` directly into the shell, so a message
  containing `"`, `` ` `` or `$(...)` breaks the step or runs as code. Pass every input
  through `env:` and quote it, as the website's newer hotfix workflows already do. The CI
  lint should reject the `${{ … }}`-in-`run:` pattern as well as checking syntax.
- **`ci.yml` exists.** The API has no CI today. Release PRs, hotfix PRs and dependabot PRs
  should all show a green offline suite before merge.
- **No `beta` lane.** The API deploys only `alpha` and production. If a third lane appears,
  add it to the cherry-pick matrix.

Further hardening applied in PR B (2026-12-17), each against a concrete failure in the
website's copies:
- **Tags go on `merge_commit_sha`,** not on whatever the branch tip is when the job runs. The
  website's tag jobs check out `master` and tag `HEAD`, which is wrong if anything merges in
  between.
- **The tag must agree with `package.json` at that commit,** and must be `vX.Y.Z`; otherwise
  the job fails rather than publishing a mislabelled tag. An existing tag is never moved.
- **Fork branches are refused** (`head.repo.full_name == github.repository`). Otherwise a
  fork PR whose branch is named `release/v9.9.9` would be tagged on merge.
- **The `Cherry-picked-from:` trailer is read from the PR body too.** A merge commit's message
  carries only the PR title, so on the website the trailer works only for squash merges.
- **Each tag gets a GitHub Release** (`gh release create --verify-tag`) whose notes are the PR
  body, i.e. the release or hotfix message.
- **`concurrency` groups** keep two dispatches of the same workflow from racing.
- **`actions/checkout@v7` and `actions/setup-node@v7`** (node24 runtimes; `ci.yml` too). v4
  ran on the deprecated Node 20. setup-node v5/v6's breaking changes concern *automatic*
  caching from a `packageManager` field; `ci.yml` sets `cache: npm` explicitly, so neither applies.

Repository settings (checked 2026-12-17, **already in place**):
- Settings → Actions → General → Workflow permissions: **read and write**
  (`default_workflow_permissions: write`), and **allow GitHub Actions to create and approve
  pull requests** (`can_approve_pull_request_reviews: true`). The release workflow needs both to
  open its PR.
- If `alpha`/`master` are protected, allow the release and hotfix PRs through the normal
  review path. The tag workflows push only tags, not branches.

One known limitation, the same as on the website: a PR opened with `GITHUB_TOKEN` does not
trigger other workflows, so `ci.yml` will not start automatically on release and hotfix PRs.
Either re-run it by hand on those PRs (they change only `package.json`/`package-lock.json`),
or have the release workflows open their PRs with a fine-grained token or GitHub App token.

## 4. Phase 2: report the version

### Extend the resolver

Change `lib/userAgent.js`, or move it to `lib/version.js` and re-export it, so one startup
resolution yields a structure instead of a string:

| field | source | example |
|---|---|---|
| `version` | `package.json` (the release number, set by the workflow) | `2.0.0` |
| `tag` | `git describe --tags --exact-match` (null unless HEAD is exactly a tag) | `v2.0.0` |
| `describe` | `git describe --tags --always --dirty` | `v2.0.0-3-g1a2b3c4d` |
| `commit` | `git rev-parse HEAD` | full SHA |
| `dirty` | `describe` ends in `-dirty` | `false` |
| `started_at` | process start time | ISO timestamp |
| `node` | `process.version` | `v22.4.1` |

- **Environment overrides for deployments that are not a git checkout** (e.g. the
  Singularity image): `BVBRC_API_VERSION` keeps its meaning, and a new `BVBRC_API_COMMIT`
  supplies the commit.
- **Keep the User-Agent unchanged in shape:** `bvbrc-api/<describe>`. Check that the
  Cloudflare allowlist accepts the `v` prefix (`bvbrc-api/v2.0.0-3-g…`). If unsure, strip a
  leading `v` for the User-Agent only.
- **Every field stays sanitized**, as today (`[A-Za-z0-9._+-]`). These values reach remote
  hosts.

### New endpoint: `GET /version`

Recommend a **new** endpoint rather than growing `/capabilities`. The two answer different
questions: `/capabilities` is "what can I use?", which clients branch on, and its contract says
never to branch on `version`. `/version` is "exactly what is running?", for operators,
monitoring and bug reports.

```json
GET /version
{
  "service": "bvbrc-api",
  "version": "2.0.0",
  "tag": "v2.0.0",
  "describe": "v2.0.0",
  "commit": "1a2b3c4d5e6f…",
  "dirty": false,
  "started_at": "2026-12-20T15:04:05.000Z",
  "node": "v22.4.1"
}
```

- **Mount it before `/:dataType/`**, like `/capabilities`, or the collection router 404s it.
- **No authentication.** It discloses nothing beyond what `/capabilities` and the
  User-Agent already reveal. Do **not** add hostnames, paths, config, the pm2 instance id or
  the worker pid. (`/stats` already exposes the pid, and that endpoint is operational.)
- **Cheap and cacheable:** computed once at startup. `Cache-Control: no-cache` so a
  deployment change shows at once.

### Smaller changes alongside

- **`/capabilities`:** keep `version` as-is for compatibility; it becomes `describe`.
- **`/health`:** keep the `OK (<version>)` text format that monitors parse; it now shows the
  real release number.
- **`X-API-Version` response header (optional):** `<version>` on every response, so a client
  log or a support ticket records which release answered. It would have to join
  `EXPOSED_HEADERS` in `util/corsOptions.js` to be readable cross-origin; see the
  `Retry-After` note in CLAUDE.md for why that list matters. This is a small cost on every
  response, so it's optional.
- **`scripts/verify-protections.js`:** print `/version` at the top of every run, so a report
  says which release it tested.

Tests (offline): resolver with and without git, exact tag vs `describe`, env overrides, and
sanitization of a hostile tag name; `/version` shape and route ordering. The second is the
`/capabilities` lesson: a test that calls the handler directly passes even when the route is
404ed by `/:dataType/`, so test through `app`.

## 5. Phase 3: deployment

- **The checkout must have the tags,** or `describe` falls back to a bare SHA. Production and
  alpha deploy from git checkouts on elm, so the deploy step becomes
  `git fetch --tags && git checkout <tag>`, followed by `npm ci` and `pm2 reload`.
- **Deploy by tag, not by branch tip.** Production runs `vX.Y.Z` exactly, and `/version`
  then shows `"tag": "vX.Y.Z"`. That is the check that the intended release is the one
  running.
- **Alpha deploys from the branch tip** as today. Its `describe` (`v2.1.0-7-g…`) still says
  how far past the last release it is.

## 6. Order of work

1. ~~Decide §2~~ and ~~delete `3.25.0`~~. Both done 2026-12-17: the tag and its release page
   were removed with `gh release delete 3.25.0 --cleanup-tag`. The remaining tags are `1.9.1` and
   `1.9.2`.
2. **PR A, `ci.yml`** plus the workflow lint. Useful on its own, and it gates everything
   after it.
3. **PR B, the release and tag workflows.** Written: `release.yml`, `release-tag.yml`,
   `hotfix.yml`, `hotfix-tag.yml`. They can only be exercised once merged, because
   `workflow_dispatch` reads the workflow from the branch it runs on.

   **Catch for step 5: the default branch is `master`.** GitHub shows the "Run workflow"
   button only for workflows present on the default branch, and `master` gets these files
   only when #239 merges. Before then, try `gh workflow run release.yml --ref alpha
   -f version_type=major -f release_message='…'`. If that 404s, cut v2.0.0 by hand. The
   tag half still runs, because a `pull_request` workflow is read from the base branch
   (`alpha`):
   ```bash
   git fetch upstream && git checkout -b release/v2.0.0 upstream/alpha
   npm version major --no-git-tag-version          # 1.9.3 -> 2.0.0, lockfile too
   git commit -am 'Release v2.0.0'
   git push upstream release/v2.0.0                # the CANONICAL repo: fork branches are refused
   gh pr create --repo BV-BRC/BV-BRC-API --base alpha --head release/v2.0.0 \
     --title 'Release v2.0.0' --body-file Docs/RELEASE_NOTES_alpha_to_master.md
   ```
   Merging it runs `release-tag.yml`, which tags v2.0.0 and publishes the PR body as the
   release notes.
4. **PR C, `lib/version.js` + `GET /version`** + tests + CLAUDE.md note. Written. The optional `X-API-Version` header
   was left out: `/version` answers the question, and the header would cost a CORS
   `EXPOSED_HEADERS` change for little gain. Cloudflare accepts a `v`-prefixed User-Agent
   (checked 2026-12-17), so the UA uses `describe` verbatim.
5. **Cut `v2.0.0` on alpha** with the Release workflow (major; `package.json` 1.9.3 → 2.0.0)
   and merge its PR. The tag and its GitHub Release page land on alpha. Replace the generated
   release notes with `Docs/RELEASE_NOTES_alpha_to_master.md`. Alpha's `/version` shows
   `"tag": "v2.0.0"` after deploy.
6. **Merge #239.** It is still a fast-forward, so `master` = `v2.0.0` exactly, and the tag
   already marks the commit production will run. Deploy
   production by tag.
7. **Open the next alpha line at once:** Release workflow, minor → `v2.1.0`. This restores the
   lane invariant, so the first production hotfix can be `v2.0.1` without colliding with
   alpha.

Steps 5–7 need #239's own blockers cleared first: the release-notes checklist, the website
deployment order for the RQL encoding, and the disclosure decisions.
