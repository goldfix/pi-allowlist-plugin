/**
 * Pure allowlist/denylist policy for dispositive tool calls.
 *
 * Rule syntax is `scope:pattern`, where scope is one of:
 * - `shell` → the `bash` and `powershell` tools; the pattern is tested against
 *              each sub-command of the invoked command line (see
 *              {@link splitCommands}). `shell:git pull *` passes while
 *              `shell:git push *` asks.
 * - `edit`  → the `edit` and `write` tools (they share this scope); the
 *              pattern is tested against the target file path.
 *              Example: `edit:docs/*`.
 * - `mcp`   → MCP servers and tools; the pattern can target a whole server
 *              (`mcp:docs-mcp-server`, `mcp:docs-*`, `mcp:github:*`) or a
 *              specific tool/pattern within a server (`mcp:github:search_*`,
 *              `mcp:postgres:read_query`). Matching is done on the Pi tool name
 *              `mcp__<server>__<tool>`.
 * - any other scope → exact tool name. Only whole-tool rules (`my-tool`,
 *              `my-tool:*`) are meaningful: the gate derives no resources for
 *              other tools, so a rule carrying a pattern never matches.
 *
 * A rule without `:` (or with pattern `*`) covers the whole action.
 *
 * Decision order: deny wins over allow, allow wins over ask.
 * - deny:  ANY resource matching a deny rule blocks the operation.
 * - allow: EVERY resource must be covered by an allow rule. A compound shell
 *          command (`git status && git push`) is split into one resource per
 *          sub-command, so a single allowed part must not let the rest through.
 * - read-only tools (SAFE_PASSTHROUGH) are never touched.
 * - everything else gated asks.
 *
 * Shell sub-commands are first reduced to the command that actually runs (see
 * {@link normalizeShellSegment}): harmless redirections (`2>&1`, `>/dev/null`)
 * and leading reserved words (`do`, `then`, …) are dropped.
 *
 * Exceptions (always ask, only the denylist can hard-block them):
 * - shell commands still containing a redirection (`>`, `>>`, `2>`, `&>`, …):
 *   they can write files, so they always ask whatever the allowlist says. The
 *   check is deliberately coarse — a `>` inside quotes also asks.
 * - shell commands containing a heredoc (`<<`) or, in PowerShell, a here-string
 *   (`@'` / `@"`): the body is inert text the splitter cannot delimit, so a
 *   quote inside it could hide the commands that follow from the allowlist.
 * - calls flagged `forceAsk` by the caller (paths outside the project).
 */

export type Decision = "allow" | "deny" | "ask" | "passthrough";

export interface RuleLists {
  allow: string[];
  deny: string[];
}

export interface Evaluation {
  decision: Decision;
  /**
   * With `ask`: the (normalized) resources that made the call ask — not covered
   * by any allow rule, or carrying a redirection/heredoc, or all of them when
   * `forceAsk` applies. Lets the dialog point at `npm publish` inside
   * `git status && npm publish`, and "Allow & save" skip what is already allowed.
   */
  uncovered?: string[];
}

export interface EvaluateOptions {
  /** Ask even when the allowlist covers the call (deny still wins). */
  forceAsk?: boolean;
}

export interface ParsedRule {
  scope: string;
  pattern: string;
}

/** Shell dialect understood by {@link splitCommands}. */
export type ShellKind = "posix" | "powershell";

/**
 * Tool names the gate never touches (read-only or self-gating).
 * - `codemode` runs scripts in a sandbox without fs/network access; every tool
 *   a script calls goes through `tool_call` again (with `parentToolCallId`),
 *   so the nested calls are gated individually.
 * - `tool_search` only looks up and activates tools; `question` only asks the user.
 */
export const SAFE_PASSTHROUGH: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "question",
  "codemode",
  "tool_search",
  // Built-in MCP resource tools are read-only (list/read, never call).
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

/** Pi tool names carrying a shell command line. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

/** Pi tool names sharing the `edit` rule scope. */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

