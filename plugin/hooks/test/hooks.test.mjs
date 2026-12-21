import { test } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Tests for the combined Stop-hook backstop (stop-gates.mjs).
 *
 * Hermetic: each run gets an isolated HOME (no developer ~/.claude/receipts.config.json
 * leaks in) and drives the real script over stdin - the exact contract Claude Code
 * invokes. Ports the python test suite 1:1, plus the regression cases for the anchored
 * status matching (a comment MENTIONING a status is not a close-out) and the combined
 * single-pass output.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, "..", "stop-gates.mjs");

const tu = (name, inp = {}) => ({ type: "tool_use", name, input: inp });

// Enforcement is OPT-IN: the gate acts only where a receipts.config.json exists (project walk-up
// or agent-home), so the driver writes a minimal project config by default and the fixtures
// exercise exactly what a configured repo gets (generic defaults, nothing tuned). Pass
// `projectConfig: null` for the zero-config case, `homeConfig` for the agent-home layer.
function runHook(events, { projectConfig = { version: 1 }, homeConfig } = {}) {
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "receipts-hook-"));
  const tp = path.join(td, "transcript.jsonl");
  fs.writeFileSync(tp, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const home = path.join(td, "home");
  fs.mkdirSync(home, { recursive: true });
  if (projectConfig) fs.writeFileSync(path.join(td, "receipts.config.json"), JSON.stringify(projectConfig));
  if (homeConfig) {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "receipts.config.json"), JSON.stringify(homeConfig));
  }
  const stdin = JSON.stringify({ transcript_path: tp, cwd: td, stop_hook_active: false });
  const out = execFileSync("node", [HOOK], {
    input: stdin, encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home },
  }).trim();
  return out ? JSON.parse(out) : null;
}

const NAV = tu("mcp__chrome__navigate", { url: "https://acme-staging.vercel.app/checkout" });
const SHOT = tu("mcp__chrome__screenshot");
const MERGE = tu("mcp__github__merge_pull_request", { pull_number: 1 });

// A live receipt as `receipts observe` emits it.
const liveReceipt = (over = {}) => ({
  schema: "receipts/live-receipt@1",
  probe: { kind: "cmd", spec: "curl -fsS https://acme-staging.vercel.app/api/orders/42" },
  expect: "\"status\":\\s*\"paid\"",
  observed: '{"status":"paid"}',
  met: true,
  artifact: { kind: "deploy-sha", id: "4e3c1a9", source: "gh api ...deployments" },
  generated_at: "2026-07-01T00:00:00.000Z",
  ...over,
});
// The REAL shape the marker lands in: `receipts observe`'s stdout captured into a Bash
// tool_result's text, then JSON-stringified into the JSONL line (so the marker's own JSON is
// escaped in the raw line). This is the extraction the hook must survive.
const liveResult = (over = {}) => ({
  type: "user",
  message: { role: "user", content: [ { type: "tool_result", tool_use_id: "toolu_obs",
    content: [ { type: "text", text: "LIVE-RECEIPT: " + JSON.stringify(liveReceipt(over)) + "\n" } ] } ] },
});

const blocks = (events, opts) => {
  const d = runHook(events, opts);
  assert.ok(d, "expected a block decision, hook was silent");
  assert.equal(d.decision, "block");
  return d;
};
const silent = (events, opts) => assert.equal(runHook(events, opts), null, "expected no block, hook fired");

// --------------------------------------------------- gate: tracker-agnostic close-out

test("notion close-out is detected", () => {
  blocks([tu("mcp__notion__notion-update-page", { properties: { Status: "Verified" } })]);
});

test("linear state=Done is detected", () => {
  blocks([tu("mcp__linear__update_issue", { state: "Done" })]);
});

test("jira transition to Resolved is detected", () => {
  blocks([tu("mcp__jira__transition_issue", { status: "Resolved" })]);
});

test("gh issue close is detected at a command boundary", () => {
  blocks([tu("Bash", { command: "gh issue close 42 -c 'fixed'" })]);
});

test("a close_issue tool is itself the fixed signal", () => {
  blocks([tu("mcp__github__close_issue", { issue_number: 42 })]);
});

