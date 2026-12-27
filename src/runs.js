import { HttpError, json } from "./util.js";
import { singleCoins } from "../public/js/guns.js";

export async function startRun(env, me, now) {
  const user = await env.DB.prepare("SELECT equipped FROM users WHERE id=?").bind(me.id).first();
  const row = await env.DB.prepare("SELECT gun_id, level, skin FROM user_guns WHERE user_id=? AND gun_id=?").bind(me.id, user.equipped).first();
  const gun = row ? { id: row.gun_id, level: row.level, skin: row.skin } : { id: "rifle", level: 1, skin: "classic" };
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  await env.DB.prepare("INSERT OR REPLACE INTO runs (user_id, seed, gun, started) VALUES (?,?,?,?)").bind(me.id, seed, JSON.stringify(gun), now).run();
  return json({ seed, gun });
}

// The phone sends only its inputs. The score is whatever the replay says it is.
export async function finishRun(env, request, me, now, dailyCoins) {
  const { ticks, log } = await readRun(request);
  if (!Number.isInteger(ticks) || ticks < 1 || ticks > 216000 || !Array.isArray(log) || log.length > 20000) throw new HttpError(400, "Bad run.");
  const run = await env.DB.prepare("DELETE FROM runs WHERE user_id=? RETURNING seed, gun, started").bind(me.id).first();
  const nothing = () => json({ high_score: me.high_score, newRecord: false, coinsEarned: 0, coins: me.coins });
  if (!run || ticks > ((now - run.started) / 1000) * 60 + 120) return nothing(); // no run, or played faster than real time
  const { score, suspicious } = await replayOnServer(env, me.id, { seed: run.seed, gun: JSON.parse(run.gun), ticks, log });
  // Only noted, never punished: touch players jump around the screen too, so this can't prove cheating.
  if (suspicious) await flag(env, me.id, now);
  const earned = await dailyCoins(env, me.id, singleCoins(score), now);
  await env.DB.prepare("UPDATE users SET high_score=MAX(high_score,?), coins=coins+? WHERE id=?").bind(score, earned, me.id).run();
  return json({ score, high_score: Math.max(me.high_score, score), newRecord: score > me.high_score, coinsEarned: earned, coins: me.coins + earned });
}

// A long run is far bigger than a normal request, so runs have their own size limit.
export async function readRun(request) {
  const text = await request.text();
  if (text.length > 600000 || !(request.headers.get("content-type") || "").includes("application/json")) throw new HttpError(413, "Bad run.");
  try { return JSON.parse(text) || {}; } catch { throw new HttpError(400, "Bad run."); }
}

export async function replayOnServer(env, userId, run) {
  const stub = env.REPLAY.get(env.REPLAY.idFromName(`u${userId}`));
  const res = await stub.fetch("https://replay/", { method: "POST", body: JSON.stringify(run) });
  if (!res.ok) throw new HttpError(400, "Bad run.");
  return res.json();
}

// Counted for the owner to review. Nothing happens to the player.
export const flag = (env, userId, now) => env.DB.prepare("INSERT INTO rate_limits (key, count, window_start) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET count = count + 1, window_start = ?2").bind(`flag:${userId}`, now).run();
