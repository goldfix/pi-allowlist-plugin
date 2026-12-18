import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ALLOW,
  buildStatusReport,
  ensureGlobalConfigFile,
  formatStatusReport,
  globalConfigPath,
  loadConfig,
  lintRules,
  loadFileConfig,
  mergeFileConfigs,
  projectConfigPath,
  resolveConfig,
  saveProjectRules,
} from "../extensions/allowlist-gate/config.ts";
import { evaluate, shellKindOf, splitCommands } from "../extensions/allowlist-gate/policy.ts";

describe("resolveConfig", () => {
  it("applies minimal defaults", () => {
    const config = resolveConfig({});
    assert.equal(config.enabled, true);
    assert.ok(config.allow.includes("shell:git status *"));
    assert.ok(config.allow.includes("shell:wc *"));
    assert.ok(config.allow.includes("shell:grep *"));
    assert.ok(config.allow.includes("shell:tail *"));
    assert.ok(config.allow.includes("mcp:docs-mcp-server"));
    assert.deepEqual(config.deny, []);
  });
  it("defaults cover read-only git, text inspection and PowerShell basics, but not their dangerous flags", () => {
    const decide = (command: string, tool = "bash") =>
      evaluate(tool, splitCommands(command, shellKindOf(tool)), { allow: DEFAULT_ALLOW, deny: [] }).decision;
    for (const command of [
      "git show HEAD~1", "git blame f", "git ls-files", "git rev-parse HEAD", "git branch --show-current", "git remote -v",
      "head -5 f", "cut -d, -f1 f", "diff a b", "jq . f.json", "date", "date +%F", "cd src && ls",
      "[ -f a ] && cat a", "for f in a b; do cat $f; done",
    ]) {
      assert.equal(decide(command), "allow", command);
    }
    assert.equal(decide("Get-ChildItem -Recurse | Select-String foo", "powershell"), "allow");
    for (const command of [
      "date -s 2020-01-01", "git branch -D x", "git remote add o u", "sort -o f f", "sed -i s/a/b/ f",
      "sed -n 'w out' f", "for f in a; do rm $f; done", "cd src && rm x",
    ]) {
      assert.equal(decide(command), "ask", command);
    }
  });
  it("defaults never auto-allow commands that can write or run other programs", () => {
    // `find -exec/-delete`; Pi's own read-only `find` tool needs no shell rule.
    assert.ok(!DEFAULT_ALLOW.some((rule) => /^shell:(find|xargs|sudo|env|bash|sh|eval)\b/.test(rule)));
    assert.deepEqual(lintRules({ allow: DEFAULT_ALLOW, deny: [] }), []);
  });
  it("keeps explicit lists as-is", () => {
    const config = resolveConfig({ allow: ["shell:git pull *"], deny: ["shell:rm -rf *"], enabled: false });
    assert.deepEqual(config.allow, ["shell:git pull *"]);
    assert.deepEqual(config.deny, ["shell:rm -rf *"]);
    assert.equal(config.enabled, false);
  });
  it("accepts a string with one rule per line, never splitting on commas", () => {
    const config = resolveConfig({ allow: "shell:a *\r\nshell:cut -d, -f1 *\n\n  shell:c *  " });
    assert.deepEqual(config.allow, ["shell:a *", "shell:cut -d, -f1 *", "shell:c *"]);
  });
  it("explicit empty allow disables defaults", () => {
    assert.deepEqual(resolveConfig({ allow: [] }).allow, []);
  });
  it("parses the enabled flag, coercing non-boolean junk to the default", () => {
    assert.equal(resolveConfig({ enabled: false }).enabled, false);
    assert.equal(resolveConfig({ enabled: "off" }).enabled, false);
    assert.equal(resolveConfig({ enabled: "garbage" }).enabled, true);
  });
});

describe("mergeFileConfigs", () => {
  it("project lists replace wholesale, missing keys fall back to global", () => {
    const merged = mergeFileConfigs(
      { allow: ["shell:a *"], deny: ["shell:x *"], enabled: true },
      { allow: ["shell:b *"] },
    );
    assert.deepEqual(merged.allow, ["shell:b *"]);
    assert.deepEqual(merged.deny, ["shell:x *"]);
    assert.equal(merged.enabled, true);
  });
});