/** Prefix/split markers of Pi MCP tool names (`mcp__<server>__<tool>`). */
const MCP_PREFIX = "mcp__";
const MCP_SEPARATOR = "__";

const REDIRECTION = ">";

/**
 * Redirections that cannot write a file: fd duplication/closing (`2>&1`, `>&2`,
 * `>&-`) and discarding output (`>/dev/null`, `2>/dev/null`, `&>/dev/null`;
 * PowerShell `*>$null`, `2>$null`). Each must be a whole word: `>/dev/null.x`,
 * `2>&1file` or `>/dev/null>f` are not matched and keep asking. A file
 * descriptor number counts only as a word of its own (`(?<!\S)`): in
 * `rm tmp2>/dev/null` the `2` belongs to the file name `tmp2`, which must stay.
 */
const HARMLESS_REDIRECTION: Record<ShellKind, RegExp> = {
  posix: /\s*(?:&|(?<!\S)\d+)?>>?\s*\/dev\/null(?=\s|$)|\s*(?:(?<!\S)\d+)?>&(?:\d+|-)(?=\s|$)/g,
  powershell: /\s*(?:(?<!\S)[*\d])?>>?\s*\$null(?=\s|$)|\s*(?:(?<!\S)[*\d])?>&\d+(?=\s|$)/gi,
};

/**
 * Drop the harmless redirections (see {@link HARMLESS_REDIRECTION}) from a shell
 * command, so `git status 2>&1` is judged as `git status`.
 */
export function stripHarmlessRedirections(text: string, shell: ShellKind): string {
  return text.replace(HARMLESS_REDIRECTION[shell], "").trim();
}

