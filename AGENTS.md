# AGENTS.md — Instructions for AI Agents (Pi-Agent)

## 1. Project goal

Build a **Pi extension** (`allowlist-gate`, package `pi-allowlist-plugin`) that enforces an
**applicative** gate over dispositive tool calls — file modifications and active interactions
with external services (shell commands, MCP calls, …). Unlisted operations ask the user for
approval through a **UI dialog** (`ctx.ui.select`). Enforcement is applicative (the `tool_call`
handler blocks the call), never delegated to the model.

This extension is designed natively for Pi's extension model (see §4 for details).

## 2. Stack and technical constraints

- **Language: TypeScript (strict), no build step.** Pi loads `.ts` extensions directly via `jiti`;
  tests run under plain Node type-stripping (`node --test`). Therefore:
  - Use **erasable syntax only** (no enums, no parameter properties, `import type` for types).
  - Relative imports use **explicit `.ts` extensions** (`./policy.ts`).
  - `tsconfig.json`: `allowImportingTsExtensions: true` + `noEmit: true`.
- **Node `>=22.19`** (`engines`). Type-stripping and `node --test` on `.ts` files rely on it.
- **npm**. Host packages (`@earendil-works/pi-coding-agent`) go in `peerDependencies: "*"`
  (never in `dependencies` — a physical copy would bypass Pi's extension module mapping);
  repeat them in `devDependencies` (pinned) for `tsc` + tests, plus `typescript` itself.
- Tests with Node's native runner on **explicit `.ts` file lists** (`node --test test/….test.ts`,
  the list lives in the `test` script of `package.json` — add new test files there),
  zero external test frameworks. Cover important/critical behavior without over-testing.
- For Pi API doubts, consult the local Pi installation docs (`docs/*.md`, `examples/extensions/`;
  exact machine path is recorded in `MEMORY.md`) and the `docs-mcp-server` MCP tooling. The
  authoritative typings are `dist/core/extensions/types.d.ts` of the `pi-coding-agent` package.

## 3. Project structure

```
extensions/
  allowlist-gate/
    index.ts    → extension entry (default factory): `tool_call` + `session_start` handlers,
                  `/allowlist` command, dialog
    policy.ts   → pure allowlist/denylist matching, `splitCommands()`, `normalizeShellSegment()`
                  (no external dependencies)
    paths.ts    → pure path normalization + inside/outside-project classification
    config.ts   → configuration resolution (JSON files), status report, `saveProjectRules()`,
                  fail-safe loading, `lintRules()` (warnings for rules that can never match)
test/
  policy.test.ts  → pure matching: wildcards, splitCommands (bypass regressions, posix/powershell,
                    comments, `$'…'`, script blocks), shell normalization (harmless redirections,
                    keywords), heredoc, shell/edit/MCP/generic, deny-wins, forceAsk, passthrough
  paths.test.ts   → `~`/`@`/`../`/absolute normalization, inside vs outside the project
  config.test.ts  → file resolution, global+project merge, trust, fail-safe on invalid files,
                    defaults (coverage + safety), seeding never overwrites, status report,
                    saveProjectRules (seeding, inheritance, no overwrite), lintRules
  gate.test.ts    → handler wiring with fake Pi API/UI: allow/ask/deny, session approvals (deny
                    still wins, no queueing), serialized dialogs, outside-project, redirections,
                    heredocs, comments, MCP, trust, disabled gate, /allowlist, "Allow & save rule"
```

`README.md` is the user-facing documentation (install, rules, config, limitations, contributing):
keep it in sync with every behavior change (`pi install <path>` / `pi -e` cover local installs).

## 4. Architecture

Main handler: `pi.on("tool_call", …)`. It derives `(toolName, resources)` from the typed
`ToolCallEvent` (`targetOf()` in `index.ts`), runs `evaluate()`, and maps the decision:

- allowlist match → return `undefined` (passes silently)
- denylist match → `{ block: true, reason }` (no dialog; the model receives the reason)
- anything else gated → `ctx.ui.select("Allow once" | "Allow for session" | "Allow & save rule (project)..." | "Deny")`
  (the save option is offered only when `ctx.isProjectTrusted()`); dismissal counts as deny.
  Without UI (`!ctx.hasUI`: print/JSON mode) gated calls are **blocked fail-safe**.