test("over-fire guard: a priority update is not a close-out", () => {
  silent([tu("mcp__linear__update_issue", { priority: "high" })]);
});

test("verified close-out (binding + observation after the merge) is allowed", () => {
  silent([MERGE, NAV, SHOT, tu("mcp__linear__update_issue", { state: "Done" })]);
});

test("an honest downgrade is allowed", () => {
  silent([tu("mcp__linear__update_issue", { state: "Done", comment: "unverified-reasoned: cannot observe in CI" })]);
});

// --------------------------------------------- anchored statuses (the regression fix)

test("a comment MENTIONING a fixed status is not a close-out (anchored value match)", () => {
  // The old substring check (`status in serialized_input`) false-fired here: the status
  // appears inside a longer comment string, not as a status VALUE.
  silent([tu("mcp__notion__notion-update-page", {
    properties: { "Resolution Note": "reporter says this moved to Pending Retest earlier, checking" },
  })]);
});

test("a NESTED status value (Notion select shape) is still a close-out", () => {
  blocks([tu("mcp__notion__notion-update-page", {
    properties: { Status: { select: { name: "Pending Retest" } } },
  })]);
});

test("a batched verify (browser_batch navigate + screenshot) counts as binding + observation", () => {
  silent([
    MERGE,
    tu("mcp__chrome__browser_batch", {
      actions: [{ name: "navigate", url: "https://acme-staging.vercel.app/x" }, { name: "screenshot" }],
    }),
    tu("mcp__linear__update_issue", { state: "Done" }),
  ]);
});

test("a library config (sha_source: none) stands the deployed-build gate down", () => {
  silent(
    [tu("mcp__linear__update_issue", { state: "Done" })],
    { projectConfig: { version: 1, build: { sha_source: "none", platform: "none" } } }
  );
});

// ------------------------------------------------------ opt-in: the gate needs a config

test("zero-config (no receipts.config.json anywhere): an unverified close-out is NOT blocked", () => {
  // Installing the plugin must change nothing in a repo that never opted in - the rule the
  // SessionStart memory hook already follows. Before this, a fresh install blocked `gh issue
  // close` in every library repo on the machine for lacking deployed-build evidence.
  silent([MERGE, tu("mcp__linear__update_issue", { state: "Done" })], { projectConfig: null });
});

test("an agent-home config alone turns the gate on for every repo (the split topology)", () => {
  blocks([MERGE, tu("mcp__linear__update_issue", { state: "Done" })],
    { projectConfig: null, homeConfig: { version: 1 } });
});

// ------------------------------------------------------------- trajectory reminder

test("a loop close-out without an append gets the trajectory nudge (combined output)", () => {
  const d = blocks([tu("Skill", { skill: "gates" }), tu("mcp__linear__update_issue", { state: "Done" })]);
  assert.match(d.reason, /append_trajectory/, "the trajectory half fires");
  assert.match(d.reason, /moved to a fixed status/, "the verification half fires too");
  assert.match(d.reason, /--- also ---/, "both reasons carried in ONE decision");
});

test("no loop skill ran => no trajectory nudge (the gate may still fire)", () => {
  const d = blocks([tu("mcp__linear__update_issue", { state: "Done" })]);
  assert.ok(!/append_trajectory/.test(d.reason), "no trajectory text without a loop");
});

test("an append AFTER the close-out satisfies the reminder", () => {
  const d = runHook([
    tu("Skill", { skill: "gates" }),
    MERGE, NAV, SHOT,
    tu("mcp__linear__update_issue", { state: "Done" }),
    tu("mcp__trajectory-kb__append_trajectory", { repo: "x", outcome: "fixed" }),
  ]);
  assert.equal(d, null, "verified + recorded -> fully silent");
});

test("naming a loop skill as ARGS of another skill does not count as running it", () => {
  const d = runHook([
    tu("Skill", { skill: "code-review", args: "use the gates skill please" }),
    MERGE, NAV, SHOT,
    tu("mcp__linear__update_issue", { state: "Done" }),
  ]);
  assert.equal(d, null, "structural field match only - no false loop detection");
});

