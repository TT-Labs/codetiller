---
title: Evals
description: Benchmarks on real past changes of a repository, paired comparisons that account for rerun noise, and the gate a skill or config change must pass.
---

Changing how the factory works — a new skill, another model, different limits — changes results in ways that are hard to see from a handful of tasks. Agents are not deterministic: the same configuration run twice gives different results. The eval part of codetiller exists so that such a change is decided on evidence and not on the last run somebody watched.

It is separate from the day-to-day factory. You can run tasks without ever running a benchmark.

## The idea

1. A **dataset** is a set of tasks cut from a repository's own history: an issue, the commit before its fix, and the tests the fix added. The agent gets the issue and the code before the fix. The added tests are hidden from it and decide the outcome.
2. A **benchmark** runs one agent config over a dataset, several times.
3. A **comparison** pairs two benchmarks task by task and says which differences are real.
4. The **gate** turns a comparison into a verdict for a pull request: promote the candidate, or keep the baseline.

## Datasets

A dataset is a directory under `datasets/`:

```text
datasets/shop/
  profile.yaml      # the sandbox profile: image, install, test command
  tasks/*.yaml      # one file per task
  split.yaml        # which tasks are train, which are holdout
  labels.yaml       # optional: hand-curated labels
```

A task names the repository, the base commit, the fix commit, the issue text, the hidden test files, and the tests that must go from failing to passing:

```yaml
id: shop-412
repo: acme/shop
base_commit: 9a7ecc358b5b9bf9e2a682cf797ae4c14413e5a6
fix_commit: c8f06d36fc1b56b99c8a12b2a3270394387cb507
issue:
  title: Discount is applied twice when the cart is reloaded
  body: |
    …
hidden_tests:
  - src/cart.test.ts
fail_to_pass:
  - src/cart.test.ts > applies a discount once
pass_to_pass: suite
```

### Build a dataset from history

```bash
tiller dataset mine datasets/shop --repo acme/shop --since 2026-01-01
tiller dataset infer datasets/shop
tiller dataset validate datasets/shop
tiller dataset split datasets/shop --holdout 0.4 --seed 1
```

- `mine` proposes task drafts from merged pull requests that close an issue and change tests. Write `profile.yaml` first: it reads it. It uses the `gh` command line tool, sees only JavaScript and TypeScript tests (`*.test.ts`, `*.spec.js` and the like), and skips pull requests merged with a merge commit or with more than 10 files changed beside the tests.
- `infer` turns drafts into tasks: it runs the hidden tests at the base and at the fix, derives which tests go from failing to passing, and keeps the tasks where that is stable.
- `validate` is the oracle check per task: the hidden tests fail at the base and pass at the fix. A test listed by name in `pass_to_pass` must be in the report at both.
- `split` writes a seeded split into train and holdout.

The **holdout** split exists to keep you honest. Skills are written and tuned looking at train tasks; the holdout says whether the gain carries to tasks nobody looked at.

### Labels

Some tasks cannot be solved from their issue: the hidden tests assert something the issue never states. `labels.yaml` marks them as `underspecified`, with the reason. Comparisons then report all tasks and the remaining solvable ones.

Labels are frozen before an experiment. They are never derived from the runs being compared, which would let the result choose its own tasks.

`tiller dataset audit datasets/shop` prints, per task and from stored runs only, how often it was resolved and how close failed runs got. It makes no agent runs and is the evidence for curation.

## Run a benchmark

```bash
tiller benchmark --dataset shop --config default --repeats 3
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--dataset <name>` | | The dataset directory under `datasets/`. |
| `--config <name>` | | The agent config. |
| `--repeats <n>` | 1 | Runs per task. More than one is needed to estimate rerun noise. |
| `--split <split>` | `all` | `train`, `holdout` or `all`. |
| `--concurrency <n>` | 3 | Parallel runs. Each takes about 2 CPUs and 4 GB. |
| `--budget <usd>` | 10 | No new run starts once this much is spent. A plain number above 0: `5`, not `$5`. |
| `--name <name>` | | A name to refer to the benchmark by. |
| `--only <ids>` | | Comma-separated task ids. |

