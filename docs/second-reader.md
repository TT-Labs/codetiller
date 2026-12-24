---
title: Second reader
description: A read-only agent that reads every verified change before a person does, the deep reader for guarded paths, and findings proven with a test.
---

Tests cannot say everything. Code can satisfy a test without implementing the behaviour, and a change can pass every check and still be something a maintainer would not merge.

When enabled, a **second reader** runs after a change passes verification: a read-only agent in a session of its own, on a clean export of the commit, without editing tools and without the transcript of the run that wrote the change. It reads on the task's model unless `review.model` names another one. It reads the diff against the task and reports findings of two kinds:

- code that works on the checks instead of on the behaviour,
- what a maintainer would ask to change although the tests pass.

The reader runs on the harness of its model, not necessarily the task's:

| `review.model` | Harness of the reader |
| --- | --- |
| not set | the task's own model and harness |
| a local model (`factory.local_models.models`) | OpenCode, read-only |
| any other model | Claude Code, read-only, whatever harness the task used |

So a task that ran OpenCode on a local model is read by Claude Code when `review.model` is an Anthropic model. The [preflight](tasks.md#preflight) always runs on the task's model.

Each finding is either a `change` — the reader would not approve without it — or a `note`.

## Concern or note

A finding that is a `change`, or that is about the checks (`verification`), is a **concern**; any other finding is a **note**. A reading with a concern has the verdict `concerns`, one with only notes `notes`, one without findings `ok`.

With [`review.classify: scenario`](configuration-review.md#factoryreview) (the default), the reader gives every finding its **failing case** (`scenario`): a concrete input or state and the wrong result the change gives for it, such as `package.json and go.mod side by side → both read as npm`, or `null` when there is none. A finding with a failing case is a concern, whatever weight the reader gave it. A note is what has no failing case: style, naming, docs, something outside the task, a follow-up. The failing case is shown with the finding on the timeline, in the pull request, on the task page and in the findings sent to the agent (`(failing case: …)`). With `review.classify: weight`, the reader is not asked for one and its own weight decides, as before. The [deep reader](#a-deeper-reading-of-guarded-paths) is always asked for one (`review-deep.md`), whatever `classify` says: its finding with a failing case is a concern by the same rule, and its other weights stand as it gave them. A failing case given as a string that says there is none (`"null"`, `none`, `n/a (docs)`, `not applicable`, `no failing case`, `-`) counts as none.

The prompts, in `prompts/factory/`, which a working directory overrides file by file like any other:

| Mode | Full reading | Round reading |
| --- | --- | --- |
| `scenario` | `review.md` | `review-round.md` |
| `weight` | `review-weight.md` | `review-round-weight.md` |

So with `weight`, a working directory's own `review.md` or `review-round.md` is not read. Where it has one of them without the matching `weight` file, the shipped `weight` prompt is used and the factory logs a warning, once, with the copy to make (`… copy review.md to review-weight.md in the same directory`). With `scenario`, its own `review.md` is read: a finding is a concern by its failing case only if that prompt asks for one.

To see what the classification changes before you switch, read recorded readings again: `tiller task review --reread --since 2026-12-01 --until 2026-12-08` reads each full reading of the second reader in that week whose verdict was `notes` or `ok` once more, at the commit it read and against the base it read against, with today's prompt (and `--classify` to choose one), and prints the old verdict against the new one. It states the expected cost first, stops at `--max-usd`, waits out the model API's rate limit (within `--max-wait`) instead of counting those readings as errors, and counts toward no budget; what it spends is recorded and shown by [`tiller analyze`](cli.md#analyze-the-factory), apart from the tasks' spend. Of the `notes` readings a human acted on (a human message followed before the task's next run, as [`tiller analyze`](cli.md#analyze-the-factory) counts it), it counts how many are now `concerns`; of the `ok` readings, how many are now `concerns` although no human message followed: false alarms. A reading from before schema version 15, which kept no base, reads against where its head left the base branch; one whose base cannot be told is skipped and counted apart. See [`tiller task review`](cli.md#pull-requests-verification-ci).

When the reader's report (a JSON block at the end of its answer) cannot be read, the change is read once more. The timeline says so, and both readings count toward the cost. If the second report cannot be read either, the reading fails (`second reader failed: …`).

The reader sees the diff and the repository at that commit, but not who wrote what, so it is also told what the factory itself did after the agent's run. When the [lockfile step](verification.md#what-verification-does) committed lockfiles that are in the diff (in this delivery or an earlier review round), the prompt lists each file with the command that wrote it, the commit, and what it was made from: the base commit's lockfile (none where it had none) and the manifests of the change, with the package manager's settings and hooks at that commit, through the registry proxy. For a `go.mod`, or what a profile's own `lock` command gave back, it says that the command ran on the change as it was, the agent's version of the file included. A lockfile the factory did not write last is named as the agent's. The reader is told that a changed entry is normal when the manifest change explains it, and to report an entry that the manifests in the diff do not explain (another package's version, a source URL, a hash that changed without its version) and any package manager setting or hook that the diff changes. For a task of npm, Go or pip Dependabot alerts, the prompt also carries the result of the resolved-version check (allowed, target) when the check passed or failed, so the reader does not work it out again. A skipped check is left out. The section's heading names only what is there: what the factory wrote, what it checked, or both. With nothing to say, the prompt has no such section.

By default the second reader is **advisory**. Its findings are shown on the task and in the pull request. They do not stop the pull request from opening, because it is an agent reading text an agent wrote. Only a merge without a human depends on them: concerns, a failed reading or an unread head hold back the [merge decision](configuration-security.md#merge-decision). Treat it as a reviewer's first pass, not as a gate.

## Send findings by hand

Where the round is not automatic (`fix: off`, a reading at `level: concerns` with only notes, the rounds used up, or a pull request already open), a person sends the last reading's findings to the agent in one action. That is the second reader's latest reading, or the [deep reader's](#a-deeper-reading-of-guarded-paths) with [`review.deep_send`](configuration-review.md#factoryreview) on (the default):

- On the dashboard, the task's status block lists the findings, concerns first, each with a box: the second reader's, and below them the deep reader's, each with its own button. All are ticked at first. The button **Send all to the agent** (or **Send 2 to the agent** when two are ticked) sends the ticked ones of that reader.
- On the command line, `tiller task review T-1 --findings` prints them numbered, with the reading's run id, each with its [proof](#proving-a-finding-with-a-test) when the reading proved. The deep reader's latest reading follows the same way. `tiller task review T-1 --reading <run> --send <which>` sends the second reader's; add `--deep` to send the deep reader's (`--reading` is then the deep reading's run id). `<which>` is `all`, `concerns`, `notes`, or numbers such as `1,3`.
- Over the API, `POST /api/tasks/<id>/review/send` with `findings`, `reading` and `reader` (`second`, the default, or `deep`).

The findings become the agent's next message, from the person who sent them, and a run is queued the way `tiller task enqueue` queues it. The task must be in a state a run can be queued from. A part of a split that waits for the part before it says so and starts when that part is merged. The send is refused:

- when the change was read again (by the same reader) after the dashboard or `--findings` showed the reading, so a person never sends findings they have not seen;
- when the branch moved on after the reading, for example when the agent committed again and verification then failed, so findings it may have worked on already are not sent again.

The timeline records who sent which findings. The message is the person's, as if they had written it (it counts as a human intervention in the [metrics](tasks.md#metrics)), and the line `findings of the second reader sent to the agent by hand: 1 note ([note] …)` follows (`findings of the deep reader sent to the agent by hand: …` for the deep reader's). A proven finding goes with its test, and the findings sent are recorded on their reading, so their tests run again on the head that answers them. Both are under the person's name when the [sign-in proxy](operations.md#sign-in-through-a-proxy) names them. Like a `/tiller` comment, this is not a review round: it is not counted toward `max_rounds` and not capped by it. Once the pull request is open, the run that answers the second reader's findings is read as a [round reading](#reading-only-the-rounds-change): only its change, against the findings sent. The run that answers the deep reader's findings is read in full.

## Reading only the round's change

A full reading reads the whole change again, also after a small fix round. So with [`review.round_reading`](configuration-review.md#factoryreview) on (the default), a run that only answered findings sent to it is read as a **round reading**, once the pull request is open, and before it when the run answers a round of the [review loop](review-loop.md): the reader gets the diff of that round alone (from the commit it read last to the new head), the task, and the findings that were sent, numbered. For each finding it says whether the round resolved it, and it reports what the round's own diff brought that it would raise. It reads with the prompt `prompts/factory/review-round.md` (with `review.classify: weight`, the one the table in [Concern or note](#concern-or-note) names), which a working directory can override like any other prompt.

The round reading becomes the task's reading, as any other does:

- A sent finding the reader says is resolved is dropped.
- A sent finding it says is not resolved, or does not answer about, stays open, with what the reader says is still missing.
- A finding of the earlier reading that was not sent stays open as it was. The round did not set out to answer it, and it was not read again.
- What the round's diff brought is added.

The verdict (`concerns`, `notes`, `ok`) is taken over what stays open, so an unresolved concern keeps the task's verdict at `concerns`, on the task page, in the [merge decision](configuration-security.md#merge-decision) and for a further send. The timeline line starts with `second reader, this round's change since <commit>: resolved …` (or `none of the sent findings resolved`), followed by the findings that stay open.

Only the second reader reads rounds. The [deep reader](#a-deeper-reading-of-guarded-paths) always reads the whole change, and its reading is not changed by a round. Every other reading of the second reader reads the whole change against where its head left the base branch: the task's base commit, which an [update](pull-requests.md#when-the-base-branch-moves) moves to the commit of the base branch it merged. Each reading keeps the base it read against, and `tiller task review --reread` reads against it again:

- every reading before the pull request opens, except the answer to a round of the [review loop](review-loop.md) (read as a round);
- a run queued by anything besides sent findings, or by sent findings together with something else: a human message, a `/tiller` comment, a CI failure, an [update from the base branch](pull-requests.md#when-the-base-branch-moves);
- a retry, and a run after a failed verification;
- a run after a write run that the model API's [rate limit](operations.md#model-api-rate-limits) cut off. The cut-off run's messages (a `/tiller` comment, say) and a merge of the base branch it left open reach the next run, so that run carries more than the findings;
- a change the factory made without a run (an update from the base branch);
- a run whose head does not descend from the commit the last reading read, such as after the branch was made again from a new base;
- a run after a head that a setting left unread since the last reading (a clean update from the base branch under `review.skip_base_update_readings`): read as a round, its diff would carry what the update merged in as if the run had changed it;
- a run that answers only the deep reader's findings, sent by a round or by hand;
- every run, with `review.round_reading: false`.

When a person sends findings from the same reading twice before the run that answers them, both sends count: the round reading gets the findings of both.

`tiller analyze` shows what full and round readings cost apart, per reading and per task with a reading (see [Analyze the factory](cli.md#analyze-the-factory)). Use `--since` to compare a period before round readings with one after.

## Readings after the pull request opens

Before the pull request opens, `review.budget_usd` caps what readings cost, only with the [review loop](review-loop.md) on (`fix: auto`). After it opens, every head the factory delivers is read again, by the second reader and, where the head touches a path of `review.deep`, by the deep reader: an agent run after a `/tiller` comment or a CI failure, an [update from the base branch](pull-requests.md#when-the-base-branch-moves), a verification again. [`review.after_pr_budget_usd`](configuration-review.md#factoryreview) (default $2) caps that per task:

- Before a head is read, the factory adds up the cost of the task's readings recorded since the pull request opened (both readers, full and round readings). Only readings count, not the agent's runs. A reading that ran but recorded no cost (a harness or model that reports none) counts [`review.after_pr_unknown_cost_usd`](configuration-review.md#factoryreview) (default 0); one recorded as failed before it ran counts nothing. The sum counts from when the task's pull request was first recorded, also when its record is written again. On a factory upgraded from a release without the cap, only the readings recorded since the upgrade (schema version 17) count: the upgrade does not leave the next head of a pull request that already spent more unread, nor hold its merge.
- Once that reaches the cap, the head is not read, by either reader, and none of its findings are proven. The tests of findings proven before still run again on it, as [`prove_after_fix`](review-loop.md#a-proven-finding-in-the-round) says, and a proven finding whose test still fails still holds the merge.
- The timeline and the pull request's comment on that head say so: `second reader skipped: review.after_pr_budget_usd ($2.00) is spent for this task ($2.04 of readings since the pull request opened)` (`second reader and deep reader skipped: …` where the head touches a guarded path; `deep reader skipped: …` alone when the second reader had already read the head, whose reading then stands as it was).
- By default the cap is checked once per head: the readings of a head below it are all made (the second reader's, the deep reader's, a second try of a report that did not parse), so the readings can end above the cap by one head's readings. With [`review.after_pr_cap_per_reading`](configuration-review.md#factoryreview) on, it is checked again before each of them: once the second reading reached it, the deep reading of that head is skipped (`deep reader skipped: review.after_pr_budget_usd …`, which holds the merge as any skip does), and a report that did not parse is not read once more (`second reader failed: …; not read once more: review.after_pr_budget_usd …`). The cap can then be passed by one reading, not by one head. A head both readers have already read is not read again and is never skipped.

With [`review.skip_base_update_readings`](configuration-review.md#factoryreview) on (default off), a clean update from the base branch (merged without conflicts, verified, no agent run) is not read either, whatever is left of the cap: `second reader skipped: review.skip_base_update_readings is on, and this head is a clean update from the base branch`. An update that conflicted, or whose tests failed, goes to the agent, and that run is read as usual.

An unread head still needs a reading for the [merge decision](configuration-security.md#merge-decision): its `review` step fails and names the setting, for example `review: the second reader did not read the head: review.after_pr_budget_usd ($2.00) is spent for this task (…)`, so auto-merge does not go ahead and a person decides. To have the head read anyway, raise the setting for the repository in `tiller.yaml` and verify the branch again (`tiller task verify`).

## A deeper reading of guarded paths

Some code guards something: the model gateway, the sandbox, verification, a merge decision. A mistake there lets something through that should not pass, and tests that check what a guard lets in rarely check what it should keep out. A repository lists such paths in `review.deep`, as globs. The operator may list some too, in `tiller.yaml` (`factory.review.deep`, or `factory.repos.<owner/name>.review.deep`): those are a floor. The paths that apply are both lists together, the operator's first, each path once, so a repository's own list adds paths but never drops one the operator listed, also not when it is empty. Which paths a change touches is read from where its head left the base branch, as the readings diff: after an [update](pull-requests.md#when-the-base-branch-moves), a path only the base branch changed is not the change's. A change that touches one of them gets one more reading, by the **deep reader**, after the second reader:

```yaml
# .factory/factory.yaml
review:
  deep:
    - packages/core/src/sandbox/**
    - packages/core/src/verify/**
    - "**/merge-decision.ts"
  deep_model: claude-opus-5-5   # optional; default: review.model, else the task's model
```

The deep reader runs like the second reader: its own session, a clean export of the commit, the same limits, on the harness of its model. By default it may [prove its findings with tests](#proving-a-finding-with-a-test), and then reads on a writable throwaway export with a shell; with `deep_prove: false` it is read-only, without editing tools. Its brief is adversarial: find an input that makes the guard pass wrongly, such as a symlinked parent directory, data that leaves through another field than the one checked, or a check of a file's path but not its content. Its prompt lists the guarded paths the change touches next to the diff, as a JSON array of strings: a file name is chosen by the change, so the brief tells the reader that the list is data, like the diff, and a name that reads as an instruction is itself a finding. A finding names the input and the line that lets it through.

Both readers see every file of the diff as text, whatever the change's `.gitattributes` say (`-diff`, `binary`) and without diff drivers, so an attribute cannot turn a change into a binary blob they cannot read. `tiller task diff` stays a binary-safe patch for `git apply`.

The deep reader's diff starts with the diff of the guarded paths, whole, and the rest of the change follows. Only that rest is cut when the prompt is full ([`review.deep_max_diff_chars`](configuration-review.md#factoryreview), default 80,000 characters), so a large lockfile cannot push the guarded code out of the diff. When the guarded paths' diff alone is longer than that, the deep reader does not read: the reading is an error (`deep reader failed: the diff of the guarded paths is … characters, …`), and a human reads it.

The deep reading is a guard itself, so it fails closed:

- **When.** Only when the second reader is enabled and the change (base to head, a renamed file under both its paths) touches a path a glob matches. Otherwise nothing runs and nothing is recorded.
- **Recorded like a reading.** Its verdict and cost are kept per head next to the second reader's, and count toward the task's cost and the day's. The timeline and the pull request show its word after the second reader's, starting `deep reader:` and ending with the guarded paths it read for. The task page shows its verdict and findings under **Deep reader**, each with its [proof](#proving-a-finding-with-a-test) when it proved. A head already read is not read again.
- **Its findings go the way the second reader's do.** Its concerns count as the change's concerns: with `fix: auto` they go back to the agent in the same review round, after the second reader's, at the same `level` (with `level: notes`, its notes too). Each reader's findings go back on that reader's own verdict: a deep reading that failed sends nothing, and it does not hold back the second reader's findings, which go back as they would without it. Its error still counts for the pull request and the merge decision. A person can [send its findings by hand](#send-findings-by-hand) as well (`review.deep_send`, on by default). A proven one that nobody sent still holds the merge until its test passes ([A proven finding that was not sent](review-loop.md#a-proven-finding-that-was-not-sent)).
- **A reading that cannot be made is a failed one.** It is recorded as an error for the head, said on the timeline and the pull request, and weighs like concerns in the merge decision: a deep reader that fails (`deep reader failed: …`), a process without model credentials (`deep reader skipped: this process has no model credentials to run it`, next to the second reader's skip), and changed paths that cannot be listed (`deep reader failed: the changed paths could not be read: …`).
- **Merge decision.** The [merge decision](configuration-security.md#merge-decision) works out again, for the pull request's head, whether it touches a path of `review.deep` (from the base commit's `.factory/factory.yaml`). If it does, it needs the deep reader's reading of exactly that head, without concerns and without an error; notes are fine. No such reading, or not being able to tell whether the head touches a guarded path, means a human decides.

The globs match the whole path from the repository's root. `*` and `?` stay within one directory, `**` as a whole segment matches any number of directories (none included), and a trailing `/` means everything below. There are no braces, character classes or negations. So `src/*.ts` does not match `src/a/b.ts`, `src/**` does, and `gateway.ts` matches only a file at the root, while `**/gateway.ts` matches it anywhere.

An entry is read the way a list of paths is meant, so that none silently matches nothing. Whitespace around it is dropped, a leading `/` or `./` is the repository's root, and an entry without `*` or `?` names a file or a directory: the path itself and everything below it (`src/auth` is `src/auth` and `src/auth/**`). An entry that cannot name a path of the repository is an error when the settings are read, naming the entry: an empty entry, a `.` or `..` segment, `//`, a backslash, `[ ]` or `{ }`. In a repository's `.factory/factory.yaml` that error stops the second reader for the task, like any invalid `review` setting.

`tiller task review <id> --deep` runs the deep reader on its own, on the task's change or on `--base`/`--head`, for example to check it against past tasks whose findings came from a human. It reads the paths of `review.deep` the change touches, or every changed path when there are none, and says which. Nothing is recorded on the task. Add `--prove` to replay the proving reading: the output then ends with each finding proven or claimed and what its test did.

### Proving a finding with a test

A finding is a claim: a reader that is wrong costs the agent a round and the reviewer a look. So a reader may back a finding with a test that fails on the branch for the reason it gives. This is on for the deep reader (`review.deep_prove: true`) and off for the second reader (`review.prove: false`); only the factory's `tiller.yaml` sets either, a repository's `.factory/factory.yaml` that tries is an error. See [`factory.review`](configuration-review.md#factoryreview) for the settings and why these are the recommended values.

A reader that proves:

1. **Reads on a throwaway export.** The head is exported fresh, its dependencies are installed (or found) on that export, and the reader gets it writable, with a shell, the dependencies read-only, and the model gateway as its only way out, as an agent run has. Its prompt tells it that it may write tests there and run them with the repository's test command. A [round reading](#reading-only-the-rounds-change) never proves. The brief is the prompt `prompts/factory/review-prove.md`, put where `review.md` and `review-deep.md` have `{{prove}}`; their `{{workspace}}` line says whether the tree is read-only. A working directory's own copy of either prompt needs both placeholders, or the reader is not told it may prove.
2. **Names its tests.** A finding it proved carries `test` (the test file's path), `test_name` (as the runner reports it, describe blocks joined with ` > `) and `assertion` (a part of the failure message or `/a regex/`, at least 8 characters either way). A finding it could not prove gives the failing case in words, as before.
3. **Gives up only those files.** After the run the factory reads out of the export the files the findings name, and nothing else: a plain path inside the export, no symbolic link on the way, a regular file of at most 64 KiB, at most 20 files. Then the export is deleted, also when the reading failed. Nothing the reader wrote or changed reaches the task's workspace or branch.
4. **Its tests run where the repository's tests run.** On another fresh export of the head, in a fresh container without network or credentials, only the reader's files, for at most `review.prove_timeout_s` per suite. What may be added and when a finding counts as proven is listed under [`factory.review`](configuration-review.md#factoryreview).

Each finding that names a test is stored with its state (`proven` or `claimed`), the reason it is not proven, what the test did on the branch, and the test as the reader wrote it. The runner's output is kept with the reading's run (`proof.log`). The timeline and the pull request mark every finding of a proving reading:

```text
deep reader: 2 concerns, 1 note, 1 of 3 proven by a test

- [quality, proven] `src/guard.ts:12` symlinked parent accepted: …
  test `src/guard.proof.test.ts` › `guard > lets a symlinked parent through` fails on the branch: AssertionError: accepted a path through a symlinked parent
- [quality, claimed] `src/guard.ts:30` empty path accepted: …
  test `src/guard.proof.test.ts` › `guard > empty` proves nothing (passed): the test passed on the branch
- [note, claimed] `src/guard.ts:41` a case in words: …
```

The task page shows the same per finding, under **Second reader** and **Deep reader**, for the latest reading of each. A finding's proofs are those of any reading of the task that has the same finding (by [its id](review-loop.md#how-a-finding-is-followed-across-readings)), not only of the reading shown: a round reading that carries a finding the reading before it proved shows that proof. A finding proved by more than one reading shows each proof, the newest first. When any finding of the reading has a proof, every finding gets a badge, **proven** or **claimed**, with:

- the test's path and name (a finding without a test says `no test: a claim in words`);
- **On the branch at `<commit>`:** the head of the reading that made the proof, what the test did there (`failed`, `passed`, `errored outside the test`, `no report`, `not run`), the reason a claimed finding is not proven, and what was seen;
- **After the fix:** what the test did when it last ran again after a fix round, and on which commit, or `not run yet`;
- the agent's refusal of the test, if it refused it.

A proven finding that is open at the branch's head, counted as the [merge decision](configuration-security.md#merge-decision) counts it (see [A proven finding in the round](review-loop.md#a-proven-finding-in-the-round)), is marked **still open**. One whose test passed there is marked **fixed**. A task with no branch yet is judged at the head the reader read, where every proven finding is open. A reading none of whose findings has a stored proof (proving off, or nothing proved) shows its findings without badges. `tiller task review T-1 --findings` prints the same under each finding, for the second reader's reading and the deep reader's:

```text
1. [quality] `src/guard.ts` symlinked parent accepted
   proven, still open: test `src/guard.proof.test.ts` › `guard > through`
   on the branch at 9f8e7d6: failed: AssertionError: accepted a path through a symlinked parent
   after the fix: failed at 1a2b3c4
2. [quality] `src/guard.ts` empty path accepted
   claimed: test `src/guard.proof.test.ts` › `guard > empty`
   on the branch at 9f8e7d6: passed (passed): the test passed on the branch
   after the fix: not run yet
```

The task detail of the API (`GET /api/tasks/<id>`) carries them as `review.proofs` and `deepReview.proofs`: one entry per proof of a finding of that reading, made by it or by another reading of the task of the same finding (newest first per finding), with `finding_id` (the `id` of the finding in the report's `findings`), `run_id` and `head` (the reading that made the proof and the commit it read), `state`, `test_path`, `test_name`, `reason`, `detail`, `result_on_branch`, `result_after_fix` (null = not run yet), `after_fix_head`, `refusal` and `open`.

In the reading itself a proven finding weighs as much as a claimed one: proving does not change the verdict or which findings a round sends. After the reading it does: the finding's test goes to the agent with it, runs again on the fix, and while it fails the finding stays open and holds back the merge decision (see [A proven finding in the round](review-loop.md#a-proven-finding-in-the-round)). When the proof run cannot be made (no dependencies, a container that does not start), the reading stands and every finding that names a test stays claimed (`no_report`), with the reason.
