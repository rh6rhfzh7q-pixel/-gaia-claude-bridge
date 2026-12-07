// Internal hub messages between assistants (gaia_project_messages).
//
// The data functions live here so they can be tested against a real database
// (test/messages.pg.test.js). Authorization of the self-reported identity
// fields happens in server.js before these functions are called.
//
// MESSAGE_SCHEMA_SQL is only executed when GAIA_MESSAGE_SCHEMA_INIT=isolated is
// set (isolated staging database such as gaia_g1_iso). Production never sets
// it, and because every statement is CREATE ... IF NOT EXISTS an existing
// table (including its constraints) is never changed.

export const MESSAGE_SENDERS = ["claude", "chatgpt", "user", "metagpt"];
export const MESSAGE_RECIPIENTS = ["claude", "chatgpt", "both", "metagpt"];
export const MESSAGE_STATUSES = ["open", "acknowledged", "done"];

export const MESSAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS gaia_project_events (
  id BIGSERIAL PRIMARY KEY,
  project_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT,
  version INT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS gaia_project_messages (
  id BIGSERIAL PRIMARY KEY,
  project_key TEXT NOT NULL CHECK (length(project_key) BETWEEN 1 AND 100),
  sender TEXT NOT NULL CHECK (sender IN ('claude','chatgpt','user','metagpt')),
  recipient TEXT NOT NULL CHECK (recipient IN ('claude','chatgpt','both','metagpt')),
  subject TEXT NOT NULL CHECK (length(subject) >= 1),
  body TEXT NOT NULL CHECK (length(body) >= 1),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS gaia_project_messages_recipient_idx
  ON gaia_project_messages (recipient, status, id DESC);
`;

export function messageSchemaInitEnabled(env = process.env) {
  return env.GAIA_MESSAGE_SCHEMA_INIT === "isolated";
}

export async function sendMessage(pool, { project_key, sender, recipient, subject, body }) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const q = await c.query(
      "INSERT INTO gaia_project_messages(project_key,sender,recipient,subject,body) VALUES($1,$2,$3,$4,$5) RETURNING *",
      [project_key, sender, recipient, subject, body]
    );
    await c.query(
      "INSERT INTO gaia_project_events(project_key,event_type,actor,payload) VALUES($1,'message_sent',$2,$3::jsonb)",
      [project_key, sender, JSON.stringify({ message_id: q.rows[0].id, recipient, subject })]
    );
    await c.query("COMMIT");
    return { message: q.rows[0] };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

// MetaGPT (scope given) sees only messages addressed to "metagpt" within its
// project keys; the towers keep the previous behaviour (own + "both").
export async function listInbox(pool, { recipient, status, limit, scope }) {
  if (scope) {
    return { messages: (await pool.query(
      "SELECT * FROM gaia_project_messages WHERE recipient='metagpt' AND project_key=ANY($1::text[]) AND ($2='all' OR status=$2) ORDER BY id DESC LIMIT $3",
      [scope, status, limit]
    )).rows };
  }
  return { messages: (await pool.query(
    "SELECT * FROM gaia_project_messages WHERE recipient IN ($1,'both') AND ($2='all' OR status=$2) ORDER BY id DESC LIMIT $3",
    [recipient, status, limit]
  )).rows };
}

export async function ackMessage(pool, { id, actor, status, scope }) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const q = scope
      ? await c.query(
        "UPDATE gaia_project_messages SET status=$3,updated_at=NOW() WHERE id=$1 AND recipient='metagpt' AND project_key=ANY($2::text[]) AND status IN ('open','acknowledged') RETURNING *",
        [id, scope, status])
      : await c.query(
        "UPDATE gaia_project_messages SET status=$3,updated_at=NOW() WHERE id=$1 AND recipient IN ($2,'both') AND status IN ('open','acknowledged') RETURNING *",
        [id, actor, status]);
    if (!q.rows.length) {
      await c.query("ROLLBACK");
      return { updated: false, message: "No eligible message, or already completed" };
    }
    await c.query(
      "INSERT INTO gaia_project_events(project_key,event_type,actor,payload) VALUES($1,'message_status_changed',$2,$3::jsonb)",
      [q.rows[0].project_key, actor, JSON.stringify({ message_id: id, status })]
    );
    await c.query("COMMIT");
    return { updated: true, message: q.rows[0] };
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
