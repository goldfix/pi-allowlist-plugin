import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluate,
  hasHeredoc,
  hasRedirection,
  mcpPartsOf,
  normalizeShellSegment,
  normalizeCustomRule,
  parseRule,
  shellKindOf,
  splitCommands,
  stripHarmlessRedirections,
  wildcardMatch,
} from "../extensions/allowlist-gate/policy.ts";

const none = { allow: [], deny: [] };

describe("wildcardMatch", () => {
  it("matches trailing star shorthand", () => {
    assert.equal(wildcardMatch("git pull origin main", "git pull *"), true);
    assert.equal(wildcardMatch("git pull", "git pull *"), true);
    assert.equal(wildcardMatch("git push origin", "git pull *"), false);
  });
  it("escapes regex metacharacters and supports ?", () => {
    assert.equal(wildcardMatch("a.b", "a.b"), true);
    assert.equal(wildcardMatch("axb", "a.b"), false);
    assert.equal(wildcardMatch("ab", "a?"), true);
  });
  it("is case-insensitive on Windows only", () => {
    assert.equal(wildcardMatch("GIT status", "git *"), process.platform === "win32");
  });
});

describe("parseRule", () => {
  it("splits scope and pattern, defaults to whole action", () => {
    assert.deepEqual(parseRule("shell:git pull *"), { scope: "shell", pattern: "git pull *" });
    assert.deepEqual(parseRule("bash"), { scope: "bash", pattern: "*" });
    assert.deepEqual(parseRule("edit:"), { scope: "edit", pattern: "*" });
  });
  it("keeps colons inside the pattern and ignores blanks", () => {
    assert.deepEqual(parseRule("shell:docker run -p 80:80 *"), {
      scope: "shell",
      pattern: "docker run -p 80:80 *",
    });
    assert.equal(parseRule("  "), null);
    assert.equal(parseRule(":x"), null);
  });
});

describe("normalizeCustomRule", () => {
  it("keeps explicit scope prefixes untouched", () => {
    assert.equal(normalizeCustomRule("shell:git status *", "shell"), "shell:git status *");
    assert.equal(normalizeCustomRule("edit:src/*.ts", "edit"), "edit:src/*.ts");
    assert.equal(normalizeCustomRule("mcp:docs-server", "mcp"), "mcp:docs-server");
  });
  it("prefixes default scope when missing", () => {
    assert.equal(normalizeCustomRule("git status *", "shell"), "shell:git status *");
    assert.equal(normalizeCustomRule("src/*.ts", "edit"), "edit:src/*.ts");
    assert.equal(normalizeCustomRule("docs-server", "mcp"), "mcp:docs-server");
    assert.equal(normalizeCustomRule("docs-server:read_*", "mcp"), "mcp:docs-server:read_*");
  });
  it("returns empty string for blank input", () => {
    assert.equal(normalizeCustomRule("   ", "shell"), "");
  });
  it("leaves generic tools untouched", () => {
    assert.equal(normalizeCustomRule("my-tool", "my-tool"), "my-tool");
  });
});

