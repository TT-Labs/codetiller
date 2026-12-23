-- Benchmark tables first, factory tables (work_*) at the end.
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  dataset TEXT NOT NULL,
  repo TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  split TEXT NOT NULL DEFAULT 'train',
  tags TEXT,
  difficulty TEXT,
  spec_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS configs (
  id TEXT PRIMARY KEY,
  name TEXT,
  harness TEXT NOT NULL,
  harness_version TEXT,
  model TEXT NOT NULL,
  skills TEXT NOT NULL,
  prompt_template_hash TEXT NOT NULL,
  limits TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS benchmarks (
  id TEXT PRIMARY KEY,
  name TEXT,
  dataset TEXT NOT NULL,
  config_id TEXT NOT NULL REFERENCES configs(id),
  split TEXT,
  repeats INTEGER NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  config_id TEXT NOT NULL REFERENCES configs(id),
  benchmark_id TEXT REFERENCES benchmarks(id),
  repeat INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  duration_s REAL,
  cost_usd REAL,
  cost_source TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  turns INTEGER,
  agent_exit TEXT,
  diff_files INTEGER,
  diff_lines INTEGER,
  outcome TEXT,
  score REAL
);
CREATE INDEX IF NOT EXISTS runs_benchmark ON runs (benchmark_id);

CREATE TABLE IF NOT EXISTS checks (
  run_id TEXT NOT NULL REFERENCES runs(id),
  name TEXT NOT NULL,
  passed INTEGER NOT NULL,
  total INTEGER,
  failed INTEGER,
  duration_s REAL,
  PRIMARY KEY (run_id, name)
);

CREATE TABLE IF NOT EXISTS reviews (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  verdict TEXT NOT NULL,
  reason TEXT,
  reviewed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS failure_labels (
  run_id TEXT NOT NULL REFERENCES runs(id),
  cluster TEXT NOT NULL,
  summary TEXT,
  analysis_id TEXT NOT NULL
);

-- A work item outlives its runs (task != run); its workspace + agent session persist.
CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  repo TEXT NOT NULL,
  dataset TEXT NOT NULL,
  config TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  branch TEXT NOT NULL,
  state TEXT NOT NULL,
  session_id TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  external_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS work_items_external_url ON work_items (external_url);

CREATE TABLE IF NOT EXISTS work_runs (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  seq INTEGER NOT NULL,
  config_id TEXT NOT NULL REFERENCES configs(id),
  session_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_s REAL,
  cost_usd REAL,
  turns INTEGER,
  agent_exit TEXT,
  signal TEXT,
  commit_sha TEXT,
  diff_files INTEGER,
  diff_lines INTEGER
);
CREATE INDEX IF NOT EXISTS work_runs_item ON work_runs (item_id);

CREATE TABLE IF NOT EXISTS work_events (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  run_id TEXT,
  -- `verification` entries of the factory: what it concluded, as JSON (status and the named
  -- tests and files); NULL = no verdict (skipped, or a human's acceptance)
  verdict TEXT,
  -- who of the humans: the identity the authenticating proxy passed (`server.auth.proxy`);
  -- NULL = not known (the API token, the CLI, a PR comment, an entry from before)
  person TEXT,
  -- what the entry says, as data rather than its text (`EVENT_CAUSES` of factory/model.ts): what an
  -- `enqueued` entry sent the agent, such as `review_round` (the factory's review round, see
  -- work_review_rounds.event_id), `findings_by_hand`, `ci_failed` or `base_update`; on a `review`
  -- entry, `reading_skipped`: a setting left a head unread (see work_reading_skips.event_id); on
  -- the factory's own entries what its later decisions read, such as `rate_limited`, `auto_queued`,
  -- `held` or `auto_merge_enabled`; NULL = none of these, or an entry from before its cause was
  -- kept (read from its text, factory/event-cause.ts)
  cause TEXT,
  -- how a human's entry came: `mcp` = through an MCP client (an API call marked `x-tiller-via:
  -- mcp`, tiller.yaml `server.mcp`); NULL = otherwise (the dashboard, the CLI, an entry from before)
  via TEXT,
  -- the values the entry's text names, as JSON whose shape goes with its cause (`EVENT_DETAILS` of
  -- factory/model.ts): the model and time of a `rate_limited` one, the pull request and head of an
  -- `auto_merge_*` one; a reader's `review` entry says whose it is. It may hold text from GitHub.
  -- NULL = none, or an entry from before
  detail TEXT
);
-- A task's timeline is read on every poll and sync. An index names only columns its table has
-- had from its first shape: this file runs on an older database before its migrations do.
CREATE INDEX IF NOT EXISTS work_events_item ON work_events (item_id);

-- One draft PR per work item; later runs push to the same branch.
-- `target` = the branch the PR was opened against (tiller.yaml `factory.repos.<repo>.base`);
-- NULL = the repository's default branch (origin/HEAD).
CREATE TABLE IF NOT EXISTS work_prs (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  number INTEGER NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  target TEXT
);

-- Every head the factory pushed to a task's branch (one row per commit): what tells a head on the
-- pull request the factory pushed from one someone else did; the task's repository may be made
-- again from a new base and no longer hold it.
CREATE TABLE IF NOT EXISTS work_pushes (
  item_id TEXT NOT NULL REFERENCES work_items(id),
  head TEXT NOT NULL,
  pushed_at TEXT NOT NULL,
  PRIMARY KEY (item_id, head)
);

-- PR comments already handed to the agent as a message (each one exactly once).
CREATE TABLE IF NOT EXISTS work_feedback (
  item_id TEXT NOT NULL REFERENCES work_items(id),
  source TEXT NOT NULL,
  external_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (item_id, source, external_id)
);

-- Read-only preflight of a work item before its first write run (one per item).
-- `report` = the agent's estimates as JSON; `verdict` = the factory's gate over them.
CREATE TABLE IF NOT EXISTS work_preflights (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  run_id TEXT,
  verdict TEXT NOT NULL,
  report TEXT,
  cost_usd REAL,
  turns INTEGER,
  duration_s REAL,
  created_at TEXT NOT NULL
);

-- The approach of a task before its first write run (`factory/approach.ts`): how it will be done,
-- written by a read-only agent, and the text a person approved. `requested` = 1: queued asking
-- for one (`tiller task enqueue --approach`). `agent_text`: what the agent wrote (NULL = not yet,
-- or its run failed). `approved_text`: what a person approved, the agent's or their own
-- (`corrected` = 1); NULL = not approved, and the first write run does not start. `approved_by`:
-- who, as the authenticating proxy named them; NULL = not known (CLI, token). `run_id`, cost,
-- turns and duration: the agent's run (of all its attempts); `written_at`: when it ended.
CREATE TABLE IF NOT EXISTS work_approaches (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  requested INTEGER NOT NULL DEFAULT 0,
  agent_text TEXT,
  approved_text TEXT,
  approved_by TEXT,
  approved_at TEXT,
  corrected INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  cost_usd REAL,
  turns INTEGER,
  duration_s REAL,
  written_at TEXT,
  created_at TEXT NOT NULL
);

-- How a task's open PR stands against the branch it targets, as seen at the last sync:
-- `current`, `behind` (that branch moved on) or `conflict` (it no longer merges).
CREATE TABLE IF NOT EXISTS work_pr_state (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  sync TEXT NOT NULL,
  checked_at TEXT NOT NULL
);

-- When a person last wrote on a task's open PR, as the sync read it: `at` = the time of the latest
-- comment or review by an account that is neither a bot nor the factory's own; NULL = none so far.
-- It counts as activity of a PR_OPEN task (`factory.queue.overlap_stale_days`). No row = no sync has
-- read the PR's comments and reviews yet: until one has, the task does not go stale in PR_OPEN.
CREATE TABLE IF NOT EXISTS work_pr_activity (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  at TEXT
);

-- Factory settings a human changes from the UI (key → value), e.g. `default_model`.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Every change of a setting: `value` NULL = cleared; `person` as in work_events.
CREATE TABLE IF NOT EXISTS setting_changes (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL,
  value TEXT,
  at TEXT NOT NULL,
  person TEXT
);

-- The model a human chose for a task in place of the default; applies from its next run.
CREATE TABLE IF NOT EXISTS work_models (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  model TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- A task that waits for another: a part of a split starts only when the part before it is
-- merged. A cancelled one holds it until a person sends it out of order or that part is replaced:
-- split again (`after_id` moves to its last part) or another attempt of it picked (to that one).
-- The first part of a split waits for what the task that was split waited for. `parent_id` = the
-- task that was split; `position` of `total` parts.
CREATE TABLE IF NOT EXISTS work_order (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  after_id TEXT REFERENCES work_items(id),
  parent_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  total INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS work_order_after ON work_order (after_id);

-- A task a human sent out of order: its first run does not wait for the work in flight its
-- preflight estimate overlaps with (a running task, an open pull request of the factory).
CREATE TABLE IF NOT EXISTS work_out_of_order (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  at TEXT NOT NULL
);

-- A task a person parked (`factory/parking.ts`): it holds no overlapping task back, and the factory
-- keeps its own auto-merge off. No row = not parked. `at` = since when; `how` = where it was asked
-- for: `dashboard`, `cli` or `pr` (`/tiller park` on the pull request); `person` = who: the identity
-- the authenticating proxy passed, or the GitHub account of the comment; NULL = not known.
CREATE TABLE IF NOT EXISTS work_parked (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  at TEXT NOT NULL,
  person TEXT,
  how TEXT NOT NULL
);

-- Attempts: tasks that try the same work side by side, a human picks one. `group_id` = the task
-- they were made from (itself position 1); `position` in the group.
CREATE TABLE IF NOT EXISTS work_attempts (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  group_id TEXT NOT NULL REFERENCES work_items(id),
  position INTEGER NOT NULL
);

-- Tasks run to try the factory itself, not to deliver work: left out of the metrics.
CREATE TABLE IF NOT EXISTS work_experiments (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  at TEXT NOT NULL
);

-- Second reader: a read-only agent reads a change that passed verification, before it is pushed.
-- One row per reading; `head` = the commit read. Advisory: `verdict` is ok, notes, concerns or
-- error. `reader` = `second`, or `deep`: the reading with an adversarial brief of a change that
-- touches a path of `review.deep`. `scope`: `full` = the whole change against the task's base
-- commit; `round` = only the change of a round that answered findings sent from the reading
-- before it (its `report` then holds what stays open). Each finding of `report` carries its id
-- (`id`, work_findings.id). `sent` = JSON list of the ids of this reading's findings sent to the
-- agent; NULL = none were. `base` = the commit the reading diffed against (`base..head`): for a
-- full reading where `head` left the task's base branch (the merge-base of the task's base commit
-- and `head`), for a round the head the reading before it read; `tiller task review --reread`
-- reads against it again. NULL = a reading from before it was kept.
CREATE TABLE IF NOT EXISTS work_reviews (
  run_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  head TEXT NOT NULL,
  verdict TEXT NOT NULL,
  report TEXT,
  cost_usd REAL,
  turns INTEGER,
  duration_s REAL,
  created_at TEXT NOT NULL,
  reader TEXT NOT NULL DEFAULT 'second',
  scope TEXT NOT NULL DEFAULT 'full',
  sent TEXT,
  base TEXT
);
-- with the cost: the task list sums it per task without reading the reports
CREATE INDEX IF NOT EXISTS work_reviews_item ON work_reviews (item_id, cost_usd);

-- Every finding a reader raised on a task, one id for as long as it is followed
-- (`factory/finding-ids.ts`): proofs (work_proofs, work_proof_checks), the findings sent from a
-- reading (work_reviews.sent) and the review loop (work_review_findings) name a finding by this
-- id, never by its place in a report. Given when a reading is recorded: a finding a round reading
-- carries over keeps its id; any other is the finding of an earlier reading of the same `reader`,
-- file and title (`key`, lower-cased, whitespace folded) whose `line` is nearest, within 10 lines,
-- or a new one; each id once per reading. `line` and `reading` (work_reviews.run_id) = where it
-- was last seen.
CREATE TABLE IF NOT EXISTS work_findings (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  reader TEXT NOT NULL,
  key TEXT NOT NULL,
  line INTEGER,
  reading TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS work_findings_item ON work_findings (item_id);

-- A reader's test for one of its findings (`factory/proof.ts`): run on a fresh export of the head
-- it read, in a fresh container, never in the task's workspace. One row per finding that names a
-- test. `run_id` = the reading (work_reviews.run_id); `finding_id` = the finding (work_findings.id).
-- `state`: `proven` (the test failed on the
-- branch with the failure the reader named) or `claimed`; `reason` = why not (passed,
-- did_not_compile, no_report, other_failure, bad_assertion, not_run). The test as the reader
-- wrote it is `test_content`, or a file at `artifact`. `result_on_branch` and `result_after_fix`
-- = what the test did (passed, failed, errored, no_report, not_run); NULL after the fix = not run
-- there yet. `after_fix_head` = the commit `result_after_fix` is of: the latest head it ran on
-- after a fix (every head's result: work_proof_checks).
-- `refusal` = the agent's reason for refusing the test (`Refuse test <path>: …` in its summary);
-- NULL = not refused. `refusal_said` = the refusal the pull request was given (in the body it
-- opened with, or in a comment that was posted); NULL = none: a refusal is said there once per
-- finding and reason.
CREATE TABLE IF NOT EXISTS work_proofs (
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  finding_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  test_path TEXT NOT NULL,
  test_name TEXT,
  assertion TEXT,
  test_content TEXT,
  artifact TEXT,
  result_on_branch TEXT NOT NULL,
  result_after_fix TEXT,
  reason TEXT,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  after_fix_head TEXT,
  refusal TEXT,
  refusal_said TEXT,
  PRIMARY KEY (run_id, finding_id)
);
CREATE INDEX IF NOT EXISTS work_proofs_item ON work_proofs (item_id);

-- What a proven test (work_proofs, `state` proven) did when it ran again after a fix, one row per
-- head it ran on (the latest run on that head): `run_id` and `finding_id` as in work_proofs,
-- `outcome` as there. A proven finding sent to the agent is closed at a head only by a row of
-- that head with `outcome` passed.
CREATE TABLE IF NOT EXISTS work_proof_checks (
  run_id TEXT NOT NULL,
  finding_id INTEGER NOT NULL,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  head TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (run_id, finding_id, head)
);
CREATE INDEX IF NOT EXISTS work_proof_checks_item ON work_proof_checks (item_id);

-- The review loop (`factory/review-loop.ts`, `review.fix: auto`): the rounds in which the readers'
-- findings went back to the agent before the pull request opened, one row per round. `n` = 1, 2,
-- …; `head` = the commit read whose findings were sent; `run_id` = the agent run that answered
-- (NULL = none yet) and `answer_head` = the head it delivered. `state`: `sent`, `answered`,
-- `no_change` (the answer changed nothing: the loop ends) or `verification_failed` (the answer
-- failed verification: the loop ends, a human takes over) or `superseded` (no run answered it
-- before the next round was sent: only a round the upgrade to schema 13 made from the timeline).
-- A round's runs end where the next round starts. `event_id` = the round's `enqueued`
-- entry (work_events.id, `cause` review_round); NULL = none recorded. These rows are what counts
-- and numbers the rounds.
CREATE TABLE IF NOT EXISTS work_review_rounds (
  item_id TEXT NOT NULL REFERENCES work_items(id),
  n INTEGER NOT NULL,
  head TEXT NOT NULL,
  state TEXT NOT NULL,
  run_id TEXT,
  answer_head TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  event_id INTEGER,
  PRIMARY KEY (item_id, n)
);

-- The findings the review loop weighed, one row per finding (`finding_id`, work_findings.id),
-- followed across readings by that id: a finding of a later reading is the row of its id. `key`
-- = reader, file and title (lower-cased, whitespace folded), as in work_findings. `tag` = `verification`
-- or `quality` (a concern) or `note`. `counts` = 1 when it started a round: a failing case, a
-- proof, a concern of the deep reader or under `review.classify: weight` (with `review.counts:
-- all`, every finding the level sends). `outcome`: `sent` (in round `round`, not answered yet),
-- `fixed` (with the test the round added or changed), `fixed_no_test` (the reader no longer
-- raises it, but the agent named no test the round added or changed; `reason` says which),
-- `refused` (the agent's `reason`; never sent again), `open` (it counts and is not fixed: still
-- raised, its test still fails, not answered, or the loop ended first; `reason` says which; never
-- taken down to a note) or `note` (it did not count: never started a round). `number` = its
-- number in the message of round `round`: the agent answers by it, and the number leads to this
-- row and its `finding_id`; `test` = the test of the fix (the agent's `Fixed finding` line, or the
-- reader's proven test); `reading` = the reading it was last seen in.
CREATE TABLE IF NOT EXISTS work_review_findings (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  key TEXT NOT NULL,
  reader TEXT NOT NULL,
  tag TEXT NOT NULL,
  title TEXT NOT NULL,
  file TEXT NOT NULL,
  line INTEGER,
  detail TEXT NOT NULL,
  scenario TEXT,
  counts INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  round INTEGER,
  number INTEGER,
  reading TEXT NOT NULL,
  finding_id INTEGER NOT NULL,
  test TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS work_review_findings_item ON work_review_findings (item_id);

-- A head a setting left unread once the task's pull request was open, one row per skip:
-- `review.after_pr_budget_usd` (the task's readings since the pull request opened reached it) or
-- `review.skip_base_update_readings` (a clean update from the base branch). `readers` = `both`
-- (neither reader read it) or `deep` (the second reader had read it, the deep reading was
-- skipped); `reason` = why, naming the setting, as the merge decision says it; `event_id` = its
-- `review` entry (work_events.id, `cause` reading_skipped).
CREATE TABLE IF NOT EXISTS work_reading_skips (
  event_id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  head TEXT NOT NULL,
  readers TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
);

-- Why the review loop last stopped for a task (one row per task, the latest stop): `stop` =
-- no_findings, max_rounds, budget, no_change, verification_failed or reader_failed; `head` = the
-- commit it stopped at; `rounds` and `cost_usd` (its readings and round runs) as they were then.
CREATE TABLE IF NOT EXISTS work_review_loops (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  head TEXT NOT NULL,
  stop TEXT NOT NULL,
  rounds INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  at TEXT NOT NULL
);

-- Repositories the factory works on, added by onboarding (`tiller repo add`). `profile` = the
-- sandbox profile proposed then, used until the repository carries its own
-- (.factory/factory.yaml → sandbox); `config` = agent config of its tasks; `label` = issues with
-- it are imported; `checked` = result of the last baseline check.
CREATE TABLE IF NOT EXISTS repos (
  repo TEXT PRIMARY KEY,
  profile TEXT,
  config TEXT NOT NULL,
  label TEXT,
  checked TEXT,
  added_at TEXT NOT NULL
);

-- Tests of an onboarded repository whose outcome differs between two runs at the same commit
-- (`tiller repo add` runs every suite twice). `suite` = the suite's name (`main` = the
-- toolchain's own test command); `outcomes` = JSON list of what the runs saw, in order (`pass` or
-- `fail`); `seen_at` = when it was last seen differ; `clean_runs` = tasks (each at a base commit)
-- since then whose verification saw it pass at base and head: the rows of `repo_unstable_clean`.
-- A row is deleted when its test neither run of a later onboarding reported, or at
-- `verify.unstable_clear_after` clean runs.
CREATE TABLE IF NOT EXISTS repo_unstable_tests (
  repo TEXT NOT NULL,
  suite TEXT NOT NULL,
  test_id TEXT NOT NULL,
  outcomes TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  clean_runs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo, suite, test_id)
);

-- The clean runs a known-unstable test counted: one per task and base commit, so verifying the
-- same task again counts no second time. Deleted with the test's row and when its count starts
-- over (seen differ again).
CREATE TABLE IF NOT EXISTS repo_unstable_clean (
  repo TEXT NOT NULL,
  suite TEXT NOT NULL,
  test_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (repo, suite, test_id, item_id, base_commit)
);

-- The repository's own CI on a task's pull request, as seen at the last sync. `head` = the
-- commit it speaks about; `failing` = JSON list of failed checks; `sent_head` = the commit whose
-- failure was last handed to the agent (never twice for the same commit); `attempts` = how often.
CREATE TABLE IF NOT EXISTS work_ci (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  head TEXT NOT NULL,
  state TEXT NOT NULL,
  failing TEXT NOT NULL,
  total INTEGER NOT NULL,
  sent_head TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT NOT NULL
);

-- Where a task from a structured source came from, so it is told apart from an issue: the
-- Dependabot alerts (`source` = dependabot) or the code scanning alert (`source` = code-scanning)
-- it was made of. An alert is in one open task at most; a later task may take it again once the
-- earlier one was cancelled or failed.
-- Dependabot: `ecosystem` and `package` are what alerts are grouped into one task by (per
-- repository); `manifest` = the file the alert was raised for, one of the paths the task names.
-- Code scanning (one alert per task): `ecosystem` = the tool, `package` = the rule id,
-- `manifest` = the file's path; no range.
-- `vulnerable_range` (GitHub's form, `>= 4.0.0, < 4.17.21`) and `first_patched` (NULL = none yet)
-- are what the target version is chosen against; NULL range = a row from before they were kept.
CREATE TABLE IF NOT EXISTS work_alerts (
  repo TEXT NOT NULL,
  source TEXT NOT NULL,
  number INTEGER NOT NULL,
  item_id TEXT NOT NULL REFERENCES work_items(id),
  ecosystem TEXT NOT NULL,
  package TEXT NOT NULL,
  manifest TEXT NOT NULL,
  at TEXT NOT NULL,
  vulnerable_range TEXT,
  first_patched TEXT,
  PRIMARY KEY (repo, source, number, item_id)
);
CREATE INDEX IF NOT EXISTS work_alerts_item ON work_alerts (item_id);

-- Registry facts of a dependency task (#138), read before its first run. `base` = the commit
-- they were read at: when the run starts from another one they are read again. `status`:
-- `facts` (in the task's text; `facts` holds them as JSON), `waiting` (no version allowed, a human
-- was asked), `retry` (a failure that may pass: read again before the next run) or `none` (a
-- reason that stays: another ecosystem, no registry proxy). `reason` = why there are none.
CREATE TABLE IF NOT EXISTS work_registry_facts (
  item_id TEXT PRIMARY KEY REFERENCES work_items(id),
  base TEXT NOT NULL,
  status TEXT NOT NULL,
  facts TEXT,
  reason TEXT,
  at TEXT NOT NULL
);

-- Model spend of the factory that belongs to no task, one row per batch (`factory/factory-costs.ts`).
-- `kind` = `reread` (`tiller task review --reread`: recorded readings read again) or `followups`
-- (`tiller task followups --replay`: recorded follow-up rounds replayed in pairs); neither records
-- anything on the tasks. `cost_usd` and `readings` (the readings done; of `followups`, the rounds)
-- grow after each one, so a batch that is interrupted keeps what it spent; `finished_at` NULL = it
-- never finished. `artifact` = the batch's file (`<artifacts>/reread-<time>/reread.json`,
-- `<artifacts>/followups-<time>/followups.json`, written when it finishes). Shown by `tiller
-- analyze` apart from the tasks' spend; no budget reads this table.
CREATE TABLE IF NOT EXISTS factory_costs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  readings INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  artifact TEXT
);

-- When a behaviour took effect on this database, written by the migration that brought it to a
-- database made before it (`key` → `at`, a timestamp like every `created_at`). A database made
-- with the behaviour has no row. `after_pr_budget_usd`: the upgrade from which
-- `review.after_pr_budget_usd` counts a task's readings; readings recorded before it do not count
-- toward the cap (`factory/pulls.ts`, `readingCostSincePr`).
CREATE TABLE IF NOT EXISTS factory_marks (
  key TEXT PRIMARY KEY,
  at TEXT NOT NULL
);

-- Writes of MCP clients (API calls marked `x-tiller-via: mcp`) per API token and UTC day, for
-- tiller.yaml `server.mcp.write_calls_per_day`. `token` = the SHA-256 of the token in hex, never
-- the token; `day` = `YYYY-MM-DD` in UTC. A write over the limit is refused and not counted.
CREATE TABLE IF NOT EXISTS mcp_writes (
  token TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (token, day)
);
