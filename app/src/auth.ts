// Sign-in for the public deployment: the MCP server becomes its own OAuth
// authorization server in front of GitHub (mcp-use oauthProxy). Claude and
// other MCP clients discover it automatically, the user signs in with GitHub,
// and only the GitHub accounts listed in GPSJAM_ALLOWED_GITHUB_USERS get a
// token. State (clients, grants, tokens) is kept encrypted in a local SQLite
// file so sign-ins survive restarts.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { github, oauthProxy, type OAuthProxyStorage, type UpstreamUser } from "mcp-use/oauth";

export type GpsjamUser = { id: string; login: string; name?: string };

/** Key-value store for the OAuth proxy on node:sqlite. Single process, so each statement is atomic. */
export function sqliteStorage(file: string): OAuthProxyStorage {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER NOT NULL)");
  const now = () => Math.floor(Date.now() / 1000);
  const get = db.prepare("SELECT v FROM kv WHERE k = ? AND exp > ?");
  const set = db.prepare("INSERT INTO kv (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp");
  const del = db.prepare("DELETE FROM kv WHERE k = ?");
  const take = db.prepare("DELETE FROM kv WHERE k = ? RETURNING v, exp");
  const purgeOne = db.prepare("DELETE FROM kv WHERE k = ? AND exp <= ?");
  const add = db.prepare("INSERT INTO kv (k, v, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO NOTHING");
  const purge = db.prepare("DELETE FROM kv WHERE exp <= ?");
  setInterval(() => purge.run(now()), 3600_000).unref();
  return {
    async get(k) {
      return (get.get(k, now()) as { v: string } | undefined)?.v;
    },
    async set(k, v, ttl) {
      set.run(k, v, now() + ttl);
    },
    async delete(k) {
      del.run(k);
    },
    async take(k) {
      const row = take.get(k) as { v: string; exp: number } | undefined;
      return row && row.exp > now() ? row.v : undefined;
    },
    async add(k, v, ttl) {
      purgeOne.run(k, now());
      return add.run(k, v, now() + ttl).changes > 0;
    },
  };
}

export function allowedUsers(raw = process.env.GPSJAM_ALLOWED_GITHUB_USERS ?? ""): Set<string> {
  return new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/** True when GitHub sign-in is configured. */
export function oauthEnabled(): boolean {
  return Boolean(process.env.GPSJAM_GITHUB_CLIENT_ID);
}

/** Builds the OAuth provider, or throws with a clear message when the configuration is incomplete. */
export function buildOAuth() {
  const env = process.env;
  const allow = allowedUsers();
  if (!env.GPSJAM_GITHUB_CLIENT_SECRET) throw new Error("GPSJAM_GITHUB_CLIENT_SECRET is required with GPSJAM_GITHUB_CLIENT_ID");
  if (allow.size === 0) throw new Error("GPSJAM_ALLOWED_GITHUB_USERS is required with GitHub sign-in (comma-separated GitHub logins or numeric ids)");
  if (!env.MCP_URL) throw new Error("MCP_URL (public origin, for example https://jam.example.com) is required with GitHub sign-in");
  if ((env.MCP_USE_OAUTH_SECRET ?? "").length < 32 && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(env.MCP_URL))
    throw new Error("MCP_USE_OAUTH_SECRET (32+ random characters, for example `openssl rand -base64 32`) is required with GitHub sign-in");

  const gh = github({
    clientId: env.GPSJAM_GITHUB_CLIENT_ID!,
    clientSecret: env.GPSJAM_GITHUB_CLIENT_SECRET,
    scopes: ["read:user"],
    ...(env.GPSJAM_GITHUB_BASE_URL ? { baseUrl: env.GPSJAM_GITHUB_BASE_URL } : {}), // test emulator / GHES
  });
  // Refuse sign-in for anyone not on the list, before a token is issued.
  const upstream = {
    ...gh,
    async fetchUser(...args: Parameters<typeof gh.fetchUser>) {
      const user = await gh.fetchUser(...args);
      const login = String(user.profile.login ?? "").toLowerCase();
      if (!allow.has(login) && !allow.has(user.subject)) {
        console.warn(`[auth] refused GitHub user ${login || user.subject}: not in GPSJAM_ALLOWED_GITHUB_USERS`);
        throw new Error(`GitHub user ${login || user.subject} is not allowed on this server`);
      }
      return user;
    },
  };

  return oauthProxy<GpsjamUser>({
    upstream,
    secret: env.MCP_USE_OAUTH_SECRET,
    storage: sqliteStorage(join(env.GPSJAM_HOME ?? join(process.cwd(), ".data"), "oauth.db")),
    consent: { mode: "remember" },
    accessTokenTtl: 3600,
    resourceName: "GPS Jamming Monitor",
    mapUser: (u: UpstreamUser) => ({
      id: u.subject,
      login: String(u.profile.login ?? u.subject),
      ...(typeof u.profile.name === "string" ? { name: u.profile.name } : {}),
    }),
  });
}