describe("splitCommands", () => {
  it("splits on &&, ||, ;, | and newlines", () => {
    assert.deepEqual(splitCommands("git status && git push origin main"), ["git status", "git push origin main"]);
    assert.deepEqual(splitCommands("ls; pwd"), ["ls", "pwd"]);
    assert.deepEqual(splitCommands("a || b | c"), ["a", "b", "c"]);
    assert.deepEqual(splitCommands("a\nb"), ["a", "b"]);
  });
  it("respects single and double quotes", () => {
    assert.deepEqual(splitCommands(`echo "a && b" && ls`), [`echo "a && b"`, "ls"]);
    assert.deepEqual(splitCommands(`echo 'a; b'`), [`echo 'a; b'`]);
  });
  it("keeps the raw substitution in the outer segment and splits the inner command out", () => {
    assert.deepEqual(splitCommands("echo $(git status)").sort(), ["echo $(git status)", "git status"]);
    assert.deepEqual(splitCommands("echo `git status`").sort(), ["echo `git status`", "git status"]);
  });
  it("splits separators inside substitutions (no smuggling behind an allowed prefix)", () => {
    const segments = splitCommands("echo $(git status; rm -rf x)");
    assert.ok(segments.includes("git status"));
    assert.ok(segments.includes("rm -rf x"));
    assert.ok(splitCommands("echo `git status && rm -rf x`").includes("rm -rf x"));
  });
  it("runs substitutions inside double quotes but not inside single quotes", () => {
    assert.ok(splitCommands('echo "$(rm -rf x)"').includes("rm -rf x"));
    assert.ok(splitCommands('echo "`rm -rf x`"').includes("rm -rf x"));
    assert.deepEqual(splitCommands("echo '$(rm -rf x)'"), ["echo '$(rm -rf x)'"]);
  });
  it("treats a backslash-escaped quote as a literal, not as a quote start", () => {
    const segments = splitCommands('echo \\"hi; rm -rf x; echo \\"');
    assert.ok(segments.includes("rm -rf x"));
  });
  it("splits subshell parentheses", () => {
    assert.deepEqual(splitCommands("(rm -rf x)"), ["rm -rf x"]);
  });
  it("drops empty segments", () => {
    assert.deepEqual(splitCommands("  &&  "), []);
    assert.deepEqual(splitCommands(""), []);
  });
  it("powershell: backslash is not an escape, backtick is", () => {
    const segments = splitCommands('echo "C:\\dir\\"; rm -rf x', "powershell");
    assert.ok(segments.includes("rm -rf x"));
    assert.deepEqual(splitCommands('echo "a`"b; c"', "powershell"), ['echo "a`"b; c"']);
  });
  it("powershell: backtick is not a command substitution", () => {
    assert.deepEqual(splitCommands("echo `;x", "powershell"), ["echo `;x"]);
    assert.ok(splitCommands("echo $(Get-Date; Remove-Item x)", "powershell").includes("Remove-Item x"));
  });
  // Regressions: a quote char inside text the shell ignores must not open a phantom
  // string that swallows the commands after it (an under-split lets them ride an allow rule).
  it("a comment is inert: an apostrophe or quote in it does not swallow the next line", () => {
    assert.deepEqual(splitCommands("ls # it's\nrm -rf x"), ["ls", "rm -rf x"]);
    assert.deepEqual(splitCommands('ls # say "hi\nrm -rf x'), ["ls", "rm -rf x"]);
    assert.deepEqual(splitCommands("echo a #b; c"), ["echo a"]); // `;` is inside the comment
  });
  it("comments are dropped: a comment-only line is no segment at all", () => {
    assert.deepEqual(splitCommands("# list files\nls -la"), ["ls -la"]);
    assert.deepEqual(splitCommands("ls;# c\nrm x"), ["ls", "rm x"]);
    assert.deepEqual(splitCommands("echo $(# c\nrm x)"), ["rm x", "echo $(# c\nrm x)"]);
  });
  it("# only starts a comment at the start of a word", () => {
    assert.deepEqual(splitCommands("echo a#b; rm x"), ["echo a#b", "rm x"]);
    assert.deepEqual(splitCommands("echo $#; rm x"), ["echo $#", "rm x"]);
    assert.deepEqual(splitCommands("echo ${#x}; rm x"), ["echo ${#x}", "rm x"]);
    assert.deepEqual(splitCommands("echo a\\ #b; rm x"), ["echo a\\ #b", "rm x"]); // escaped space
    assert.deepEqual(splitCommands("echo '#'; rm x"), ["echo '#'", "rm x"]);
    assert.deepEqual(splitCommands("echo a >#b"), ["echo a >#b"]); // kept: it still asks (redirection)
  });
  it("posix $'…' strings honor \\' as an escaped quote", () => {
    assert.deepEqual(splitCommands("echo $'it\\'s'; rm -rf x"), ["echo $'it\\'s'", "rm -rf x"]);
    assert.deepEqual(splitCommands("echo 'a'; rm x"), ["echo 'a'", "rm x"]); // plain quotes unchanged
  });
  it("powershell: <# … #> block comments are inert", () => {
    assert.deepEqual(splitCommands("ls <# it's #>; rm -rf x", "powershell"), ["ls", "rm -rf x"]);
    assert.deepEqual(splitCommands("ls <# c #> -la", "powershell"), ["ls   -la"]);
    assert.deepEqual(splitCommands("ls # it's\nrm x", "powershell"), ["ls", "rm x"]);
  });
  // Regression: a script block runs code, also as a delay-bind argument of an allowed cmdlet.
  it("powershell: script blocks are segments of their own; ${var} is not one", () => {
    assert.deepEqual(splitCommands("Get-ChildItem | Get-Content -Path { Move-Item $_ x -PassThru }", "powershell"), [
      "Get-ChildItem",
      "Get-Content -Path",
      "Move-Item $_ x -PassThru",
    ]);
    assert.deepEqual(splitCommands("ForEach-Object { Remove-Item $_ }", "powershell"), ["ForEach-Object", "Remove-Item $_"]);
    assert.deepEqual(splitCommands("echo ${env:PATH}", "powershell"), ["echo ${env:PATH}"]);
    assert.deepEqual(splitCommands("echo {a,b}"), ["echo {a,b}"]); // posix brace expansion untouched
  });
  it("`>&` and `&>` are redirections, not background separators", () => {
    assert.deepEqual(splitCommands("npm test 2>&1 | grep x"), ["npm test 2>&1", "grep x"]);
    assert.deepEqual(splitCommands("ls >&2"), ["ls >&2"]);
    assert.deepEqual(splitCommands("ls &>/dev/null"), ["ls &>/dev/null"]);
    assert.deepEqual(splitCommands("ls 2>&1 && rm x"), ["ls 2>&1", "rm x"]); // `&&` still splits
    assert.deepEqual(splitCommands("ls >&2& rm x"), ["ls >&2", "rm x"]); // a real `&` after it too
    assert.deepEqual(splitCommands("ls \\>& rm x"), ["ls \\>", "rm x"]); // escaped `>` is no redirection
    assert.deepEqual(splitCommands("ls & rm x"), ["ls", "rm x"]);
  });
  it("maps tool names to dialects", () => {
    assert.equal(shellKindOf("powershell"), "powershell");
    assert.equal(shellKindOf("bash"), "posix");
  });
});

