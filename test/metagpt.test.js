// Restricted MetaGPT role: message tools only, limited to GAIA_METAGPT_PROJECT_KEYS.
// Runs without a database: allowed calls must reach the data layer (and fail
// there with "not configured"), denied calls must be rejected before it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { METAGPT_TOOLS, readMetagptProjectKeys, readPrincipalTokens, resolvePrincipal } from "../auth.js";

const CLAUDE_TOKEN = "test-claude-token-".padEnd(48, "C");
const CHATGPT_TOKEN = "test-chatgpt-token-".padEnd(48, "G");
const METAGPT_TOKEN = "test-metagpt-token-".padEnd(48, "M");
const LEGACY_TOKEN = "test-legacy-token-".padEnd(48, "L");
const SCOPE = "g1_iso_test";
const NO_DB = /not configured/;

test("metagpt token maps to its own principal; duplicates still fail closed", () => {
  const env = { GAIA_MCP_TOKEN_CLAUDE: CLAUDE_TOKEN, GAIA_MCP_TOKEN_METAGPT: METAGPT_TOKEN };
  assert.deepEqual(resolvePrincipal("Bearer " + METAGPT_TOKEN, env), { status: "ok", principal: "metagpt" });
  assert.deepEqual(resolvePrincipal("Bearer " + CLAUDE_TOKEN, env), { status: "ok", principal: "claude" });
  assert.equal(readPrincipalTokens({ GAIA_MCP_TOKEN_CLAUDE: CLAUDE_TOKEN, GAIA_MCP_TOKEN_METAGPT: CLAUDE_TOKEN }).reason, "duplicate_tokens");
  assert.equal(readPrincipalTokens({ GAIA_MCP_TOKEN_METAGPT: "short" }).ok, false);
});

