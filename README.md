# pi-apply-patch

A [Pi](https://pi.dev/) extension for the OpenAI Codex `apply_patch` tool,
forked from [code-yeongyu/pi-apply-patch](https://github.com/code-yeongyu/pi-apply-patch)
v0.1.4.

The tool edits files through patch instructions in the Codex patch language —
`*** Begin Patch` blocks with `*** Add File`, `*** Update File`,
`*** Delete File`, and `*** Move to` headers — instead of whole-file rewrites.

On OpenAI-family models the tool is registered as a grammar-constrained custom
tool: Pi's grammar hook receives `constrainedSampling` with the Codex Lark
grammar, so the model samples valid patch syntax directly.

## Activation

On `gpt-*` models, `apply_patch` replaces active `write` and `edit` tools if
the provider is `openai`, `openai-codex`, `azure-openai-responses`, or
`github-copilot`, **or** if the API is `openai-responses` or
`openai-codex-responses`. This also supports custom Responses providers.
Switching to another model deactivates `apply_patch` and restores the edit tools.

## Installation

Use Pi 1.12.0 or later and Node.js 22.19.0 or later. This fork is distributed
through GitHub, not npm:

```sh
pi install git:github.com/Good1Cheese/pi-apply-patch
```

Alternatively, link an existing checkout into your Pi extensions directory:

```sh
mkdir -p ~/.pi/agent/extensions
ln -s /path/to/pi-apply-patch ~/.pi/agent/extensions/pi-apply-patch
```

If you already use the upstream extension, remove it first:

```sh
pi remove git:github.com/code-yeongyu/pi-apply-patch
```

Enable only one extension that registers `apply_patch`. Reload Pi with
`/reload` or restart it after installation.

## Changes vs upstream

This fork keeps the upstream patch language and matching behavior. Its main
changes are:

| # | Change | Why / upstream reference | Files | Tests |
|---|--------|--------------------------|-------|-------|
| 1 | Failed or partially applied patches return `isError: true` | Upstream #63: failures were reported as a successful tool result | `src/index.ts` | `test/index.test.ts` (error path keeps details; success path stays `isError`-free) |
| 2 | `jsdiff` replaced by a vendored `src/diff.ts` (`diffLines` / `diffWords`), byte-identical output for the default options | Zero runtime dependencies; `diff` stays a devDependency only for cross-check tests | `src/diff.ts`, `src/index.ts` | `test/diff.test.ts` (equality with jsdiff, seeded random cases, perf) |
| 3 | `writeFileAtomic` writes through symlinks (including dangling chains, 32-hop limit), preserves the file mode, and removes the temp file when the write fails | Dotfiles / stow layouts keep their symlinks intact; no lost permissions; no temp-file litter | `src/write-file-atomic.ts` | `test/write-file-atomic.test.ts` |
| 4 | `SourceText.replace` uses loops instead of `push(...slice)` | Stack overflow (`RangeError`) on very large files | `src/line-endings.ts` | `test/line-endings.test.ts` (300k lines) |
| 5 | `syncToolset` skips `pi.setActiveTools` when the tool-name set is unchanged | Avoids a system-prompt rebuild on every `session_start`, `model_select`, and `before_agent_start` | `src/index.ts` | `test/index.test.ts` (one call per switch, order preserved) |
| 6 | The render-state memo is cleared on `session_start` and `agent_end` | Unbounded growth in long sessions | `src/index.ts` | `test/index.test.ts` |
| 7 | Dead `freeform` tool-format code removed | Not read by the Pi SDK (≥ 1.12); grammar-constrained sampling via `constrainedSampling` remains | `src/index.ts` | `test/grammar-tool.test.ts`, `test/index.test.ts` |
| 8 | `hasErrorCode` defined once and exported from `write-file-atomic.ts` | Deduplication | `src/write-file-atomic.ts`, `src/index.ts` | — |
| 9 | Pi packages and `typebox` declared as peer dependencies | Pi provides these at runtime; `diff` is used only in tests | `package.json` | — |
| 10 | Dev tooling updated for Pi 1.12.0, TypeScript 7.1, Vitest 5, and Biome 2.6 | Use committed lockfiles for reproducible npm and Bun checks | `package.json`, `package-lock.json` | — |
| 11 | Regression coverage expanded from 76 to 116 tests | Covers the fork’s tool behavior, rendering, and file handling | `test/` | `npm run check` |

## Development

```sh
npm ci
npm run check  # typecheck, lint, and tests
```

With Bun 1.4.4, use `bun install --frozen-lockfile` and `bun run check` instead.

To try the checkout without installing it, run `pi --no-extensions -e ./src/index.ts`.

## License

The extension is [MIT-licensed](LICENSE). Vendored portions of jsdiff are
BSD-3-Clause; see [NOTICE](NOTICE) for attribution and the license text.
