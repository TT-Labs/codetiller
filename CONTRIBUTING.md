# Contributing

Issues and pull requests are welcome. For anything larger than a fix, open an issue first so the
approach can be agreed before the work.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Finding something to work on

Open issues carry labels that say what kind of work they are:

| Label                                                                                   | Meaning                                                                                  |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`good first issue`](https://github.com/TT-Labs/codetiller/labels/good%20first%20issue) | Small, described in full, little knowledge of the codebase needed. Start here.           |
| [`help wanted`](https://github.com/TT-Labs/codetiller/labels/help%20wanted)             | Scoped and agreed: the issue says what "done" means, and a pull request is welcome.      |
| `epic`                                                                                  | An umbrella issue that tracks smaller ones. Pick one of its sub-issues, not the epic.    |
| `size:S` / `size:M` / `size:L`                                                          | Rough effort: up to a day / a few days / a week or more.                                 |
| `area:*`                                                                                | Part of the system: `install`, `pipeline`, `agents`, `github`, `jira`, `access`, `docs`. |
| `bug`, `enhancement`, `documentation`                                                   | Kind of change.                                                                          |
| `tiller`                                                                                | Small enough that the factory solves it itself; leave these to it unless asked.          |

Before you start:

1. Comment on the issue that you are taking it. An issue someone already took is theirs until they
   say otherwise or go quiet for two weeks.
2. If the issue leaves a choice open (it often says "either … or …"), say in the comment which way
   you go. A short answer saves a rewritten pull request.
3. Issues without `good first issue` or `help wanted` may still need a decision: ask in the issue
   before writing code.

## Setup

Node ≥ 22, pnpm, Docker.

```bash
pnpm install
pnpm test          # Vitest, tests sit next to the source (*.test.ts, *.test.tsx in the dashboard)
pnpm test:coverage # the same, and what the tests reach: a summary, and coverage/index.html
pnpm typecheck
pnpm lint          # Biome; `pnpm format` fixes what it can
```

`pnpm test` needs neither Docker nor a model key: unit tests run without either, as in CI. Docker
is needed to run the factory itself (`pnpm tiller …`), and an agent run needs `ANTHROPIC_API_KEY`:
use a key of your own with a spend limit. Most issues can be done and tested without an agent run.

The documentation is the Markdown in `docs/`; codetiller.ai renders it from there. Links between
pages are `page.md#section`, callouts are `> [!NOTE]` / `> [!WARNING]`.

## Layout

```text
packages/core     engine: factory/ (tasks, runs, pull requests), sandbox/, verify/, store/, evals/
packages/cli      the `tiller` CLI
packages/server   HTTP API (Hono)
packages/web      dashboard (React + Vite)
images/           sandbox image, model gateway and registry proxy, the factory image
deploy/           compose file, install script, Kubernetes manifests
defaults/         what an installation starts with: agent configs, prompts, skills
docs/             the documentation
```

## Rules of the codebase

- TypeScript, ESM (NodeNext): imports carry the `.js` suffix.
- Everything around the agent is deterministic, plain code: checkout, verification, scoring. A model
  never decides whether work is done.
- The agent is untrusted. It never sees credentials or hidden tests, and verification runs in a fresh
  container. A change that moves this boundary needs a probe in `tiller audit`.
- `packages/core/src/index.ts` is the package's public surface: named exports only, added when another
  package needs one.
- `packages/core/src/store/schema.ts` is generated from `schema.sql`; a test fails when they differ.
- The docs describe the product: a changed command, flag or limit changes its page in
  `docs/` in the same pull request. A new page is also listed in `docs/nav.json`.
- A change to a skill, a prompt or an agent config comes with a measured comparison (`tiller compare`,
  `tiller gate`).

## Pull requests

- Fork, branch from `main`, open the pull request against `main`. Write `Fixes #<issue>` in the
  description so the issue closes on merge.
- One change per pull request, with tests for the behaviour it changes.
- `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` pass (CI runs the same).
- A changed command, flag, limit or configuration key changes its page in `docs/` in the same pull request.
- Commit messages: a short summary line in the imperative or as `area: what changed`, then why, if it
  is not obvious. History is squashed on merge, so do not worry about tidy intermediate commits.
- A draft pull request is fine for early feedback; mark it ready when the checklist holds.
- Your first pull request asks you to sign the [contributor licence agreement](CLA.md): a bot comments
  with the sentence to post, once, and it covers your later pull requests. You keep the copyright; the
  agreement lets the maintainer distribute your contribution, including under other licence terms.

## Questions

Ask in the issue you work on. For a question that belongs to no issue, open one with the
`question` label.

## Releases

A tag `vX.Y.Z` on `main` is a release: `.github/workflows/release.yml` publishes the images
`ghcr.io/tt-labs/codetiller-factory` and `codetiller-base` (amd64 and arm64; tags `X.Y.Z`, `X.Y`, `latest`)
and a GitHub release with `install.sh`, `compose.yaml`, `kubernetes.tar.gz` and `checksums.txt`.
Started by hand, the workflow only builds.

The workflow releases only what was checked, in this order:

1. The tagged commit must be a commit of `main` with a successful `CI` run for a push to `main`.
   It waits up to 45 minutes for a run in progress; a failed or cancelled run stops the release
   (run CI again for that commit, then run the release's failed job again). A tag anywhere else is
   not released.
2. Both images are built from the checkout alone (no layer from the Actions cache) and pushed by
   digest, without a tag, each with a build provenance attestation.
3. `X.Y.Z` is put on both. A version that already names another image is refused: a published
   version is never overwritten, so a release that has to be built again gets a new version.
4. The release's images and files are installed on a clean runner (`.github/workflows/install.yml`).
5. Only then the moving tags follow and the GitHub release is created: `latest` (and the
   release's "latest" mark) when the version is the highest `vX.Y.Z` tag in the repository, `X.Y`
   when it is the highest patch of its line. A patch of an older line moves neither past a newer
   one. A higher tag counts only when its `X.Y.Z` image is published: one whose release did not
   get that far, or that is not on `main`, is skipped with a warning in the run. One release at a
   time does this step; when three wait at once, the one that was waiting is cancelled and
   **Re-run failed jobs** starts it again.

The tag must still name the commit the run started from when it is checked and when it is
published: a tag moved in between is not released.

A release that stops before step 5 leaves `latest` and the release files as they were. To go on
after a failure, use **Re-run failed jobs**, within the 7 days the run keeps its files: the jobs
that passed keep their images, and tagging and publishing can be done again. **Re-run all jobs**
builds the images again, they get new digests, and step 3 then refuses the version for good: that
release needs a new version.

Actions in `.github/workflows/` are pinned to a full commit SHA, with the version in a comment.

## Security

Do not open a public issue for a vulnerability: see [SECURITY.md](SECURITY.md).