describe("loadFileConfig", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "allowlist-config-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  it("returns an empty config for missing files", () => {
    assert.deepEqual(loadFileConfig(join(dir, "nope.json")), { config: {} });
  });
  it("fails safe (nothing auto-allowed) and warns on invalid JSON or non-objects", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{oops");
    const broken = loadFileConfig(bad);
    assert.deepEqual(broken.config, { allow: [] });
    assert.match(broken.warning ?? "", /cannot be read/);
    const list = join(dir, "list.json");
    writeFileSync(list, "[]");
    const notObject = loadFileConfig(list);
    assert.deepEqual(notObject.config, { allow: [] });
    assert.match(notObject.warning ?? "", /must be an object/);
  });
  it("loads plain objects", () => {
    const file = join(dir, "ok.json");
    writeFileSync(file, JSON.stringify({ allow: ["shell:a *"], enabled: false }));
    assert.deepEqual(loadFileConfig(file), { config: { allow: ["shell:a *"], enabled: false } });
  });
});

describe("loadConfig", () => {
  let agentDir: string;
  let cwd: string;
  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "allowlist-agent-"));
    cwd = mkdtempSync(join(tmpdir(), "allowlist-proj-"));
  });
  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const load = (projectTrusted: boolean) => loadConfig({ cwd, agentDir, configDirName: ".pi", projectTrusted });
  const writeGlobal = (value: unknown) => {
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(globalConfigPath(agentDir), typeof value === "string" ? value : JSON.stringify(value));
  };
  const writeProject = (value: unknown) => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(projectConfigPath(cwd, ".pi"), JSON.stringify(value));
  };

  it("resolves paths under agent dir and .pi", () => {
    assert.equal(globalConfigPath(agentDir), join(agentDir, "extensions", "allowlist-gate.json"));
    assert.equal(projectConfigPath(cwd, ".pi"), join(cwd, ".pi", "allowlist-gate.json"));
  });
  it("falls back to defaults without files", () => {
    const config = load(true);
    assert.ok(config.allow.includes("shell:git status *"));
    assert.deepEqual(config.warnings, []);
  });
  it("merges global then project files over defaults", () => {
    writeGlobal({ allow: ["shell:global *"] });
    writeProject({ deny: ["shell:nope *"] });
    const config = load(true);
    assert.deepEqual(config.allow, ["shell:global *"]);
    assert.deepEqual(config.deny, ["shell:nope *"]);
  });
  it("project allow replaces global allow wholesale", () => {
    writeGlobal({ allow: ["shell:global *"] });
    writeProject({ allow: ["shell:local *"] });
    assert.deepEqual(load(true).allow, ["shell:local *"]);
  });
  it("ignores the project file when the project is not trusted, and says so", () => {
    writeGlobal({ allow: ["shell:global *"] });
    writeProject({ allow: ["shell:*"], enabled: false });
    const config = load(false);
    assert.deepEqual(config.allow, ["shell:global *"]);
    assert.equal(config.enabled, true);
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0], /not trusted/);
  });
  it("warns about path rules that use the shell-only trailing \" *\" shorthand", () => {
    writeProject({ allow: ["edit:tmp *"], deny: ["edit:src *"] });
    const config = load(true);
    assert.equal(config.warnings.length, 2);
    assert.match(config.warnings[0], /allow rule "edit:tmp \*".*edit:tmp\/\*/);
    assert.match(config.warnings[1], /deny rule "edit:src \*".*edit:src\/\*/);
  });
  it("does not warn about path rules that really use a separator", () => {
    writeProject({ allow: ["edit:tmp/*", "edit:tmp", "edit:*"], deny: [] });
    assert.deepEqual(load(true).warnings, []);
  });
  it("an invalid global file disables the defaults instead of widening access", () => {
    writeGlobal("{oops");
    const config = load(true);
    assert.deepEqual(config.allow, []);
    assert.equal(config.warnings.length, 1);
  });
});