describe("evaluate: shell with params", () => {
  const lists = { allow: ["shell:git pull *"], deny: [] };
  it("git pull passes", () => {
    assert.equal(evaluate("bash", ["git pull origin main"], lists).decision, "allow");
  });
  it("git push asks", () => {
    assert.equal(evaluate("bash", ["git push origin main"], lists).decision, "ask");
  });
  it("empty resources never auto-allow", () => {
    assert.equal(evaluate("bash", [], lists).decision, "ask");
  });
});

describe("evaluate: shell scope covers bash and powershell", () => {
  const lists = { allow: ["shell:git status *"], deny: [] };
  it("powershell is gated by the same shell rules", () => {
    assert.equal(evaluate("powershell", ["git status"], lists).decision, "allow");
    assert.equal(evaluate("powershell", ["Remove-Item -Recurse *"], lists).decision, "ask");
  });
});

describe("evaluate: compound commands (one resource per sub-command)", () => {
  const lists = { allow: ["shell:git status *", "shell:ls *"], deny: ["shell:rm -rf *"] };
  it("allows only when EVERY sub-command is allowlisted", () => {
    assert.equal(evaluate("bash", splitCommands("git status && ls -la"), lists).decision, "allow");
  });
  it("one allowed part must not let a non-allowed part through", () => {
    assert.equal(
      evaluate("bash", splitCommands("git status && git push origin main"), lists).decision,
      "ask",
    );
  });
  it("ANY denied sub-command blocks the whole command", () => {
    assert.equal(evaluate("bash", splitCommands("ls; rm -rf /tmp/x"), lists).decision, "deny");
  });
});

