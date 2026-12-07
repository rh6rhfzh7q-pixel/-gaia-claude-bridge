import test from "node:test";
import assert from "node:assert/strict";
import { requireIsolatedMessageDatabase } from "../messages.js";

const fakePool = (identity) => ({
  async query(sql) {
    assert.match(sql, /^SELECT current_database\(\)/);
    return { rows: [identity] };
  }
});

test("schema initialization requires the isolated live database and its marker", async () => {
  const identity = { database: "gaia_g1_iso", schema: "public", marker: "gaia-g1-isolated-message-schema-v1" };
  await requireIsolatedMessageDatabase(fakePool(identity), "postgres://db.invalid/gaia_g1_iso");
  for (const other of [{ database: "production" }, { schema: "unexpected" }, { marker: null }]) {
    await assert.rejects(requireIsolatedMessageDatabase(fakePool({ ...identity, ...other }), "postgres://db.invalid/gaia_g1_iso"),
      /database identity not verified/);
  }
});

test("the disposable fixture exception is local only", async () => {
  const identity = { database: "gaia_test", schema: "gaia_it_010203040506", marker: "gaia-disposable-test-database" };
  await requireIsolatedMessageDatabase(fakePool(identity), "postgres://127.0.0.1/gaia_test");
  await assert.rejects(requireIsolatedMessageDatabase(fakePool(identity), "postgres://db.invalid/gaia_test"), /database identity not verified/);
});
