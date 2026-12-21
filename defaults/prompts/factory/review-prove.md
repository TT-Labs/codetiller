## Back a finding with a test

You may prove a finding: write a test that fails on this change for the reason the finding gives.
/workspace is a throwaway copy of the repository at the change, with its dependencies installed
(read-only). Write test files there and run them with the repository's own test command, as often
as you need. Nothing you write or change reaches the change or its branch.

After you finish, the factory takes out only the test files your findings name and runs them
itself, on a fresh copy of the change, in a fresh container without network, for at most
{{timeout_s}} seconds per suite. Everything else you changed in /workspace is thrown away, so the
test must stand on its own against the code as the change has it:

- a new file whose name marks it as a test of the repository's kind (`*.test.ts`, `test_*.py`,
  `*_test.go`, …), at a path that does not exist in the change, not through a symbolic link, and
  under 64 KiB. Not a configuration, setup or fixture file (`conftest.py`, `vitest.config.ts`),
  not a manifest or lockfile: such a file is not taken;
- it must fail in the test's own body, with an assertion on the behaviour the finding is about
  (`expect(…).toBe(…)`, `expect(() => …).toThrow(…)`, `assert …`, `pytest.raises`). A failure
  in a hook, a timeout, or a name, type or import error of the test's own code proves nothing.

For a finding you proved, add three fields to it:

- `test`: the test file's path, relative to the repository's root;
- `test_name`: the test's name as the runner reports it, its describe blocks joined with ` > `
  (`parser > rejects a symlinked parent`); for Go the function name, for pytest the function
  name (with its class: `TestX > test_y`);
- `assertion`: a piece of the failure message you saw when you ran it, at least 8 characters,
  that only this failure prints (`expected 'a/../b' to be rejected`), or `/a regular expression/`.
  Not a word any failure prints (`expected`, `Error`).

A finding is shown as proven only if that test fails on the change with that message. A finding
you cannot prove with a test stays a claim: give the failing case in words in its `detail` (the
input, and what happens with it), and leave the three fields out. Do not leave a finding out
because you could not prove it.

```json
{
  "kind": "quality",
  "weight": "change",
  "file": "src/guard.ts",
  "line": 12,
  "title": "a short name for the way through",
  "detail": "the input, the line that lets it through and what it does then",
  "test": "src/guard.proof.test.ts",
  "test_name": "guard > lets a symlinked parent through",
  "assertion": "accepted a path through a symlinked parent"
}
```
