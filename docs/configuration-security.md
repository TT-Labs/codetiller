---
title: Security work settings
description: The security settings of a repository in tiller.yaml, with tasks from alerts, automatic queueing, the merge decision and auto-merge.
---

These settings belong to one repository, under [`factory.repos`](configuration-factory.md#factoryrepos). See [Configuration](configuration.md) for a complete `tiller.yaml` with the defaults, and for where each key is described.

## security

How much security work the factory may do on the repository without a human. Everything is off by default.

| Key | Default | Meaning |
| --- | --- | --- |
| `sources` | `[]` | Where security work may come from: any of `dependabot`, `code-scanning`, `issues`. None = none. `issues` is accepted and switches nothing on: issues are imported by their label. `dependabot` imports the repository's open [Dependabot alerts](tasks.md#from-dependabot-alerts) as tasks, whatever its issue label; `code-scanning` its open [code scanning alerts](tasks.md#from-code-scanning-alerts), one task each. |
| `queue` | `manual` | `manual`: a human queues such work. `auto`: the factory queues tasks from structured sources (Dependabot and code scanning alerts), within the daily limits below. See [Automatic queueing](#automatic-queueing). |
| `merge` | `manual` | `manual`: a human merges its pull requests. `auto`: the factory decides for each pull request of a Dependabot task whether it may merge without a human, and turns on GitHub's auto-merge for one that may; never for tasks from code scanning alerts. See [Merge decision](#merge-decision) and [Auto-merge](#auto-merge). |
| `merge_only` | `[]` | With `merge: auto`: the semver steps a dependency bump may take and still merge without a human: any of `patch`, `minor`, `major`. None = no bump merges without a human. |
| `max_per_day` | none | With `queue: auto`: the factory queues at most this many tasks a day, a positive whole number. |
| `code_scanning_tools` | `[CodeQL]` | With `sources: [code-scanning]`: only alerts of these tools (the tool name GitHub shows, such as `CodeQL`) are imported. |
| `min_severity` | `medium` | With `sources: [code-scanning]`: only alerts at this security severity or above are imported: `low`, `medium`, `high` or `critical`. An alert without a security severity counts as `low`. |
| `max_cost_usd_per_day` | none | With `queue: auto`: the factory queues no more tasks once the repository's security tasks have spent this much in the day, in USD, a positive number. It also caps the budgets of the runs that follow an automatic queueing: together they are given no more than what is left of it. |

```yaml
factory:
  repos:
    acme/shop:
      security:
        sources: [dependabot, code-scanning]
        queue: auto
        merge: auto
        merge_only: [patch, minor]
        max_per_day: 5
        max_cost_usd_per_day: 20
```

The block is checked when `tiller.yaml` is read: an unknown key, source or value is an error that names the repository, whether the factory knows the repository or not. `tiller repo list` and the dashboard's Settings page show what is switched on for each repository.

> [!WARNING]
> Only the operator grants autonomy. A repository cannot: `security:` in its own `.factory/factory.yaml` is an error, and its tasks do not run until it is removed. Unlike `preflight` and `git`, and `review` within the operator's bounds, nothing here can be overridden from the repository.

## Merge decision

With `merge: auto`, the factory decides whether the pull request of a security task may merge without a human. It decides when CI on the pull request's head changes to passed or failed, and the timeline says `merge decision: may merge without a human`, `merge decision: a human merges, the pull request stays a draft` with each rule that failed, or `merge decision: not yet` when CI could be read only in part. A pull request that may merge gets GitHub's [auto-merge](#auto-merge). With `merge: manual`, the default, the factory records no decision.

> [!NOTE]
> The timeline records a decision only when CI on the head changes. It can lag behind what the factory knows now, such as a later verification or reading. [Auto-merge](#auto-merge) computes the decision again on every sync, from a fresh CI reading, and does not read it from the timeline. CI `passed` also does not mean that the checks the protected branch requires have run: an early status, such as a CLA bot's, can be the only one. Auto-merge also requires those checks.

The pull request may merge without a human only if every one of these rules holds:

| Rule | Holds when |
| --- | --- |
| `merge` | `security.merge` of the repository is `auto`. |
| `source` | The task comes from Dependabot alerts. Tasks from code scanning or an issue never merge without a human, whatever the settings say. |
| `verification` | The factory's latest verification passed, and it verified the pull request's head. A verdict of another commit, such as one from before someone pushed to the branch, or a verdict that does not record its commit, does not count. |
| `proof` | The verdict says the fix is `proven`: the [resolved-version check](tasks.md#from-dependabot-alerts) passed. A skipped or failed check, or a verdict without a proof, is not proven. |
| `sensitive`, `removed`, `gone` | The verdict names no changed file that decides how the change is checked, and no test that passed at base and no longer runs. This includes a removal a human accepted. |
| `unstable` | No test known to be unstable failed in verification. With [`verify.unstable: report`](verification.md#known-unstable-tests), verification passes although such a test failed once and passed when run again. It still needs a human. |
| `base_checks` | Nothing fails when the suite and the checks run with the base commit's configuration, or that run was not needed. |
| `ci` | No CI check fails on the pull request's head. If CI is still running, has no checks yet, or the factory cannot read it (a token without permission), the decision is "not yet", not a failure. A partial reading is also "not yet" unless it shows a failure. A reading is partial when the token can read check runs but not commit statuses (or the other way round), or when the head has more than 1000 check runs or statuses. A failure a partial reading shows still counts. |
| `review` | The second reader read the pull request's head and raised no concerns; notes are fine. A reader that failed, was skipped or switched off, or read an earlier commit, does not count. A head that [`review.after_pr_budget_usd`](configuration-review.md#factoryreview) or `review.skip_base_update_readings` left unread fails with the setting named (`the second reader did not read the head: review.after_pr_budget_usd ($2.00) is spent for this task …`). A head that touches a path of [`review.deep`](second-reader.md#a-deeper-reading-of-guarded-paths) also needs the deep reader's reading of that head, without concerns or an error; if the factory cannot tell whether it touches one, a human decides. With the readers off (`review.enabled: false`) such a head always fails, also when it was read before: `the head touches a path of review.deep, but the second reader is off (review.enabled: false), so the deep reader never reads it`. No finding a reader [proved with a test](review-loop.md#a-proven-finding-in-the-round) is open at the head: none that a reading of this head proved, and, with [`review.prove_after_fix`](configuration-review.md#factoryreview) on (the default), none from an earlier head whose test did not pass on this very head. With `review.prove_every_head: false` the latter counts only for findings sent to the agent. The reading's verdict, the finding's weight and the agent's refusal of the test change nothing. |
| `diff` | The change does nothing but bump the alerted package. The factory checks the content of each file, see [What the diff rule checks](#what-the-diff-rule-checks). A change that touches more needs a human. |
| `version_changed` | At least one version of the package that the lockfiles resolve moved to another version from base to head. A stale alert (the base already resolves a version outside the vulnerable range) or a package removed from the lockfiles passes the resolved-version check without a fix. Neither merges without a human. |
| `semver` | The semver step of every resolved version that changed, base → head, is in `merge_only`. The factory compares each lockfile separately. A version new at head is measured from the highest version that lockfile resolved at base below it. A version gone at head is measured to the lowest version the lockfile resolves at head at or above it. Every step counts, so base `1.2.3` and `2.0.0` → head `2.0.1` is a patch step and a major step. These count as `major`: an unknown version (no version on one side, or a version that is not a release, such as a Go pseudo-version or a Python local version), a prerelease on either side (for Python also a dev release), a step down, another Python epoch, in 0.x a minor step (`0.2.3` → `0.3.0`), and in 0.0.x any step (`0.0.3` → `0.0.4`). |

### What the diff rule checks

Each of these must hold:

- **Files.** The change touches only an alert's own file, the ecosystem's manifest next to one (`package.json`, `go.mod`, `pyproject.toml`), the lockfiles the resolved-version check read, and for Go the `go.sum` next to a `go.mod` the check read. No file is added or deleted.
- **Nothing else changes.** With the alerted package taken out, each file is the same at base and head. A new dependency, another package bumped, another package index, and any change of `overrides`, `resolutions` or a `replace` (of the alerted package too) fail.
- **The manifest** asks for the package with a plain version range, not an alias, URL, path, git source or tag. In a requirements file or pyproject.toml only the version specifier changes, not the extras, the environment marker or other options.
- **The source stays.** Each locked copy comes from where it came from at base (the same registry host, the same yarn protocol). A tarball URL is the package's own tarball of the locked version (`…/lodash/-/lodash-4.17.21.tgz`, no other scope in front of the name) and a base copy's URL with only the version changed, so a move to a mirror's path fails. In uv.lock each `sdist` and `wheels` URL names a file of the package at the locked version, from a host its files came from at base; in poetry.lock `files` names its files the same way. In uv.lock and poetry.lock a mention of the package in another table may change its version only, not its marker, extras or source.
- **No new dependency of its own.** What the package's lockfile entries ask for at head they asked for at base. A changed range counts as new.
- **Lockfile entries.** In package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml, yarn.lock and bun.lock, each entry under the package's name is the package itself from the registry, with a plain range and a strict version. `npm:evil@^1`, `evil@1.0.0`, `link:`, `file:`, `git`, `github:`, a tarball URL in place of a version, a yarn `patch:`, and in bun.lock another registry fail. So does a yarn.lock (classic) entry with an unknown key, a key given twice or a line the factory cannot read.
- **The file can be read one way only.** These fail: a file the factory cannot read; a JSON file that gives a key twice; a package-lock.json of version 3 with a legacy `dependencies` tree, or of version 2 whose two trees lock the package at other versions; a pnpm-lock.yaml or Yarn Berry yarn.lock with a YAML anchor, alias, merge key (`<<`) or tag; a Yarn Berry entry whose `version` is not that of its `resolution`.

The change is read from the merge-base of the task's base commit and the head, so what the base branch merged in later does not count. A head whose base cannot be told fails.

## Auto-merge

With `merge: auto`, each pull request sync computes the [merge decision](#merge-decision) again for each open pull request of a security task, from the CI reading of that pass. It reads CI for this even with [`ci.fix: off`](configuration-factory.md#factoryci). When the decision is "may merge without a human", the factory marks the draft ready for review and turns on GitHub's auto-merge with the squash method, for the pull request's head commit only. The factory never calls GitHub's merge endpoint. GitHub merges the pull request once the base branch's protection is satisfied, so its required checks and reviews stay the last gate.

Before turning auto-merge on, the factory checks on GitHub:

| Requirement | Without it |
| --- | --- |
| The repository allows auto-merge (`allow_auto_merge`, **Settings → General → Allow auto-merge**). | Refused: `auto-merge refused on PR #7 at 1a2b3c4: the repository does not allow auto-merge (allow_auto_merge is off); the pull request stays a draft, a human merges`. If the pull request is no longer a draft, the line ends `; a human merges`. |
| The repository allows squash merges (`allow_squash_merge`, **Settings → General → Allow squash merging**), the method the factory asks for. | Refused, with `the repository does not allow squash merges (allow_squash_merge is off)`. |
| The branch the pull request merges into requires at least one status check. The factory reads both the branch's classic protection and the rulesets that apply to the branch (`required_status_checks` rules), and takes the checks of both. | Refused, with `neither the branch protection nor the rulesets of main require a status check`, or `… could not be read` when the credential can read neither. |
| Each required check has passed on the pull request's head. A check run counts when it succeeded, was neutral or was skipped; a commit status when it is `success`. | The factory waits: `auto-merge waits on PR #7 at 1a2b3c4: required checks of main have not passed on the head yet: build`. It tries again on the next sync. |

Each of these lines appears once on the timeline. Fix the setting on GitHub and the next sync turns auto-merge on. Before it asks GitHub, the timeline says `enabling auto-merge on PR #7 at 1a2b3c4: asking GitHub`, so the factory knows the auto-merge as its own even if it stops before GitHub answers. If it did stop, and GitHub shows auto-merge on, the next sync or push records it (`auto-merge enabled on PR #7 at 1a2b3c4: GitHub shows it on; …`). A later switch-off on GitHub then counts as someone's. When GitHub has turned it on, the timeline names the setting that allowed it, the decision, and the required checks:

```text
auto-merge enabled on PR #7 at 1a2b3c4 (squash): tiller.yaml factory.repos.acme/shop.security.merge is auto, merge_only allows patch
- merge decision: may merge without a human (lodash 4.17.20 → 4.17.21 (patch))
- marked ready for review
- GitHub merges it once the branch protection of main is satisfied; required checks: build
```

**A pull request GitHub could merge right away.** GitHub takes no auto-merge when nothing is left to wait for (merge state `CLEAN`, `UNSTABLE` or `HAS_HOOKS`), which is common, as every required check has passed by then. The factory then does not merge either: it marks the pull request ready for review and posts one comment that every rule passed and a human may merge. The timeline says `merge decision: merge; GitHub has nothing to wait for, left to a human (PR #7 at 1a2b3c4, merge state CLEAN)`, once per commit. A branch that also requires an approving review still has something to wait for, and gets auto-merge.

The factory tells apart two ways a request can fail:

- **GitHub refused.** GitHub answered with a refusal: a GraphQL error whose type is `FORBIDDEN`, `NOT_FOUND`, `UNPROCESSABLE` or `INSUFFICIENT_SCOPES`, or an HTTP 4xx other than a timeout (408) or a rate limit (429). The timeline says `auto-merge not enabled on PR #7 at 1a2b3c4: GitHub refused (…); a human merges`, and whether the pull request is still a draft. The factory does not ask again for that commit.
- **Could not reach GitHub.** The network failed, or GitHub timed out, rate-limited the factory or answered 5xx; also a GraphQL error of any other type or without one. What happens next:
  - Before auto-merge was asked for: nothing changed. The timeline says `auto-merge could not reach GitHub on PR #7 at 1a2b3c4: …; tried again on the next sync (1 of 3)`.
  - While it was asked for: GitHub may have turned it on, so the next sync reads the pull request. On: it is recorded as the factory's.
  - Off, and a person turned it off: `auto-merge turned off on GitHub on PR #7 at 1a2b3c4: alice turned it off; …`. The factory never turns it on again for that pull request.
  - Off, and GitHub shows no auto-merge event since: `auto-merge not confirmed …`, and the factory decides again in the same sync.
  - Off, and the factory cannot tell who did it (the events cannot be read, or a bot, the factory's own account or no one is named): `auto-merge not enabled on PR #7 at 1a2b3c4: no answer from GitHub was recorded and auto-merge is off; …, so the factory does not ask again; a human merges`.
  - After 3 such failures at one commit: `auto-merge not enabled on PR #7 at 1a2b3c4: could not reach GitHub 3 times (last: …); a human merges`.

Auto-merge applies to the commit it was turned on for. The factory turns it off again (`auto-merge disabled on PR #7 at 1a2b3c4: …`):

- when a run of the task is queued (`… a run of the task is queued; the head it pushes is decided anew`), and when a run starts (`… a run of the task starts; …`). The run may push another commit.
- before the factory pushes another commit to the branch. If GitHub does not turn it off, nothing is pushed.
- when `security.merge` of the repository is no longer `auto`. That commit then stays with a human.
- when a person [parks the task](tasks.md#park-a-task) (`auto-merge off while parked on PR #7 at 1a2b3c4: …`). It is not turned on while the task is parked. Once the task is unparked, the pull request is decided anew, also at the same commit. If GitHub does not turn it off, the person is told and every sync tries again.
- when the decision on the same head no longer says "may merge", for example when the second reader raises concerns or a CI check fails on a rerun. That commit then stays with a human.

**A human on the pull request takes it over.** Each sync looks at the pull request of a security task with `merge: auto`, and at any pull request where the factory's auto-merge is on. It looks for a person there:

- a conversation comment, an inline comment on the diff, or a review (an approval too) by an account that is not a bot and not the factory's own (the account it acts as now, or the one it opened the pull request with), or
- a head the factory did not push: a commit that is not among the heads the factory recorded pushing to the task's branch. A commit GitHub's **Update branch** button makes counts too. So does any head of a pull request with no push recorded, which is one from before the factory recorded its pushes ([Upgrading to 0.4.0](operations.md#upgrading-to-040)).

Then the factory turns its auto-merge off on GitHub, once, and says so on the timeline: `auto-merge stays off on PR #7 at 1a2b3c4: alice reviewed the pull request (approved); the factory turned its auto-merge off and does not turn it on again for this task, a human merges`. If auto-merge was not on yet, the line ends `the factory does not turn auto-merge on for this task, a human merges`. Either way, the factory never turns auto-merge on again for that task. A `/tiller` command counts as a person on the pull request too, except `/tiller park` and `/tiller unpark` from someone who may command the agent, [written exactly so](pull-requests.md#how-to-write-tiller-park-and-tiller-unpark). A comment with anything more in it counts. If GitHub's comments or reviews cannot be read, the factory turns nothing on in that sync.

> [!NOTE]
> With a personal access token, the factory's comments are by the token's account, and so are the pull requests it opens. Comments by that account count as the factory's, so a person who comments with it does not take the pull request over. Use a GitHub App, or a token of an account only the factory uses.

If the head moved to another commit the factory pushed (someone force-pushed an earlier one back), it still turns its auto-merge off (`… the pull request moved to 5d6e7f8; the new head is decided anew`). Every sync checks for this, even one that cannot read CI.

> [!WARNING]
> After a push by someone else, auto-merge stays on until the next pull request sync sees that the head moved. A running factory syncs about once a minute. If the new commit's required checks pass within that window, GitHub can merge it. GitHub itself turns auto-merge off on a push by someone without write access to the repository. So give write access to the repositories with `merge: auto` only to people you trust.

The factory keeps track of the auto-merge it turned on even after `security.merge` goes back to `manual`. It still turns it off when the head moves, a run is queued or a person is on the pull request, and still records a switch-off on GitHub. It turns auto-merge on only with `merge: auto`.

If someone turns off on GitHub the auto-merge that the factory turned on, the timeline says `auto-merge turned off on GitHub on PR #7 at 1a2b3c4: someone turned it off; …`. The factory then never turns auto-merge on again for that pull request, on any later commit, its own pushes included. The factory cannot tell a human's switch-off from GitHub's, so it treats both alike. It never touches auto-merge that a human turned on.

The credential needs `Contents: write` and `Pull requests: write`, as for any task, and must be able to read the repository's settings and the base branch's protection or rulesets. [`tiller doctor`](operations.md#doctor) checks all of this for each repository with `merge: auto`. For an app, it checks the permissions the app was granted.

> [!NOTE]
> The factory matches required checks by name. A ruleset or classic protection that also requires the check to come from a specific app is enforced by GitHub, not by the factory. If only one of classic protection and rulesets can be read, the factory uses the checks it can read, and GitHub still enforces the rest.

## Automatic queueing

With `queue: auto`, each pass of the intake queues the repository's `IMPORTED` tasks from Dependabot and code scanning alerts, oldest first, the way a human would. The preflight still runs first and may stop the task. The timeline entry says what queued it: `queued automatically: tiller.yaml factory.repos.acme/shop.security.queue is auto`.

- **Never an issue.** A task imported from an issue is never queued by the factory, whatever the settings say, `sources: [issues]` included. An issue's text is untrusted input, and a human reads it before it runs.
- **Never after a failure.** A task that failed is not queued again by itself. A task made from alerts whose earlier task failed or was cancelled stays `IMPORTED` until a human queues it, and its timeline names the earlier task. A task that has run before is never queued by the factory either.
- **A day is the UTC calendar day.** `max_per_day` counts the tasks of the repository the factory queued that day. Tasks a human queued do not count. `max_cost_usd_per_day` counts what the repository's security tasks spent that day, whoever queued them: their runs, preflights, approaches, second readers and deep readers, each on the UTC day its cost was recorded. A run's cost is recorded when the run ends, so a run that starts before midnight and ends after it counts on the day it ended.
- **Over a limit** a task stays `IMPORTED`, and its timeline says which limit (`not queued automatically: tiller.yaml factory.repos.acme/shop.security.max_per_day (5) reached: …`). That note appears once per task, limit and UTC day, even when the amount it names grows during the day. Both counts only grow during a day, so the first pass of the next UTC day queues it, if the limits allow it then.
- **Capped runs cannot overshoot the daily cap, together either.** A run that follows an automatic queueing gets as its budget the smaller of `limits.budget_usd` and what is left of `max_cost_usd_per_day` that day. What is left is the limit, less what was spent that day, less the budgets of the other such runs of the repository that are still going: a budget that is given out is held until that run's cost is recorded, so runs at the same time (`factory.max_concurrent`) are never given the same money. Its preflight gets the same cap, and so do the rounds the factory adds after it (a second-reader fix round, a CI fix with `ci.fix: auto`). If a run with this cap uses up its budget, the timeline names `what was left today of security.max_cost_usd_per_day`.
- **Not a sliver.** A run given a small part of its budget only spends it and fails. So a capped run starts with at least half of what it would get on a fresh day (its `limits.budget_usd`, or `max_cost_usd_per_day` when that is smaller), or not at all. When less than that is unspent today, the day counts as spent for it: it does not start, and the factory queues nothing more for the repository that day. When enough is unspent but runs that are still going hold it, the run waits, as below.
- **Held is not spent.** If the rest of the day is held by runs that are still going, a run that would start stays `QUEUED` (a preflight it already has is kept), and its timeline says `waits in the queue: what is left today (UTC) of … is held by runs in flight`. It is looked at again when one of those runs ends, which frees what that run did not spend, and when the UTC day turns. A human who queues or messages the waiting task makes its run theirs: it is not capped and starts without waiting. If too little is left because it was spent, the run does not start: a task that has not run goes back to `IMPORTED` and is queued again on a later day, and a task that has run waits for a human. A run that goes on past midnight keeps holding its budget on the new day, where its cost will be recorded.
- **Who started the chain decides.** The chain starts where the task was last queued: by the automatic queueing or by a human. The factory checks this once, when a run leaves the queue. A run a human starts gets its whole budget, even on a task the factory queued earlier: `tiller task enqueue`, the button, a `/tiller` comment on the pull request (including one that joins a run the factory queued), or a CI fix or update a human asks for. The rounds that follow such a run get the whole budget too.
- **The second reader is never capped.** It reads with its own read-only limits (turns and time) and the usual budget, also when the run before it spent the rest of the day. Its cost counts toward the day. A reading made by hand with `tiller task review` (also `--reread`) counts toward no budget; `--max-usd` is the only limit of `--reread`, and [`tiller analyze`](cli.md#analyze-the-factory) shows its spend on a `reread` line. A reader that is switched on but cannot run (a process without model credentials) is not skipped silently: the timeline and the pull request say `second reader skipped: …`.

> [!NOTE]
> Runs a human starts and the second reader are never held back, so either can take the day over `max_cost_usd_per_day`.