describe("lintRules", () => {
  it("keeps usable rules quiet", () => {
    const quiet = [
      "shell:git pull *",
      "bash:git status *", // accepted spelling of the shell scope
      "powershell:Get-Item *",
      "edit:ok/*",
      "edit:*",
      "write:tmp/*", // accepted spelling of the edit scope
      "edit",
      "mcp:docs",
      "mcp:docs:*",
      "mcp:srv:get_*",
      "edit:My Docs/*", // a space that is not the trailing " *" is just part of the name
      "edit:my file *.txt",
      "mcp:my server", // Pi turns the space into "_" for names too
      "my-tool",
      "my-tool:*",
      "mcp__srv__tool", // exact Pi tool name
      "",
    ];
    assert.deepEqual(lintRules({ allow: quiet, deny: quiet }), []);
  });
  it("flags the shell-only \" *\" shorthand in non-shell scopes, in both lists", () => {
    const warnings = lintRules({ allow: ["edit:docs *"], deny: ["edit:*secret* *"] });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /^allow rule "edit:docs \*" never matches a file path/);
    assert.match(warnings[0], /edit:docs\/\*/);
    assert.match(warnings[1], /^deny rule "edit:\*secret\* \*"/);
    assert.match(lintRules({ allow: ["write:tmp *"], deny: [] })[0], /write:tmp\/\*/);
  });
  it("flags MCP and tool rules that do not do what they look like", () => {
    const warnings = lintRules({ allow: ["mcp:docs *", "my-tool:foo*", "mcp:a:b *"], deny: [] });
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /reads the space as "_".*did you mean "mcp:docs"\?/);
    assert.match(warnings[1], /yields no resources; use "my-tool"/);
    assert.match(warnings[2], /did you mean "mcp:a:b"\?/);
  });
  it("flags a rule that forgot its scope prefix, suggesting shell:", () => {
    const warnings = lintRules({ allow: ["git status *", "npm run build"], deny: ["rm -rf *"] });
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /^allow rule "git status \*" has no scope.*"shell:git status \*"/);
    assert.match(warnings[2], /^deny rule "rm -rf \*".*"shell:rm -rf \*"/);
  });
});

describe("ensureGlobalConfigFile", () => {
  let agentDir: string;
  const target = () => join(agentDir, "extensions", "allowlist-gate.json");
  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "allowlist-seed-"));
  });
  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });
  it("seeds a missing file with the built-in defaults", () => {
    assert.equal(ensureGlobalConfigFile(agentDir), undefined);
    const seeded = JSON.parse(readFileSync(target(), "utf-8")) as { allow: string[]; deny: string[] };
    assert.deepEqual(seeded.allow, DEFAULT_ALLOW);
    assert.deepEqual(seeded.deny, []);
  });
  it("leaves any existing file alone, however odd, however many times (upgrades, restarts)", () => {
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    // Old defaults, an explicit empty allowlist, an empty file and a broken one: all user-owned.
    for (const content of [
      JSON.stringify({ allow: ["shell:find *", "shell:ls *"], deny: ["shell:rm *"] }),
      '{ "allow": [] }',
      "",
      "{ not json",
    ]) {
      writeFileSync(target(), content);
      for (let i = 0; i < 3; i++) assert.equal(ensureGlobalConfigFile(agentDir), undefined);
      assert.equal(readFileSync(target(), "utf-8"), content);
    }
  });
  it("seeds a missing file once; later calls keep the user's edits", () => {
    ensureGlobalConfigFile(agentDir);
    const edited = readFileSync(target(), "utf-8").replace('"shell:ls *"', '"shell:mine *"');
    writeFileSync(target(), edited);
    ensureGlobalConfigFile(agentDir);
    assert.equal(readFileSync(target(), "utf-8"), edited);
  });
});

