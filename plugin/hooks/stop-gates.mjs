#!/usr/bin/env node
/*
 * Stop hook: BOTH backstops in one transcript pass.
 *
 *   1. VERIFICATION GATE - block an UNVERIFIED "fixed" close-out: a ticket moved to a
 *      fixed status without, after the last merge, BOTH a deploy-binding (you are
 *      pointed at the deployed build) AND an observation (you saw the rendered
 *      value/state). Arriving is not verifying.
 *   2. TRAJECTORY REMINDER - nudge an append_trajectory at a loop exit (clean close-out
 *      OR an honest downgrade / Won't-Fix), so the memory captures failures too.
 *
 * One Node script replaces the two former python3 hooks (stop-verification-gate.py,
 * stop-trajectory-reminder.py): the plugin already requires Node for its MCP server, so
 * this removes the second runtime (python3 is not a given on Windows) and parses the
 * transcript ONCE instead of twice per stop-cycle. If both checks fire, ONE decision is
 * emitted with both reasons.
 *
 * Detection is STRUCTURAL + ORDERED (real tool_use events + their fields, command
 * boundaries): naming a loop skill inside another skill's args, or "gh pr merge" as
 * printf DATA, must not count. Configured fixed-statuses are matched as JSON string
 * VALUES (`: "Pending Retest"`), never as substrings of the whole payload - a ticket
 * COMMENT that merely mentions a status must not read as a close-out (the old
 * substring check could false-fire there). Fails SAFE on any parse problem: a missed
 * nudge beats a spurious block.
 *
 * Project specifics come from receipts.config.json - the agent-home
 * (~/.claude/receipts.config.json) as the base, the nearest project config (walked up
 * from the session cwd) merged over it. A config with nothing tuned runs the generic
 * defaults; NO config at all means the gate stands down entirely (enforcement is opt-in).
 *
 * Input: Stop-hook JSON on stdin ({transcript_path, cwd, stop_hook_active, ...}).
 * Output: {"decision":"block","reason":...} when a check fires; nothing otherwise.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { loadReceiptsConfig } from "./lib/receipts-config.mjs";

// ---------------------------------------------------------------- shared matchers

// `gh pr merge` / `gh issue close` only at a command boundary, so a printf/grep that
// CONTAINS the string as data does not match - allowing an env prefix and gh's global flags
// between `gh` and the subcommand: every real `gh issue close` in one machine's transcripts
// was `gh -R owner/repo issue close`, which anchored `gh\s+issue` never saw (#74).
const GH_FLAGS = "(?:\\s+(?:-R|--repo|--hostname)\\s+\\S+|\\s+-R\\S+|\\s+--[\\w-]+(?:=\\S+)?)*";
const GH_CMD = (sub) => new RegExp(
  `(?:^|[;&|]|\\n)\\s*(?:[A-Za-z_]\\w*=(?:"[^"]*"|'[^']*'|\\S+)\\s+)*gh(${GH_FLAGS})\\s+${sub}\\b`);
const GH_MERGE = GH_CMD("pr\\s+merge");
const GH_ISSUE_CLOSE = GH_CMD("issue(" + GH_FLAGS + ")\\s+close");
const GH_ISSUE_REOPEN = GH_CMD("issue(" + GH_FLAGS + ")\\s+reopen");

// Tracker-agnostic close-out NAME shapes, in either word order: update_issue / close_issue and
// the noun-first issue_write / issue_update of the current GitHub MCP. `write` counts only
// noun-first, and the payload's status value decides (an issue_write that retitles is not a
// close-out).
const NOUN = "(issue|ticket|task|story|card|page|item|bug|work[-_ ]?item)";
const VERB = "(update|set|edit|patch|transition|move|resolve|close)";
const TRACKER_WRITE = new RegExp(`${VERB}[-_ ]?${NOUN}|${NOUN}[-_ ]?(?:${VERB}|write)`, "i");
const TRACKER_CLOSE = /(close|resolve)[-_ ]?(issue|ticket|task|bug|item|story|card)|(issue|ticket|task|bug|item|story|card)[-_ ]?(close|resolve)/i;
// A Status/State KEY set to a generic closeout VALUE (anchored on the key, so a
// "1. Fixed the..." Resolution Note does not match - that is a different key).
const CLOSEOUT_STATUS = /"(?:bug\s+)?(?:status|state)"\s*:\s*"\s*(?:fixed|closed|verified|done|resolved|complete|completed)\b/i;

// Generic default matcher SOURCES; receipts.config.json extends them per project.
const DEFAULT_DEPLOYED_HOST_SRC =
  "\\.vercel\\.app|\\.railway\\.app|\\.up\\.railway\\.app|\\.netlify\\.app|\\.fly\\.dev|" +
  "\\.onrender\\.com|\\.pages\\.dev|stg\\.|staging|\\.preview\\.";
// A by-value data read in a Bash command is an OBSERVATION. Only the forms that NAME a remote
// environment - a staging URL, a db-proxy host - are also a deploy BINDING: a bare psql or
// mysql_query is most often the local dev database, not the build that carries the commit (G3).
// Configured agent.staging_query_patterns name the project's own hosts and bind too.
const DEFAULT_DATA_READ_SRC = "STAGING_DB_URL|DATABASE_URL|db[_-]?proxy|mysql_query|psql";
const DEFAULT_STAGING_QUERY_SRC = "STAGING_DB_URL|db[_-]?proxy";
const DEFAULT_DOWNGRADE_SRC = "unverified[- ]?reasoned|unverified|speculative";
const DEFAULT_FIXED_STATUSES = ["Pending Retest", "Verified"];
const DEFAULT_LOOP_SKILLS = ["gates"];

// A SCREENSHOT of the rendered build / a BY-VALUE read of the rendered DOM/state (G1).
const SCREENSHOT_TOOL = /screenshot|gif_creator/i;
const DOM_READ_TOOL = /read_page|get_page_text|javascript_tool|preview_snapshot|preview_eval|preview_inspect|evaluate_script|browser_snapshot|browser_evaluate|take_snapshot/i;

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ------------------------------------------------------------------- config load
//
// loadReceiptsConfig (lib/receipts-config.mjs): agent-home as the base, nearest project config
// merged over. `found` = either layer exists, and it is the OPT-IN: a repo with no config
// anywhere gets no enforcement. A plugin that blocks close-outs in every repo on the machine
// the moment it is installed gets uninstalled before anyone writes its config; the gate has to
// be asked for.

// "*.vercel.app" -> "\.vercel\.app" (glob prefix dropped, rest escaped as substring).
function globToSubstr(g) {
  g = String(g || "").trim();
  if (g.startsWith("*")) g = g.slice(1);
  return escapeRe(g);
}
function extend(defaultSrc, extra) {
  const parts = [defaultSrc, ...(extra || []).filter((p) => String(p || "").trim()).map(globToSubstr)];
  return new RegExp(`(?:${parts.join("|")})`, "i");
}

function gateOn(gates, gid) {
  if (!gates) return true;
  if ((gates.disabled || []).includes(gid)) return false;
  const en = gates.enabled;
  if (!en || en === "all") return true;
  return Array.isArray(en) ? en.includes(gid) : true;
}

// -------------------------------------------------------------- transcript parse

// Each tool_use is CLASSIFIED as it is met and only the compact verdict is kept, never the input
// object: a long session's transcript holds tens of thousands of tool_uses whose inputs (whole
// files written through Write, multi-KB Edit strings) are exactly what a hook that streams the
// file must not accumulate (see main()).
function walkToolUses(obj, out, classify) {
  if (Array.isArray(obj)) { for (const v of obj) walkToolUses(v, out, classify); return; }
  if (obj && typeof obj === "object") {
    if (obj.type === "tool_use" && "name" in obj) out.push(classify(String(obj.name || ""), obj.input ?? {}));
    for (const v of Object.values(obj)) walkToolUses(v, out, classify);
  }
}

const sget = (inp, key) => (inp && typeof inp === "object" && !Array.isArray(inp) ? inp[key] : undefined);
const txt = (inp) => (typeof inp === "string" ? inp : JSON.stringify(inp));

// ---------------------------------------------------------------- live receipts
//
// `receipts observe` prints a single `LIVE-RECEIPT: {json}` line; it lands in the transcript
// inside a Bash tool_result's output text, which is JSON-stringified into the JSONL line - so
// the marker's own JSON is ESCAPED in the raw line (`LIVE-RECEIPT: {\"schema\":...}`). Rather
// than unescape by hand, we parse the JSONL line to an object first (main() already does), then
// walk every STRING value: after JSON.parse the tool_result text is un-escaped, so the string
// holds the literal `LIVE-RECEIPT: {"schema":...}` and the embedded JSON parses directly.
const LIVE_MARKER = "LIVE-RECEIPT:";

// Collect every string value reachable in a parsed JSONL entry (tool_result text, tool_use
// input, a plain content string - wherever the marker landed).
function walkStrings(obj, out) {
  if (typeof obj === "string") { out.push(obj); return; }
  if (Array.isArray(obj)) { for (const v of obj) walkStrings(v, out); return; }
  if (obj && typeof obj === "object") for (const v of Object.values(obj)) walkStrings(v, out);
}

// From the first `{` at or after `start`, return the index just past the matching `}` (brace
// depth, string/escape aware so braces inside JSON string values do not miscount). -1 if none.
function jsonObjectEnd(s, start) {
  let i = start;
  while (i < s.length && s[i] !== "{") i++;
  if (i >= s.length) return -1;
  let depth = 0, inStr = false, esc = false;
  for (; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return i + 1; }
  }
  return -1;
}

// Every valid live receipt embedded in one (un-escaped) string. A string may carry more than one
// marker (batched output); each is brace-matched from its `{` and JSON.parse'd. A malformed or
// non-object payload is skipped (fail safe - a stray "LIVE-RECEIPT:" in prose is not evidence).
function liveReceiptsInString(s, out) {
  if (typeof s !== "string" || !s.includes(LIVE_MARKER)) return;
  let from = 0;
  for (;;) {
    const mk = s.indexOf(LIVE_MARKER, from);
    if (mk < 0) return;
    const objStart = mk + LIVE_MARKER.length;
    const end = jsonObjectEnd(s, objStart);
    if (end < 0) return;
    const chunk = s.slice(s.indexOf("{", objStart), end);
    try {
      const r = JSON.parse(chunk);
      if (r && typeof r === "object" && r.schema === "receipts/live-receipt@1") out.push(r);
    } catch { /* not our JSON - skip */ }
    from = end;
  }
}

