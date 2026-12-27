---
title: Review settings
description: The settings of factory.review in tiller.yaml for the second reader, the deep reader, proofs and the review loop, and who may set which of them.
---

What the readers do is in [Second reader](second-reader.md) and [Review loop](review-loop.md); this page has their settings. See [Configuration](configuration.md) for a complete `tiller.yaml` with the defaults, and for where each key is described.

## factory.review

Turns on the [second reader](second-reader.md): after a change passes verification, a read-only agent reads it against the task and reports what tests cannot say. It costs one more agent call per verified change.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Run the second reader. |
| `model` | the task's model | The model the reader reads with, on that model's harness: Claude Code for an Anthropic model, OpenCode for an OpenAI or a [local](configuration-models.md#factorylocal_models) one (see [Second reader](second-reader.md)). It must have a price, unless it is a local model. Its entry in [`factory.model_limits`](configuration-models.md#factorymodel_limits) sets the reader's budget. |
| `fix` | `off` | `off`: advisory. `auto`: the [review loop](review-loop.md): before the pull request opens, the findings that count (`counts`, `level`) go back to the agent, round after round, until none is left or a limit below is reached. |
| `level` | `concerns` | With `fix: auto`, which findings go back. `concerns`: the concerns only, and only a reading with concerns starts a round. `notes`: the notes as well, and a reading with only notes starts a round too. |
| `max_rounds` | `2` | With `fix: auto`, how many review rounds may run before the pull request opens, at either level. Findings a person sends from the dashboard or with `tiller task review --send` are not counted and not capped (see [Send findings by hand](second-reader.md#send-findings-by-hand)). |
| `counts` | `evidence` | With `fix: auto`, which of the findings `level` sends start a round. `evidence`: those with a failing case or a proof, and the deep reader's concerns; the exact list is step 2 of [the review loop](review-loop.md). `all`: every finding `level` sends. |
| `budget_usd` | `3` | With `fix: auto`, a cap in USD on what the task's readings and the write runs of its rounds cost before the pull request opens. A round starts only when its expected cost still fits; what happens within a round, and by how much it can end above the cap, is in [The review loop](review-loop.md). `0`: no round starts, and the first readings are not capped. Recommended: `3`, or about three times your cost per round (`tiller analyze`). Factory only. |
| `round_cost_usd` | `1` | With `fix: auto`, what a task's first round is expected to cost, in USD (its run and the readings of its answer); later rounds use the mean of the earlier ones. With `budget_usd` below it, no first round starts and nothing is capped. Recommended: your mean cost per round from `tiller analyze` (Review loop). Factory only. |
| `after_pr_budget_usd` | `2` | A cap in USD on what the task's readings (not its runs) cost once its pull request is open. When it is reached, the next head is not read, and an unread head holds the [merge decision](configuration-security.md#merge-decision). The readings of one head can pass it. `0`: nothing is read after the pull request opens. A repository may lower it. See [Readings after the pull request opens](second-reader.md#readings-after-the-pull-request-opens). |
| `after_pr_unknown_cost_usd` | `0` | What a reading that ran but recorded no cost (a harness or model that reports none) counts toward `after_pr_budget_usd`, in USD. With `0` a reader that reports no cost is never capped. Recommended: `1`, about one full reading of a mid-sized change. A repository may raise it. |
| `after_pr_cap_per_reading` | `false` | `true`: `after_pr_budget_usd` is checked before each reading of a head, not only before each head, so the cap can be passed by one reading only. A deep reading skipped this way holds the merge decision. Recommended: `true`. A repository may switch it on. |
| `skip_base_update_readings` | `false` | `true`: once the pull request is open, a clean [update from the base branch](pull-requests.md#when-the-base-branch-moves) (no conflicts, verified, no agent run) is not read. The head holds the merge decision as any unread head does. A repository may switch it on. |
| `round_reading` | `true` | The second reader reads a run that only answered its findings as a round: that run's diff and the findings sent. `false`: it always reads the whole change. The deep reader always does. See [Reading only the round's change](second-reader.md#reading-only-the-rounds-change). |
| `classify` | `scenario` | How the second reader tells a concern from a note. `scenario`: a finding that names its failing case (an input and the wrong result) is a concern, whatever weight the reader gave it. `weight`: the reader's own weight decides, with prompts of its own. See [Concern or note](second-reader.md#concern-or-note). |
| `deep` | none: no deep reading | Globs of paths that guard something. A change that touches one gets one more reading with an adversarial brief, by the deep reader. With `enabled: false` nothing reads it, but such a change still [needs a human to merge](configuration-security.md#merge-decision). A repository adds paths and cannot drop the operator's ([Who decides what](#who-decides-what)). For the glob rules see [A deeper reading of guarded paths](second-reader.md#a-deeper-reading-of-guarded-paths). |
| `deep_model` | `model`, else the task's model | The model the deep reader reads with, on that model's harness, like `model`. Its entry in [`factory.model_limits`](configuration-models.md#factorymodel_limits) sets the deep reader's budget. |
| `deep_max_diff_chars` | `80000` | How many characters of diff the deep reader's prompt takes, from 1,000 to 1,000,000. The diff of the guarded paths must fit whole: when it is longer, the deep reading is an error and a human reads the change. The rest of the change fills what is left and is cut there. Raise it only for a model whose context holds it. |
| `deep_prove` | `true` | The deep reader may back a finding with a test it wrote: the test must fail on the branch, with the failure the finding names, for the finding to count as proven. Only where the deep reader reads, that is where `deep` matches. Factory only (see below). |
| `prove` | `false` | The same for the second reader. Factory only. |
| `prove_timeout_s` | `300` | The most seconds one proof run may take, from 30 to 3,600: a reading's tests, per suite, in a fresh container. A run that takes longer proves nothing. Factory only. |
| `prove_after_fix` | `true` | A proven finding sent to the agent goes with its test, and the test runs again on every new head the factory delivers. The finding is open at a head, and holds back the [merge decision](configuration-security.md#merge-decision), until the test passes there. `false`: no test is sent or run again, and a proof counts only at the head it was made at. See [A proven finding in the round](review-loop.md#a-proven-finding-in-the-round). Factory only. |
| `prove_every_head` | `true` | With `prove_after_fix` on: the same for proven findings nobody sent to the agent. `false`: such a finding counts only at the head it was proven at. See [A proven finding that was not sent](review-loop.md#a-proven-finding-that-was-not-sent). Factory only. |
| `reopen_on_failed_rerun` | `true` | With `prove_after_fix` on: a finding the review loop recorded as fixed whose test fails on a later head is `open` again, and an open pull request gets a comment. `false`: the record keeps saying fixed while the merge decision still holds the merge. See [A fixed finding whose test fails again](review-loop.md#a-fixed-finding-whose-test-fails-again). Factory only. |
| `deep_send` | `true` | A person may [send the deep reader's findings by hand](second-reader.md#send-findings-by-hand) (dashboard, API, `tiller task review --deep --send`), with the same checks as the second reader's. `false`: the deep reader's findings are shown, not sent. |

### Who decides what

The readings and the rounds are paid with the operator's model key, so the spend is the operator's decision. A repository may narrow it, never widen it. The repository's file is also written by the same kind of change the readers read.

- **The operator** decides, in `tiller.yaml`: `factory.review` for every repository, and [`factory.repos.<owner/name>.review`](configuration-factory.md#review) for one repository. The operator turns the readers on (`enabled`), turns the review loop on (`fix: auto`), and picks the models (`model`, `deep_model`). The operator's `max_rounds` is the most rounds a repository may have, and `deep_max_diff_chars` the largest deep prompt.
- **The repository** may set these in `review:` of its own `.factory/factory.yaml`, read at the task's base commit:
  - `deep`, the paths that guard something, which the repository knows best. Its list adds to the operator's (`factory.review.deep`, or the repository's entry in `tiller.yaml`): the paths that apply are both lists together, the operator's first, each path once. A repository can add a guarded path, but never drop one the operator listed, also not with an empty list. Note that it adds spend: every change that touches a listed path gets one more reading, by the deep reader, and while `deep_prove` is on (the default) that reading may also start proof runs. The operator caps this: `enabled: false` (for the factory or in the repository's entry) stops every reading, `deep_prove: false` stops the proof runs, and with `fix: auto`, `budget_usd` caps what a task's readings and rounds may cost before the pull request opens (with `fix: off` nothing caps those readings).
  - Any key below, but only to the operator's value or toward less spend.

| Key | A repository may set | It may not set |
| --- | --- | --- |
| `enabled` | `false` | `true`, unless the operator's is `true` |
| `fix` | `off` | `auto`, unless the operator's is `auto` |
| `model`, `deep_model` | the operator's model, which changes nothing | any other model. An unset `deep_model` is `model`, else the task's model, so a repository cannot name one |
| `max_rounds` | the operator's value or lower | more than the operator's |
| `level` | `concerns` | `notes`, unless the operator's is `notes` |
| `counts` | `evidence` | `all`, unless the operator's is `all` |
| `round_reading` | `true` | `false`, unless the operator's is `false` |
| `after_pr_budget_usd` | the operator's value or lower | more than the operator's |
| `after_pr_unknown_cost_usd` | the operator's value or higher | less than the operator's |
| `after_pr_cap_per_reading` | `true` | `false`, unless the operator's is `false` (the default) |
| `skip_base_update_readings` | `true` | `false`, unless the operator's is `false` (the default) |
| `classify` | `scenario` | `weight`, unless the operator's is `weight`: under `weight` every concern the reader weighs as blocking starts a round, under `scenario` only one with a failing case or a proof |
| `deep_max_diff_chars` | the operator's value or lower | more than the operator's |
| `deep_send` | `false` | `true`, unless the operator's is `true` (the default): a deep finding sent by hand starts an agent run |

`budget_usd`, `round_cost_usd`, `deep_prove`, `prove`, `prove_timeout_s`, `prove_after_fix`, `prove_every_head` and `reopen_on_failed_rerun` are the operator's alone: a repository's file cannot set them at all. A repository's file that sets one is an error that names each key and where the operator sets it: `.factory/factory.yaml: review.budget_usd, review.prove are settings of the factory's tiller.yaml only (factory.review, or factory.repos.<owner/name>.review); a repository cannot set them`. `accept_recommendations` under `preflight:` is refused [in the same words](configuration-factory.md#factorypreflight).

A repository's file that breaks one of these rules is an error that names each key, its value and the operator's value. For example: `.factory/factory.yaml review: fix: auto would raise what the factory's tiller.yaml sets for this repository (fix: off); …`. It stops the second reader for the task like any other invalid `review` setting. The pull request opens with `second reader failed: …`, and no round runs. The operator's value is `factory.review` with the repository's entry in `factory.repos` over it. A repository file that only narrows works as before.

> [!NOTE]
> **Recommended: decide spend in `tiller.yaml`, and leave `deep` to the repositories.** Set `factory.review` for the factory as a whole, with `enabled`, `fix`, `max_rounds`, `budget_usd` and, where you have a second model, `model` or `deep_model`. Use [`factory.repos.<owner/name>.review`](configuration-factory.md#review) for a repository that should read more or less than the rest. Let each repository list its guarded paths in `deep` of its own `.factory/factory.yaml`, where the people who own the code keep the list in review. A repository that used to turn the reader or `fix: auto` on in its own file needs an entry in `factory.repos` now. Its file then fails until the entry is there:
>
> ```yaml
> # tiller.yaml: the operator
> factory:
>   review: { enabled: true, fix: auto, max_rounds: 2, budget_usd: 3 }
>   repos:
>     acme/docs:
>       review: { enabled: false }               # no readings for this repository
>     acme/payments:
>       review: { deep_model: claude-opus-5-5, max_rounds: 3 }
> ```
>
> ```yaml
> # .factory/factory.yaml in acme/payments: the repository
> review:
>   deep: [src/auth, src/ledger/settle.ts]
> ```

A reader's test runs where the repository's own tests run in verification: on a fresh export of the head it read, in a fresh container with no network and no credentials. The dependencies are installed (or found) on that export before the reader's files are added, so nothing the reader writes decides what is installed, and the test run mounts them read-only. Only new test files are added, and only those files run. The factory refuses a path that is:

- a file of the head, or anything already at that path;
- not a test file by its name;
- a runner's configuration (`vitest.config.ts`, `conftest.py`, the built-in list and [`sensitive_paths`](repositories.md#the-profile));
- a manifest or lockfile (`package.json`, `go.mod`, `requirements.txt`, the profile's lockfiles);
- a path through a directory that is a symbolic link or submodule at the head, checked again component by component in the export;
- inside `node_modules`;
- a path that resolves to anything other than what it says.

A suite whose command changes directory gets the files relative to that directory. Where the factory cannot tell the directory, the suite is not run for a proof, never as a whole. Nothing the reader writes reaches the task's workspace or branch.

A finding is **proven** only when all of these hold:

- its named test ran in the file it names (for Go, in that file's package; for pytest, in that file's module);
- it failed in the test itself, and the runner's exit code agrees;
- the failure message, without the stack, the traceback, locations and the test file's own path, contains the named assertion (or matches it, written as `/regex/`).

The assertion must have at least 8 and at most 1000 characters, and must not match about any failure (`/.*/`, `/(?:)/`, a blank, `expected`). It is matched against the first 64 KiB of the failure message, and a regular expression that takes longer than 250 ms to match does not prove (`bad_assertion`). A failure proves nothing, whatever it says, when it happened at compile or collection, in a hook (`beforeEach`, `afterAll`), by a timeout, or by a name, type or import error of the test's own code (`TypeError`, `ReferenceError`, `ImportError`, `Cannot find module`). A proving test asserts on the behaviour, for example with `expect(() => f()).toThrow(...)` or `pytest.raises`. Otherwise the finding stays **claimed**, with the reason: `passed`, `did_not_compile`, `no_report`, `other_failure`, `bad_assertion` (none, too short, too long, too slow, not a valid regular expression, or matches anything) or `not_run`.

A reader that proves reads on a writable throwaway export of the head instead of a read-only one, with a shell and the dependencies mounted read-only; see [Proving a finding with a test](second-reader.md#proving-a-finding-with-a-test). A [round reading](second-reader.md#reading-only-the-rounds-change) never proves.

> [!NOTE]
> **Recommended: keep the proving defaults.**
>
> - `deep_prove: true`: the deep reader reads few changes, and there a proof is worth a test run.
> - `prove: false`: the second reader reads every change, and proving adds a container run of up to `prove_timeout_s` and more turns to each. Turn it on when its findings are often disputed.
> - `prove_timeout_s: 300`: raise it for a repository whose single test files are slow to start.
> - `prove_after_fix: true` and `prove_every_head: true`: without them a merge decision can pass while a test that failed was never run on the head. They cost one container run per proven test and delivered head.
> - `reopen_on_failed_rerun: true`: costs no run, at most one comment per finding and head.
> - `deep_send: true`: after the pull request opens, sending by hand is the only way a deep finding reaches the agent.

> [!NOTE]
> **Recommended for `review.round_reading`: `true`, the default.** After a small round a full reading mostly confirms what it read before, at the price of the whole change. A round reading may miss an interaction between the round's change and code the round did not touch: set `false` where every reading must see the whole change. Compare the cost of both with [`tiller analyze`](cli.md#analyze-the-factory).

> [!NOTE]
> **Recommended for `review.classify`: `scenario`, the default.** A finding with a wrong result for a concrete input is a defect, not a remark. Set `weight` in `tiller.yaml` (a repository cannot) to let the reader's own weight decide; compare both first on your recorded readings with [`tiller task review --reread`](cli.md#pull-requests-verification-ci).

> [!NOTE]
> **Recommended for the review loop: `fix: auto`, `max_rounds: 2`, `counts: evidence`, `budget_usd: 3`, `round_cost_usd: 1`, and `round_reading: true`. After the pull request opens: `after_pr_budget_usd: 2`, `after_pr_unknown_cost_usd: 1`, `after_pr_cap_per_reading: true` and `skip_base_update_readings: false`.** Then tune from `tiller analyze`:
>
> - Judge the loop by the human messages after it stopped, per task ([Review loop](cli.md#analyze-the-factory)): the findings a person still adds at the final review.
> - `max_rounds`: a reader always finds something, so this keeps the loop from running on. Raise it only when tasks stop at `max_rounds` with findings a person then sends anyway.
> - `budget_usd` and `round_cost_usd`: set both from your own cost per round. Too low, and the loop stops at `budget` before its second round, or a guarded path's answer goes to the person without a deep reading.
> - `model` or `deep_model`: two readers on the same model agree for the same reasons; use another model for one of them where you have one.
> - `after_pr_budget_usd: 2` is about two full readings of a mid-sized change. Raise it where pull requests stay open long: an unread head waits for a person.
> - `after_pr_unknown_cost_usd`: set it to what a reading by a reader that reports no cost (a local model, say) costs you.
> - `skip_base_update_readings`: a clean merge can still change what the change does. Switch it on only where updates are frequent and a person merges anyway.
>
> Before you switch `fix: auto` on, try it on your own recorded tasks with [`tiller task review --reread`](cli.md#pull-requests-verification-ci).

> [!NOTE]
> **Recommended for `review.deep`.** List the code that guards something, where a mistake lets something through rather than breaking a feature: authentication and authorization, the sandbox and what may run in it, a gateway or proxy that decides what leaves or enters, a merge or release decision, and the verification of a change. Keep the list short: a list that covers half the repository reads most changes twice. `deep_model` may be a stronger model than `model`, which reads every change.