Each run: a fresh workspace at the base commit, the agent in its sandbox, then the hidden test files are put in and run in a fresh container (the whole suite only when the test command has no `{{files}}`). The agent never sees the hidden tests. `tiller run --task <id> --config <name> --dataset <name>` does one task once.

A run whose tests could not be run (the container did not start, or left no report) counts as an `error`, not as a `fail` of the agent. A change that does not apply is a `fail`, and so is one after which a test the task lists by name (`fail_to_pass`, or a `pass_to_pass` list) is missing from the report.

> [!WARNING]
> **After upgrading to 0.4.0**
>
> Before 0.4.0 a missing test of a `pass_to_pass` list was not noticed, by a run or by `validate`. Run `tiller dataset validate` again on datasets with such lists and correct the tasks it calls invalid (`pass_to_pass not found: …`). Results of those tasks from before are not comparable with new ones.

> [!NOTE]
> **Benchmarks cost money**
>
> A benchmark is tasks × repeats agent runs. `--budget` is a hard cap on starting runs; each run is also bounded by the `budget_usd` of its config. Use `tiller noise` first to see what a planned comparison would cost.

## Compare two benchmarks

```bash
tiller compare default shop-onboarding
tiller compare default shop-onboarding --split holdout
```

The arguments are benchmark names (the latest with that name) or ids. The comparison is paired per task: the same task under both configs.

