import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

import { POST } from "@/app/api/auth/sign-out-others/route";
import { hashToken, SESSION_COOKIE_NAME } from "@/lib/auth/session";

const origin = "https://agentkey.dev";
const request = (session = "current", headers: Record<string, string> = {}) =>
  new NextRequest(origin + "/api/auth/sign-out-others", {
    method: "POST",
    headers: {
      origin,
      "x-agentkey-confirm": "sign-out-others",
      cookie: `${SESSION_COOKIE_NAME}=${session}`,
      ...headers,
    },
  });

test("sign out others requires a same-origin browser, session and explicit confirmation", async (t) => {
  const prior = process.env.APP_URL;
  process.env.APP_URL = origin;
  t.after(() => {
    if (prior === undefined) Reflect.deleteProperty(process.env, "APP_URL");
    else process.env.APP_URL = prior;
  });
  assert.equal((await POST(request("current", { origin: "https://other.test" }))).status, 403);
  assert.equal((await POST(request("current", { authorization: "Bearer synthetic" }))).status, 403);
  assert.equal((await POST(request(""))).status, 401);
  assert.equal((await POST(request("current", { "x-agentkey-confirm": "" }))).status, 400);
});

test("only other active sessions for this account are revoked and audited once", {
  skip: !process.getBuiltinModule?.("node:sqlite"),
}, async (t) => {
  // The supported Node 20 runtime has no built-in SQLite.
  const moduleName = "node:sqlite";
  const { DatabaseSync } = await import(moduleName);
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE auth_sessions (id, user_id, selected_organization_id, token_hash, revoked_at, expires_at, updated_at);
    CREATE TABLE organization_memberships (user_id, organization_id, role);
    CREATE TABLE audit_log (id, organization_id, actor_type, actor_id, actor_label, action, created_at);
    INSERT INTO organization_memberships VALUES ('alice', 'primary', 'admin');
  `);
  const insert = db.prepare("INSERT INTO auth_sessions VALUES (?,?,?,?,?,?,1)");
  const expiry = Date.now() + 60_000;
  insert.run("current", "alice", "primary", hashToken("current"), null, expiry);
  insert.run("other", "alice", "secondary", hashToken("other"), null, expiry);
  insert.run("expired", "alice", "primary", hashToken("expired"), null, 1);
  insert.run("revoked", "alice", "primary", hashToken("revoked"), 1, expiry);
  insert.run("unrelated", "bob", "primary", hashToken("unrelated"), null, expiry);

  const d1 = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          const values = Object.fromEntries(args.map((v, i) => [i + 1, v]));
          return () => sql.trim().startsWith("SELECT")
            ? { results: db.prepare(sql).all(values) }
            : { meta: db.prepare(sql).run(values) };
        },
      };
    },
    batch: (statements: (() => unknown)[]) => statements.map(run => run()),
  };
  const key = Symbol.for("__cloudflare-context__");
  const prior = Reflect.get(globalThis, key);
  const priorUrl = process.env.APP_URL;
  process.env.APP_URL = origin;
  Reflect.set(globalThis, key, { env: { DB: d1 } });
  t.after(() => {
    db.close();
    if (prior === undefined) Reflect.deleteProperty(globalThis, key);
    else Reflect.set(globalThis, key, prior);
    if (priorUrl === undefined) Reflect.deleteProperty(process.env, "APP_URL");
    else process.env.APP_URL = priorUrl;
  });

  for (const token of ["expired", "revoked", "unrelated", "unknown"]) {
    assert.equal((await POST(request(token))).status, 401);
  }
  const response = await POST(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), { revoked: 1 });
  assert.deepEqual(await (await POST(request())).json(), { revoked: 0 });
  assert.deepEqual(db.prepare("SELECT id FROM auth_sessions WHERE updated_at <> 1").get().id, "other");
  assert.equal(db.prepare("SELECT count(*) n FROM auth_sessions WHERE updated_at <> 1").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log").get().n, 1);
  assert.equal(db.prepare("SELECT actor_id FROM audit_log").get().actor_id, "alice");
});