test("stop_hook_active short-circuits (never loop)", () => {
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "receipts-hook-"));
  const tp = path.join(td, "t.jsonl");
  fs.writeFileSync(tp, JSON.stringify(tu("mcp__linear__update_issue", { state: "Done" })) + "\n");
  fs.writeFileSync(path.join(td, "receipts.config.json"), JSON.stringify({ version: 1 })); // opted in
  const out = execFileSync("node", [HOOK], {
    input: JSON.stringify({ transcript_path: tp, cwd: td, stop_hook_active: true }),
    encoding: "utf8",
    env: { ...process.env, HOME: td, USERPROFILE: td },
  }).trim();
  assert.equal(out, "");
});

// ---------------------------------------------- anchored statuses: value decoration

test("an emoji/symbol-decorated status value is still a close-out (prefix tolerance)", () => {
  // Some trackers render the status pill INTO the value ("[x] Pending Retest",
  // "🔁 Pending Retest"). A non-word prefix must not defeat detection.
  blocks([tu("mcp__notion__notion-update-page", {
    properties: { Status: { select: { name: "🔁 Pending Retest" } } },
  })]);
});

test("a status value carrying a trailing note is still a close-out (suffix tolerance)", () => {
  blocks([tu("mcp__linear__update_issue", { state: "Pending Retest - awaiting tester" })]);
});

test("a WORD-prefixed value stays excluded (prose is not a status)", () => {
  silent([tu("mcp__notion__notion-update-page", {
    properties: { "Resolution Note": "will move to Pending Retest after the tester run" },
  })]);
});

// ------------------------------- trajectory exit tags: hyphen/space tolerance

test("exit-tag variants ('unverified reasoned', \"won't  fix\") still nudge the trajectory append", () => {
  const spaced = blocks([
    tu("Skill", { skill: "gates" }),
    tu("mcp__linear__update_issue", { comment: "closing: unverified reasoned, cannot drive the UI here" }),
  ]);
  assert.match(spaced.reason, /append_trajectory/, "space variant of a downgrade tag counts as a loop exit");
  const wontFix = blocks([
    tu("Skill", { skill: "gates" }),
    tu("mcp__linear__update_issue", { comment: "closing as won't  fix per triage" }),
  ]);
  assert.match(wontFix.reason, /append_trajectory/, "whitespace-run in won't fix still counts");
});

// -------------------------------------------------- live receipts (Phase 2 evidence)

test("a met:true, build-bound live receipt in the window satisfies binding+observation (silent)", () => {
  // The marker is embedded in a realistic JSONL-stringified Bash tool_result - the hook must
  // extract it from there, not from a tool_use.
  silent([MERGE, liveResult(), tu("mcp__linear__update_issue", { state: "Done" })]);
});

test("a met:FALSE live receipt is a FAILED observation -> block with the precise message", () => {
  const d = blocks([MERGE, liveResult({ met: false }), tu("mcp__linear__update_issue", { state: "Done" })]);
  assert.match(d.reason, /FAILED observation/, "the block names it a failed observation, not 'no evidence'");
  assert.match(d.reason, /not gone/i);
});

test("a live receipt with artifact.kind 'none' does NOT satisfy the binding (block)", () => {
  // met:true but unbound - it cannot prove it ran against the build that carries the commit (G3).
  const d = blocks([MERGE, liveResult({ artifact: { kind: "none", id: null, source: null } }),
    tu("mcp__linear__update_issue", { state: "Done" })]);
  assert.equal(d.decision, "block");
});

test("a live receipt BEFORE the shipping merge is out of window (block)", () => {
  const d = blocks([liveResult(), MERGE, tu("mcp__linear__update_issue", { state: "Done" })]);
  assert.equal(d.decision, "block");
});

