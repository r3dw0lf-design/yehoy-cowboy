import { ensureSchema } from "./db.js";
import { HttpError, json, readJson } from "./util.js";
import { signup, login, logout, authenticate, publicUser } from "./auth.js";
import { listPlayers, createDuel, respondDuel, cancelDuel, setReady, getDuel, postScore, poll, setGun } from "./duels.js";
import { getArmory, buyGun, upgradeGun, setSkin, equipGun } from "./armory.js";
import { singleCoins } from "../public/js/guns.js";

const SOLO_COINS_PER_DAY = 5000;
// Anti-cheat: the server notes when a solo run starts. The best score possible grows with play time, with lots of room for great players.
const maxScore = (seconds) => 5000 + 1000 * seconds + 10 * seconds * seconds;
// DELETE ... RETURNING uses a run up in one step, so one run can only be cashed in once.
async function scoreFits(env, userId, score, now) {
  const run = await env.DB.prepare("DELETE FROM rate_limits WHERE key = ? RETURNING window_start").bind(`run:${userId}`).first();
  return !!run && score <= maxScore((now - run.window_start) / 1000);
}
// One statement adds to today's total, so scores sent at the same moment can't each get the full limit.
async function dailyCoins(env, userId, wanted, now) {
  const day = now - (now % 86400000);
  const row = await env.DB.prepare(
    "INSERT INTO rate_limits (key, count, window_start) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET count = MIN(count + ?2, 1000000000) RETURNING count"
  ).bind(`solo:${userId}:${day}`, wanted, day).first();
  return Math.max(0, Math.min(wanted, SOLO_COINS_PER_DAY - (row.count - wanted)));
}

async function handleApi(request, env, url) {
  const now = Date.now();
  const method = request.method;
  const path = url.pathname.replace(/\/+$/, "");

  // Basic CSRF guard: state-changing requests must come from our own site
  if (method !== "GET" && method !== "HEAD") {
    const origin = request.headers.get("origin");
    if (origin && new URL(origin).host !== url.host) throw new HttpError(403, "Bad origin.");
  }

  // ---- public routes ----
  if (path === "/api/signup" && method === "POST") return signup(env, request, now);
  if (path === "/api/login" && method === "POST") return login(env, request, now);
  if (path === "/api/logout" && method === "POST") return logout(env, request);

  // ---- everything below needs a logged-in player ----
  const me = await authenticate(env, request, now);
  if (!me) throw new HttpError(401, "Please sign in.");

  if (path === "/api/me" && method === "GET") return json({ user: publicUser(me), serverTime: now });

  if (path === "/api/run" && method === "POST") {
    await env.DB.prepare("INSERT OR REPLACE INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)").bind(`run:${me.id}`, now).run();
    return json({ ok: true });
  }

  if (path === "/api/score" && method === "POST") {
    const body = await readJson(request);
    const score = Math.floor(Number(body.score));
    if (!Number.isFinite(score) || score < 0 || score > 10000000) throw new HttpError(400, "Bad score.");
    // The game runs on the phone, so a score can be faked. A daily limit on solo coins keeps that from paying much.
    if (!(await scoreFits(env, me.id, score, now))) return json({ high_score: me.high_score, newRecord: false, coinsEarned: 0, coins: me.coins });
    const earned = await dailyCoins(env, me.id, singleCoins(score), now);
    await env.DB.prepare("UPDATE users SET high_score=MAX(high_score,?), coins=coins+? WHERE id=?").bind(score, earned, me.id).run();
    return json({ high_score: Math.max(me.high_score, score), newRecord: score > me.high_score, coinsEarned: earned, coins: me.coins + earned });
  }

  if (path === "/api/leaderboard" && method === "GET") {
    const top = await env.DB.prepare(
      "SELECT username, high_score FROM users WHERE high_score > 0 ORDER BY high_score DESC LIMIT 10"
    ).all();
    const duelists = await env.DB.prepare(
      "SELECT username, wins, losses, draws, best_duel_score FROM users WHERE wins > 0 ORDER BY wins DESC, losses ASC LIMIT 10"
    ).all();
    return json({ topScores: top.results, topDuelists: duelists.results });
  }

  if (path === "/api/armory" && method === "GET") return getArmory(env, me);
  if (path === "/api/shop/buy" && method === "POST") return buyGun(env, request, me);
  if (path === "/api/shop/upgrade" && method === "POST") return upgradeGun(env, request, me);
  if (path === "/api/armory/skin" && method === "POST") return setSkin(env, request, me);
  if (path === "/api/armory/equip" && method === "POST") return equipGun(env, request, me);

  if (path === "/api/players" && method === "GET") return listPlayers(env, me, now);
  if (path === "/api/poll" && method === "GET") return poll(env, me, now);
  if (path === "/api/duels" && method === "POST") return createDuel(env, request, me, now);

  const m = path.match(/^\/api\/duels\/(\d+)(?:\/(respond|cancel|ready|score|gun))?$/);
  if (m) {
    const id = parseInt(m[1], 10);
    const action = m[2];
    if (!action && method === "GET") return getDuel(env, me, id, now);
    if (action === "respond" && method === "POST") return respondDuel(env, request, me, id, now);
    if (action === "cancel" && method === "POST") return cancelDuel(env, me, id, now);
    if (action === "ready" && method === "POST") return setReady(env, request, me, id, now);
    if (action === "score" && method === "POST") return postScore(env, request, me, id, now);
    if (action === "gun" && method === "POST") return setGun(env, request, me, id, now);
  }

  throw new HttpError(404, "Nothing here.");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        await ensureSchema(env.DB);
        return await handleApi(request, env, url);
      } catch (e) {
        if (e instanceof HttpError) return json({ error: e.message }, e.status);
        console.error("API error:", e);
        return json({ error: "Something went wrong on the ranch. Try again." }, 500);
      }
    }
    // everything else is the static site
    return env.ASSETS.fetch(request);
  },
};