test("metagpt project scope is fail-closed and only accepts plain keys", () => {
  assert.deepEqual(readMetagptProjectKeys({}), []);
  assert.deepEqual(readMetagptProjectKeys({ GAIA_METAGPT_PROJECT_KEYS: "" }), []);
  assert.deepEqual(readMetagptProjectKeys({ GAIA_METAGPT_PROJECT_KEYS: " a , b,a,,bad key,x'y " }), ["a", "b"]);
  assert.deepEqual([...METAGPT_TOOLS].sort(), ["gaia_message_ack", "gaia_message_inbox", "gaia_message_send", "gaia_status"]);
});

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startServer(extraEnv = {}) {
  const port = await availablePort();
  const child = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env, PORT: String(port), DATABASE_URL: "", GAIA_MCP_TOKEN: LEGACY_TOKEN,
      GAIA_MCP_TOKEN_CLAUDE: CLAUDE_TOKEN, GAIA_MCP_TOKEN_CHATGPT: CHATGPT_TOKEN, GAIA_MCP_TOKEN_METAGPT: METAGPT_TOKEN,
      GAIA_METAGPT_PROJECT_KEYS: SCOPE, ...extraEnv
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let diagnostics = "";
  child.stderr.on("data", (d) => { diagnostics += String(d); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error("Bridge exited early: " + diagnostics);
    try { if ((await fetch(base + "/")).status === 200) return { base, child }; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error("Bridge failed startup: " + diagnostics);
}

async function mcp(base, token, body, sessionId) {
  const headers = { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": "Bearer " + token };
  if (sessionId) headers["MCP-Session-ID"] = sessionId;
  return fetch(base + "/mcp", { method: "POST", headers, body: JSON.stringify(body) });
}

function parse(text) {
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text);
}

async function openSession(base, token) {
  const init = await mcp(base, token, { jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "metagpt-test", version: "1.0" } } });
  assert.equal(init.status, 200);
  await init.text();
  const sid = init.headers.get("mcp-session-id");
  await (await mcp(base, token, { jsonrpc: "2.0", method: "notifications/initialized" }, sid)).text();
  return sid;
}

async function listTools(base, token, sid) {
  const res = await mcp(base, token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sid);
  return parse(await res.text()).result.tools.map((t) => t.name).sort();
}

async function call(base, token, sid, name, args) {
  const res = await mcp(base, token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, sid);
  const body = parse(await res.text());
  if (body.error) return { isError: true, text: body.error.message };
  return { isError: body.result.isError === true, text: body.result.content[0].text };
}

const msg = (over = {}) => ({ project_key: SCOPE, sender: "metagpt", recipient: "claude", subject: "s", body: "b", ...over });

test("metagpt: only the four message tools are visible; everything else is unavailable", async () => {
  const { base, child } = await startServer();
  try {
    const sid = await openSession(base, METAGPT_TOKEN);
    assert.deepEqual(await listTools(base, METAGPT_TOKEN, sid), [...METAGPT_TOOLS].sort());
    for (const [name, args] of [
      ["gaia_memory_get", { key: "sync.claude_cursor" }],
      ["gaia_memory_upsert", { key: "x", content: "y" }],
      ["gaia_project_update", { project_key: SCOPE, summary: "s", status: "s", actor: "claude", expected_version: 0 }],
      ["gaia_changes_since", {}],
      ["gaia_control_tower", {}],
      ["gaia_control_item_progress", { item_key: "x", expected_version: 1, status: "open", next_action: "n", source_ref: "r", actor: "claude" }],
      ["gaia_task_send", { project_key: SCOPE, recipient: "claude", task_type: "TASK", subject: "s", instructions: "i" }],
      ["gaia_task_list", {}],
      ["gaia_task_claim", { id: 1 }]
    ]) {
      const r = await call(base, METAGPT_TOKEN, sid, name, args);
      assert.equal(r.isError, true, `${name} must be denied for metagpt`);
      assert.doesNotMatch(r.text, NO_DB, `${name} must not reach the data layer`);
    }
    assert.match((await call(base, METAGPT_TOKEN, sid, "gaia_status", {})).text, /operational/);
  } finally { child.kill(); }
});

test("metagpt: allowed message calls in scope reach the data layer", async () => {
  const { base, child } = await startServer();
  try {
    const sid = await openSession(base, METAGPT_TOKEN);
    for (const recipient of ["claude", "chatgpt", "both"]) {
      const r = await call(base, METAGPT_TOKEN, sid, "gaia_message_send", msg({ recipient }));
      assert.match(r.text, NO_DB, `send to ${recipient} in scope passes the guards`);
    }
    assert.match((await call(base, METAGPT_TOKEN, sid, "gaia_message_inbox", { recipient: "metagpt", status: "all" })).text, NO_DB);
    assert.match((await call(base, METAGPT_TOKEN, sid, "gaia_message_ack", { id: 1, actor: "metagpt", status: "done" })).text, NO_DB);
  } finally { child.kill(); }
});

test("metagpt: denied message calls are rejected before the data layer", async () => {
  const { base, child } = await startServer();
  try {
    const sid = await openSession(base, METAGPT_TOKEN);
    const denied = [
      ["gaia_message_send", msg({ project_key: "operating_model" }), /outside the MetaGPT scope/],
      ["gaia_message_send", msg({ sender: "claude" }), /sender must match/],
      ["gaia_message_send", msg({ sender: "user" }), /sender must match/],
      ["gaia_message_send", msg({ recipient: "metagpt" }), /cannot send messages to itself/],
      ["gaia_message_inbox", { recipient: "claude" }, /recipient must match/],
      ["gaia_message_inbox", { recipient: "chatgpt" }, /recipient must match/],
      ["gaia_message_ack", { id: 1, actor: "claude", status: "done" }, /actor must match/]
    ];
    for (const [name, args, pattern] of denied) {
      const r = await call(base, METAGPT_TOKEN, sid, name, args);
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} must be denied`);
      assert.match(r.text, pattern);
    }
  } finally { child.kill(); }
});

test("metagpt: without GAIA_METAGPT_PROJECT_KEYS every project is out of scope", async () => {
  const { base, child } = await startServer({ GAIA_METAGPT_PROJECT_KEYS: "" });
  try {
    const sid = await openSession(base, METAGPT_TOKEN);
    const r = await call(base, METAGPT_TOKEN, sid, "gaia_message_send", msg());
    assert.equal(r.isError, true);
    assert.match(r.text, /outside the MetaGPT scope/);
  } finally { child.kill(); }
});

test("nobody else can act as metagpt; existing principals keep their behaviour", async () => {
  const { base, child } = await startServer();
  try {
    const sidLegacy = await openSession(base, LEGACY_TOKEN);
    assert.match((await call(base, LEGACY_TOKEN, sidLegacy, "gaia_message_send", msg())).text, /requires the MetaGPT token/);
    assert.match((await call(base, LEGACY_TOKEN, sidLegacy, "gaia_message_inbox", { recipient: "metagpt" })).text, /requires the MetaGPT token/);
    assert.match((await call(base, LEGACY_TOKEN, sidLegacy, "gaia_message_ack", { id: 1, actor: "metagpt", status: "done" })).text, /requires the MetaGPT token/);
    assert.match((await call(base, LEGACY_TOKEN, sidLegacy, "gaia_message_send", msg({ sender: "chatgpt" }))).text, NO_DB, "legacy unchanged otherwise");

    const sidClaude = await openSession(base, CLAUDE_TOKEN);
    assert.match((await call(base, CLAUDE_TOKEN, sidClaude, "gaia_message_send", msg())).text, /sender must match/);
    assert.match((await call(base, CLAUDE_TOKEN, sidClaude, "gaia_message_inbox", { recipient: "metagpt" })).text, /recipient must match/);
    // Claude may address MetaGPT; the full tool set stays available to Claude.
    assert.match((await call(base, CLAUDE_TOKEN, sidClaude, "gaia_message_send", msg({ sender: "claude", recipient: "metagpt" }))).text, NO_DB);
    const claudeTools = await listTools(base, CLAUDE_TOKEN, sidClaude);
    for (const name of ["gaia_memory_get", "gaia_task_send", "gaia_control_tower", "gaia_changes_since"]) assert.ok(claudeTools.includes(name));

    // A MetaGPT session cannot be reused with another token and vice versa.
    const sidMeta = await openSession(base, METAGPT_TOKEN);
    assert.equal((await mcp(base, CLAUDE_TOKEN, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, sidMeta)).status, 403);
    assert.equal((await mcp(base, METAGPT_TOKEN, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, sidClaude)).status, 403);
  } finally { child.kill(); }
});
