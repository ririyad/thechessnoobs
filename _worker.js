/* Keeps the shared player list for the ratings page. Runs on Cloudflare Pages.
   Needs, under the project's Settings:
     DB              a D1 database binding
     GROUP_PASSCODE  a secret that lets friends add themselves
     ADMIN_PASSCODE  a secret that also lets you remove players            */

const SETUP = [
  `CREATE TABLE IF NOT EXISTS players (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     chesscom TEXT NOT NULL DEFAULT '',
     lichess TEXT NOT NULL DEFAULT '',
     color INTEGER NOT NULL DEFAULT 0,
     added TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  "CREATE UNIQUE INDEX IF NOT EXISTS one_chesscom ON players (lower(chesscom)) WHERE chesscom <> ''",
  "CREATE UNIQUE INDEX IF NOT EXISTS one_lichess ON players (lower(lichess)) WHERE lichess <> ''",
];
const COLORS = 7, MAX_PLAYERS = 60;
let ready = false;

const reply = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const fail = (status, error) => reply({ error }, status);

/* Compares digests, so the time taken says nothing about the passcode. */
async function same(a, b) {
  if (!a || !b) return false;
  const hash = async v => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
  const [x, y] = await Promise.all([hash(a), hash(b)]);
  return x.reduce((d, v, i) => d | (v ^ y[i]), 0) === 0;
}

async function api(request, env, url) {
  if (url.pathname !== "/api/players") return fail(404, "Not found.");
  if (!env.DB) return fail(503, "The database isn't connected yet. Add a D1 binding named DB in Cloudflare, then deploy again.");
  if (!ready) { await env.DB.batch(SETUP.map(q => env.DB.prepare(q))); ready = true; }

  const list = async () => (await env.DB.prepare("SELECT id, name, chesscom, lichess, color FROM players ORDER BY id").all()).results;
  if (request.method === "GET") return reply({ players: await list() });
  if (request.method !== "POST" && request.method !== "DELETE") return fail(405, "Not allowed.");

  const from = request.headers.get("origin");
  if (from && from !== url.origin) return fail(403, "Not allowed.");
  let body;
  try { const text = await request.text(); body = text.length < 2000 && JSON.parse(text); } catch {}
  if (!body || typeof body !== "object") return fail(400, "That request couldn't be read.");
  const text = k => typeof body[k] === "string" ? body[k].trim() : "";

  if (!env.GROUP_PASSCODE || !env.ADMIN_PASSCODE) return fail(503, "The passcodes aren't set yet. Add GROUP_PASSCODE and ADMIN_PASSCODE in Cloudflare, then deploy again.");
  const admin = await same(text("passcode"), env.ADMIN_PASSCODE);
  if (!admin && !(request.method === "POST" && await same(text("passcode"), env.GROUP_PASSCODE))) return fail(401, "That passcode isn't right.");

  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM players WHERE id = ?").bind(Number(body.id) || 0).run();
    return reply({ players: await list() });
  }

  const name = text("name").replace(/\s+/g, " "), chesscom = text("chesscom"), lichess = text("lichess");
  if (!name || name.length > 24) return fail(400, "Enter a name of up to 24 characters.");
  if (!chesscom && !lichess) return fail(400, "Enter a Chess.com or Lichess username.");
  for (const u of [chesscom, lichess]) if (u && !/^[\w-]{2,30}$/.test(u)) return fail(400, "Usernames can only have letters, numbers, - and _.");

  const players = await list(), eq = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();
  const match = players.filter(p => eq(p.chesscom, chesscom) || eq(p.lichess, lichess));
  if (match.length > 1) return fail(409, "Those two usernames belong to different players on the list.");
  let id;
  if (match.length) {
    /* Already listed: update them. This is how someone adds a Lichess account later. */
    id = match[0].id;
    await env.DB.prepare("UPDATE players SET name = ?, chesscom = ?, lichess = ? WHERE id = ?")
      .bind(name, chesscom || match[0].chesscom, lichess || match[0].lichess, id).run();
  } else {
    if (players.length >= MAX_PLAYERS) return fail(409, "The list is full.");
    const used = new Set(players.map(p => p.color)), free = [...Array(COLORS).keys()].find(c => !used.has(c));
    const done = await env.DB.prepare("INSERT INTO players (name, chesscom, lichess, color) VALUES (?, ?, ?, ?)")
      .bind(name, chesscom, lichess, free ?? players.length % COLORS).run();
    id = done.meta.last_row_id;
  }
  return reply({ players: await list(), id });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try { return await api(request, env, url); }
    catch (e) { console.error(e); return fail(500, "The player list had a problem. Try again in a minute."); }
  },
};