/** Reserved words that introduce a command: `do rm x` runs `rm x`, `time rm x` too (posix). */
const KEYWORD_PREFIX = /^(?:(?:do|then|else|elif|if|while|until|time|!|\{)\s+)+/;
/** Compound-command punctuation that runs nothing by itself. */
const NEUTRAL_WORD = /^(?:do|then|else|done|fi|esac|\{|\}|;;)$/;
/** `for NAME [in WORDS]` header: the words are data (substitutions inside were split out on their own). */
const LOOP_HEADER = /^(?:for|select)\s+\w+(?:\s+in(?:\s[^]*)?)?$/;

/**
 * Reduce one shell segment to the command that actually runs, or `""` when it runs
 * nothing: harmless redirections go (`git status 2>&1` → `git status`), and so do
 * the posix reserved words in front of a command (`do rm x` → `rm x`), so rules
 * — deny ones above all — see the real command. `done`, `fi`, `}` and loop headers
 * are neutral. Anything unexpected is left untouched and then simply does not match.
 */
export function normalizeShellSegment(text: string, shell: ShellKind): string {
  let out = stripHarmlessRedirections(text, shell);
  if (shell !== "posix") return out;
  out = out.replace(KEYWORD_PREFIX, "").trim();
  if (NEUTRAL_WORD.test(out) || (LOOP_HEADER.test(out) && !/[<>]/.test(out))) return "";
  return out;
}

/**
 * {@link normalizeShellSegment} over a whole command, dropping the segments that
 * run nothing. Idempotent, so already-normalized resources can go through again.
 */
export function shellResources(segments: string[], shell: ShellKind): string[] {
  return segments.map((r) => normalizeShellSegment(r, shell)).filter(Boolean);
}

/** Whether a shell command still redirects somewhere after dropping the harmless forms. */
export function hasRedirection(text: string, shell: ShellKind): boolean {
  return stripHarmlessRedirections(text, shell).includes(REDIRECTION);
}

/**
 * Whether a shell command embeds a multi-line literal (posix heredoc `<<`,
 * PowerShell here-string `@'` / `@"`). The coarse test is deliberate, like the
 * redirection one: quoted occurrences ask too.
 */
export function hasHeredoc(text: string, shell: ShellKind): boolean {
  return shell === "powershell" ? /@['"]/.test(text) : text.includes("<<");
}

/** Shell dialect for a Pi shell tool name. */
export function shellKindOf(toolName: string): ShellKind {
  return toolName === "powershell" ? "powershell" : "posix";
}


export function parseRule(raw: string): ParsedRule | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const idx = text.indexOf(":");
  if (idx === -1) return { scope: text, pattern: "*" };
  const scope = text.slice(0, idx).trim();
  const pattern = text.slice(idx + 1).trim() || "*";
  if (!scope) return null;
  return { scope, pattern };
}

/** Scopes whose prefix {@link normalizeCustomRule} adds when the user leaves it out. */
const PREFIXED_SCOPES: ReadonlySet<string> = new Set(["shell", "edit", "mcp"]);

/** Ensures user-entered rules carry their expected scope prefix. */
export function normalizeCustomRule(entered: string, defaultScope: string): string {
  const trimmed = String(entered ?? "").trim();
  if (!trimmed) return "";
  if (PREFIXED_SCOPES.has(defaultScope) && !trimmed.startsWith(`${defaultScope}:`)) {
    return `${defaultScope}:${trimmed}`;
  }
  return trimmed;
}

// Wildcard semantics: `*` → `.*`, `?` → `.`, plus the trailing " *" shorthand
// (meant for shell commands) also matching the bare prefix. Matching is
// case-insensitive on Windows (case-insensitive file system).
export function wildcardMatch(input: string, pattern: string): boolean {
  const normalized = String(input).replaceAll("\\", "/");
  let escaped = String(pattern)
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?";
  return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(normalized);
}

/**
 * Split a shell command line into one sub-command per segment. Pi reports the
 * whole command text in `input.command`, so the gate splits compound commands here.
 *
 * Segments are separated by `&&`, `||`, `;`, `|`, `&`, newlines and
 * parentheses. Command substitutions (`$(...)`, and backticks in posix) are
 * scanned recursively — also inside double quotes, where the shell still runs
 * them — and every inner command becomes a segment of its own, while the
 * enclosing segment keeps the raw substitution text. Single/double quotes and
 * the dialect's escape character (`\` in posix, backtick in PowerShell) are
 * respected so quoted separators do not split. In PowerShell, script blocks
 * (`{ … }`) split too: their code runs, also as delay-bind arguments of an
 * allowlisted cmdlet (`Get-Content -Path { Move-Item … }`).
 *
 * Comments (`#` at the start of a word, PowerShell `<# … #>`) are inert and
 * dropped from the segments, so a comment-only line runs nothing and asks
 * nothing. Like posix `$'…'` strings (kept verbatim), they must be consumed
 * whole: a quote inside them must not open a phantom string that swallows the
 * commands following it. Heredocs are not parsed at all; they make the call ask
 * instead (see {@link hasHeredoc}).
 *
 * The parser is deliberately conservative: when in doubt it splits more, so
 * the result can only make a command harder to allow, never easier.
 */
export function splitCommands(command: string, shell: ShellKind = "posix"): string[] {
  const segments: string[] = [];
  scan(String(command ?? ""), 0, null, shell, segments);
  return segments;
}

/**
 * Scan `text` from `start` until the end or the `closer` of a substitution,
 * appending the segments found to `out`. Returns the index just past the
 * consumed input (past the closer when one was found).
 */
function scan(text: string, start: number, closer: ")" | "`" | null, shell: ShellKind, out: string[]): number {
  const escape = shell === "powershell" ? "`" : "\\";
  const backtickSubstitution = shell === "posix";
  let current = "";
  let i = start;
  /** True at the start of a word: only there does `#` begin a comment. */
  let wordStart = true;
  /** True right after an unquoted `>`: a following `&` is `>&` (fd redirect), not a separator. */
  let afterGt = false;

  const flush = (): void => {
    const segment = current.trim();
    if (segment) out.push(segment);
    current = "";
  };

  /** Consume a substitution starting at `from`, keeping its raw text in `current`. */
  const substitute = (from: number, bodyStart: number, end: ")" | "`"): number => {
    const next = scan(text, bodyStart, end, shell, out);
    current += text.slice(from, next);
    return next;
  };

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (closer !== null && ch === closer) {
      flush();
      return i + 1;
    }
    const wasWordStart = wordStart;
    const wasAfterGt = afterGt;
    wordStart = false;
    afterGt = false;
    if (ch === escape && i + 1 < text.length) {
      current += ch + next;
      i += 2;
    } else if (ch === "$" && next === "(") {
      i = substitute(i, i + 2, ")");
    } else if (ch === "`" && backtickSubstitution) {
      i = substitute(i, i + 1, "`");
    } else if (ch === "#" && wasWordStart) {
      // Line comment: dropped up to the end of the line (the newline still splits).
      const eol = text.indexOf("\n", i);
      i = eol === -1 ? text.length : eol;
    } else if (shell === "powershell" && ch === "<" && next === "#") {
      // Block comment `<# … #>`, dropped; unterminated runs to the end of the input.
      const close = text.indexOf("#>", i + 2);
      current += " ";
      wordStart = true;
      i = close === -1 ? text.length : close + 2;
    } else if (shell === "powershell" && ch === "$" && next === "{") {
      // `${name}` is a variable, not a script block: keep it verbatim.
      const close = text.indexOf("}", i + 2);
      const end = close === -1 ? text.length : close + 1;
      current += text.slice(i, end);
      i = end;
    } else if (shell === "powershell" && (ch === "{" || ch === "}")) {
      flush();
      wordStart = true;
      i++;
    } else if (shell === "posix" && ch === "$" && next === "'") {
      // ANSI-C string: unlike plain single quotes, `\'` does not end it.
      let j = i + 2;
      while (j < text.length && text[j] !== "'") j += text[j] === "\\" ? 2 : 1;
      const end = Math.min(j + 1, text.length);
      current += text.slice(i, end);
      i = end;
    } else if (ch === "'") {
      // Single quotes: verbatim up to the next single quote, no substitutions.
      const close = text.indexOf("'", i + 1);
      const end = close === -1 ? text.length : close + 1;
      current += text.slice(i, end);
      i = end;
    } else if (ch === '"') {
      current += ch;
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === escape && i + 1 < text.length) {
          current += text[i] + text[i + 1];
          i += 2;
        } else if (text[i] === "$" && text[i + 1] === "(") {
          i = substitute(i, i + 2, ")");
        } else if (text[i] === "`" && backtickSubstitution) {
          i = substitute(i, i + 1, "`");
        } else {
          current += text[i++];
        }
      }
      if (i < text.length) current += text[i++]; // closing quote
    } else if (ch === "&" && next !== "&" && (wasAfterGt || (shell === "posix" && next === ">"))) {
      // `2>&1` / `>&2` / `&>file`: a redirection, not a background separator.
      current += ch;
      i++;
    } else if (ch === "&" || ch === "|") {
      flush();
      wordStart = true;
      i += next === ch ? 2 : 1; // `&&` / `||`
    } else if (ch === ";" || ch === "\n" || ch === "(" || ch === ")") {
      flush();
      wordStart = true;
      i++;
    } else {
      current += ch;
      wordStart = ch === " " || ch === "\t";
      afterGt = ch === ">";
      i++;
    }
  }
  flush();
  return i;
}

