# Architecture diagrams

The pictures of codetiller in the README and on https://codetiller.ai/architecture, made with
[Archify](https://github.com/tt-a1i/archify) (Apache-2.0). Each diagram is a `candidate.json` that
names the source files every part comes from; Archify checks those references against the
repository when it renders.

| Folder | Diagram | Used in |
| --- | --- | --- |
| `architecture/` | What runs where, and what each container can reach | README, site |
| `pipeline/` | The life of one task, with the human gates | site |
| `states/` | Task states and their transitions | site |
| `atlas.html` | Code analysis of `packages/`, with Atlas 3D | site |

`code-analysis.json` configures the analysis: the shared helpers of the CLI, the server and the web
UI (`env.ts`, `context.ts`, `api.ts`, …) form their own `lib` module, so an entry point, its
commands or routes and their helpers depend on each other in one direction.

## Change a diagram

Edit its `candidate.json` (the Archify skill in `.claude/skills/archify` explains the format and
can do it with you), then rebuild everything:

```sh
sh scripts/architecture.sh
```

It needs Node and Chrome. It renders each diagram to HTML and light and dark SVG, and runs the code
analysis on a clean checkout of `HEAD`. The Archify version is the one in `.claude/skills/archify`,
pinned by `skills-lock.json`; update checks are off. A change to the code that moves what a diagram
cites (a renamed file, shifted lines) shows up as a failed reference: update the `candidate.json`
in the same pull request.