describe("evaluate: uncovered (what made the call ask)", () => {
  const lists = { allow: ["shell:git status *", "shell:ls *", "edit:src/*"], deny: [] };
  it("lists only the sub-commands without an allow rule", () => {
    const verdict = evaluate("bash", splitCommands("git status && npm publish && ls -la && make"), lists);
    assert.deepEqual(verdict.uncovered, ["npm publish", "make"]);
  });
  it("lists the redirecting sub-command even though a rule covers it", () => {
    assert.deepEqual(evaluate("bash", splitCommands("git status && ls > out.txt"), lists).uncovered, ["ls > out.txt"]);
    assert.deepEqual(evaluate("bash", splitCommands("ls <<EOF\nx\nEOF"), lists).uncovered?.length, 1);
  });
  it("forceAsk reports every resource", () => {
    assert.deepEqual(evaluate("write", ["/etc/x"], lists, { forceAsk: true }).uncovered, ["/etc/x"]);
  });
  it("is absent when nothing asks", () => {
    assert.equal(evaluate("bash", ["git status"], lists).uncovered, undefined);
  });
});

describe("evaluate: shell redirections always ask", () => {
  const lists = { allow: ["shell:echo *", "shell:cat *", "shell:npm *"], deny: ["shell:rm -rf *"] };
  it("asks for every redirection form even on allowlisted commands", () => {
    for (const command of [
      "echo x > file",
      "echo x >> file",
      "cat a 2> err.log",
      "npm test &> out.log",
      "echo x >| file",
    ]) {
      assert.equal(evaluate("bash", [command], lists).decision, "ask", command);
    }
  });
  it("asks when only one sub-command of a compound command redirects", () => {
    assert.equal(evaluate("bash", splitCommands("echo hi && cat a > b"), lists).decision, "ask");
  });
  it("still allows the same commands without redirection", () => {
    assert.equal(evaluate("bash", ["echo x"], lists).decision, "allow");
  });
  it("cannot be allowlisted away, but the denylist still wins", () => {
    assert.equal(evaluate("bash", ["echo x > file"], { allow: ["shell:*"], deny: [] }).decision, "ask");
    assert.equal(evaluate("bash", ["rm -rf /x > log"], lists).decision, "deny");
  });
});

