# Architecture diagrams

The pictures of codetiller in the README and on https://codetiller.ai/architecture. Each diagram is
a `candidate.json` written for [Archify](https://github.com/tt-a1i/archify) (Apache-2.0): its parts,
what connects them, and the source files each part comes from. Archify checks those references
against the repository and lays the diagram out; the site draws it from there, in its own style.

| Folder | Diagram | Used in |
| --- | --- | --- |
| `architecture/` | What runs where, and what each container can reach | README, site |
| `pipeline/` | The life of one task, with the human gates | site |
| `states/` | Task states and their transitions | site |

Each folder holds:

- `candidate.json`: the diagram, edited by hand or with the Archify skill.
- `layout.json`: where each part and line sits, written by Archify. The site reads it with `candidate.json`.
- `<name>-light.svg`, `<name>-dark.svg`: Archify's own rendering, for the README.

## Change a diagram

Edit its `candidate.json` (the Archify skill in `.claude/skills/archify` explains the format and
can do it with you), then rebuild:

```sh
sh scripts/architecture.sh
```

It needs Node and Chrome. The Archify version is the one in `.claude/skills/archify`, pinned by
`skills-lock.json`; update checks are off. A change to the code that moves what a diagram cites (a
renamed file, shifted lines) shows up as a failed reference: update the `candidate.json` in the same
pull request.