- safe read-only tools → untouched (`undefined`, no dialog).

A second handler, `session_start`, clears the in-memory session approvals.

The extension also registers a slash command `pi.registerCommand("allowlist", …)` that displays a
live status report: enabled state, project trust status, global and project configuration file paths
(flagging untrusted project files as ignored), effective deny and allow rules, active session approvals,
and any syntax or permission warnings.

Rule syntax is `scope:pattern` with wildcards (`*`, `?`):

- `shell:<pattern>` — covers **both** `bash` and `powershell` (Pi has no single shell action).
  The entry splits `input.command` with `splitCommands(command, shellKind)`: allow requires
  **EVERY** segment to match, deny triggers on **ANY** match. The splitter is a small recursive
  scanner: separators `&&` `||` `;` `|` `&`, newlines and parentheses, plus `{`/`}` in
  PowerShell (script blocks run code, also as delay-bind arguments of an allowlisted cmdlet;
  `${var}` is kept). `$(…)` and (posix only) backticks are scanned recursively, **also inside
  double quotes**, so inner commands become segments of their own while the outer segment keeps
  the raw text; quotes and the dialect's escape char (`\` for posix, backtick for PowerShell) are
  honored. `>&` and posix `&>` stay inside the segment (`afterGt` flag), not split at that `&`.
  Inert text must be consumed whole, because a quote char inside it would otherwise open a phantom
  string swallowing the following commands: comments (`#` only at the **start of a word**, tracked
  by `wordStart`; PowerShell `<# … #>`) are **dropped** from the segments (a comment-only line
  yields no segment), posix `$'…'` (where `\'` is an escaped quote) is kept verbatim.
  **Invariant: the splitter may only err towards splitting more** — an under-split command can
  slip past an allowlist or evade a deny rule. Add a regression test for every bypass found.
  Then `shellResources()` / `normalizeShellSegment()` reduce each segment to the command that
  runs (idempotent; `evaluate()` and `targetOf()` both apply it, so rules, dialogs, session keys
  and proposed rules see the same bare command):
  - **harmless redirections** are stripped (`stripHarmlessRedirections()`): `2>&1`, `>&2`, `>&-`,
    `>/dev/null`, `&>/dev/null`; PowerShell `*>$null`, `2>$null`. Whole words only (lookahead
    `\s|$`), and an fd number only as a word of its own (lookbehind `(?<!\S)`): in
    `rm tmp2>/dev/null` the `2` belongs to the file name — stripping it would let
    `shell:rm -rf tmp` match (regression-tested);
  - **posix reserved words** in front of a command are stripped (`do`, `then`, `else`, `elif`,
    `if`, `while`, `until`, `time`, `!`, `{`), and `done`/`fi`/`esac`/`}`/`for x in …` headers
    yield nothing, so a deny on `rm *` sees `… ; do rm -rf x` and `shell:do *` grants nothing.
  Wrappers (`bash -c`, `sudo`, `env`, `xargs`, `eval`) are deliberately not unwrapped
  (documented limitation).
- `edit:<pattern>` — covers **both** `edit` and `write` (shared scope).
  The resource comes from `classifyPath()`, which mirrors Pi's own path normalization
  (`@` prefix, `~`, `file://`, Git-Bash `/c/…`): project-relative with `/` separators when inside
  the project, absolute with `/` separators when outside.
- `mcp:<server>` and `mcp:<server>:<tool>` — per-server or per-tool on Pi tool names
  `mcp__<server>__<tool>`; server and tool patterns go through `sanitizeMcpName()` like Pi does
  (every char other than letters/digits/`_` → `_`, wildcards kept), so rules can use the tool's
  documented name. Supports whole-server
  rules (`mcp:docs-mcp-server`, `mcp:docs-*`, `mcp:github:*`) and tool-specific rules
  (`mcp:github:search_*`, `mcp:postgres:read_query`, `mcp:*:read_*`). Whole-server allow can be
  refined with tool-specific deny (e.g. deny `mcp:github:delete_*`). Unlisted MCP calls ask.
- any other scope → exact tool name (generic fallback for extension tools): `*`/bare rules
  cover the whole tool, anything unlisted asks. Pattern rules never match (no resources derived).
- A rule without `:` means whole-action (e.g. `bash`).

