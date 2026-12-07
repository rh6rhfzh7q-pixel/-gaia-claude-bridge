// Integration tests for hub messages and the restricted MetaGPT role against a
// real PostgreSQL database. Same guard as tasks.pg.test.js (testing/guarded-db.js):
// local disposable database only, every run in its own random schema.
// Run with: GAIA_TEST_DATABASE_URL=postgres://user@localhost:5432/<name containing "test">
//           GAIA_TEST_DB_CONFIRM=disposable-local-database npm test
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { MESSAGE_SCHEMA_SQL, ackMessage, listInbox, sendMessage } from "../messages.js";
import { openIsolatedSchema, testDatabaseUrlProblem } from "../testing/guarded-db.js";

const unsafe = testDatabaseUrlProblem();
const SCOPE = ["g1_iso_test"];

test("hub messages and MetaGPT scope against PostgreSQL (isolated schema)", { skip: unsafe ?? false }, async (t) => {
  const db = await openIsolatedSchema();
  const pool = db.pool;
  try {
    await t.test("schema is created idempotently in the isolated schema only", async () => {
      await pool.query(MESSAGE_SCHEMA_SQL);
      await pool.query(MESSAGE_SCHEMA_SQL);
      const { rows } = await pool.query(
        "SELECT table_schema, table_name FROM information_schema.tables WHERE table_name IN ('gaia_project_messages','gaia_project_events') ORDER BY table_name");
      assert.deepEqual(rows.map((r) => r.table_name), ["gaia_project_events", "gaia_project_messages"]);
      assert.ok(rows.every((r) => r.table_schema === db.schema));
    });

    await t.test("constraints accept metagpt and reject unknown identities and statuses", async () => {
      const ok = await sendMessage(pool, { project_key: SCOPE[0], sender: "metagpt", recipient: "claude", subject: "s", body: "b" });
      assert.equal(ok.message.sender, "metagpt");
      for (const [col, row] of [
        ["sender", { project_key: SCOPE[0], sender: "intruder", recipient: "claude", subject: "s", body: "b" }],
        ["recipient", { project_key: SCOPE[0], sender: "claude", recipient: "everyone", subject: "s", body: "b" }]
      ]) {
        await assert.rejects(sendMessage(pool, row), (e) => e.code === "23514", `${col} check must reject`);
      }
      await assert.rejects(pool.query("UPDATE gaia_project_messages SET status='deleted' WHERE id=$1", [ok.message.id]), (e) => e.code === "23514");
      await pool.query("TRUNCATE gaia_project_messages, gaia_project_events RESTART IDENTITY");
    });

    await t.test("send, receive and acknowledge: MetaGPT round trip with events", async () => {
      // Tower -> MetaGPT (in scope), Tower -> MetaGPT (out of scope), Tower -> both.
      const inScope = (await sendMessage(pool, { project_key: SCOPE[0], sender: "claude", recipient: "metagpt", subject: "Auftrag", body: "RESULT?" })).message;
      const outScope = (await sendMessage(pool, { project_key: "operating_model", sender: "claude", recipient: "metagpt", subject: "x", body: "x" })).message;
      const both = (await sendMessage(pool, { project_key: SCOPE[0], sender: "chatgpt", recipient: "both", subject: "x", body: "x" })).message;

      const inbox = await listInbox(pool, { recipient: "metagpt", status: "all", limit: 30, scope: SCOPE });
      assert.deepEqual(inbox.messages.map((m) => m.id), [inScope.id], "only own, in-scope messages; never 'both'");
      assert.deepEqual((await listInbox(pool, { recipient: "metagpt", status: "all", limit: 30, scope: [] })).messages, [], "empty scope sees nothing");

      assert.equal((await ackMessage(pool, { id: outScope.id, actor: "metagpt", status: "done", scope: SCOPE })).updated, false);
      assert.equal((await ackMessage(pool, { id: both.id, actor: "metagpt", status: "done", scope: SCOPE })).updated, false);
      const ack = await ackMessage(pool, { id: inScope.id, actor: "metagpt", status: "acknowledged", scope: SCOPE });
      assert.equal(ack.updated, true);
      assert.equal(ack.message.status, "acknowledged");
      assert.equal((await ackMessage(pool, { id: inScope.id, actor: "metagpt", status: "acknowledged", scope: SCOPE })).updated, false,
        "an identical acknowledgement does not emit a second event");
      assert.equal((await ackMessage(pool, { id: inScope.id, actor: "metagpt", status: "done", scope: SCOPE })).updated, true);
      assert.equal((await ackMessage(pool, { id: inScope.id, actor: "metagpt", status: "done", scope: SCOPE })).updated, false, "exactly once");

      // MetaGPT -> Claude reply; the tower inbox keeps its behaviour (own + both, not metagpt).
      const reply = (await sendMessage(pool, { project_key: SCOPE[0], sender: "metagpt", recipient: "claude", subject: "Re", body: "RESULT 42" })).message;
      const claudeInbox = await listInbox(pool, { recipient: "claude", status: "open", limit: 30 });
      assert.deepEqual(claudeInbox.messages.map((m) => m.id).sort(), [both.id, reply.id].sort());

      const events = (await pool.query("SELECT event_type, actor, payload->>'message_id' AS mid FROM gaia_project_events ORDER BY id")).rows;
      assert.deepEqual(events.map((e) => `${e.event_type}:${e.actor}`), [
        "message_sent:claude", "message_sent:claude", "message_sent:chatgpt",
        "message_status_changed:metagpt", "message_status_changed:metagpt", "message_sent:metagpt"
      ]);
      assert.equal(events.filter((e) => e.event_type === "message_status_changed").every((e) => e.mid === String(inScope.id)), true);
    });

    await t.test("rejects a wrongly targeted database before any bridge tables are created", async () => {
      const url = new URL(process.env.GAIA_TEST_DATABASE_URL);
      // The guarded disposable database is local, but public is not a permitted test schema.
      url.searchParams.set("options", "-c search_path=public");
      const srv = await startServer({ DATABASE_URL: url.toString(), GAIA_MESSAGE_SCHEMA_INIT: "isolated" });
      try {
        assert.equal((await fetch(srv.base + "/health")).status, 503);
        const sid = await openSession(srv.base, CLAUDE_TOKEN);
        const attempt = await call(srv.base, CLAUDE_TOKEN, sid, "gaia_message_send",
          { project_key: SCOPE[0], sender: "claude", recipient: "metagpt", subject: "must not write", body: "test" });
        assert.equal(attempt.isError, true);
        const { rows } = await pool.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('gaia_memory','gaia_tasks','gaia_project_messages','gaia_project_events')");
        assert.deepEqual(rows, []);
      } finally {
        srv.child.kill();
      }
    });

    await t.test("end to end through the bridge with GAIA_MESSAGE_SCHEMA_INIT=isolated", async () => {
      await pool.query("DROP TABLE gaia_project_messages, gaia_project_events");
      const url = new URL(process.env.GAIA_TEST_DATABASE_URL);
      url.searchParams.set("options", `-c search_path=${db.schema}`);
      const srv = await startServer({ DATABASE_URL: url.toString(), GAIA_MESSAGE_SCHEMA_INIT: "isolated" });
      try {
        const sidM = await openSession(srv.base, METAGPT_TOKEN);
        const sidC = await openSession(srv.base, CLAUDE_TOKEN);
        const sent = await call(srv.base, CLAUDE_TOKEN, sidC, "gaia_message_send",
          { project_key: SCOPE[0], sender: "claude", recipient: "metagpt", subject: "E2E", body: "Bitte quittieren" });
        assert.equal(sent.isError, false, sent.text);
        const id = JSON.parse(sent.text).message.id;
        const inboxRes = await call(srv.base, METAGPT_TOKEN, sidM, "gaia_message_inbox", { recipient: "metagpt" });
        assert.equal(inboxRes.isError, false, inboxRes.text);
        const inbox = JSON.parse(inboxRes.text);
        assert.deepEqual(inbox.messages.map((m) => m.id), [id]);
        const ackRes = await call(srv.base, METAGPT_TOKEN, sidM, "gaia_message_ack", { id: Number(id), actor: "metagpt", status: "done" });
        assert.equal(ackRes.isError, false, ackRes.text);
        const ack = JSON.parse(ackRes.text);
        assert.equal(ack.updated, true);
        const reply = await call(srv.base, METAGPT_TOKEN, sidM, "gaia_message_send",
          { project_key: SCOPE[0], sender: "metagpt", recipient: "claude", subject: "Re E2E", body: "erledigt" });
        assert.equal(reply.isError, false, reply.text);
        const denied = await call(srv.base, METAGPT_TOKEN, sidM, "gaia_message_send",
          { project_key: "operating_model", sender: "metagpt", recipient: "claude", subject: "x", body: "x" });
        assert.match(denied.text, /outside the MetaGPT scope/);
        const { rows } = await pool.query("SELECT sender, recipient, status FROM gaia_project_messages ORDER BY id");
        assert.deepEqual(rows, [
          { sender: "claude", recipient: "metagpt", status: "done" },
          { sender: "metagpt", recipient: "claude", status: "open" }
        ]);
      } finally {
        srv.child.kill();
      }
    });
  } finally {
    await db.close();
  }
});

