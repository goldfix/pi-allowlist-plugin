# pi-allowlist-plugin

---

Support me – buy me a coffee! :)
[PayPal](https://www.paypal.com/donate/?hosted_button_id=F34KU49T4UQGL)

---

A [Pi](https://pi.dev) extension that puts **dispositive tool calls under applicative control**:
file modifications, shell commands and MCP calls only run if they are on your **allowlist** —
anything else asks you for approval in a dialog. Enforcement lives in the extension's
`tool_call` handler, so the model cannot talk its way past it.

| Situation | What happens |
|---|---|
| Call matches the **allowlist** | Runs silently |
| Call matches the **denylist** | Blocked, no dialog; the model receives the reason |
| Anything else that can change things | A dialog asks: **Allow once** · **Allow for session** · **Allow & save rule (project)...** · **Deny** |
| Read-only tools (`read`, `grep`, `find`, `ls`, MCP resource tools, …) | Never touched |
| No UI available (print/JSON mode) | Gated calls are **blocked** (fail-safe) |

Precedence: **deny wins over allow, allow wins over ask.** Dismissing the dialog counts as *Deny*.

---

## ⚡ Quick Start

**1. Install**

```bash
pi install npm:pi-allowlist-plugin     # globally
pi -e npm:pi-allowlist-plugin          # or try it for one session, without installing
```

**2. Use it.** A set of safe read-only commands (`git status`, `ls`, `cat`, …) is allowed out of
the box. For anything else the dialog opens; *"Allow & save rule (project)..."* opens an editor
prefilled with the exact rule (e.g. `shell:npm run build`, `edit:src/app.ts`) and saves it to
`<project>/.pi/allowlist-gate.json`, so you are never asked for it again. Run `/allowlist` to see
the live status: effective rules, project trust, session approvals, warnings.

**3. Tune it** — create `.pi/allowlist-gate.json` in your project:

```jsonc
{
  "allow": [
    "shell:git status *",
    "shell:npm test *",
    "edit:src/*",
    "mcp:docs-mcp-server"
  ],
  "deny": [
    "shell:rm -rf *",
    "shell:npm publish *",
    "edit:.env*",
    "mcp:github:delete_*"
  ]
}
```

> A project `allow` **replaces** the global one: repeat the defaults you still want
> (see [Configuration](#configuration)).

More: [Installation](#installation) · [Rule syntax](#rule-syntax) ·
[MCP servers and tools](#mcp-servers-and-tools) · [Configuration](#configuration) ·
[Managing rules](#managing-rules) · [Rule saving](#allow--save-rule-project) · [`/allowlist`](#inspection-command-allowlist) ·
[Known limitations](#known-limitations) · [Development](#development)

---

## Requirements

- [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`)
- Node.js `>= 22.19` (already required by Pi)

## Installation

Pi installs this repository as a **Pi package** — no build step, the `.ts` sources load
directly. Pick one source. Pi packages run with your permissions, so review what you install.

```bash
# npm (pin with @<version>)
pi install npm:pi-allowlist-plugin              # personal (~/.pi/agent/settings.json)
pi install -l npm:pi-allowlist-plugin           # project-only (.pi/settings.json)

# GitHub (a tag/commit stays pinned; `pi update` does not move the configured ref)
pi install git:github.com/goldfix/pi-allowlist-plugin
pi install git:github.com/goldfix/pi-allowlist-plugin@main

# Local checkout (loaded in place, no copy: update with `git pull`, then `/reload`)
git clone https://github.com/goldfix/pi-allowlist-plugin.git
pi install ./pi-allowlist-plugin

# Try without installing
pi -e npm:pi-allowlist-plugin
pi -e ./pi-allowlist-plugin
```

**Manual copy (fallback)** — then run `/reload` in Pi or restart it:

```bash
cp -r /path/to/pi-allowlist-plugin/extensions/allowlist-gate ~/.pi/agent/extensions/allowlist-gate
```
```powershell
Copy-Item -Recurse pi-allowlist-plugin\extensions\allowlist-gate $env:USERPROFILE\.pi\agent\extensions\
```

With `PI_CODING_AGENT_DIR` set, use `<that dir>/extensions/` instead of `~/.pi/agent/extensions/`.

**Managing the install**

```bash
pi list                  # show configured packages
pi update --extensions   # reconcile installed packages (or: pi update <source>)
pi remove <source>       # remove a package and its settings entry
```

`-l` / `--local` writes to the project's `.pi/settings.json`; project packages load only after
[project trust](https://pi.dev/docs/security#understand-project-trust) is granted — review
their declarations before trusting a folder.

> Never load the extension twice (a package *and* a manual copy, or a global install *and*
> `pi -e`): each copy gates every call and asks twice.

## Rule syntax

Rules are strings `scope:pattern`. Wildcards: `*` (anything, `/` included) and `?` (one
character). A pattern must match the **whole** command or path: `shell:npm test` covers only
`npm test`, `shell:npm test *` also `npm test -- -x`. A rule without `:` means the whole tool.
Matching is case-insensitive on Windows.

| Rule | Covers | Matched against |
|---|---|---|
| `shell:<pattern>` | `bash` **and** `powershell` | each sub-command of the command line |
| `edit:<pattern>` | `edit` **and** `write` | the target file path |
| `mcp:<server>` | every tool of one MCP server | the server name |
| `mcp:<server>:<tool>` | one tool (or pattern) of a server | server and tool names |
| `<tool>` or `<tool>:*` | a whole tool by exact name (extension tools, …) | — |

Examples: `shell:git pull *`, `edit:docs/*`, `mcp:docs-*`, `write`.

In `shell` rules a trailing ` *` also matches the bare command (`shell:git pull *` covers `git pull`
and `git pull origin main`). This shorthand is **for commands only**: `edit:tmp *` would match a
name containing a space, never the folder — write `edit:tmp/*`. Such mistakes are reported as
warnings (see [Configuration](#configuration)).

### Shell commands

The command line is split into sub-commands at `&&`, `||`, `;`, `|`, `&`, newlines and
parentheses (in PowerShell also at script blocks `{ … }`, whose code runs). Commands inside
`$(…)` and backticks (also within double quotes) are extracted too. Quotes and the escape
character are respected; comments (`# …`, PowerShell `<# … #>`) are ignored, so a comment-only
line needs no rule. Then:

- **allow** requires **every** sub-command to match an allow rule
  (`git status && git push` is not covered by `shell:git status *`);
- **deny** triggers when **any** sub-command matches a deny rule.

Before matching, each sub-command is reduced to the command that actually runs:

- **Harmless redirections are dropped**, so `git status 2>&1` is judged (and saved, and shown in
  dialogs) as `git status`. Whole words only, and a file-descriptor number must stand alone
  (in `rm tmp2>/dev/null` the `2` is part of the file name):

  | Dialect | Ignored forms |
  |---|---|
  | posix | `2>&1`, `>&2`, `>&-`, `>/dev/null`, `2>/dev/null`, `>>/dev/null`, `&>/dev/null` |
  | PowerShell | `2>&1`, `*>$null`, `2>$null`, `> $null` |

- **Leading posix reserved words are dropped** (`do`, `then`, `else`, `elif`, `if`, `while`,
  `until`, `time`, `!`, `{`), and `done`, `fi`, `}` and `for x in …` headers run nothing. So
  `for f in a b; do cat $f; done` is judged as `cat $f`, and a deny on `rm *` still catches
  `… ; do rm -rf x`. Don't write `shell:do *`-style rules: they no longer match anything.

**Always ask, whatever the allowlist says** (only the denylist can hard-block these; "Allow & save
rule" is not offered because a rule could not change the outcome):

| Trigger | Why |
|---|---|
| Redirection to a file: any other `>` (`>`, `>>`, `2>`, `&>`, `>/dev/null.txt`, `2>&1>f`, …) | can write files; the check is coarse, a `>` inside quotes asks too |
| Heredoc (`<<`) or PowerShell here-string (`@'` / `@"`) | the body is free text the gate cannot delimit; a quote in it could hide the next commands |
| `edit`/`write` target outside the project | see below |

### File edits

`edit:<pattern>` is matched against the path **relative to the project** (`/` separators),
whatever spelling the model used (`./docs/a.md`, an absolute path inside the project,
`@docs/a.md` all become `docs/a.md`). Patterns are anchored at the start: `edit:.env*` covers
`.env` but not `sub/.env` — use `edit:*.env*` for that. To cover a folder write `edit:tmp/*`
(covers `tmp/a.ts` and `tmp/a/b.ts`).

**Targets outside the project always ask** (`../x`, absolute paths, `~/…`). Only the denylist can
hard-block them; write such patterns as absolute paths with forward slashes
(`edit:C:/Users/me/.ssh/*`).

### MCP servers and tools

- **Whole server**: `mcp:<server>` (or `mcp:<server>:*`), e.g. `mcp:docs-mcp-server`, `mcp:docs-*`.
- **Specific tool**: `mcp:<server>:<tool>`, e.g. `mcp:github:search_*` (other tools still ask).
- **Across servers**: `mcp:*:read_*`.
- **Deny overrides**: allow a server and deny its dangerous tools:
  ```jsonc
  "allow": ["mcp:github"],
  "deny": ["mcp:github:delete_*", "mcp:github:drop_*"]
  ```

Pi exposes MCP tools as `mcp__<server>__<tool>`, turning every character other than letters,
digits and `_` into `_`. Rules get the same normalization, so write names as the server
documents them: `mcp:docs-mcp-server:fetch-url`, `mcp:srv:delete.all` and
`mcp:docs_mcp_server:fetch_url` all work. Unlisted servers and tools ask. A bare `mcp` rule covers
**every** MCP tool of every server — write it only on purpose.

### Other tools

Any other tool (extension tools, …) asks unless a whole-tool rule allows it; pattern rules for
such tools (`my-tool:foo*`) never match, because the gate derives no resources from their input.
`codemode` and `tool_search` pass through: scripts run in a sandbox and every tool they call goes
through the gate individually.

## Configuration

Two optional JSON files with the same shape. Project values override global ones **key by key,
and lists replace wholesale** (a project `allow` must repeat everything you want).

| File | Scope |
|---|---|
| `<agent-dir>/extensions/allowlist-gate.json` (`~/.pi/agent/extensions/…`) | global — **auto-created** with the defaults the first time the gate runs |
| `<project>/.pi/allowlist-gate.json` | project — read **only if the project is trusted** |

| Key | Meaning |
|---|---|
| `enabled` | `false` switches the gate off (default `true`) |
| `allow` | allow rules (array of strings); an explicit `[]` disables the defaults |
| `deny` | deny rules (array of strings; default: none) |

Files are re-read on every tool call: edits apply immediately, no `/reload`.

### Managing rules

- **See** what applies: `/allowlist` lists the effective rules, which files are read, and warnings.
- **Add**: answer a dialog with *Allow & save rule (project)...*, or add strings to `allow` /
  `deny` in the JSON yourself. Order does not matter.
- **Change or remove**: edit the JSON by hand (saved rules are plain entries in `allow`); it takes
  effect on the next call. Nothing in the UI removes rules or touches the global file.
- **Global or project?** The global file is your baseline for every project; the project file
  holds what is specific to one repository and **replaces** the global lists (see above), so
  copy over the defaults you still need. An untrusted project's file is ignored.
- **Writing rules**: prefer the narrowest rule that does the job (`shell:npm run build` over
  `shell:npm run *`). Use `deny` for what must never run: it beats every allow rule and any
  approval, and nothing is asked.
- **A call still asks although you have a rule?** Every sub-command of the line must match; calls
  with a redirection, a heredoc or a target outside the project always ask; and check `/allowlist`
  for warnings (a missing `shell:` prefix, `edit:tmp *` instead of `edit:tmp/*`, …).

### Defaults

Only commands that can neither write nor run another program. Used for any `allow` the files do
not define, and written into the global file when it is created:

| Group | Rules |
|---|---|
| Git (read-only) | `git status *`, `diff *`, `log *`, `show *`, `blame *`, `ls-files *`, `rev-parse *`, `branch --show-current`, `remote -v` |
| Files and text | `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg -n`, `cut`, `od`, `file`, `stat`, `diff`, `jq`, `realpath`, `basename`, `dirname`, `which` (all `*`) |
| Shell basics | `cd *`, `pwd *`, `echo *`, `date`, `date +*`, `test *`, `[ *`, `[[ *` |
| PowerShell | `Get-ChildItem *`, `Get-Content *`, `Select-String *`, `Get-Location`, `Test-Path *` |
| MCP / Pi | `mcp:docs-mcp-server`, `shell:pi mcp list` |

Every shell rule above is `shell:<command>`. Deny: nothing. **Deliberately left out**: `find`
(`-exec`, `-delete`; Pi's own `find` tool is never gated anyway), `sed`, `sort`, `xargs`, `sudo`,
`env`, `sh`/`bash`, `eval`, and anything that runs project code (`npm`, `python`, `node`, …).
Residual gaps: `git diff|log|show --output=<file>` and `rg --pre <cmd>`; add a `deny` rule if
that matters to you.

**An existing file is never rewritten**, so a new version's defaults reach only fresh installs.
If your file still has a rule you want gone (e.g. `shell:find *`), remove it by hand.

### Safety and warnings

- **Invalid file → fail-safe.** It is treated as `{"allow": []}` (nothing auto-allowed, all
  gated calls ask) and a warning is shown once; it never falls back to the defaults.
- **Untrusted project → project file ignored**, with a warning: a cloned repository must not
  widen its own allowlist.
- **Rule warnings** (shown once and in `/allowlist`; rules are never rewritten, that could widen
  your permissions, and are still applied as written): the command-only ` *` shorthand in a
  non-shell rule (`edit:tmp *` → `edit:tmp/*`), a pattern on a tool with no resources
  (`my-tool:foo` → `my-tool`), and a rule with no scope (`git status *` → `shell:git status *`).

### The approval dialog

| Choice | Effect |
|---|---|
| **Allow once** | this call runs; the next identical one asks again |
| **Allow for session** | identical calls run until the session changes (see below) |
| **Allow & save rule (project)...** | edit and save a permanent rule (see below) |
| **Deny** (or Escape) | the call is blocked and the model is told so |

When only part of a compound command made it ask, the dialog says which, above the full command:

```text
Allowlist gate: allow bash?
Not covered: npm publish
Full command: git status | npm publish | ls
```

Long commands are cut with `…` in the dialog (the call itself is untouched).

### "Allow for session"

Approvals live **only in memory**: they match the exact same call (tool + target) and are dropped
on every new/resumed/forked session and on reload. A deny rule added meanwhile still wins.

### "Allow & save rule (project)..."

Makes an approval permanent without hand-editing JSON. It opens an **editor prefilled with the
exact rules for this call** — the complete command, never shortened or wildcarded; broaden it
yourself if you want:

```text
shell:git add .
shell:git commit -m "wip"
```

- **One rule per line.** A compound command (`a && b | c`) yields one rule per sub-command *that
  is not allowed yet*, the way rules are matched. Edit, generalize (`shell:git commit *`) or delete lines; a missing
  `shell:` / `edit:` / `mcp:` prefix is added. An empty editor or Escape cancels and blocks the call.
- File edits are proposed as `edit:<project-relative path>`, MCP calls as `mcp:<server>:<tool>`
  (generalize to `mcp:<server>` to authorize the whole server).
- Rules are appended to `allow` in `<project>/.pi/allowlist-gate.json`, effective immediately
  (also for parallel calls waiting on a dialog). **The global file is never modified.**
- Project lists replace global ones, so a **new** project file starts as a full copy of your
  effective global config (`enabled`, `allow`, `deny`); an existing one keeps all its keys, and one
  without `allow` inherits the global allowlist before the new rules are added. From then on the
  project file is independent: later changes to the global lists do not reach that project.
- A project file that cannot be parsed is **never overwritten**: the approved call runs once, an
  error explains why nothing was saved.
- Not offered in **untrusted** projects, nor for calls that always ask (see
  [Shell commands](#shell-commands)).
- Rules are one line each: a sub-command with a newline inside quotes cannot be saved as a
  working rule; use "Allow for session" for those.

### Inspection command (`/allowlist`)

Shows a live report for the current project: gate `ENABLED`/`DISABLED`; project trust
(`Trusted`/`Untrusted`, and whether `.pi/allowlist-gate.json` is ignored); global and project
config paths and whether they exist; effective **deny** and **allow** rules; session approvals;
and warnings (JSON errors, ignored files, rules that can never match).

## Known limitations

The gate is a guard rail against mistakes and careless prompts, **not a sandbox**.

- The analysis is static and textual. Wrappers that hide the real command are not unwrapped:
  `bash -c "rm -rf x"`, `sudo …`, `env …`, `xargs …`, `eval`, `Invoke-Expression`, aliases.
  An allow rule like `shell:bash *` or `shell:sudo *` defeats the gate — don't write it.
- In shell rules `*` matches anything, `/` and `..` included: `shell:rm -rf tmp/*` also covers
  `rm -rf tmp/../src` and `rm -rf tmp/a src`. Keep allow rules for destructive commands narrow.
- Rules that allow code execution (`shell:python *`, `shell:npm run *`, `shell:./tmp/*`, …) allow
  whatever that code does; combined with an `edit:` allow on the same folder, the model can write
  and run anything there.
- Absolute paths *outside* the project inside an in-project shell command are not detected; use
  allow/deny rules for those. Symlinks inside the project that point outside are not resolved.
- MCP tool names are split at the first `__` after `mcp__<server>`, so a server name ending in
  `_` or containing `__` is ambiguous. When two tools of a server collide after sanitization, Pi
  appends a hash suffix, and an exact `mcp:<server>:<tool>` rule (allow *or* deny) no longer
  matches them; use a wildcard (`mcp:<server>:<tool>*`).
- Scope: the gate covers *dispositive* operations (file changes, shell commands) and calls to
  *external services* (MCP, extension tools). Reading is out of scope by design: `read`, `grep`,
  `find` and `ls` are never gated, including outside the project. Use a `deny` rule (e.g. `read`)
  if you need to block them.
- For stronger isolation combine it with an OS-level sandbox (see Pi's `sandbox` example).

## Development

```bash
npm install
npm run check        # typecheck (tsc) + tests (node --test)
```

TypeScript is loaded as-is by Pi (via `jiti`) and by Node's type-stripping in the tests: no build
step. That requires *erasable syntax only* (no `enum`, no constructor parameter properties,
`import type` for types) and relative imports with explicit `.ts` extensions.

```
extensions/allowlist-gate/
  index.ts    extension entry: tool_call / session_start handlers, /allowlist command, dialog
  policy.ts   pure matching: rules, wildcards, splitCommands(), normalizeShellSegment(), evaluate()
  paths.ts    pure path normalization and inside/outside-project classification
  config.ts   JSON configuration: defaults, global+project merge, saveProjectRules, lint, status report
test/         node --test suites (policy, paths, config, gate wiring with a fake Pi API)
```

### Contributing & extending

Issues and pull requests are welcome. Run `npm run check` first; keep changes focused, commented
in English where behavior is not obvious, and covered by tests. Extension points:

- **A new rule scope** (e.g. `web:<url>`): make `targetOf()` (`index.ts`) produce resources for the
  tool, then map the scope to tool names in `applicability()` (`policy.ts`).
- **A new read-only tool**: add it to `SAFE_PASSTHROUGH` (`policy.ts`); a `deny` rule still wins.
- **A new configuration key**: extend `FileConfig`/`resolveConfig()` (`config.ts`) and keep invalid
  files fail-safe.
- **The splitter** (`splitCommands()`) must only ever err on the side of *splitting more*: an
  under-split command can slip past an allowlist. Add a regression test for every bypass.
- **The default allowlist** (`DEFAULT_ALLOW`): only commands that cannot write or run another
  program; mind flags such as `-exec`, `-o`, `-i`, `--output`.

## License

[MIT](LICENSE)