For example, whether the [repository map](configuration-factory.md#factoryrepo_map) pays: run the same dataset under `default` and under the shipped `repo-map` config, which differs only by `repo_map: true`, and compare turns, cost and solved tasks:

```bash
tiller benchmark --dataset shop --config default --repeats 3 --name shop-plain
tiller benchmark --dataset shop --config repo-map --repeats 3 --name shop-map
tiller compare shop-plain shop-map
```

A benchmark run with the map keeps the context file it read (`context.md`) and the map's hash and layout fingerprint (`repo-map.json`) in its run directory.

A delta is marked as real (`*`) only when both hold:

- **It holds across tasks.** The bootstrap confidence interval of the per-task differences excludes zero.
- **It exceeds rerun noise.** Rerun noise is what the same two configs give when they do not differ, estimated from the repeats of both sides, pooled per task.

Next to success, the comparison reports per-run metrics: cost, duration, turns, the share of hidden tests fixed (`f2p_share`, a graded measure where success is all-or-nothing), regressions, tool errors, test runs, and commands the image lacked.

## What can a comparison detect?

```bash
tiller noise --dataset shop
tiller noise --dataset shop --metric f2p_share --delta 0.03
```

Before spending on a comparison, ask what it can show. `noise` reads the stored benchmarks of a dataset and reports its rerun noise for a metric, what difference a comparison can therefore detect, and how many runs — at what cost — it takes to detect the difference you plan for (`--delta`, in units of the metric: `0.05` is five percentage points).

A small dataset with few repeats can only see large effects. It is better to know that before the runs than after.

## The gate

```bash
tiller gate default shop-onboarding --out evidence.md
```

`gate` applies a fixed rule to a comparison and prints the verdict, its reason and every delta as markdown — the evidence that belongs in the pull request of a skill or config change. It exits with code 2 when the verdict is to keep the baseline.

The candidate is promoted when one of these holds:

- **The success gain is real**, by the two conditions above.
- **There is no detectable loss of success, and it is cheaper or faster:** cost per success or duration per run drops by 15 % or more, and that drop holds.

"No detectable loss" means the success delta is zero or above, or below zero by no more than rerun noise, with that noise itself within ±10 percentage points. A comparison too noisy to see a large loss cannot vouch that there is none. The verdict states how large a loss the data could still hide.

### A fixed reference

```bash
tiller gate shop-onboarding shop-learned --reference default
```

A chain of promotions, each "not detectably worse" than the one before, can add up to a loss none of them could see. `--reference` also holds the candidate against a fixed benchmark — the config from before any promotion.

The rule the factory follows for itself: **skills change only through a pull request that carries this evidence.**

## Measure a follow-up setting

A benchmark runs tasks from their start. How a task goes on after a person answers is set by [`factory.followup`](configuration-factory.md#factoryfollowup), and no dataset task has a follow-up. Those settings are measured on the factory's own recorded follow-up rounds instead, before a default changes.

### `continue`: resume or fresh

```bash
tiller task followups --since 2026-11-01 --replay
tiller task followups --since 2026-11-01 --replay --repo acme/shop --max-usd 40
```

Each recorded round, a run after a task's first that a human's message started, is run again twice from the commit it started from: once going on with the task's session as it was before the round (`resume`), once in a fresh session (`fresh`). Both run with the round's config, through the model gateway, and get the factory's verification; a head that passes is read by the second reader against the task and the messages. A fix counts as delivered when verification passed and the reader raised no concern. See [`tiller task followups`](cli.md#follow-up-rounds) for what each arm gets and when a round is skipped.

The comparison is paired by round, as a benchmark comparison is paired by task: per round the difference `fresh − resume` of cost, cache reads, cache writes, turns, duration and delivered, and the mean of those differences with its 95 % bootstrap interval. A difference is marked `*` when its interval excludes zero. Unlike [`tiller compare`](#compare-two-benchmarks) there is no rerun noise to hold it against: each arm runs once per round. Read a `*` on delivered with that in mind, and on few rounds as a hint rather than a result.

Change the default to `fresh` only when it delivers no fewer fixes, no `*` on a loss in delivered, and its cost holds lower. A cost gain bought with fixes that are no longer delivered is not one. Keep the batch's `followups.json` with the change, as the evidence.

> [!NOTE]
> **A replay costs money**
>
> Each round runs two write runs and up to two readings. The command says the expected cost first (twice what the rounds cost when recorded; the readings come on top) and asks; without a terminal it needs `--yes`. No round starts once `--max-usd` is spent. The spend is the factory's own, shown by `tiller analyze` on its `followups` line, and in no task's cost. Nothing is recorded on the tasks.

### `cache_ttl`: five minutes or an hour

`cache_ttl` is not replayed: what it changes depends only on how soon the next request of a session comes, and that is recorded. `tiller task followups --since <date>`, without `--replay`, reads it from the recorded rounds and spends nothing: how many answers came, and how many follow-up runs started, within five minutes and within an hour of the end of the run before. For those rounds it puts the extra cost of hour-long cache writes (every cache write at 2× input in place of 1.25×) against what they could save at most: the rounds that started between five minutes and an hour after the run before would read their conversation (0.1× input) where they wrote it again. The one-hour cache pays off only when that saving outweighs the extra.

## Learn from failures

```bash
tiller improve --benchmark default --dataset shop --skill shop-learned
```

`improve` reads the failed runs of a benchmark's train split, groups them into labelled clusters and proposes a learned skill from them. The proposal is a draft for a human to review. It then goes through the gate like any other skill.

`tiller skill generate --dataset <name> --at <commit> --name <name>` has an agent write an onboarding skill from the repository at a commit older than every task of the dataset, so the skill cannot contain the fixes.

## In the UI

The dashboard shows benchmarks per dataset, the paired comparison with train, holdout and all tasks, rerun noise, per-run metrics and the tasks that flipped, and for each run the full conversation, the diff and the hidden-test log. The comparison page has "Copy evidence", the same markdown as `tiller gate` without the reference.

## Limits

- The benchmark commands were built and used on Docker. They were not run on Kubernetes.
- Datasets are built from GitHub repositories whose pull requests close issues and change tests. A repository without that history gives few tasks, and `mine` finds none in a Go or Python repository: write its task files by hand.
- Benchmarks on public repositories measure the agent on those repositories. Whether a result carries to yours is a question only a dataset from your own history answers.