`lintRules()`/`lintRule()` in `config.ts` warn (never rewrite) about rules that will not do what
they look like: the shell-only trailing ` *` shorthand in an `edit`/`mcp`/generic rule (only the
*trailing* one is special), patterns on generic tools (which derive no resources), and a missing
scope prefix (`git status *` → suggest `shell:git status *`). Warnings reach the user once via
`ctx.ui.notify` and appear in `/allowlist`.

Precedence: **deny wins over allow, allow wins over ask.**

`evaluate()` returns, with `ask`, `uncovered`: the normalized resources that made the call ask
(not allowed, or carrying a redirection/heredoc, or all of them under `forceAsk`). The dialog
(`dialogTitle()` in `index.ts`) is one line, unless only part of a compound command is uncovered:
then it adds `Not covered: …` above `Full command: …` (lines clipped at 200 chars). "Allow & save"
proposes rules only for `uncovered` (already-allowed sub-commands get no new rule). The queue
re-evaluates, so `uncovered` passed to `ask()` is the fresh one.

**Default allowlist** (`DEFAULT_ALLOW`, `config.ts`): only commands that can neither write nor run
another program. Never add `find` (`-exec`, `-delete`), `xargs`, `sudo`, `env`, `sh`/`bash`, `eval`;
`rg --pre` and `git diff --output` are known residual gaps of `rg -n *` / `git diff *`. Pi's own
`find` tool is read-only passthrough, so file discovery needs no shell rule. Defaults only seed the
global file at creation; existing files are never rewritten (tell the user to edit by hand).