describe("evaluate: harmless redirections do not ask", () => {
  const lists = { allow: ["shell:git status *", "shell:npm run check *", "shell:echo"], deny: ["shell:rm *"] };
  const decide = (command: string, tool = "bash") =>
    evaluate(tool, splitCommands(command, shellKindOf(tool)), lists).decision;

  it("fd duplication and /dev/null are judged as the bare command", () => {
    for (const command of [
      "git status 2>&1",
      "git status >&2",
      "git status >&-",
      "git status 2>/dev/null",
      "git status > /dev/null 2>&1",
      "git status &>/dev/null",
      "git status >>/dev/null",
      "npm run check 2>&1 | git status",
    ]) {
      assert.equal(decide(command), "allow", command);
    }
  });
  it("the stripped command is what rules match, so an exact rule still hits", () => {
    assert.equal(decide("echo 2>&1"), "allow"); // rule "shell:echo" has no wildcard
    assert.equal(decide("rm -rf x 2>&1"), "deny");
    assert.equal(decide("rm -rf x >/dev/null"), "deny");
  });
  // Regression: in `tmp2>/dev/null` the `2` is part of the file name, not a file descriptor.
  it("a digit glued to a word stays with the word", () => {
    const exact = { allow: ["shell:rm -rf tmp", "shell:git add file"], deny: [] };
    assert.equal(evaluate("bash", ["rm -rf tmp2>/dev/null"], exact).decision, "ask");
    assert.equal(evaluate("bash", ["git add file2>&1"], exact).decision, "ask");
    assert.equal(evaluate("bash", ["rm -rf tmp 2>/dev/null"], exact).decision, "allow");
    assert.equal(stripHarmlessRedirections("rm -rf tmp2>/dev/null", "posix"), "rm -rf tmp2");
    assert.equal(stripHarmlessRedirections("git add file2>&1", "posix"), "git add file2");
    assert.equal(stripHarmlessRedirections("Remove-Item tmp2>$null", "powershell"), "Remove-Item tmp2");
  });
  it("anything that can reach a file still asks", () => {
    for (const command of [
      "git status > out.txt",
      "git status 2>&1>out.txt",
      "git status >/dev/null>out.txt",
      "git status >/dev/null.txt",
      "git status >/dev/nullx",
      "git status >/dev/null/../../tmp/x",
      "git status 2>&1file",
      "git status >&file",
      "git status >& file",
      "git status >&2 >out.txt",
      "git status >(tee out.txt)",
    ]) {
      assert.equal(decide(command), "ask", command);
    }
  });
  it("a command chained after a harmless redirection is still checked on its own", () => {
    assert.equal(decide("git status 2>&1 && cat x"), "ask"); // `cat` is not allowlisted here
    assert.equal(decide("git status >/dev/null& rm x"), "deny");
  });
  it("powershell: 2>&1 and $null", () => {
    for (const command of ["git status 2>&1", "git status *>$null", "git status 2>$null", "git status > $null"]) {
      assert.equal(decide(command, "powershell"), "allow", command);
    }
    for (const command of ["git status >$nullx", "git status 2>$null>out.txt", "git status > out.txt"]) {
      assert.equal(decide(command, "powershell"), "ask", command);
    }
  });
  it("helpers", () => {
    assert.equal(stripHarmlessRedirections("ls -la 2>&1", "posix"), "ls -la");
    assert.equal(stripHarmlessRedirections("ls 2>/dev/null -la", "posix"), "ls -la");
    assert.equal(hasRedirection("ls 2>&1", "posix"), false);
    assert.equal(hasRedirection("ls > f", "posix"), true);
    assert.equal(hasRedirection("ls 2>&1 > f", "posix"), true);
  });
});

describe("evaluate: compound-command keywords do not hide the command", () => {
  const deny: { allow: string[]; deny: string[] } = { allow: [], deny: ["shell:rm *"] };
  const decide = (command: string, lists = deny) => evaluate("bash", splitCommands(command), lists).decision;

  // Regression: `do rm -rf x` is the segment text, so a deny on `rm *` used to miss it.
  it("deny rules see the command behind do/then/else/while/{/!/time", () => {
    for (const command of [
      "for i in 1 2; do rm -rf x; done",
      "if true; then rm x; fi",
      "if false; then :; else rm x; fi",
      "while rm x; do :; done",
      "until rm x; do :; done",
      "{ rm x; }",
      "! rm x",
      "time rm x",
      "if a; then b; elif rm x; then c; fi",
    ]) {
      assert.equal(decide(command), "deny", command);
    }
  });
  it("allow rules cannot be satisfied by the keyword alone (`do *` is not a free pass)", () => {
    const lists = { allow: ["shell:for *", "shell:do *", "shell:done *", "shell:then *"], deny: [] };
    assert.equal(decide("for i in 1; do rm -rf /; done", lists), "ask");
    assert.equal(decide("if true; then rm x; fi", lists), "ask");
  });
  it("a loop over allowlisted commands runs without asking", () => {
    const lists = { allow: ["shell:cat *", "shell:ls *", "shell:test *"], deny: [] };
    assert.equal(decide("for f in a b; do cat $f; done", lists), "allow");
    assert.equal(decide("for f in $(ls); do cat $f; done", lists), "allow");
    assert.equal(decide("if test -f x; then cat x; else ls; fi", lists), "allow");
    assert.equal(decide("for f in a b; do cat $f; rm $f; done", lists), "ask");
  });
  it("a loop header cannot smuggle a command: substitutions are split out, redirections ask", () => {
    const lists = { allow: ["shell:cat *"], deny: [] };
    assert.equal(decide("for f in $(rm x); do cat $f; done", lists), "ask");
    assert.equal(decide("for f in a > out; do cat $f; done", lists), "ask");
    assert.equal(decide("for i in 1; do cat x; done > out", lists), "ask");
  });
  it("normalizeShellSegment", () => {
    assert.equal(normalizeShellSegment("do rm x", "posix"), "rm x");
    assert.equal(normalizeShellSegment("then ! time rm x 2>&1", "posix"), "rm x");
    assert.equal(normalizeShellSegment("done", "posix"), "");
    assert.equal(normalizeShellSegment("for f in a b", "posix"), "");
    assert.equal(normalizeShellSegment("done > out", "posix"), "done > out");
    assert.equal(normalizeShellSegment("doctor x", "posix"), "doctor x"); // needs whitespace after the keyword
    assert.equal(normalizeShellSegment("do rm x", "powershell"), "do rm x"); // posix reserved words only
  });
});