// All live receipts in one parsed JSONL entry (across every string value it contains).
function liveReceiptsInEntry(entry) {
  const strings = [];
  walkStrings(entry, strings);
  const out = [];
  for (const s of strings) liveReceiptsInString(s, out);
  return out;
}

// A live receipt is SATISFYING when its probe met its expectation AND it is bound to the build
// (an artifact.kind other than "none"): it is the by-value read bound to the build, so it clears
// BOTH the deploy-binding and the observation at once. A met:false receipt is evidence the
// symptom is NOT gone (a failed observation), never a satisfying one.
const liveReceiptSatisfies = (r) => !!(r && r.met === true && r.artifact && r.artifact.kind && r.artifact.kind !== "none");

// Match one command, never a quoted example, file read or command chain. A release
// integration is optional. Standalone installations only need the observe command.
function markerProducer(name, input) {
  if (name !== "Bash") return;
  const cmd = String(input.command || "").trim().replace(/\\\r?\n/g, " ");
  if (/[;&|<>\n`]|\$\(/.test(cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, ""))) return;
  if (/^(?:(?:\S+\/)?receipts|npx receipts-cli|node (?:\S+\/)?receipts\.js)\s+observe(?:\s|$)/.test(cmd))
    return "LIVE-RECEIPT";
  if (/^(?:python3(?:\.\d+)?\s+)?(?:\S+\/\S+|runlog\.py|deploy)\s+(?:--session\s+\S+\s+)?stage\s+(?:release|pr-landed)(?:\s|$)/.test(cmd))
    return "RELEASE-SCOPE";
}

// Some trackers report a failed update as JSON inside a successful MCP result.
function connectorError(value, depth = 0) {
  if (depth > 10) return true;
  if (typeof value === "string") {
    if (/^\s*(?:error:|tool execution failed|mcp error\b)/i.test(value)) return true;
    if (!/^\s*[\[{]/.test(value)) return false;
    try { return connectorError(JSON.parse(value), depth + 1); } catch { return false; }
  }
  if (Array.isArray(value)) return value.some(v => connectorError(v, depth + 1));
  if (!value || typeof value !== "object") return false;
  if (value.error || value.isError || value.is_error || value.success === false || value.ok === false ||
      value.type === "error" || value.object === "error" || Number(value.status) >= 400 ||
      /^(failed|failure|error)$/i.test(value.status)) return true;
  return ["structuredContent", "content", "output", "result", "response", "text", "data"].some(
    key => key in value && connectorError(value[key], depth + 1));
}

// Restrict strict mode to top-level calls and their own results. Retain only the
// classification while a result is pending, never a tool's full input or output.
function strictEntry(entry, seq, classify, pending, markers) {
  const parts = entry?.message?.content ?? [entry];
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (part?.type === "tool_use" && (!entry.message || entry.message.role === "assistant")) {
      const input = part.input || {};
      const action = classify(part.name, input);
      seq.push(action);
      const producer = markerProducer(part.name, input);
      if (part.id && (producer || action.closeout || action.movement)) pending.set(part.id, { action, producer });
      continue;
    }
    if (part?.type !== "tool_result" || !pending.has(part.tool_use_id) ||
        (entry.message && entry.message.role !== "user")) continue;
    const { action, producer } = pending.get(part.tool_use_id);
    pending.delete(part.tool_use_id);
    if (!producer) {
      if (connectorError(part)) action.closeout = action.movement = action.loopExit = false;
      continue;
    }
    const texts = Array.isArray(part.content)
      ? part.content.filter(c => c?.type === "text").map(c => c.text) : [part.content];
    for (const line of texts.join("\n").split("\n")) {
      const match = /^(RELEASE-SCOPE|LIVE-RECEIPT):\s*(\{.+\})$/.exec(line.trim());
      if (!match || match[1] !== producer) continue;
      let data;
      try { data = JSON.parse(match[2]); } catch { continue; }
      const release = producer === "RELEASE-SCOPE";
      if (release ? !["release", "pr-landed"].includes(data.stage) : data.schema !== "receipts/live-receipt@1") continue;
      // The CLI exits 1 for met:false. That failure must invalidate a previous pass.
      if ((part.is_error || part.isError) && (release || data.met !== false)) continue;
      markers.push({ i: seq.length, release, receipt: data });
    }
  }
}

// Read literal arguments before and after the subcommand. A quoted comment
// mentioning --repo or an issue number must remain a single argument.
function githubIssue(command) {
  const match = GH_ISSUE_CLOSE.exec(command) || GH_ISSUE_REOPEN.exec(command);
  const args = match[1] + match[2] + command.slice(match.index + match[0].length);
  const words = args.match(/[;&|\n]|(?:[^\s'";&|]|'[^']*'|"(?:\\.|[^"\\])*")+/g) || [];
  let issue, repo;
  for (let i = 0; i < words.length; i++) {
    if (/^[;&|\n]$/.test(words[i])) break;
    const word = words[i].replace(/['"]/g, "");
    if (/^(?:-c|-r|--comment|--reason|--hostname)$/.test(word)) { i++; continue; }
    if (/^(?:--comment|--reason|--hostname)=/.test(word)) continue;
    let ownerRepo;
    if (word === "--repo" || word === "-R") ownerRepo = words[++i]?.replace(/['"]/g, "");
    else if (/^(?:--repo=|-R)/.test(word)) ownerRepo = word.replace(/^(?:--repo=|-R=?)/, "");
    else {
      const target = word.match(/^(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|#?)([1-9]\d*)\/?(?:[?#].*)?$/i);
      if (!target || issue) return {};
      issue = target[2];
      if (!target[1]) continue;
      ownerRepo = target[1];
    }
    if (!/^[\w.-]+\/[\w.-]+$/.test(ownerRepo) || (repo && repo !== ownerRepo.toLowerCase())) return {};
    repo = ownerRepo.toLowerCase();
  }
  return { issue, repo };
}

function trackerIdentity(name, inp) {
  if (name === "Bash") return githubIssue(inp.command);
  const repo = inp.owner && inp.repo ? inp.owner + "/" + inp.repo : undefined;
  let id = String(inp.page_id ?? inp.issue_id ?? inp.issue_key ?? inp.issueIdOrKey ??
    inp.issue_number ?? inp.id ?? "").trim().toLowerCase();
  if (id.startsWith("https://")) id = id.split(/[?#]/)[0].replace(/\/$/, "").match(/[a-f0-9]{32}$/)?.[0] || "";
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) id = id.replace(/-/g, "");
  return { issue: id, repo: repo?.toLowerCase() };
}

const nonempty = value => typeof value === "string" && !!value.trim();
const scopeFields = ["repo", "pr", "issue", "environment"];
const caseKey = r => JSON.stringify([r.repo, r.pr, r.environment]);
const validProbe = r => ["cmd", "url"].includes(r.probe?.kind) && nonempty(r.probe.spec);

function strictVerification(seq, markers, cfg) {
  const reopened = new Map(), closes = new Map();
  let merge = -1;
  for (const [i, action] of seq.entries()) {
    if (action.merge) merge = i;
    if (!action.closeout && !action.movement) continue;
    if (action.name === "Bash" && !action.issue)
      return "Cannot identify the GitHub issue. Use a literal issue URL or issue number with --repo OWNER/REPO.";
    const key = JSON.stringify([action.repo, action.issue]);
    if (action.closeout) closes.set(key, { i, merge, issue: action.issue, repo: action.repo });
    else if (action.movement && action.issue) {
      reopened.set(key, i);
      closes.delete(key);
    }
  }

  for (const [ticket, close] of closes) {
    const { issue, repo } = close;
    const floor = reopened.get(ticket) ?? -1;
    const required = new Map(), latest = new Map();
    let standalone;
    for (const { i, release, receipt: r } of markers) {
      if (i > close.i) break;
      const at = Date.parse(r.generated_at);
      if (!release && (i <= floor || !Number.isFinite(at) || at > Date.now())) continue;
      if (!release && !scopeFields.some(key => key in r)) {
        const previous = Date.parse(standalone?.generated_at);
        if (i > close.merge && (!standalone || at > previous || (at === previous && r.met === false))) standalone = r;
        continue;
      }
      if (!issue || r.issue !== issue || (repo && repo !== r.repo)) continue;
      const key = caseKey(r);
      if (release) {
        required.set(key, { sha: r.sha, since: i > floor ? Date.parse(r.at) : NaN });
        latest.delete(key);
        continue;
      }
      const binding = required.get(key);
      if (binding ? !(at >= binding.since && r.artifact?.id === binding.sha) : i <= close.merge) continue;
      const passed = r.met === true && r.artifact?.kind === "deploy-sha" && nonempty(r.artifact.id) &&
        scopeFields.every(k => nonempty(r[k])) && /^[1-9]\d*$/.test(r.pr) &&
        validProbe(r) && nonempty(r.expect) && nonempty(r.observed);
      const previous = latest.get(key);
      if (!previous || at > previous.at || (at === previous.at && !passed)) latest.set(key, { at, passed });
    }
    if (required.size || latest.size) {
      if ([...required.keys()].every(k => latest.get(k)?.passed) && [...latest.values()].every(v => v.passed)) continue;
      return "Missing machine-validated release evidence for " + issue + ". Run receipts observe with the same " +
        "--repo --pr --issue --environment and deployed SHA for each case. A later met:false cancels a pass.";
    }
    if (standalone?.met === true && validProbe(standalone) &&
        ["deploy-sha", "pkg-version"].includes(standalone.artifact?.kind) && nonempty(standalone.artifact.id)) continue;
    const why = standalone?.met === false ? "The latest probe recorded met:false." : "No matching build-bound receipt.";
    return why + " This project requires machine-validated deployed-build evidence (agent.evidence: \"live-receipt\"). " +
      "Run this command before closing the ticket:\n  " + OBSERVE_HOWTO + driveClause(cfg);
  }
  return null;
}

// ------------------------------------------------------- verification-gate pieces

function makeMatchers(cfg) {
  const agent = cfg.agent || {};
  const build = cfg.build && typeof cfg.build === "object" && !Array.isArray(cfg.build) ? cfg.build : {};
  const claim = cfg.claim || {};
  const statuses = (agent.closeout_fixed_statuses || DEFAULT_FIXED_STATUSES).filter(Boolean);
  return {
    deployedHost: extend(DEFAULT_DEPLOYED_HOST_SRC, build.deploy_host_patterns),
    stagingQuery: extend(DEFAULT_STAGING_QUERY_SRC, agent.staging_query_patterns), // binds
    dataRead: extend(DEFAULT_DATA_READ_SRC, agent.staging_query_patterns),          // observes
    downgrade: extend(DEFAULT_DOWNGRADE_SRC, claim.downgrade_tags),
    // ANCHORED: the configured status must appear at the START of a JSON string
    // VALUE (`: "Pending Retest"`), covering flat ({"status": "..."}), nested
    // (Notion {"select": {"name": "..."}}) shapes, decorated values (a leading
    // emoji/symbol pill like ": \"[x] Pending Retest\"") and a trailing note
    // (": \"Pending Retest - awaiting tester\"") - but NOT a status mentioned
    // mid-prose inside a longer comment string ("moved to Pending Retest
    // earlier"), which has WORD characters between the opening quote and the
    // status and so does not match.
    statusValue: new RegExp(
      `:\\s*"[^"a-zA-Z0-9]*(?:${statuses.map(escapeRe).join("|")})(?![a-zA-Z0-9])`,
      "i",
    ),
  };
}

function isFixedCloseout(name, inp, m) {
  if (name === "Bash" && GH_ISSUE_CLOSE.test(String(sget(inp, "command") || ""))) return true;
  if (!TRACKER_WRITE.test(name || "")) return false;
  if (TRACKER_CLOSE.test(name || "")) return true; // closing/resolving IS the fixed signal
  const s = txt(inp);
  return m.statusValue.test(s) || CLOSEOUT_STATUS.test(s);
}

function isMerge(name, inp) {
  if (name.toLowerCase().includes("merge_pull_request")) return true;
  return name === "Bash" && GH_MERGE.test(String(sget(inp, "command") || ""));
}

function isDeployBinding(name, inp, m) {
  // Evidence you are POINTED AT the deployed build (not which value you saw).
  const n = name.toLowerCase();
  if (n.includes("navigate") && m.deployedHost.test(String(sget(inp, "url") || ""))) return true;
  // A preview tool binds only when its URL is a deployed host: a dev server on localhost is not
  // the build that carries the commit (#74).
  if ((n.includes("claude_preview") || n.includes("preview_")) && m.deployedHost.test(String(sget(inp, "url") || ""))) return true;
  if (n.includes("get_deployment")) return true;
  if (name === "Bash" && m.stagingQuery.test(String(sget(inp, "command") || ""))) return true;
  // browser_batch wraps its real actions in input.actions - a batched navigate to a
  // deployed host is the same binding as a top-level one.
  if (n.includes("browser_batch")) {
    const actions = txt(inp);
    if (actions.includes("navigate") && m.deployedHost.test(actions)) return true;
  }
  return false;
}

function isObservation(name, inp, m) {
  // Evidence you OBSERVED the rendered value/state (not just arrived).
  const n = name.toLowerCase();
  if (SCREENSHOT_TOOL.test(n)) return true;
  if (DOM_READ_TOOL.test(n)) return true;
  if (n.includes("computer") && txt(inp).toLowerCase().includes("screenshot")) return true;
  if (n.includes("mysql_query")) return true;
  if (name === "Bash" && m.dataRead.test(String(sget(inp, "command") || ""))) return true;
  // A batched screenshot / DOM-read counts exactly like a top-level one (the recurring
  // false-positive: the live verify was driven via browser_batch and the hook fired).
  if (n.includes("browser_batch")) {
    const actions = txt(inp);
    if (SCREENSHOT_TOOL.test(actions) || DOM_READ_TOOL.test(actions)) return true;
  }
  return false;
}

// The one command a blocked agent runs to produce satisfying evidence (shown in strict mode
// and appended as the machine-checkable path in the default message).
const OBSERVE_HOWTO =
  "receipts observe --cmd '<curl/query that reads the reporter's value on the DEPLOYED build>' " +
  "--expect '/<the value that proves the symptom is gone>/' " +
  "--sha-cmd '<command printing the live build's sha>'";

// The reachability facts `receipts init` asks a human for (agent.drive). Until now these
// were WRITE-ONLY: init collected them, nothing read them back, so escape hatch (d)
// ("I could not observe it") could be taken on auth grounds even when the config recorded
// exactly how to get in. This renders them into the gate message so the hatch has to argue
// against what the project already wrote down.
// 0.8.0: the reach facts live in agent.observe.reach (the observation contract, per medium);
// agent.drive is the web-shaped predecessor, still read until doctor migrates it.
function reachFacts(cfg) {
  const agent = cfg.agent || {};
  if (agent.observe) {
    const r = agent.observe.reach || {};
    return { confirmed: agent.observe.confirmed, auth: r.access, bypass: r.shortcut, data: r.fixtures, browser_surfaces: r.special_surfaces || [] };
  }
  return agent.drive || {};
}
function driveClause(cfg) {
  const drv = reachFacts(cfg);
  const known = [
    drv.auth && `auth route: ${drv.auth}`,
    drv.bypass && `dev shortcut: ${drv.bypass}`,
    drv.data && `data: ${drv.data}`,
    (drv.browser_surfaces || []).length && `special surfaces: ${drv.browser_surfaces.join(", ")}`,
  ].filter(Boolean);
  if (known.length)
    return " NOTE - this project HAS a recorded way in (" + known.join("; ") + "), so " +
      "'auth-walled / could not reach it' is NOT available as reason (d): use that route " +
      "and observe the value.";
  if (drv.confirmed === false)
    return " NOTE - nobody has recorded how to reach a signed-in state here " +
      "(receipts init ran with --yes and skipped the interview), so an EMPTY " +
      "observe block is an open question, not evidence the surface is unreachable. Do not " +
      "claim (d) on reachability grounds off a config nobody confirmed - ask the human for " +
      "the auth route, or re-run `receipts init --force`.";
  return "";
}

function verificationGate(seq, cfg, liveIdxs) {
  // Stand down when THIS repo has no URL-deployed build to observe: an explicit
  // library/CLI/artifact build block, or G1/G3 disabled. A config with NO build block
  // (an agent-home) keeps enforcing - the split topology's code repos deploy elsewhere.
  const gates = cfg.gates || {};
  if (cfg.build && typeof cfg.build === "object" && !Array.isArray(cfg.build)) {
    const explicitNoUrl = ["none", "ci-artifact"].includes(cfg.build.sha_source);
    if (explicitNoUrl || !(gateOn(gates, "G1") && gateOn(gates, "G3"))) return null;
  }
  // Opt-in strictness: only a valid live receipt satisfies the gate (the prose/pattern
  // heuristics no longer count). Default (key absent) = current behavior.
  if (cfg.agent?.evidence?.toLowerCase() === "live-receipt") return strictVerification(seq, liveIdxs, cfg);

  let lastCloseout = -1;
  let lastCloseoutDowngraded = false;
  const mergeIdxs = [], bindingIdxs = [], obsIdxs = [];
  seq.forEach((e, i) => {
    if (e.merge) mergeIdxs.push(i);
    if (e.binding) bindingIdxs.push(i);
    if (e.obs) obsIdxs.push(i);
    if (e.closeout) { lastCloseout = i; lastCloseoutDowngraded = e.downgraded; }
  });

  if (lastCloseout < 0) return null; // nothing was claimed fixed this session
  if (lastCloseoutDowngraded) return null; // honestly flagged as unverified -> allowed

  // Require, AFTER the merge that shipped THIS fix and at/before the close-out, evidence the
  // symptom is gone on the deployed build. The relevant merge is the LAST one BEFORE the
  // close-out - a later merge belongs to other work and must not retroactively invalidate an
  // already-verified close-out.
  const floor = Math.max(-1, ...mergeIdxs.filter((x) => x < lastCloseout));
  const inWindow = (e) => floor < e && e <= lastCloseout;

  // Live receipts in the window: a met:true + build-bound one is the by-value read bound to the
  // build (clears BOTH binding and observation); a met:false one is a FAILED observation.
  const winLive = (liveIdxs || []).filter((L) => inWindow(L.i)).map((L) => L.receipt);
  const hasSatisfyingLive = winLive.some(liveReceiptSatisfies);
  const hasFailedLive = winLive.some((r) => r && r.met === false);
  if (hasSatisfyingLive) return null; // machine-validated, bound to the build -> allowed

  // DEFAULT (backward compatible): the heuristics still satisfy the gate.
  const hasBinding = bindingIdxs.some(inWindow);
  const hasObs = obsIdxs.some(inWindow);
  if (hasBinding && hasObs) return null; // bound AND observed -> allowed

  // A met:false live receipt is the most precise thing we can say: the observation FAILED.
  if (hasFailedLive && !hasObs) {
    return (
      "A ticket was moved to a fixed status, but the live receipt this session recorded " +
      "met:false - the probe ran against the deployed build and did NOT meet its expectation, " +
      "so the reporter's symptom is NOT gone. This is a FAILED observation, not a verified fix. " +
      "Fix the cause, re-run `receipts observe ...` until it reports met:true (bound to the " +
      "build sha), then close the ticket - or, if the receipt is wrong, correct its --expect. " +
      "Do not close on a failed observation."
    );
  }

  const gap = hasBinding && !hasObs
    ? "you reached the deployed build (a navigate / get_deployment) but never OBSERVED " +
      "the value there. Arriving is not verifying: a navigate proves you got there, " +
      "get_deployment proves the sha is live - neither shows the reporter's symptom " +
      "GONE. Capture the proof: take a screenshot AND read the rendered value by DOM " +
      "(javascript_tool / read_page) on the deployed app, or for a data ticket run a " +
      "by-value staging query."
    : "this session shows NO by-value verification on the DEPLOYED build after the " +
      "merge. Drive the reporter's exact flow on the deployed app and OBSERVE the " +
      "result, do not stop at CI-green / a passing test / a code or DB read.";
  return (
    "A ticket was moved to a fixed status, but " + gap + " " +
    "(the Gates G0/G1/G3). Before stopping, either: (a) BEHAVIOR/UI ticket -> " +
    "drive the reporter's exact flow on the deployed app (a real browser on your " +
    "staging / production URL), then SCREENSHOT it and read the rendered value; " +
    "or (b) DATA/seed ticket -> run a by-value staging query (DB proxy / API) and a " +
    "get_deployment sha-confirm; or (c) run ONE command that does both and emits " +
    "machine-checkable evidence this gate reads: " + OBSERVE_HOWTO + "; or (d) if you truly " +
    "cannot observe it (NOT 'my first try failed', and NEVER for a surface reachable by " +
    "clicking a visible button), re-open the close-out note with an explicit " +
    "'unverified-reasoned: <why unobservable + the unit test covering it>' tag and route it " +
    "to the reporter. Cite the observed value in the close-out note. Then stop." +
    driveClause(cfg)
  );
}

// ------------------------------------------------------ trajectory-reminder pieces

function exitDispositionRe(tags) {
  // Hyphen/space tolerance: "unverified-reasoned" also matches "unverified reasoned"
  // (or fused), "won't fix" also matches across any whitespace run. escapeRe leaves
  // `-` and ` ` unescaped, so transform those literals AFTER escaping - spaces first
  // (`\s+`), then hyphens (`[- ]?`; the class's own space is inserted after the space
  // pass, so the two replacements cannot interact).
  const alts = tags.filter(Boolean).map((t) => escapeRe(t).replace(/ /g, "\\s+").replace(/-/g, "[- ]?"));
  return alts.length ? new RegExp(alts.join("|"), "i") : /(?!x)x/;
}

function trajectoryReminder(seq) {
  let loopSeen = false, lastCloseout = -1, lastAppend = -1;
  seq.forEach((e, i) => {
    if (e.loop) loopSeen = true;
    if (e.loopExit) lastCloseout = i;
    if (e.append) lastAppend = i;
  });

  if (!(loopSeen && lastCloseout >= 0 && lastAppend < lastCloseout)) return null;
  return (
    "A fix/build loop ran and reached an exit (close-out: PR merge / ticket moved to " +
    "Fixed / Verified, OR a downgrade / Won't-Fix), but no " +
    "trajectory-kb entry was recorded afterward. Per the gates skill, at close-out call " +
    "mcp__trajectory-kb__append_trajectory({repo, surface, symptom, root_cause, " +
    "outcome, what_worked, what_failed, files}) now with the HONEST outcome - 'fixed' " +
    "for a clean fix, or 'unverified-reasoned' / 'speculative' / 'reverted' for a " +
    "downgraded, blocked, or backed-out exit (put the dead-end / blocker in " +
    "what_failed; those failure entries are what stop the next loop hitting the same " +
    "wall) - OR briefly state why it does not apply (e.g. the loop is genuinely " +
    "mid-flight and paused, not exited). Then stop."
  );
}

// ------------------------------------------------------------ per-tool-use classification
//
// One compact record per tool_use, computed once as the transcript streams past. Every downstream
// check - the verification gate, the trajectory reminder, the damping signature - reads these
// flags instead of re-deriving them from the raw input, which the record deliberately does not
// keep. `body` (the serialized input, capped) survives ONLY for a close-out, because the damping
// signature hashes it.
function makeClassifier(cfg, m) {
  const agent = cfg.agent || {};
  const claim = cfg.claim || {};
  const loops = agent.loop_skills || DEFAULT_LOOP_SKILLS;
  const exitRe = exitDispositionRe([...(claim.downgrade_tags || ["unverified-reasoned", "speculative", "reverted"]), "won't fix"]);
  // A loop EXIT for the trajectory reminder: a merge, an issue close, or a tracker write that
  // sets a fixed status OR carries an exit disposition (a downgrade tag, won't fix).
  const isLoopExit = (name, inp) => {
    const n = name.toLowerCase();
    if (n.includes("merge_pull_request")) return true;
    if (name === "Bash" && GH_MERGE.test(String(sget(inp, "command") || ""))) return true;
    if (name === "Bash" && GH_ISSUE_CLOSE.test(String(sget(inp, "command") || ""))) return true;
    if (TRACKER_WRITE.test(name || "")) {
      if (TRACKER_CLOSE.test(name || "")) return true;
      const s = txt(inp);
      return m.statusValue.test(s) || exitRe.test(s) || CLOSEOUT_STATUS.test(s);
    }
    return false;
  };
  return (name, inp) => {
    const closeout = isFixedCloseout(name, inp, m);
    const status = inp.properties?.Status ?? inp.properties?.["Bug Status"] ?? inp.status ?? inp.state;
    const movement = (status != null && TRACKER_WRITE.test(name)) ||
      (name === "Bash" && GH_ISSUE_REOPEN.test(String(inp.command || "")));
    return {
      ...(closeout || movement ? trackerIdentity(name, inp) : {}), movement,
      name,
      merge: isMerge(name, inp),
      binding: isDeployBinding(name, inp, m),
      obs: isObservation(name, inp, m),
      closeout,
      downgraded: closeout && m.downgrade.test(txt(inp)),
      body: closeout ? txt(inp).slice(0, 4000) : "",
      loop: name === "Skill" && loops.includes(sget(inp, "skill")),
      loopExit: isLoopExit(name, inp),
      append: name.toLowerCase().includes("append_trajectory"),
    };
  };
}

// ------------------------------------------------------------- refire-damping state
//
// The gate re-blocks the SAME close-out on EVERY subsequent Stop until the agent produces
// evidence. When the human has ALREADY seen the block and simply lets the agent stop again
// (no new work), that is pure friction (observed: ~8 redundant blocks in one session). Damp it:
// once a given block SIGNATURE has fired >= 2 times AND a fresh USER turn entered the transcript
// after the last block (the human saw it and moved on), stand down SILENTLY for that signature.
//
// The signature is deliberately BRITTLE to progress: it hashes the close-out's position+content
// AND which halves fired. Any NEW close-out, NEW merge (moves the window), NEW evidence (flips a
// half off), or NEW trajectory append CHANGES the signature -> a fresh entry, count resets to 1,
// enforcement fully re-arms. So damping only ever silences the EXACT same unaddressed nag, never
// a materially different one. Never damps on the 1st or 2nd firing.
//
// State lives in one JSON file in os.tmpdir(), keyed by a hash of transcript_path (per session).
// Any read/write failure FAILS OPEN to the current behavior (block) - a lost damp beats a lost
// gate.

// A genuine USER turn (a human message), NOT a tool_result that Claude Code also records as a
// role:"user" entry: user-role with text/string content and no tool_result. Counted in the same
// streaming pass as everything else (main()).
function isUserTurn(e) {
  if (!e || e.type !== "user") return false;
  const msg = e.message;
  if (!msg || msg.role !== "user") return false;
  const c = msg.content;
  if (typeof c === "string") return !!c.trim();
  if (Array.isArray(c)) {
    const hasToolResult = c.some((p) => p && typeof p === "object" && p.type === "tool_result");
    const hasText = c.some((p) => p && typeof p === "object" && p.type === "text" && String(p.text || "").trim());
    return hasText && !hasToolResult;
  }
  return false;
}

// SIGNATURE of what is being blocked: the last close-out's seq index + a hash of its content,
// plus which halves fired (verification / trajectory). Two blocks are "the same nag" iff this is
// identical. lastCloseout carries [index, serialized-input]; halves is the set that produced a
// reason. A stable JSON of these -> sha256.
function blockSignature(lastCloseout, halves) {
  const payload = JSON.stringify({
    idx: lastCloseout ? lastCloseout[0] : -1,
    body: lastCloseout ? String(lastCloseout[1]).slice(0, 4000) : "",
    halves: [...halves].sort(),
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function stateFilePath(transcriptPath) {
  const key = crypto.createHash("sha256").update(String(transcriptPath || "")).digest("hex").slice(0, 24);
  return path.join(os.tmpdir(), `receipts-stop-damp-${key}.json`);
}
function readState(fp) {
  try { const s = JSON.parse(fs.readFileSync(fp, "utf8")); return s && typeof s === "object" ? s : {}; }
  catch { return {}; }
}
function writeState(fp, state) {
  try { fs.writeFileSync(fp, JSON.stringify(state)); return true; } catch { return false; }
}

// Decide, at a would-block moment, whether to STAND DOWN. Mutates+persists state as a side effect.
// Returns true = damp (suppress the block). Fail-open: any state IO failure returns false (block).
//   damp iff: this signature has already been blocked >= 2 times AND at least one user turn has
//   entered the transcript since the last block for this signature.
function shouldDamp(transcriptPath, signature, currentUserTurns) {
  const fp = stateFilePath(transcriptPath);
  const state = readState(fp);
  const rec = state[signature];
  if (rec && rec.count >= 2 && currentUserTurns > (rec.userTurnsAtLastBlock ?? 0)) {
    // The human saw it (>=2 prior blocks) and took a fresh turn -> stand down; do not bump count,
    // so a LATER identical stop with yet another user turn stays damped too.
    return true;
  }
  // Otherwise this block fires: record/increment it (a NEW signature starts at 1 -> never damped
  // on the 1st or 2nd firing). Persist; if persistence fails we simply lose damping (block still).
  const next = { count: (rec?.count || 0) + 1, userTurnsAtLastBlock: currentUserTurns };
  // Keep the file bounded: only ever retain the signatures we still touch (drop stale ones once a
  // new close-out supersedes them - old signatures never recur, so this cannot resurrect a block).
  const trimmed = { [signature]: next };
  writeState(fp, trimmed);
  return false;
}

// ------------------------------------------------------------------------- main

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

async function main() {
  let payload;
  try { payload = JSON.parse(await readStdin()); }
  catch { return; }
  if (payload.stop_hook_active) return; // already nudged this stop-cycle; never loop
  const tp = payload.transcript_path;
  if (!tp) return;

  const { cfg, found } = loadReceiptsConfig(payload.cwd);
  if (!found) return; // not opted in: no receipts.config.json anywhere (see loadReceiptsConfig)
  const m = makeMatchers(cfg);

  // ONE STREAMING pass over the transcript feeds every check: tool_uses (classified into `seq`,
  // ordered), the live-receipt markers embedded in tool_result output, and the count of genuine
  // user turns (for damping). Streamed line by line rather than read whole: a long session's
  // transcript runs to hundreds of MB, and holding it as one string plus its split plus every
  // parsed object peaked near 1 GB of RSS on EVERY stop - the JSONL is never needed all at once.
  // A line's live receipts are anchored at the current seq length, so they sort into seq-index
  // space RIGHT AFTER the tool_uses seen so far (which includes the Bash `observe` call that
  // emitted them) - the same index space the merge-floor windowing uses.
  const classify = makeClassifier(cfg, m);
  const seq = [];
  const liveIdxs = [];
  const pending = new Map();
  const strict = cfg.agent?.evidence?.toLowerCase() === "live-receipt";
  let userTurns = 0;
  try {
    const rl = readline.createInterface({ input: fs.createReadStream(tp, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) {
      const t = line.trim();
      if (!t) continue;
      let entry;
      try { entry = JSON.parse(t); } catch { continue; /* skip a corrupt line */ }
      if (strict) {
        try { strictEntry(entry, seq, classify, pending, liveIdxs); } catch { /* ignore malformed events */ }
      } else {
        try { walkToolUses(entry, seq, classify); } catch { /* fail safe */ }
        try { for (const r of liveReceiptsInEntry(entry)) liveIdxs.push({ i: seq.length, receipt: r }); }
        catch { /* fail safe */ }
      }
      try { if (isUserTurn(entry)) userTurns++; } catch { /* fail safe */ }
    }
  } catch { return; } // unreadable transcript -> fail safe (no block)
  if (!seq.length) return; // no structured tool calls -> fail safe

  const reasons = [];
  const halves = new Set();
  try { const r = verificationGate(seq, cfg, liveIdxs); if (r) { reasons.push(r); halves.add("verification"); } } catch { /* fail safe */ }
  try { const r = trajectoryReminder(seq); if (r) { reasons.push(r); halves.add("trajectory"); } } catch { /* fail safe */ }
  if (!reasons.length) return; // nothing to block on

  // Refire-damping: build the block SIGNATURE, then stand down if the human has already seen this
  // exact nag twice and taken a fresh turn since. The signature ingredients (re-derived from seq,
  // cheaply) are everything whose CHANGE must re-arm the gate: the last close-out (index+content),
  // the merge boundaries (the window that decides verification), and every evidence index +
  // trajectory append (each flips a half). Any change to ANY of these -> a new signature.
  let signature = null;
  try {
    let lastCloseout = null; // [index, serialized-input]
    const mergeIdxs = [], evidenceIdxs = [], appendIdxs = [];
    seq.forEach((e, i) => {
      if (e.merge) mergeIdxs.push(i);
      if (e.binding || e.obs) evidenceIdxs.push(i);
      if (e.append) appendIdxs.push(i);
      if (e.closeout) lastCloseout = [i, e.body];
    });
    // Live-receipt evidence also re-arms: fold its indices in (a new receipt changes the signature).
    for (const L of liveIdxs) evidenceIdxs.push(L.i);
    signature = blockSignature(lastCloseout, halves) + ":" +
      crypto.createHash("sha256")
        .update(JSON.stringify({ m: mergeIdxs, e: evidenceIdxs.sort((a, b) => a - b), a: appendIdxs }))
        .digest("hex").slice(0, 16);
  } catch { signature = null; }

  if (signature) {
    let damp = false;
    try { damp = shouldDamp(tp, signature, userTurns); } catch { damp = false; }
    if (damp && !(strict && halves.has("verification"))) return;
  }

  process.stdout.write(JSON.stringify({ decision: "block", reason: reasons.join("\n\n--- also ---\n\n") }) + "\n");
}

main().catch(() => { /* a hook must never crash the stop-cycle */ });