/** MCP server and tool segments extracted from a Pi tool name. */
export interface McpToolParts {
  server: string;
  tool: string;
}

/**
 * Normalize an MCP server or tool name (or pattern) the way Pi sanitizes tool
 * names: every character other than letters, digits and `_` becomes `_` (the
 * server `docs-mcp` is exposed as `docs_mcp`, the tool `delete.all` as
 * `delete_all`). `*`/`?` wildcards are kept, so rules can use the names as the
 * MCP server documents them.
 */
export function sanitizeMcpName(name: string): string {
  return String(name ?? "").replace(/[^A-Za-z0-9_*?]/g, "_");
}

/** Extract MCP server and tool segments from a Pi MCP tool name, or null when not one. */
export function mcpPartsOf(toolName: string): McpToolParts | null {
  if (!toolName.startsWith(MCP_PREFIX)) return null;
  const rest = toolName.slice(MCP_PREFIX.length);
  const sep = rest.indexOf(MCP_SEPARATOR);
  if (sep === -1) return null;
  const server = rest.slice(0, sep).trim();
  const tool = rest.slice(sep + MCP_SEPARATOR.length).trim();
  if (!server || !tool) return null;
  return { server: sanitizeMcpName(server), tool };
}

type Applicability = "whole" | "resource";