describe("evaluate: heredocs and here-strings always ask", () => {
  const lists = { allow: ["shell:cat *", "shell:ls *", "shell:echo *"], deny: ["shell:rm -rf *"] };
  it("a heredoc body cannot hide commands from the allowlist", () => {
    // The body is inert for the shell, but the splitter cannot tell where it ends.
    const command = "cat <<'EOF'\nls x'\nEOF\nrm -rf 'y'";
    assert.equal(evaluate("bash", splitCommands(command), lists).decision, "ask");
    assert.equal(evaluate("bash", ["cat <<EOF"], lists).decision, "ask");
  });
  it("cannot be allowlisted away, but the denylist still wins", () => {
    assert.equal(evaluate("bash", ["cat <<EOF"], { allow: ["shell:*"], deny: [] }).decision, "ask");
    assert.equal(evaluate("bash", ["rm -rf x <<EOF"], lists).decision, "deny");
  });
  it("powershell here-strings ask, plain quoting does not", () => {
    assert.equal(evaluate("powershell", splitCommands("echo @'\nls x'\n'@\nrm -rf 'y'", "powershell"), lists).decision, "ask");
    assert.equal(evaluate("powershell", ["echo 'a'"], lists).decision, "allow");
    assert.equal(evaluate("powershell", ["echo @\"a\"@"], lists).decision, "ask");
  });
  it("hasHeredoc is dialect-aware", () => {
    assert.equal(hasHeredoc("cat <<EOF", "posix"), true);
    assert.equal(hasHeredoc("cat <<EOF", "powershell"), false);
    assert.equal(hasHeredoc("echo @'", "powershell"), true);
    assert.equal(hasHeredoc("echo @'", "posix"), false);
    assert.equal(hasHeredoc("echo hi < file", "posix"), false);
  });
});

describe("evaluate: edit scope covers edit and write", () => {
  const lists = { allow: ["edit:docs/*"], deny: ["edit:docs/secret/*"] };
  it("allows matching paths, asks otherwise", () => {
    assert.equal(evaluate("edit", ["docs/readme.md"], lists).decision, "allow");
    assert.equal(evaluate("write", ["docs/readme.md"], lists).decision, "allow");
    assert.equal(evaluate("edit", ["src/index.ts"], lists).decision, "ask");
  });
  it("deny wins inside an allowed folder", () => {
    assert.equal(evaluate("write", ["docs/secret/key.txt"], lists).decision, "deny");
  });
  it("bare `edit` allows every file edit", () => {
    assert.equal(evaluate("edit", ["anything"], { allow: ["edit"], deny: [] }).decision, "allow");
  });
});

describe("evaluate: denylist wins", () => {
  const lists = { allow: ["shell:npm *"], deny: ["shell:npm publish *"] };
  it("npm publish denied even if broadly allowed", () => {
    assert.equal(evaluate("bash", ["npm publish --access public"], lists).decision, "deny");
  });
  it("npm test allowed", () => {
    assert.equal(evaluate("bash", ["npm test"], lists).decision, "allow");
  });
});

