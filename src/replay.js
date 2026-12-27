import { blank } from "./stub.js"; // must stay first
import { Game } from "../public/js/game.js";
import { sfx } from "../public/js/sfx.js";
import { gunStats } from "../public/js/guns.js";

for (const k of Object.keys(sfx)) if (typeof sfx[k] === "function") sfx[k] = () => {};

export function replay({ mode = "single", seed, duration, gun, ticks, log }) {
  const game = new Game(blank(), { mode, duration, headless: true, seed, gun: { ...gun, stats: gunStats(gun.id, gun.level) } });
  let i = 0, fast = 0, chain = 0, last = null;
  const wait = Math.ceil(game.gs.cooldown * 60); // ticks before the gun can fire again
  for (let tick = 0; tick < ticks && !game.over; tick++) {
    const events = [];
    while (i < log.length && log[i][0] === tick) {
      const [, kind, x, y] = log[i++];
      if ((kind !== 0 && kind !== 1) || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 320 || y < 0 || y > 180) throw new Error("bad input");
      if (events.length < 3) events.push([kind, x, y]);
    }
    const shots = game.shots;
    game.step(events);
    if (game.shots > shots) {
      const s = events.find((e) => e[0] === 0);
      // Too fast to be a person: a far jump, fired the very moment the gun is ready again.
      chain = last && Math.abs(tick - last.tick - wait) <= 1 && Math.hypot(s[1] - last.x, s[2] - last.y) >= 60 ? chain + 1 : 0;
      fast = Math.max(fast, chain);
      last = { tick, x: s[1], y: s[2] };
    }
  }
  return { score: game.score, shots: game.shots, hits: game.hits, fast, suspicious: fast >= 6 && game.hits >= game.shots * 0.4 };
}

export class Replay {
  async fetch(request) {
    try { return Response.json(replay(await request.json())); }
    catch (e) { console.error(e); return new Response("bad run", { status: 400 }); }
  }
}