/** How a rule applies to a tool: whole-tool, per-resource, or not at all. */
function applicability(rule: ParsedRule, toolName: string): Applicability | null {
  if (rule.scope === "mcp") {
    const parts = mcpPartsOf(toolName);
    if (!parts) return null;

    const colonIdx = rule.pattern.indexOf(":");
    let serverPattern: string;
    let toolPattern: string;

    if (colonIdx === -1) {
      serverPattern = rule.pattern;
      toolPattern = "*";
    } else {
      serverPattern = rule.pattern.slice(0, colonIdx).trim() || "*";
      toolPattern = rule.pattern.slice(colonIdx + 1).trim() || "*";
    }

    if (!wildcardMatch(parts.server, sanitizeMcpName(serverPattern))) return null;
    if (!wildcardMatch(parts.tool, sanitizeMcpName(toolPattern))) return null;
    return "whole";
  }
  if (rule.scope === "shell") {
    if (!SHELL_TOOLS.has(toolName)) return null;
  } else if (rule.scope === "edit") {
    if (!EDIT_TOOLS.has(toolName)) return null;
  } else if (rule.scope !== toolName) {
    return null;
  }
  if (rule.pattern === "*") return "whole";
  return "resource";
}

interface ApplicableRule {
  pattern: string;
  kind: Applicability;
}

function applicable(rules: string[], toolName: string): ApplicableRule[] {
  const out: ApplicableRule[] = [];
  for (const raw of rules) {
    const rule = parseRule(raw);
    if (!rule) continue;
    const kind = applicability(rule, toolName);
    if (kind) out.push({ pattern: rule.pattern, kind });
  }
  return out;
}

export function evaluate(
  toolName: string,
  resources: string[],
  lists: RuleLists,
  options: EvaluateOptions = {},
): Evaluation {
  const allow = applicable(lists?.allow ?? [], toolName);
  const deny = applicable(lists?.deny ?? [], toolName);
  const shell = shellKindOf(toolName);
  let res = (resources ?? []).map(String);
  // `git status 2>&1` is judged as `git status`, `do rm x` as `rm x` (see normalizeShellSegment).
  if (SHELL_TOOLS.has(toolName)) res = shellResources(res, shell);

  const denied = deny.some((rule) => rule.kind === "whole" || res.some((r) => wildcardMatch(r, rule.pattern)));
  if (denied) return { decision: "deny" };

  if (options.forceAsk) return { decision: "ask", uncovered: res };
  if (SHELL_TOOLS.has(toolName)) {
    const risky = res.filter((r) => hasRedirection(r, shell) || hasHeredoc(r, shell));
    if (risky.length > 0) return { decision: "ask", uncovered: risky };
  }

  const wholeAllowed = allow.some((rule) => rule.kind === "whole");
  const notAllowed = res.filter((r) => !allow.some((rule) => wildcardMatch(r, rule.pattern)));
  if (wholeAllowed || (res.length > 0 && notAllowed.length === 0)) return { decision: "allow" };

  if (SAFE_PASSTHROUGH.has(toolName)) return { decision: "passthrough" };
  return { decision: "ask", uncovered: notAllowed };
}
