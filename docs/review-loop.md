---
title: Review loop
description: How findings of a reader go back to the agent before the pull request opens, what limits the rounds, and what happens to a proven finding.
---

With [`review.fix: auto`](configuration-review.md#factoryreview) and the [second reader](second-reader.md) on, the factory runs the review rounds a person would otherwise run by hand, and hands over a change that has been through them. The final review and the merge stay with a person. One round:

1. **The readers read.** The change passed verification; the second reader reads it, and the [deep reader](second-reader.md#a-deeper-reading-of-guarded-paths) too where `review.deep` matches. Each reads with its own model where `model` or `deep_model` names one.
2. **The findings that count go to the agent in one message.** `level` says which findings may go back, as before: the concerns, or at `level: notes` the notes as well. Of those, with [`counts: evidence`](configuration-review.md#factoryreview) (the default), a finding counts when:
   - it names a failing case (an input and the wrong result, see [Concern or note](second-reader.md#concern-or-note)), from either reader;
   - a reader [proved it with a test](second-reader.md#proving-a-finding-with-a-test), also a note;
   - it is a concern of the deep reader, proven or not: its brief is to name the input that gets past a guard, so its `change` is that evidence even where it did not prove it (`deep_prove` off, a proof that timed out or did not compile);
   - it is a concern under `review.classify: weight`, by the reader's weight as before: those prompts ask for no failing case;
   - it counted before and is still open, for example a proven finding whose test still fails, which a round reading does not prove again.

   Under `classify: scenario` a note with a failing case is a concern already, so at `level: notes` with `counts: evidence` a note goes back only when proven. Style, naming and ideas start no round: they go to the pull request's section. With `counts: all`, every finding `level` sends counts, as before the loop. The findings are numbered in the message, the second reader's first, then the deep reader's.
3. **The agent fixes or refuses each one.** The message asks the agent to fix a finding that is right with a test that fails without the fix, and to say so in its summary, one line per finding: `Fixed finding <n>: <test path>`. Where a finding is wrong, or asks for what the task does not, it leaves the code and writes `Refuse finding <n>: <reason>`. The colon is required for a refusal. Either line is read as a list item (numbered or not), a quote, in bold or in backticks as well, and a test path with `./`, `/workspace/`, a `:line` or a test's name after `::` is taken as the repository's path. The loop never sends a refused finding again: it goes to the person with the agent's reason, who may still send it by hand. The number the agent answers by is the finding's place in that round's message; the factory keeps which finding each number is, and from there follows the finding by its id (see [How a finding is followed across readings](#how-a-finding-is-followed-across-readings)). So two concerns of the same title in one file, at lines 3 and 9, are two findings: a refusal of one says nothing of the other. A later finding of a refused one's title further away, or in another file, is a new finding and counts on its own. For a proven finding, `Refuse test <path>: <reason>` refuses it as well (see [A proven finding in the round](#a-proven-finding-in-the-round)).
4. **The answer is verified, then read again.** A round whose verification fails ends the loop. Its findings stay open, and the task goes to the person as after any failed verification (`REVIEW`). A passing answer is read as a [round reading](second-reader.md#reading-only-the-rounds-change): the round's change against the second reader's findings it was sent to answer. A round that sent only the deep reader's findings is read in full, and so is every round with `round_reading: false`. The deep reader reads the whole change again.

What became of each sent finding is decided by data, not by the agent's word alone:

| Outcome | When |
| --- | --- |
| `refused` | The agent refused it by its number, or refused the test of a proven one. |
| `fixed` | A proven finding: its test passed when it [ran again](#a-proven-finding-in-the-round) on the answer's head; the test is the reader's, or the one the agent named. Any other finding: the reader's reading of that head no longer raises it, and the test the agent named in `Fixed finding` is a file of that head that the round added or changed. |
| `fixed_no_test` | Shown as **fixed (no test)**. The reader's reading of the answer's head no longer raises it, but the agent named no test, or the one it named was not added or changed by the round, or is not in the head. The reason says which. Nothing but the reader's word says it is fixed. |
| `open` | The reader still raises it, the proven test still fails, a finding recorded as fixed whose proven test [fails again on a later head](#a-fixed-finding-whose-test-fails-again), the reader failed, or the answer failed verification or left the branch at the task's base commit. A finding that counts but was not sent because the loop stopped is `open` too, with the reason. An open finding is never taken down to a note by a later reading that raises it without its proof; only a round that sends it again or answers it moves it on. A refused finding stays refused. |
| `note` | It did not count: no failing case and no proof, or a note at `level: concerns`, proven or not. |

The loop ends when:

- no finding counts (`no_findings`), or a reader failed and left nothing to send (`reader_failed`);
- `max_rounds` rounds have run (`max_rounds`, default 2);
- the task's budget is reached (`budget`, `budget_usd`, default 3 USD): a cap on what the task's readings and the write runs of its rounds cost before the pull request opens. A round's runs are every write run from the round's sending up to the run that answered it, including runs that failed, were cut off by the rate limit or asked a question; while a round is open, every run since it was sent. A round does not start when what was spent plus its expected cost would cross the budget: the expected cost is the mean of the task's earlier rounds (each its runs and the readings of the head it delivered), or `round_cost_usd` (default 1 USD) before its first. Within a round, once the budget is spent, the answer gets no deep reading, and a reader's report that does not parse is not read once more: the timeline says `the task's review budget (review.budget_usd) is spent`, no finding is sent, and the reading counts as failed (a missing deep reading of the head holds the merge). The budget is checked before a round starts, before the deep reading and before each second try, never during a run or a reading, so a round can end above it by at most its run (beyond its expected cost), the second reader's first try on the answer, and one more reading try that started while the budget was not yet spent: the deep reading's first try (with its proof runs), or a second try of a reading. Where no round can start (`budget_usd: 0`, or below `round_cost_usd` on a task without a round), nothing is capped within one: the first readings are made as without the loop;
- a round changed nothing: the agent's answer left the branch where it was, or at the task's base commit (`no_change`);
- a round's answer failed verification (`verification_failed`).

The last two end the loop for the task: a later run (after a person's message) gets no automatic round, and findings can still be [sent by hand](second-reader.md#send-findings-by-hand). After a failed verification no pull request opens: the task goes to `REVIEW`, as after any failed verification. In every other case, `no_change` included, the pull request opens once the loop stops (unless the branch is at the base commit, where there is nothing to push).

The timeline names each round and what it sent: `second reader: 1 concern ([quality] …) sent to the agent (round 1 of 2)`. When a round is answered, it says what became of the findings: `review round 1 answered at 1a2b3c4: 2 fixed (1 without a test), 1 refused, 0 open`. When the loop stops after a round, or before the first round for any reason other than nothing counting, it says why: `review loop stopped after 1 round: the round limit (review.max_rounds) was reached`. Once a pull request exists, the reader is advisory again. Rounds after that are a person's `/tiller` comments, or findings a person sends.

**What the person gets.** The pull request's description has a section, *Review rounds before this pull request*, when a round ran or a finding counted. It gives the rounds run and their cost (the answering run and the readings of its head), the total for readings and round runs, and why the loop stopped. Then each finding that counted, with its outcome: open and refused first, since they are the person's to decide, then fixed without a test (with why), then fixed (with the round and the test), then the notes that did not start a round. The task page shows the same under **Review rounds**. Rounds, findings and outcomes are stored as data (`work_review_rounds`, `work_review_findings`, `work_review_loops`), so [`tiller analyze`](cli.md#analyze-the-factory) counts them.

The rounds are counted and numbered by their rows in `work_review_rounds`, and each row is tied to its `enqueued` entry on the timeline. That entry, like the one for findings sent by hand, carries what it sent as data (`work_events.cause`), so the factory never reads the entry's text to tell a round: the run that answers it is read as a round, `max_rounds` counts it, and `tiller analyze` names the run's trigger `review_round`.

> [!NOTE]
> A task that was in the middle of its loop when it was upgraded to a factory from before round rows existed had an earlier round with no row (its later round was numbered 2 all the same). On the upgrade to schema version 13, the migration makes the missing rows from those timeline entries: the round read the latest reading's head at the time, and was answered by its first write run (before the next round) that delivered a commit, whose cost includes the runs before it in the round. A round none of whose runs delivered a commit stays sent while it is the task's last round, as a round still open does; once a later round was sent it is `superseded`: never answered, and its runs end where the next round starts, so no run's cost counts in two rounds. The round numbers, the count `max_rounds` caps and the timeline stay as they were. What a person sees change on such a task: the pull request's section and the task page's **Review rounds** list the earlier round too, with its cost, and the loop's spend toward `budget_usd` now includes that round's runs, so the loop may stop at the budget one round sooner. A head the migration cannot find is left empty.

> [!NOTE]
> `fix: auto` sends text an agent wrote back to an agent. The reader is read-only and the fixing agent runs in its sandbox as always; the human still reviews the pull request. Each round costs a reading (only the round's change, for the second reader) and a run. A wrong finding the agent obeys can make the code worse: that is why only findings with a failing case or a proof count, why each fix comes with a test, and why the agent may refuse. Two readers on the same model with the same brief are not two checks: give the deep reader another model where you have one.

To see what the loop would have raised on tasks of the past, before you turn it on, read their recorded readings again with today's settings (`tiller task review --reread`). Compare the findings the readers raise by themselves with those a person sent after a reading, and their cost. Once it runs, `tiller analyze` shows the human messages after the loop stopped per task: the findings a person still adds at the final review. See [Recommended for the review loop](configuration-review.md#factoryreview).

## How a finding is followed across readings

Every finding of a recorded reading has an id on its task, given when the reading is recorded:

- A finding a [round reading](second-reader.md#reading-only-the-rounds-change) carries over from the reading before it, open or resolved, keeps the id it had.
- Any other finding is the finding of an earlier reading of the same task when it has the same reader, file and title (ignoring case and spacing) and its line is the nearest within 10 lines of that finding's line where it was last seen. It takes that finding's id. Each id goes to one finding of a reading at most, and the findings a round reading resolved count as findings of that reading: a new finding the round brings never takes the id of one it resolved, however close its line.
- A finding that matches none gets a new id.

Everything that refers to a finding uses the id, never its place in a report: the proof of a finding and the results of its test on later heads, the findings sent from a reading (by a round or [by hand](second-reader.md#send-findings-by-hand)), and the review loop's record of each finding. A round reading lists its open findings concerns first, and what the round brought after them, so a finding's place there is not its place in the reading before. A proof made at one head therefore stays with its finding in every later reading that has the finding: the task page and `tiller task review --findings` show it under the finding, with the head it was made at (see [Proving a finding with a test](second-reader.md#proving-a-finding-with-a-test)), and where [`prove_after_fix`](#a-proven-finding-in-the-round) carries it past its reading, its test runs again for that finding and holds the merge for it.

The numbers stay where people and agents use them: the numbered list of `tiller task review --findings`, the numbers a person sends (`--send 1,3`), and the numbers in a round's message that the agent answers by. Each is turned into the finding's id when it is used. Nothing here is configurable.

> [!NOTE]
> On the upgrade to schema version 14, the migration gives ids to the findings of every recorded reading, oldest first, by the rule above. A proof, a result of a test on a later head, a list of findings sent, and a row of the review loop that named a finding by its place now name it by the id of the finding at that place. A place that names no finding (a report that cannot be read) gets an id of its own.

## A proven finding in the round

A finding a reader [proved with a test](second-reader.md#proving-a-finding-with-a-test) is no longer only a claim, so the round treats it as one a test can settle. With [`review.prove_after_fix`](configuration-review.md#factoryreview) on (the default, factory only):

1. **The test goes with the finding.** In the agent's message, a proven finding sent by a round or [by hand](second-reader.md#send-findings-by-hand) carries its test: the path, the test's name, how it failed on the branch, and the file as the reader wrote it. The message says that the fix must make this test pass. The agent may adopt the test as the regression test. It may also refuse a test that asserts behaviour the task never asked for, with one line in its summary: `Refuse test <path>: <reason>`.
2. **The test runs again on the fix.** When the run that answers the findings is delivered and its head passes verification, each proven test of the findings sent runs again on that head (with [`prove_every_head`](#a-proven-finding-that-was-not-sent) on, the default, every proven test of an earlier head, sent or not). It runs unchanged, as the reader wrote it, as the reader's tests ran: a fresh export, a fresh container, no network, no credentials, for at most `review.prove_timeout_s`. Each test file runs alone, so that the runner's exit code speaks of that file only. The test **passes** only when the runner exits 0 and its report has the named test as passed. The report is a file that the code under test can write, so a report that says passed while the runner failed counts as no report. The result is stored for the head it ran on, one result per head, and the runner's output is kept with the run (`proof-after-fix.log`). If the agent adopted the test at its own path, byte for byte as the reader wrote it (trailing whitespace aside), it runs there and nothing is added. The file in the export is checked first: it must be a regular file with that content. If the head has another file at that path, for example the test adapted or weakened, the reader's own test runs beside it as `<name>.tiller-proof.test.ts` (or `_tiller_proof_test.go`, `test_<name>_tiller_proof.py`). A test the head has under another name or in another package never stands in for it.
3. **A test that passes closes the finding on that head; one that does not keeps it open there**, whatever the agent's summary says. That includes a test that errors or cannot be run. Two findings whose tests share a file share a run, so a failure of one keeps the other open too. A pass closes the finding on the head it passed on, and on no other. A later round, a human or a push by someone else can bring the failure back. So every proven test of a finding sent to the agent (with `prove_every_head` on, of any proven finding) is run again on every new head the factory delivers that passes verification, including tests that passed before. A head the factory never ran the test on, such as a commit someone else pushed, counts as open. While a proven finding is open at the pull request's head, it holds back the [merge decision](configuration-security.md#merge-decision).
4. **A refusal goes to the human.** The refusal does not close the finding: while its test fails on the head, it holds back the merge decision, and a person decides. In the [review loop](review-loop.md) it is recorded as refused: it is not sent to the agent again. The timeline gets the refusal and the test. Before the pull request opens, its description gets a section, *Proven findings still open*, with each proven finding whose test ran again and is still open, and, where the agent refused the test, the refusal and the test. After it opens, each refusal is a comment on the pull request, signed by the factory like its other comments: one per finding and reason. A later run that repeats a refusal the pull request already has (in a comment, or in the description it opened with) puts it on the timeline again, but posts no second comment. A refusal the pull request never got gets a comment when a later run repeats it: for example one made before the pull request opened, on a finding whose test passed by then, or one whose comment failed. A new reason gets a comment of its own. The description is never rewritten.

The timeline says what each test did:

```text
proven findings checked again on 1a2b3c4: 1 closed, 1 open
- [deep reader] symlinked parent accepted: test `src/guard.proof.test.ts` › `guard > through` passes: closed
- [deep reader] audit line dropped: test `src/audit.proof.test.ts` › `audit > drops` still fails: stays open (AssertionError: …)
```

A finding without a proof (claimed, or in words) goes and is read as before. With `prove_after_fix: false`, a proven finding is sent without its test and nothing runs again, so a proof is not carried past the reading that made it. The merge decision still counts the proven findings of a reading of the pull request's head itself: such a finding holds the merge back at that head, as with `prove_after_fix` on. Only a proof of an earlier head stops counting.

## A fixed finding whose test fails again

A finding the review loop recorded as `fixed` (or `fixed_no_test`) can have a proven test that fails again on a later head: a later round, an update from the base branch or someone else's push brings the bug back. The merge decision counts it as open there (see above). With [`review.reopen_on_failed_rerun`](configuration-review.md#factoryreview) on (the default, factory only), the loop's record follows the test:

- when the finding's proven test runs again on a head and fails there, the finding is set back to `open`, with the reason `its proven test fails again at 1a2b3c4`. The rerun is linked to the finding by its id (see [How a finding is followed across readings](#how-a-finding-is-followed-across-readings)), whichever reading made the proof;
- the timeline says so: `review loop: "expired token accepted" (second reader), fixed in round 1, is open again: its proven test fails again at 1a2b3c4`;
- the task page's **Review rounds**, `tiller analyze`, and the pull request's section *Review rounds before this pull request* (when it has not opened yet) show it open, with that reason;
- once the pull request is open, its description is not rewritten. The factory posts a comment instead, signed like its other comments, that starts with **Finding reopened.**, names the finding (reader, file and title) and gives the reason. There is one comment per finding and head: a test runs once per head, and only a finding recorded as fixed is reopened, so a later head where it still fails posts nothing more.

Only a failing result of the stored test reopens a finding. A re-run that could not be made (the sandbox, the profile or the dependencies failed, the runner gave no report, the test was not run, or it errored outside its call) says nothing of the fix: the finding is not reopened and the pull request gets no comment. It still holds back the merge decision at that head, as any proven test that did not pass there, and the timeline gets one entry for the head: `proofs could not be re-run at 1a2b3c4: 1 proven test gave no result; the findings stay open for the merge decision, and none is reopened in the review loop`, with each test and why. The next head runs the test again.

A reopened finding is open like any other: it counts again for the next round (`counts: evidence`), and only a round that sends it again and is answered moves it on. A refused finding stays refused, and a finding sent and not answered yet is settled by the round that answers it, by the same test. A test that passes again later does not set the record back to fixed by itself. With `reopen_on_failed_rerun: false`, the record keeps saying fixed while the merge decision holds the merge.

The proofs of a finding are joined by its id over every reading of the task, also where the loop decides: a finding a later reading raises again counts as proven when an earlier reading proved it, it goes to the agent with that test, and the round that answers it is settled by that test's rerun.

## A proven finding that was not sent

Once the pull request is open, no finding goes to the agent by itself: only a person sends one. A proven finding that nobody sent still has a test that failed on the branch. With [`review.prove_every_head`](configuration-review.md#factoryreview) on (the default, factory only), it is treated like a sent one from the next head on:

- its test runs again, unchanged, on every new head the factory delivers that passes verification, under the same rules as above: the stored test, a fresh container, a pass only when the runner exits 0 and its report has the named test as passed, in the exact file;
- it is open at each head until its test passes on that very head. A later reading that no longer raises it, or reads `ok`, does not close it. A head the test never ran on (a commit someone else pushed) counts as open;
- while it is open at the pull request's head, it holds back the [merge decision](configuration-security.md#merge-decision).

This holds for both readers and for any weight: a proven note too. For example, the deep reader proves a bug at the first head and the merge is held. A CI fix or a `/tiller` run pushes a second head, and the deep reading of that head misses the bug. The first head's test runs on the second head and still fails, so the finding stays open there and the merge is still held. With `prove_every_head: false`, a proven finding that was not sent belongs to the reading it is of: it is open only at that reading's head.

```yaml
# tiller.yaml
factory:
  review:
    enabled: true
    model: claude-opus-5-5   # optional; default: the task's model
    fix: auto                # off (default): advisory · auto: findings go back to the agent
    level: concerns          # concerns (default) · notes: the notes go back as well
    max_rounds: 2            # default; review rounds before the pull request opens
    counts: evidence         # default: findings with a failing case or a proof (and deep concerns) start a round
    budget_usd: 3            # default; cap on readings and round runs of one task before the PR (tiller.yaml only)
    round_cost_usd: 1        # default; a round's expected cost before the task has one (tiller.yaml only)
    round_reading: true      # default; false: every reading reads the whole change
    classify: scenario       # default: a finding with a failing case is a concern · weight: as before
```

The spend is the operator's. A repository's own `.factory/factory.yaml` may narrow these settings, field by field, but never widen them. It may switch the reader or the loop off, lower `max_rounds`, and add `deep` paths to the operator's (which add a deep reading of each change that touches them, capped by the operator's `enabled`, `deep_prove` and `budget_usd`). It cannot turn the reader or `fix: auto` on, pick a model, or go above the operator's `max_rounds`. The operator sets that per repository in `tiller.yaml` ([Who decides what](configuration-review.md#who-decides-what)). The settings for [proving a finding with a test](configuration-review.md#factoryreview) (`deep_prove`, `prove`, `prove_timeout_s`, `prove_after_fix`, `prove_every_head`, `reopen_on_failed_rerun`), `budget_usd` and `round_cost_usd` are the operator's alone. The file is read from git at the task's base commit, never from the agent's workspace:

```yaml
# .factory/factory.yaml
review: { fix: off }
```

```bash
tiller task review T-1                          # run it on its own; nothing is recorded on the task
tiller task review T-1 --base <sha> --head <sha>
tiller task review T-1 --deep                   # the deep reader on its own
```