describe("formatStatusReport and buildStatusReport", () => {
  let agentDir: string;
  let cwd: string;
  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "allowlist-report-agent-"));
    cwd = mkdtempSync(join(tmpdir(), "allowlist-report-proj-"));
  });
  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("formatStatusReport formats clean text with all sections", () => {
    const report = formatStatusReport({
      enabled: true,
      projectTrusted: true,
      globalPath: "/agent/allowlist-gate.json",
      globalExists: true,
      projectPath: "/proj/.pi/allowlist-gate.json",
      projectExists: false,
      deny: [],
      allow: ["shell:git status *"],
      sessionApproved: ["bash git push origin main"],
      warnings: ["test warning"],
    });

    assert.match(report, /Allowlist Gate:\s*ENABLED/);
    assert.match(report, /Project trust:\s*Trusted/);
    assert.match(report, /Global:\s*\/agent\/allowlist-gate\.json/);
    assert.match(report, /Project:\s*\(none\)/);
    assert.match(report, /Deny rules \(0\):\n\s*\(none\)/);
    assert.match(report, /Allow rules \(1\):\n\s*- shell:git status \*/);
    assert.match(report, /Session approvals \(1\):\n\s*- bash git push origin main/);
    assert.match(report, /Warnings:\n\s*! test warning/);
  });

  it("formatStatusReport flags untrusted project and disabled state", () => {
    const report = formatStatusReport({
      enabled: false,
      projectTrusted: false,
      globalPath: "/agent/allowlist-gate.json",
      globalExists: false,
      projectPath: "/proj/.pi/allowlist-gate.json",
      projectExists: true,
      deny: ["shell:rm *"],
      allow: [],
    });

    assert.match(report, /Allowlist Gate:\s*DISABLED/);
    assert.match(report, /Project trust:\s*Untrusted \(project config ignored\)/);
    assert.match(report, /Global:\s*\/agent\/allowlist-gate\.json \(not found\)/);
    assert.match(report, /Project:\s*\/proj\/\.pi\/allowlist-gate\.json \(IGNORED: untrusted project\)/);
    assert.match(report, /Deny rules \(1\):\n\s*- shell:rm \*/);
    assert.match(report, /Allow rules \(0\):\n\s*\(none\)/);
    assert.match(report, /Session approvals \(0\):\n\s*\(none\)/);
    assert.doesNotMatch(report, /Warnings:/);
  });

  it("buildStatusReport resolves live files and attaches warnings", () => {
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(globalConfigPath(agentDir), JSON.stringify({ allow: ["shell:git status *"] }));

    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(projectConfigPath(cwd, ".pi"), JSON.stringify({ deny: ["shell:rm *"] }));

    const report = buildStatusReport({
      agentDir,
      cwd,
      configDirName: ".pi",
      projectTrusted: true,
      sessionApproved: ["write notes/todo.md"],
      seedWarning: "seeded global file",
    });

    assert.match(report, /Allowlist Gate:\s*ENABLED/);
    assert.match(report, /Project trust:\s*Trusted/);
    assert.match(report, /Deny rules \(1\)/);
    assert.match(report, /Allow rules \(1\)/);
    assert.match(report, /Session approvals \(1\)/);
    assert.match(report, /write notes\/todo\.md/);
    assert.match(report, /Warnings:\n\s*! seeded global file/);
  });
});

describe("saveProjectRules", () => {
  let agentDir: string;
  let cwd: string;
  const pPath = () => projectConfigPath(cwd, ".pi");
  const save = (...rules: string[]) => saveProjectRules({ cwd, agentDir, configDirName: ".pi", rules });
  const read = () => JSON.parse(readFileSync(pPath(), "utf-8")) as { enabled?: boolean; allow?: string[]; deny?: string[] };
  const writeGlobal = (value: unknown) => {
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(globalConfigPath(agentDir), JSON.stringify(value));
  };
  const writeProject = (content: string) => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(pPath(), content);
  };
  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "allowlist-save-agent-"));
    cwd = mkdtempSync(join(tmpdir(), "allowlist-save-proj-"));
  });
  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("seeds a missing project file with the effective global config plus the new rules", () => {
    writeGlobal({ enabled: true, allow: ["shell:custom *"], deny: ["shell:rm *"] });
    assert.equal(save("shell:a", "shell:b"), pPath());
    assert.deepEqual(read(), { enabled: true, allow: ["shell:custom *", "shell:a", "shell:b"], deny: ["shell:rm *"] });
  });

  it("never touches the global file, and seeds it when it is missing too", () => {
    save("shell:a");
    const seeded = JSON.parse(readFileSync(globalConfigPath(agentDir), "utf-8")) as { allow: string[] };
    assert.deepEqual(seeded.allow, DEFAULT_ALLOW);
    assert.deepEqual(read().allow, [...DEFAULT_ALLOW, "shell:a"]);
  });

  it("appends to an existing project allowlist, keeping its other keys, without duplicates", () => {
    writeProject(JSON.stringify({ enabled: false, allow: ["shell:existing *"], deny: ["shell:bad *"] }));
    save("shell:existing *", "shell:added *");
    assert.deepEqual(read(), { enabled: false, allow: ["shell:existing *", "shell:added *"], deny: ["shell:bad *"] });
  });

  it("a project file without `allow` inherits the GLOBAL allowlist, not the built-in defaults", () => {
    writeGlobal({ allow: ["shell:custom *"] });
    writeProject(JSON.stringify({ deny: ["shell:rm *"] }));
    save("shell:new");
    assert.deepEqual(read(), { deny: ["shell:rm *"], allow: ["shell:custom *", "shell:new"] });
  });

  it("refuses to overwrite a project file it cannot parse", () => {
    writeProject("{broken");
    assert.throws(() => save("shell:a"), /cannot be read/);
    assert.equal(readFileSync(pPath(), "utf-8"), "{broken");
  });

  it("leaves no temporary file behind", () => {
    save("shell:a");
    assert.deepEqual(readdirSync(join(cwd, ".pi")), ["allowlist-gate.json"]);
  });
});