// Strict evidence must come from the command that ran it, even when a transcript
// includes earlier command output inside a file read.
const strict = { projectConfig: { version: 1, agent: { evidence: "live-receipt" } } };
let callNumber = 0;
function completed(name, input, content = "ok", is_error = false) {
  const id = "call_" + (++callNumber);
  return [
    { type: "assistant", message: { role: "assistant", content: [{ ...tu(name, input), id }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } },
  ];
}
const stamp = seconds => new Date(Date.now() + seconds * 1000).toISOString();
const scope = { repo: "example/shop", pr: "42", issue: "shop-7", environment: "staging" };
const release = (over = {}) => completed("Bash", { command: "./deploy stage release" },
  "RELEASE-SCOPE: " + JSON.stringify({ stage: "release", ...scope, sha: "4e3c1a9", at: stamp(-60), ...over }));
const observe = (over = {}) => completed("Bash", { command: "receipts observe --cmd ./probe --sha 4e3c1a9 --expect paid" },
  [{ type: "text", text: "LIVE-RECEIPT: " + JSON.stringify(liveReceipt({ generated_at: stamp(-20), ...over })) }], over.met === false);
const move = (id = "SHOP-7", state = "Done", ...result) =>
  completed("mcp__linear__update_issue", { id, state }, ...result);

test("STRICT mode (agent.evidence: live-receipt): heuristic navigate+screenshot no longer satisfies", () => {
  const d = blocks(
    [MERGE, NAV, SHOT, tu("mcp__linear__update_issue", { state: "Done" })],
    { projectConfig: { version: 1, agent: { evidence: "live-receipt" } } },
  );
  assert.match(d.reason, /receipts observe/, "the block tells the agent the exact command to run");
  assert.match(d.reason, /machine-validated/i);
});

test("STRICT mode: a valid live receipt satisfies the gate (silent)", () => {
  silent(
    [MERGE, ...observe(), ...move()],
    { projectConfig: { version: 1, agent: { evidence: "live-receipt" } } },
  );
});

test("STRICT mode: a met:false live receipt blocks with the failed-probe message", () => {
  const d = blocks(
    [MERGE, ...observe({ met: false }), ...move()],
    { projectConfig: { version: 1, agent: { evidence: "live-receipt" } } },
  );
  assert.match(d.reason, /met:false|NOT gone/i);
});

test("strict mode rejects archived text, unmatched results and evidence outside the merge window", () => {
  const [use, result] = observe();
  const saved = result.message.content[0].content;
  for (const cmd of ["cat old.json", "echo receipts observe", "receipts observe --cmd ./probe && cat old.json"]) {
    blocks([...completed("Bash", { command: cmd }, saved), ...move()], strict);
  }
  blocks([...completed("Read", {}, saved), ...move()], strict);
  blocks([...completed("Read", {}, [use, result]), ...move()], strict);
  blocks([use, ...move(), result], strict);
  blocks([use, observe()[1], ...move()], strict);
  blocks([...observe(), MERGE, ...move()], strict);
  blocks([...observe(), ...observe({ met: false }), ...move()], strict);
  blocks([...observe({ artifact: { kind: "deploy-sha", id: "" } }), ...move()], strict);
  silent([...observe(), ...move(), MERGE], strict);
});

test("strict mode binds standalone scoped probes to the actual issue and checks all close-outs", () => {
  silent([...observe(scope), ...move()], strict);
  blocks([...observe(scope), ...move("shop-8")], strict);
  blocks([...move("shop-8"), ...observe(scope), ...move()], strict);
  blocks([...observe(scope), ...move("shop-7", "Done"), ...move("shop-7", "Open"), ...move()], strict);
  blocks([...observe(scope), ...completed("Bash", { command: "gh issue close 8" })], strict);
  silent([...observe({ ...scope, issue: "8" }), ...completed("Bash", { command: "gh issue close 8" })], strict);
});

test("GitHub issue numbers are local to their repository, including reopen events", () => {
  const close = repo => completed("mcp__github__issue_write", {
    method: "update", owner: "example", repo, issue_number: 8, state: "closed",
  });
  const bash = command => completed("Bash", { command });
  const proof = observe({ ...scope, issue: "8" });
  silent([...proof, ...close("shop")], strict);
  blocks([...proof, ...close("blog")], strict);
  blocks([...proof, ...close("blog"), ...close("shop")], strict);
  blocks([...proof, ...bash("gh -R example/blog issue close 8")], strict);
  silent([...proof, ...bash("gh issue close 8 --repo example/shop")], strict);
  blocks([...proof, ...close("shop"), ...bash("gh issue reopen 8 --repo example/shop"), ...close("shop")], strict);
  blocks([...close("shop"), ...bash("gh issue reopen 8 --repo example/blog")], strict);
});

test("strict GitHub closes keep quoted repository options distinct from comment text", () => {
  const bash = command => completed("Bash", { command });
  const proof = observe({ ...scope, issue: "8" });
  blocks([...proof, ...bash("gh issue close 8 --repo 'example/blog'")], strict);
  blocks([...proof, ...bash('gh -R "example/blog" issue close 8')], strict);
  blocks([...proof, ...bash('gh issue close 8 --repo "$repo"')], strict);
  silent([...proof, ...bash("gh issue close -c 'see --repo example/blog' --repo='Example/Shop' 8")], strict);
  silent([...observe(), ...bash("gh issue close 8")], strict);
});

test("strict GitHub closes by URL or flag-first argument require the registered scope", () => {
  const ticket = { ...scope, issue: "8" };
  const bash = command => completed("Bash", { command });
  for (const command of ["gh issue close https://github.com/example/shop/issues/8",
    "gh issue close --repo example/shop 8", 'gh issue close -R "example/shop" --reason completed 8']) {
    blocks([...release(ticket), ...observe(), ...bash(command)], strict);
    silent([...release(ticket), ...observe(ticket), ...bash(command)], strict);
  }
  blocks([...release(ticket), ...observe(), ...bash('gh issue close 8 --repo "$repo"')], strict);
  blocks([...observe(ticket), ...bash("gh issue close https://github.com/example/blog/issues/8 -R example/shop")], strict);
});

test("strict GitHub reopens share their repository and issue with MCP closes", () => {
  const close = () => completed("mcp__github__issue_write", {
    method: "update", owner: "example", repo: "shop", issue_number: 8, state: "closed",
  });
  const proof = observe({ ...scope, issue: "8" });
  for (const command of ["gh issue reopen -R 'example/shop' 8", "gh issue reopen https://github.com/example/shop/issues/8"])
    blocks([...proof, ...close(), ...completed("Bash", { command }), ...close()], strict);
  silent([...proof, ...close(), ...completed("Bash", { command: "gh issue reopen 8 -R 'example/blog'" }), ...close()], strict);
});

test("strict standalone evidence uses observation time, with failures winning ties", () => {
  const at = stamp(-10);
  const failed = observe({ generated_at: at, met: false });
  const tied = observe({ generated_at: at });
  const newer = observe({ generated_at: stamp(-5), artifact: { kind: "pkg-version", id: "1.0.1" } });
  blocks([...failed, ...observe({ generated_at: stamp(-20) }), ...move()], strict);
  blocks([...failed, ...tied, ...move()], strict);
  blocks([...tied, ...failed, ...move()], strict);
  silent([...failed, ...newer, ...move()], strict);
  silent([...newer, ...failed, ...move()], strict);
});

test("a malformed standalone artifact or a failed producer cannot supply strict evidence", () => {
  for (const wrong of [{ probe: null }, { artifact: { kind: "unknown", id: "invalid" } }, { generated_at: "invalid" }])
    blocks([...observe(wrong), ...move()], strict);
  const [use, result] = observe();
  result.message.content[0].is_error = true;
  blocks([use, result, ...move()], strict);
  silent([...observe({ expect: null, observed: "", artifact: { kind: "pkg-version", id: "1.0.0" } }), ...move()], strict);
});

test("every registered case needs fresh, matching proof before its issue closes", () => {
  const prod = { ...scope, pr: "45", environment: "production" };
  const staging = [...release(), ...observe(scope)];
  silent([...staging, ...move()], strict);
  blocks([...release(), ...observe(), ...move()], strict);
  blocks([...staging, ...release(prod), ...move()], strict);
  silent([...staging, ...release(prod), ...observe(prod), ...move()], strict);
  blocks([...staging, ...release({ sha: "fffffff" }), ...move()], strict);
  for (const wrong of [{ repo: "other/shop" }, { pr: "43" }, { issue: "shop-8" },
    { environment: "production" }, { artifact: { kind: "deploy-sha", id: "fffffff" } },
    { generated_at: stamp(-80) }, { generated_at: stamp(120) }, { probe: null }, { expect: null }, { observed: " " }]) {
    blocks([...release(), ...observe({ ...scope, ...wrong }), ...move()], strict);
  }
});

test("strict mode uses the latest observation time and invalidates proof on a successful reopen", () => {
  const proof = [...release(), ...observe(scope)];
  const failure = observe({ ...scope, generated_at: stamp(-10), met: false });
  blocks([...proof, ...failure, ...observe(scope), ...move()], strict);
  silent([...proof, ...failure, ...observe({ ...scope, generated_at: stamp(-5) }), ...move()], strict);
  const reopen = [...proof, ...move(), ...move("shop-7", "In Progress")];
  blocks([...reopen, ...move()], strict);
  blocks([...reopen, ...observe(scope), ...move()], strict);
  silent([...reopen, ...proof, ...move()], strict);
  silent([...proof, ...move("shop-8", "In Progress"), ...move()], strict);
  silent([...proof, ...move("shop-7", "Open", "failed", true), ...move()], strict);
});

test("tracker failures do not count as closes, and old notes cannot override a successful close", () => {
  const page = { page_id: "abcdef01-2345-6789-abcd-ef0123456789", properties: { Status: "Fixed", Notes: "Previously unverified" } };
  const update = (...result) => completed("mcp__notion__notion-update-page", page, ...result);
  blocks(update(), strict);
  silent(update("failed", true), strict);
  silent(update([{ type: "text", text: '{"success":false}' }]), strict);
  silent([...observe({ ...scope, issue: "abcdef0123456789abcdef0123456789" }), ...update()], strict);
  silent(move(), { projectConfig: { ...strict.projectConfig, build: { sha_source: "none" } } });
});

test("default mode is unchanged: heuristic navigate+screenshot still satisfies with no live receipt", () => {
  // Backward-compat guard: the Phase-1 behavior (already covered above) must not regress when the
  // new evidence path exists but no live receipt and no strict config are present.
  silent([MERGE, NAV, SHOT, tu("mcp__linear__update_issue", { state: "Done" })]);
});

test("a live receipt embedded in a JSONL-stringified tool_result is detected (marker extraction)", () => {
  // Explicitly assert the extraction survives the double-encoding: build the entry, round-trip it
  // through JSON (as the JSONL file does), and confirm the escaped marker still clears the gate.
  const entry = liveResult();
  const roundTripped = JSON.parse(JSON.stringify(entry)); // exactly what readFileSync->JSON.parse yields
  silent([MERGE, roundTripped, tu("mcp__linear__update_issue", { state: "Done" })]);
});

// ---------------------------------------------- #74: close-outs the matchers did not see

const CLOSE_LINEAR = tu("mcp__linear__update_issue", { state: "Done" });

test("#74: GitHub MCP issue_write with state closed is a close-out (noun-then-verb tool name)", () => {
  // TRACKER_WRITE read verb-then-noun (update_issue, close_issue); the current GitHub MCP exposes
  // issue_write, so its closes were invisible while `gh issue close` in Bash was caught.
  blocks([MERGE, tu("mcp__github__issue_write", { method: "update", owner: "o", repo: "r", issue_number: 12, state: "closed", state_reason: "completed" })]);
});

test("#74: an issue_write that only retitles is not a close-out (allow)", () => {
  silent([MERGE, tu("mcp__github__issue_write", { method: "update", issue_number: 12, title: "clearer title" })]);
});

test("#74: gh global flags before the subcommand are still a close-out (block)", () => {
  // Every real `gh issue close` in one machine's transcripts put --repo/-R first.
  blocks([MERGE, tu("Bash", { command: "gh -R o/r issue close 12" })]);
  blocks([MERGE, tu("Bash", { command: "GH_TOKEN=x gh --repo o/r issue close 12 -c 'fixed'" })]);
});

test("#74: a flag-first `gh -R o/r pr merge` is the merge that moves the evidence window (block)", () => {
  // Evidence gathered BEFORE the shipping merge is out of window; a merge the regex could not see
  // let stale evidence count for the close-out.
  blocks([NAV, SHOT, tu("Bash", { command: "gh -R o/r pr merge 7 --squash" }), CLOSE_LINEAR]);
});

// ------------------------------------- #74: what counts as the DEPLOYED build (binding)

test("#74: a LOCAL preview plus a DOM read is not deployed-build evidence (block)", () => {
  // Any tool name containing `preview_` bound the gate, so a dev server on localhost read as the
  // deployed build - the opposite of what G3 asks.
  const d = blocks([MERGE, tu("mcp__Claude_Browser__preview_start", { url: "http://localhost:3000" }),
    tu("mcp__Claude_Browser__read_page", {}), tu("Bash", { command: "gh issue close 12" })]);
  assert.match(d.reason, /DEPLOYED/);
});

test("#74: a preview whose URL is a deployed host still binds (allow)", () => {
  silent([MERGE, tu("mcp__vercel__preview_open", { url: "https://app-git-fix-12.vercel.app" }),
    tu("mcp__Claude_Browser__read_page", {}), CLOSE_LINEAR]);
});

test("#74: a bare DB query is an observation, not a deploy binding (block)", () => {
  // mysql_query alone, or psql against $DATABASE_URL, satisfied BOTH halves of the gate - while the
  // block message itself asks a data ticket for the query AND a sha-confirm. A local dev database
  // is the common target of a bare query.
  blocks([MERGE, tu("mcp__mysql__mysql_query", { sql: "select status from orders where id=42" }), tu("Bash", { command: "gh issue close 12" })]);
  blocks([MERGE, tu("Bash", { command: "psql $DATABASE_URL -tAc 'select status from orders where id=42'" }), CLOSE_LINEAR]);
});

test("#74: a query that names a STAGING host binds and observes: STAGING_DB_URL, a db proxy, or a configured pattern (allow)", () => {
  silent([MERGE, tu("Bash", { command: "psql $STAGING_DB_URL -tAc 'select status from orders where id=42'" }), CLOSE_LINEAR]);
  silent([MERGE, tu("Bash", { command: "mysql -h proxy.rlwy.net -e 'select 1'" }), CLOSE_LINEAR],
    { projectConfig: { version: 1, agent: { staging_query_patterns: ["proxy.rlwy.net"] } } });
});

test("#74: a DB observation plus a get_deployment binding satisfies the gate (the message's option b)", () => {
  silent([MERGE, tu("mcp__vercel__get_deployment", { id: "dpl_1" }), tu("mcp__mysql__mysql_query", { sql: "select 1" }), CLOSE_LINEAR]);
});

// ------------------------------------------- one config resolver, imported by every hook

test("the hooks import config resolution from lib/receipts-config.mjs and carry no copy of it", () => {
  // Three copies of loadReceiptsConfig agreed the day they were written; G15 says that is a
  // coincidence with a shelf life. The lib is the one definition; a hook that grows its own
  // again fails here.
  for (const f of ["pre-gates.mjs", "stop-gates.mjs", "session-memory.mjs"]) {
    const src = fs.readFileSync(path.join(HERE, "..", f), "utf8");
    assert.match(src, /from "\.\/lib\/receipts-config\.mjs"/, `${f} imports the shared resolver`);
    assert.doesNotMatch(src, /function (loadReceiptsConfig|loadConfig|deepMerge|readConfigFile)\b/, `${f} carries no local copy`);
  }
  const mem = fs.readFileSync(path.join(HERE, "..", "session-memory.mjs"), "utf8");
  assert.match(mem, /from "\.\.\/mcp\/trajectory-kb\/store\.mjs"/, "session-memory reads the store path from the server's own module");
  assert.doesNotMatch(mem, /function resolveStore\b/, "no local copy of resolveStore");
});