const CLAUDE_TOKEN = "test-claude-token-".padEnd(48, "C");
const METAGPT_TOKEN = "test-metagpt-token-".padEnd(48, "M");

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startServer(extraEnv) {
  const port = await availablePort();
  const child = spawn(process.execPath, ["server.js"], {
    env: { ...process.env, PORT: String(port), GAIA_MCP_TOKEN: "", GAIA_MCP_TOKEN_CHATGPT: "",
      GAIA_MCP_TOKEN_CLAUDE: CLAUDE_TOKEN, GAIA_MCP_TOKEN_METAGPT: METAGPT_TOKEN, GAIA_METAGPT_PROJECT_KEYS: SCOPE.join(","),
      GAIA_CLAUDE_FIRE_URL: "", GAIA_CLAUDE_FIRE_TOKEN: "", ...extraEnv },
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
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "messages-pg-test", version: "1.0" } } });
  assert.equal(init.status, 200);
  await init.text();
  const sid = init.headers.get("mcp-session-id");
  await (await mcp(base, token, { jsonrpc: "2.0", method: "notifications/initialized" }, sid)).text();
  return sid;
}

async function call(base, token, sid, name, args) {
  const res = await mcp(base, token, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, sid);
  const body = parse(await res.text());
  if (body.error) return { isError: true, text: body.error.message };
  return { isError: body.result.isError === true, text: body.result.content[0].text };
}