Outside-project `edit`/`write` targets always ask, no matter the allowlist — only the denylist can
hard-block them (`evaluate(..., { forceAsk: true })`; deny is checked first). Same for shell
commands still containing a redirection after normalization (`hasRedirection()`): they can write
files, so they always ask (deliberately coarse, quoted `>` included). Same again for **heredocs**
(`<<`) and PowerShell here-strings (`@'`/`@"`), see `hasHeredoc()`: the splitter does not parse
their bodies, so a quote inside one could hide the commands after it — asking is the only safe
answer. `targetOf()` and `evaluate()` must keep the same triggers (the dialog `hint` hides "Allow &
save" because a rule could not help). Known gaps (documented for users): absolute outside paths
*inside* an in-project shell command, and symlinks pointing outside, are not detectable.

Read-only passthrough (`SAFE_PASSTHROUGH`): `read grep find ls question codemode tool_search` plus
the MCP resource tools. `codemode` is safe to skip because its sandbox has no fs/network and every
tool a script calls re-enters `tool_call` (nested calls carry `parentToolCallId`). A deny rule still
beats passthrough. **Scope decision (user):** the gate targets dispositive operations and calls to
external services (side effects / costs). Reads are out of scope by design, including reads
outside the project. Do not add read gating unless the user asks.

Session approvals (`sessionAllowed`, a key → description map created **inside the factory**,
cleared on `session_start`) live **only in memory** and match exact `(toolName, resources)` calls.
They are checked **after** the config verdict (a deny rule added later still wins) and **before**
queueing (an approved call never waits behind another call's open dialog). Dialogs are
**serialized** through a promise queue (Pi runs parallel tool calls) and receive `ctx.signal` so an
abort dismisses them. Inside the queue the call is re-evaluated against a **freshly loaded config**
first (deny wins), then against the session set, so a sibling call covered by a rule saved or an
approval granted meanwhile does not ask twice.

**"Allow & save rule (project)..."** (`saveRules()` in `index.ts`, `saveProjectRules()` in `config.ts`):
- Deferred by the user (**do not implement unasked**): a one-key "save generalized rule"
  (e.g. `shell:npm run *`) next to the editor option.
- Offered only if `ctx.isProjectTrusted()` **and** the ask has no `hint` — redirections, heredocs
  and outside-project targets ask regardless of the allowlist, so a saved rule would be useless.
- Uses `ctx.ui.editor(title, prefill)` (multi-line, **really prefilled**; `ctx.ui.input` only has a
  placeholder). One rule per line, the **complete** resource — never shortened or wildcarded by us.
  The policy matches per sub-command, so a compound command yields one `shell:` rule per segment
  (a single rule for the whole line would never match — regression-tested). MCP → `mcp:<server>:<tool>`
  (the user can keep the exact tool or generalize to `mcp:<server>` / `mcp:<server>:*`).
  Lines are normalized with `normalizeCustomRule(line, scope)` (missing prefix added).
- Writes **only** `<cwd>/.pi/allowlist-gate.json`; the global file is never modified (it is only
  read, and seeded if missing). Project lists replace wholesale, so the new allowlist starts from
  what the project *effectively* has: its own `allow`, else the global one; a missing file is
  seeded with the whole effective global config, `deny` and `enabled` included (**user decision**:
  later global changes do not reach that project — documented, do not change without asking).
  Write-then-rename, dedup.
- A project file that fails to parse is **never overwritten** (`saveProjectRules` throws); the
  handler then notifies an error and lets the already-approved call run once (nothing remembered).
- Escape / empty editor → call blocked, nothing written.

Configuration (no `ctx.options` in Pi — follow the `sandbox` example pattern): JSON files
`allowlist-gate.json`, global (`<agent-dir>/extensions/`) merged with project
(`<cwd>/.pi/`, i.e. host `CONFIG_DIR_NAME`), **project lists replace wholesale**.
An explicit `"allow": []` disables the defaults. Lists are JSON arrays; a string is accepted as one
rule per line (**never split on commas**: `shell:cut -d, -f1 *`).
Config is re-read on every `tool_call` (live edits, no reload). The global file is
**auto-created with the defaults** on first use (`ensureGlobalConfigFile()`, atomic `wx` creation).
**Security rules:** the project file is honored only when `ctx.isProjectTrusted()` (an untrusted
repo must not widen its own allowlist); an invalid file fails safe as `{ "allow": [] }` plus a
warning (`config.warnings`, shown once via `ctx.ui.notify`), never as the defaults.
`wildcardMatch` is case-insensitive on Windows (core parity).

## 5. Packaging (npm / Pi package)

Conventional Pi package layout: extension code under `extensions/allowlist-gate/` with an
`index.ts` entry needs **no manifest** — Pi discovers it. `package.json` publishes only
`extensions` (+ README/LICENSE, always included); `files: ["extensions"]`, keyword
`pi-package` for gallery eligibility. `prepublishOnly` runs `npm run check`. Verify the tarball
with `npm pack --dry-run`. Install paths (README Installation section): `pi install`
from npm, git, or a local checkout, `pi -e` to try without installing, manual copy as
fallback. The extension needs **no build step** (`.ts` loaded directly) and has no runtime
dependencies. `repository`/`homepage`/`bugs` point at `github.com/goldfix/pi-allowlist-plugin`.
Publishing, GitHub releases, and version bumps are the user's commands.

## 6. Operating rules

- **Stay inside this folder.** Never edit files outside it (no `~/.pi` writes, no `pi` binary
  runs, no server restarts). If something outside is needed, stop and describe the exact steps
  for the user instead.
- **Never perform operations against external accounts/services** (npm publish/login, git remote
  push/tag, or similar). Preparing and verifying up to that point (tests, typecheck, diffs,
  `npm pack --dry-run`) is fine; the final authenticated/external command is the user's.
- **Clean, lean, well-documented code**: comments in English, only where behavior isn't obvious
  (matching semantics, Pi naming quirks). Keep pure, testable logic (`policy.ts`, `paths.ts`,
  `config.ts`) separate from the extension entrypoint (`index.ts`).
- Verify through execution: run `npm run check` (typecheck + tests) after every implementation change.
  In this environment `node`/`npm` are not on the shell `PATH`: prepend Pi's bundled Node
  (`export PATH="/c/tc/Program/pi_agent/node:$PATH"`).
  On macOS use Homebrew's (`export PATH="/opt/homebrew/bin:$PATH"`).
- Security changes (splitter, normalization, defaults): probe edge cases with throwaway scripts
  **outside the repo** (e.g. `/tmp/…`), compare the splitter against real `bash -c` when in doubt,
  and make sure every regression test **fails on the old code** (a test that hangs instead of
  failing needs an explicit timeout).
- Rules that widen access are never added or rewritten automatically (defaults included): propose
  them to the user first. The default denylist stays empty (**user decision**).
- On doubt: stop, document what is unclear, and ask. Consult Pi docs before guessing.

## 7. Documentation languages

- `README.md` and `AGENTS.md` in **English**.
- `MEMORY.md` in **Italian** (working log; also useful if the session gets compacted).
