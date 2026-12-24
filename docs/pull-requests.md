---
title: Pull requests
description: What the factory pushes, how review comments reach the agent, and what happens when the base branch or CI moves under a pull request.
---

A verified change becomes a draft pull request. From then on, review happens on GitHub, the way your team already reviews. This page describes what the factory does around that pull request.

All of it needs a GitHub credential: a [GitHub App](configuration-server.md#github-app) or `TILLER_GITHUB_TOKEN`. It stays with the factory and is never given to an agent's container. Without a credential nothing is pushed: finished tasks stop at `REVIEW`.

## The draft pull request

After a run passes [verification](verification.md), the factory pushes the task branch (`tiller/<id>-<title>`, or what [`factory.git`](configuration-factory.md#factorygit) says) and opens a draft pull request. Later runs of the same task push to the same pull request.

The pull request targets the repository's **base branch**: [`factory.repos.<owner/name>.base`](configuration-factory.md#base) in `tiller.yaml` when it is set, else the repository's default branch. The task remembers the branch its pull request targets; a later change of `base` does not move an open pull request.

A task that started somewhere other than the base branch (it was created before `base` was set, or with `--ref <other>`) would bring every commit of that branch into a pull request against `base`. The factory checks where a task stands twice:

- **Before the first run** (and its preflight), it checks that the task's base commit is on the base branch. If the commit is only on the default branch, the task runs, and its pull request will target the default branch. If the commit is on neither, the run does not start and costs nothing. The task is `FAILED` and the timeline says `not started: the task started from <branch>, not from <base>; …`.
- **Before the first pull request opens**, it checks what the task branch would bring. Every commit the base branch lacks must be one of the task's own (its `Tiller-Task` trailer) or a merge of the base branch. If that does not hold for the base branch but does for the default branch, the pull request targets the default branch, and the timeline says so. If it holds for neither, nothing is pushed. The task stays in `REVIEW` with `no pull request: the task started from <branch>, not from <base>; …`.

An update does not fix such a task: merging the base branch in still leaves the other branch's commits on the task branch. Before a pull request exists, `tiller task update` merges the branch the task started from, and refuses for a task that started on neither branch. Recreate the task from the base branch with `--ref <base>`, or open the pull request by hand.

The pull request carries:

- the agent's summary of what it did,
- the verification verdict: how many tests ran, what failed or was removed, which changed files decide how the change is checked,
- the findings of the [second reader](second-reader.md), when it is enabled,
- `Closes #N` when the task came from an issue.

> [!NOTE]
> GitHub only acts on `Closes #N` for pull requests into the repository's default branch. With [`base`](configuration-factory.md#base) set, merging the pull request completes the task, but the issue stays open. It closes when the base branch is merged into the default branch, or when someone closes it by hand.

Each run is one commit on the branch. Its subject is the one the agent proposes for its change, or the task's title when it proposes none, put into the [`commit` mask](configuration-factory.md#factorygit); trailers tie it to the task, the run and the issue:

```text
Propose a package's build script as a check

Tiller-Task: T-10
Tiller-Run: 1
Refs: #74
```

Text written by the agent is neutralized before it is posted: images, raw HTML, HTML entities, mentions and references to issues, pull requests and commits (`#12`, `GH-12`, `owner/repo#12`, their URLs) are broken, because each of them could carry data out, notify people or close an issue on merge. Each is broken by a zero-width space after its `@`, `#`, `GH-`, `<`, `!` or `&`, or after the `/` before the number in a URL, in prose and in code alike, so the text reads as written.

> [!WARNING]
> Posted text carries an invisible character at these places, also inside code blocks. Take a command, a package name or a link from the code or the diff, not by copying it from a comment: `npm i @scope/pkg` copied from one does not run, and the URL of an issue or pull request does not open.

A break is made only where GitHub's syntax can begin one of these, so most text has none:

- `@` at the start of a word (`@name`, `@scope/pkg`, `@decorator`), not inside one: `user@example.com`, `git@github.com:o/r.git` and `pkg@1.2.3` stay.
- `#` and `GH-` before a number that ends there (`#12`, `o/r#12`): `#1f2937` and `#fff` stay.
- `<` where a tag, a comment or a declaration can start (`<img`, `</a>`, `<!--`, `<?`, also `Array<string>` and `<<EOF`): `a < b` and `a <= b` stay.
- `&` where an entity is complete (`&#64;`, `&amp;`): `?a=1&b=2` in a URL and `&mut x` stay.
- The language of a code fence GitHub draws instead of showing (`mermaid`, `geojson`, `topojson`, `stl`), because a diagram can fetch an image or a style sheet: the block shows as text. Mathematics (`$…$`) is left as it is.

A pull request's title and a commit's subject are searched and copied, so nothing invisible goes into them. There the task's title and the agent's subject get a plain space after every `@` before a word (also inside one: `pkg@1.2.3` becomes `pkg@ 1.2.3`), after every `#` before a digit, in `GH-12`, in thread URLs and in HTML entities: `Bump @types/node, fixes #12` becomes `Bump @ types/node, fixes # 12`, and `git log --grep types/node` finds it. A scoped package name is not left whole, because `@scope/name` is also how a team is mentioned. A `#` before a word gets the space too (`PROJ-9 #close` becomes `PROJ-9 # close`: the commands other trackers read in commit messages), except a colour that starts with a letter (`#fff`); `C#` stays. Every other character stays as written (`<`, `!` and a plain `&` too: a title is shown as text), except invisible and formatting characters the text came with (a zero-width space, a bidi override), which are dropped. The issue key and the `Refs:` trailer the factory adds itself stay links.

### When a pull request is already open for the branch

GitHub takes one open pull request per branch and base. When opening one fails, the factory looks for the one that is open for the task's branch into the branch the task targets, and **adopts** it. This happens when the factory stopped, or GitHub's answer was lost, before the pull request was recorded, and when a person opened one by hand. The timeline says `adopted PR #7: <link> (already open for the branch, opened by alice; …)`. From then on it is the task's pull request like any other: merging it completes the task, and closing it cancels the task.

- Its title, description and draft state stay as they are. What the factory would have written in the description is posted as a comment, unless it is there already. A `Closes #N` is not part of the comment: add it to the description yourself if merging should close the issue.
- A pull request a person opened gets no [auto-merge](configuration-security.md#auto-merge) from the factory: a human merges it. It counts as the factory's own only when the factory's account opened it and its description has the factory's line `Opened by codetiller for T-1; …`.
- Not adopted: a pull request from a fork, and one at a commit the factory did not push. For the latter the timeline says so, and the task stops at `REVIEW`; `tiller task verify <id>` tries again.
- A pull request from the branch into another base is left alone. The factory opens its own.

The task's state tells you where the verified work is:

| State | Meaning |
| --- | --- |
| `PR_OPEN` | The verified head is on the pull request. |
| `REVIEW` | The agent is done but nothing was pushed. The timeline says why: no token, verification failed, no changes, the task started from another branch, or GitHub refused the push. |

## Sending work back with a comment

Write a comment on the pull request that starts with `/tiller`:

```text
/tiller keep the old endpoint working; add the new one next to it
```

That comment is you queuing a run with that text. It works in the conversation and inline on a line of the diff; an inline comment tells the agent which file and line it is about. A bare `/tiller` means "continue where you left off".

What happens:

1. The factory marks the comment with 👀. Each comment is used once.
2. The agent resumes its session with your text.
3. The factory verifies the result and pushes to the same pull request.
4. The factory replies on the pull request with the outcome — also when the agent has questions or the run failed.

The worker polls pull requests; `tiller task sync` does it now.

Some words after `/tiller` are commands to the factory and never reach the agent:

| Comment | What it does |
| --- | --- |
| `/tiller update` | [Brings the base branch in](#when-the-base-branch-moves). |
| `/tiller ci` | [Sends the failing CI checks to the agent](#the-repositorys-ci). |
| `/tiller park` | [Parks the task](#a-pull-request-that-waits-on-purpose): overlapping tasks no longer wait for it. |
| `/tiller unpark` | Takes it up again, with the base branch brought in. |

`update` and `ci` (also `fix ci`) are commands when they are the whole comment, a final `.` or `!` and a signature after `—` aside. With more words they are a message for the agent.

### How to write `/tiller park` and `/tiller unpark`

A comment is the command when both hold:

- **Its first line is exactly `/tiller park` or `/tiller unpark`**, with one space between the two words. Upper or lower case does not matter, nor do spaces before and after.
- **Nothing follows, or only blank lines and one signature line.** The signature line starts with `—`, has at most 80 characters, and holds no lone carriage return and no Unicode line or paragraph separator (U+2028, U+2029), which could hide text.

```text
/tiller park

— Jan
```

Any other comment whose first word after `/tiller` is `park` or `unpark` is not the command: `/tiller park — Jan`, `/tiller park -- Jan`, `/tiller park.`, or the command with a sentence below it. The same goes for `/tiller park the old endpoint`: it is no message for the agent either. Such a comment:

- parks and unparks nothing, and queues no agent run,
- counts as a comment by a person, so it [ends the factory's auto-merge](configuration-security.md#auto-merge) for the task,
- gets a reply on the pull request that says how to write the command. Write a new comment then; an edited one is not read again.

To send the agent a message about parking something, begin it with another word: `/tiller the old endpoint: park it`. A word that only starts the same is another word: `/tiller parking lots are missing`, `/tiller park.ts throws`, `/tiller park-button …` and `/tiller park() …` go to the agent.

A bot account does not park or unpark by comment, also when it may push to the repository. Its comment is ignored, without a reply.

### Who may command the agent

Only a comment from someone who **may push to the repository** queues a run: its owner, or anyone whose permission on it is write, maintain or admin. Being a member of the organization or an invited collaborator is not enough: either may hold a read or triage role. So for every author but the owner the factory asks GitHub for that person's permission on the repository, and a permission it cannot read counts as none. Comments from anyone else never reach the agent, and neither does a `/tiller` that appears later in a comment instead of at its start.

> [!WARNING]
> **On public repositories**
>
> Anyone can comment on a public pull request. The rule above is what keeps a stranger's text out of the agent's context. Do not grant write access to accounts you would not let queue paid runs.

## Merging and closing

Merging stays with you. The factory never merges. The one exception is opt-in per repository: with [`security.merge: auto`](configuration-security.md#auto-merge), the factory marks a Dependabot task's pull request ready for review and turns on GitHub's auto-merge (squash) when the [merge decision](configuration-security.md#merge-decision) allows it. GitHub then merges it once the base branch's protection is satisfied, so its required checks stay the last gate. The factory turns auto-merge on only when:

- the repository allows auto-merge and squash merges (**Settings → General**),
- the branch the pull request merges into requires at least one status check, through classic branch protection or a ruleset, and
- each of those required checks has passed on the pull request's head.

The merge decision fails closed. One case to know: a head that touches a path of [`review.deep`](configuration-review.md#factoryreview) while the readers are switched off (`review.enabled: false`) never gets a deep reading, so it stays with a human. The timeline says so: `- review: the head touches a path of review.deep, but the second reader is off (review.enabled: false), so the deep reader never reads it`. Switch the readers on for the repository, or take `deep` out, if such pull requests should merge without a human. A path the operator lists in `tiller.yaml` can only be taken out there: a repository's `.factory/factory.yaml` adds to the operator's `deep` paths and cannot drop one. Another: a finding a reader [proved with a test](review-loop.md#a-proven-finding-in-the-round) on the pull request's head holds the merge back at that head, also with `review.prove_after_fix: false`.

Otherwise the pull request stays a draft for a human, and the timeline says why (`auto-merge refused on PR #7 at 1a2b3c4: the repository does not allow auto-merge …`). While a required check has not reported yet, the timeline says `auto-merge waits …`. If GitHub could merge the pull request right away, it takes no auto-merge. The factory then marks the pull request ready and leaves one comment that a human may merge it; it does not merge it either. When the factory turns auto-merge on, the timeline names the setting that allowed it: `auto-merge enabled on PR #7 at 1a2b3c4 (squash): tiller.yaml factory.repos.acme/shop.security.merge is auto, merge_only allows patch`. See [Auto-merge](configuration-security.md#auto-merge) for when it is turned off again. If someone turns it off on GitHub, the factory never turns it on again for that pull request.

A human on the pull request switches auto-merge off for that task. Any comment or review by an account that is not a bot (and not the factory's own: the account it acts as now, or the one it opened the pull request with), or a push by anyone other than the factory, makes the factory turn its auto-merge off on GitHub and record it on the timeline (`auto-merge stays off on PR #7 at 1a2b3c4: alice commented on the pull request (comment 42); …`). It does this once, and it never turns auto-merge on again for that task, on any later commit. A `/tiller` comment counts too, except [exactly `/tiller park` or `/tiller unpark`](#how-to-write-tiller-park-and-tiller-unpark). So to stop an auto-merge, comment on the pull request or push to it.

- A merged pull request sets its task to `COMPLETED`, whether it was merged into the default branch or into the repository's `base`.
- A pull request merged into `base` does not close its issue: GitHub ignores `Closes #N` outside the default branch. The issue closes when `base` reaches the default branch.
- A closed pull request sets its task to `CANCELLED`.

## When the base branch moves

While a pull request is open, the branch it targets moves on: the base branch, which is the repository's default branch unless [`base`](configuration-factory.md#base) names another. The sync marks the task as `behind` (the base branch has new commits) or `conflict` (they collide with the task's changes).

A human asks for the update — the button on the task, `tiller task update T-1`, or `/tiller update` on the pull request. The factory then merges the base branch into the task branch with its own git:

- **No collision:** the merged result is verified and pushed, with no agent run. The pull request gets a comment that says so, with the verification and the second reader's word on the new head. The [second reader](second-reader.md) reads it like any other head, which is the update's only model cost. It does not read it with [`review.skip_base_update_readings`](configuration-review.md#factoryreview) on, or once the task's readings since the pull request opened have reached [`review.after_pr_budget_usd`](configuration-review.md#factoryreview) (default $2). The comment's second reader section then names the setting, for example `second reader skipped: review.after_pr_budget_usd ($2.00) is spent for this task ($2.04 of readings since the pull request opened)`. An unread head holds the [merge decision](configuration-security.md#merge-decision), which names the same setting; see [Readings after the pull request opens](second-reader.md#readings-after-the-pull-request-opens).
- **Conflicts, or tests that fail after a clean merge:** the agent resolves it in its next run, which is verified like any other.

From then on the task is measured against the new base.

A task in `WAITING_FOR_HUMAN` is not updated: the agent's question would be dropped and its unfinished work might be pushed. The task page then shows `answer first, then update` instead of the **Update** button, a conflict the sync finds is noted on the timeline with the same advice, `tiller task update` ends with an error, and `/tiller update` gets the reply `Update refused` on the pull request. Queue the task's run first, with the answer if the agent asked a question, and update after it. This also holds for a task that waits because the day's cost limit was spent.

If the agent's run on the conflicts did not finish, the merge stays open. This happens when the [model API's rate limit](tasks.md#what-a-run-does) cut off every retry, or when the worker restarted during the run. The task is then `FAILED`. A further update is refused: `tiller task update` says `an update is still open: enqueue the task to finish it`, and `/tiller update` gets a reply on the pull request. To finish the merge, queue the task again: comment `/tiller` on the pull request, use the task page, or run `tiller task enqueue T-1`. Every run while a merge is open is told so, with the files git still records as conflicting. Its commit concludes the merge. After that, an update can bring in what the base branch got since.

## A pull request that waits on purpose

An open pull request holds back every task whose files [overlap](tasks.md#tasks-that-touch-the-same-files) with it. When it is finished but must wait, for a release say, park its task: comment `/tiller park`, use **Park** on the task page, or run `tiller task park T-1`. Overlapping tasks then start without it, and the factory does not turn on auto-merge. If GitHub's auto-merge was on by the factory and could not be turned off, the factory says so in a reply and tries again on every sync.

You may still merge a parked pull request on GitHub: the task is completed as usual.

`/tiller unpark` takes the task up again and brings the base branch in, as `/tiller update` does. The factory marks both comments with 👀 and replies only when there is something to say: the comment [is not quite the command](#how-to-write-tiller-park-and-tiller-unpark), the command could not be carried out, or the task could not be updated now and you do it later. Both work on a queued task too. While a run is under way, comments wait until it is over. See [Park a task](tasks.md#park-a-task).

A pull request nobody touches lets go by itself after [`factory.queue.overlap_stale_days`](configuration-factory.md#factoryqueue) (default 3). A person's comment or review keeps it active; a CI rerun or a bot's comment does not.

## The repository's CI

The factory's verification runs before anything is pushed. Your repository's own CI runs after, on the pull request, and may check things the factory's profile does not. The factory follows it.

The sync reads what CI says about the commit on the task's pull request — check runs and commit statuses — and shows it on the task.

```bash
tiller task ci T-1          # what CI says
tiller task ci T-1 --fix    # send the failing checks and the end of their logs to the agent
```

A failure can go back to the agent in three ways: `tiller task ci <id> --fix`, the button on the task, or `/tiller ci` on the pull request. The agent gets the names of the first 5 failing checks and the end of their logs. A `/tiller ci` that cannot be carried out (CI has not failed, or the pull request is at a commit the factory did not push) is answered on the pull request with the reason (`CI not sent to the agent: …`), and the timeline notes it.

What the factory does on its own is a setting, `factory.ci` in `tiller.yaml`:

| `fix` | Behaviour |
| --- | --- |
| `ask` (default) | A failure is shown. A human sends it to the agent. |
| `auto` | The factory sends it itself, at most `max_attempts` times per task (default 2). |
| `off` | CI is not read. With [`security.merge: auto`](configuration-security.md#auto-merge) it is still read for the merge decision of a security task, but no failure goes to the agent. |

A failure is never sent twice for the same commit. With `auto`, a failure at a commit the factory did not push is not sent; the timeline says so once per commit (`CI failure at 1a2b3c4 not sent to the agent: …`).

The token needs `Checks: read` and `Commit statuses: read`, and `Actions: read` for the job logs. With only one of the first two, the factory follows what it can read, and a partial `passed` never lets a pull request merge without a human. With neither, the CI of that repository is not followed, the log names it, and the rest of the sync goes on. Without `Actions: read` the agent gets no logs. The factory asks again every hour, so a permission you grant later needs no restart. `tiller doctor` tells you per repository whether CI is readable.

## Limits

- GitHub only.
- With a personal access token, pull requests and comments appear under that token's account. With a [GitHub App](configuration-server.md#github-app) they appear as the app's bot. Commits on the task branch are by the app's bot with a GitHub App (`<app>[bot]`, at the address GitHub ties to the bot's account, so a contributor licence check or a branch rule sees the bot), and by `tiller <tiller@localhost>` with a personal token.
- The GitHub App is created by hand.
- A change under `.github/workflows/` is not pushed: the factory's credential has no `Workflows` permission, on purpose. The task stops at `REVIEW` with GitHub's reason and what to do next. See [Secrets](configuration-server.md#secrets) for the permissions.
- Pull requests are opened as drafts; marking one ready for review is up to you.
- A pull request with more than 1000 comments (conversation or inline) is not read further: the sync reports an error for it, and its `/tiller` comments are not taken. Other pull requests are synced as usual.
- Review comments reach the agent only through `/tiller`. A regular review without the command is for humans.
