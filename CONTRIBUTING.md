# Contributing

## Setup

You need Node 22.18 or newer and git. There is no build step: Node runs the TypeScript directly.

```sh
npm ci
npm run check   # typecheck, lint and the unit tests
```

Run `npm run check` before you open a pull request. CI runs the same command.

## Evals

`npm run eval` runs the harness's own suite (`evals/markscheme.yml`) with [markscheme](https://github.com/boscofoulsham/markscheme). The first run clones markscheme's `v1` tag into `.tools/markscheme`, because Node will not run TypeScript from `node_modules`. CI runs the same suite on every pull request through the `boscofoulsham/markscheme` action (`.github/workflows/self-eval.yml`). The scenarios use the scripted backend, so no API key is needed.

## Conventions

- No build step. Use erasable TypeScript only: no `enum`, no `namespace`, no constructor parameter properties. Import local files with the `.ts` extension and use `import type` for types.
- Two runtime dependencies, `yaml` and `zod`, plus Node built-ins. Please do not add a third without discussing it first.
- Tests use vitest. Anything that needs git creates a throwaway repo under the system temp directory and removes it afterwards.
- Never build a shell command from untrusted text. Use `execFile` with an argument array. Acceptance check commands are the one exception, by design.
- British English in comments, docs and messages. No em dashes. Comments say why, briefly.
- Commit messages are conventional (`feat(core): ...`, `fix(report): ...`).

Security issues go through a private advisory, not a public issue: see [SECURITY.md](SECURITY.md).