describe("evaluate: mcp per-server and per-tool", () => {
  it("docs server allowed, db server asks", () => {
    const lists = { allow: ["mcp:docs-mcp-server"], deny: [] };
    assert.equal(evaluate("mcp__docs_mcp_server__fetch_url", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__postgres_mcp__query", [], lists).decision, "ask");
  });
  it("denied server blocks", () => {
    const lists = { allow: [], deny: ["mcp:postgres-mcp"] };
    assert.equal(evaluate("mcp__postgres_mcp__query", [], lists).decision, "deny");
  });
  it("matches whole server names only, not loose prefixes", () => {
    const lists = { allow: ["mcp:docs"], deny: [] };
    assert.equal(evaluate("mcp__docs__fetch", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__docs_mcp_server__fetch_url", [], lists).decision, "ask");
  });
  it("supports wildcard server patterns", () => {
    const lists = { allow: ["mcp:docs-*"], deny: [] };
    assert.equal(evaluate("mcp__docs_mcp_server__fetch_url", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__postgres_mcp__query", [], lists).decision, "ask");
  });
  it("mcpPartsOf extracts server and tool segments", () => {
    assert.deepEqual(mcpPartsOf("mcp__my_server__ping"), { server: "my_server", tool: "ping" });
    assert.deepEqual(mcpPartsOf("mcp__my-server__ping-tool"), { server: "my_server", tool: "ping-tool" });
    assert.deepEqual(mcpPartsOf("mcp__db__query__sub"), { server: "db", tool: "query__sub" });
    assert.equal(mcpPartsOf("read"), null);
    assert.equal(mcpPartsOf("mcp__invalid"), null);
    assert.equal(mcpPartsOf("mcp____tool"), null);
    assert.equal(mcpPartsOf("mcp__srv__"), null);
  });
  it("specific tool allowed on a server", () => {
    const lists = { allow: ["mcp:github:search_repos"], deny: [] };
    assert.equal(evaluate("mcp__github__search_repos", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__github__delete_repo", [], lists).decision, "ask");
  });
  it("wildcard tool pattern on a server", () => {
    const lists = { allow: ["mcp:github:search_*"], deny: [] };
    assert.equal(evaluate("mcp__github__search_repos", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__github__search_code", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__github__delete_repo", [], lists).decision, "ask");
  });
  it("server pattern combined with tool pattern", () => {
    const lists = { allow: ["mcp:*-server:get_*"], deny: [] };
    assert.equal(evaluate("mcp__api_server__get_user", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__api_server__post_user", [], lists).decision, "ask");
    assert.equal(evaluate("mcp__db_client__get_user", [], lists).decision, "ask");
  });
  it("wildcard server with specific tool pattern", () => {
    const lists = { allow: ["mcp:*:read_*"], deny: [] };
    assert.equal(evaluate("mcp__srv1__read_all", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__srv2__read_all", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__srv1__write_all", [], lists).decision, "ask");
  });
  it("normalizes hyphens in tool pattern to match Pi tool naming", () => {
    const lists = { allow: ["mcp:github:search-repos"], deny: [] };
    assert.equal(evaluate("mcp__github__search_repos", [], lists).decision, "allow");
  });
  it("rules may use the tool's real name: Pi turns every non-word character into _", () => {
    assert.equal(evaluate("mcp__srv__search_repos", [], { allow: ["mcp:srv:search.repos"], deny: [] }).decision, "allow");
    // A deny written with the documented name must still hard-block (not just ask).
    assert.equal(evaluate("mcp__srv__delete_all", [], { allow: ["mcp:srv"], deny: ["mcp:srv:delete.all"] }).decision, "deny");
    assert.equal(evaluate("mcp__srv__rm_rf", [], { allow: [], deny: ["mcp:srv:rm/rf"] }).decision, "deny");
    assert.equal(evaluate("mcp__srv__delete_all", [], { allow: ["mcp:srv"], deny: ["mcp:srv:delete.*"] }).decision, "deny");
  });
  it("tool rules never leak to other servers or non-MCP tools", () => {
    const lists = { allow: ["mcp:github:search_*"], deny: [] };
    assert.equal(evaluate("mcp__gitlab__search_code", [], lists).decision, "ask");
    assert.equal(evaluate("bash", ["search_code"], lists).decision, "ask");
  });
  it("a trailing or leading colon degrades to a wildcard on that side", () => {
    assert.equal(evaluate("mcp__a__b", [], { allow: ["mcp:a:"], deny: [] }).decision, "allow");
    assert.equal(evaluate("mcp__a__b", [], { allow: ["mcp::b"], deny: [] }).decision, "allow");
    assert.equal(evaluate("mcp__a__c", [], { allow: ["mcp::b"], deny: [] }).decision, "ask");
  });
  it("explicit whole-server wildcard behaves like bare server pattern", () => {
    const lists = { allow: ["mcp:github:*"], deny: [] };
    assert.equal(evaluate("mcp__github__search_repos", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__github__delete_repo", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__gitlab__search_repos", [], lists).decision, "ask");
  });
  it("bare mcp rule allows all MCP tools", () => {
    const lists = { allow: ["mcp"], deny: [] };
    assert.equal(evaluate("mcp__github__any_tool", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__other__other_tool", [], lists).decision, "allow");
  });
  it("specific tool deny overrides whole server allow", () => {
    const lists = {
      allow: ["mcp:github"],
      deny: ["mcp:github:delete_*", "mcp:github:drop_*"],
    };
    assert.equal(evaluate("mcp__github__search_repos", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__github__delete_repo", [], lists).decision, "deny");
    assert.equal(evaluate("mcp__github__drop_table", [], lists).decision, "deny");
  });
  it("wildcard tool deny overrides specific server allow", () => {
    const lists = {
      allow: ["mcp:github"],
      deny: ["mcp:*:dangerous_*"],
    };
    assert.equal(evaluate("mcp__github__safe_call", [], lists).decision, "allow");
    assert.equal(evaluate("mcp__github__dangerous_call", [], lists).decision, "deny");
  });
});

describe("evaluate: generic fallback for other tools", () => {
  it("whole-action rules cover extension tools", () => {
    assert.equal(evaluate("my-tool", [], { allow: ["my-tool"], deny: [] }).decision, "allow");
    assert.equal(evaluate("my-tool", [], { allow: [], deny: ["my-tool"] }).decision, "deny");
  });
  it("unlisted tools ask", () => {
    assert.equal(evaluate("my-tool", [], none).decision, "ask");
  });
});

describe("evaluate: forceAsk", () => {
  const lists = { allow: ["edit:*"], deny: ["edit:secret/*"] };
  it("asks even when allowlisted", () => {
    assert.equal(evaluate("write", ["x"], lists, { forceAsk: true }).decision, "ask");
  });
  it("deny still wins", () => {
    assert.equal(evaluate("write", ["secret/x"], lists, { forceAsk: true }).decision, "deny");
  });
  it("applies to the calling tool name, not only to the shared edit scope", () => {
    assert.equal(evaluate("write", ["x"], { allow: [], deny: ["write"] }, { forceAsk: true }).decision, "deny");
  });
});

describe("evaluate: safe passthrough and unmapped ask", () => {
  it("read-only tools are never touched", () => {
    for (const tool of [
      "read",
      "grep",
      "find",
      "ls",
      "question",
      "codemode",
      "tool_search",
      "list_mcp_resources",
      "list_mcp_resource_templates",
      "read_mcp_resource",
    ]) {
      assert.equal(evaluate(tool, ["whatever"], none).decision, "passthrough", tool);
    }
  });
  it("the denylist overrides passthrough", () => {
    assert.equal(evaluate("read", ["secret"], { allow: [], deny: ["read"] }).decision, "deny");
  });
  it("unmapped gated tools ask", () => {
    assert.equal(evaluate("bash", ["git push"], none).decision, "ask");
    assert.equal(evaluate("edit", ["file.txt"], none).decision, "ask");
  });
});
