// The bird-shooting game. One engine for single player and duels.
// Birds move as a pure function of time, so in a duel both players see the
// exact same birds at the exact same moment (same seed + synced clock).
import { W, H, HORIZON } from "./scene.js";
import { drawBackdropGame } from "./backdrop.js";
import { BIRD_TYPES, FRAMES, getSprite, getProp, POSTER_W, POSTER_H, spriteSize, drawText, textWidth } from "./sprites.js";
import { sfx } from "./sfx.js";
import { gunStats } from "./guns.js";
import { drawGun, GUN_ART } from "./guns-art.js";
import { skinOf } from "./guns.js";

export function mulberry32(a) {
  a = a >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DUEL_RELOAD_TIME = 2;
const KILLS_PER_LEVEL = 5; // single player
const SECONDS_PER_LEVEL = 12; // duel

export const pointsMult = (level) => 1 + 0.15 * (level - 1);
const comboMult = (streak) => Math.min(5, 1 + Math.floor(streak / 3));

function pickType(rng, level) {
  const list = [];
  let total = 0;
  for (const [name, t] of Object.entries(BIRD_TYPES)) {
    if (level < t.minLevel || t.hidden) continue;
    let w = t.weight;
    if (t.big && !t.boss) w += level * 0.15; // bigger birds show up more as you go
    if (t.boss) w += level * 0.35;
    list.push([name, w]);
    total += w;
  }
  let r = rng() * total;
  for (const [name, w] of list) {
    r -= w;
    if (r <= 0) return name;
  }
  return list[0][0];
}

let birdSeq = 0;
function makeBird(rng, level, spawnT) {
  const type = pickType(rng, level);
  const spec = BIRD_TYPES[type];
  const { w, h, hx, hy, hw, hh, head } = spriteSize(type);
  const lerp = (r) => r[0] + (r[1] - r[0]) * rng();
  const speed = lerp(spec.speed) * Math.min(2.2, 1 + 0.07 * (level - 1));
  const amp = lerp(spec.amp);
  const top = 12;
  const bottom = HORIZON - 26 - h;
  return {
    id: ++birdSeq,
    type,
    spawnT,
    dir: rng() < 0.5 ? 1 : -1,
    speed,
    baseY: top + amp + rng() * Math.max(10, bottom - top - amp * 2),
    amp,
    freq: lerp(spec.freq),
    phase: rng() * Math.PI * 2,
    hp: spec.hp,
    maxHp: spec.hp,
    w,
    h,
    hx, hy, hw, hh, // hit box inside the sprite (unflipped)
    head,
    flashUntil: 0,
    wanted: !spec.friendly && !spec.boss && rng() < 0.09, // WANTED bird: x3 points
    eggAt: !spec.friendly && !spec.rare && !spec.boss && rng() < 0.22 ? 1.2 + rng() * 2 : -1, // drops a golden egg
  };
}

const spawnGap = (level, rng) => Math.max(0.5, 1.7 - 0.1 * level) * (0.7 + 0.6 * rng());

export function buildSchedule(seed, duration) {
  const rng = mulberry32(seed);
  const out = [];
  let t = 0.6;
  while (t < duration + 2) {
    const level = 1 + Math.floor(t / SECONDS_PER_LEVEL);
    out.push(makeBird(rng, level, t));
    t += spawnGap(level, rng) * 0.85;
  }
  return out;
}

export function birdPos(b, t) {
  const a = t - b.spawnT;
  return {
    x: b.dir > 0 ? -b.w + b.speed * a : W + b.w - b.speed * a - b.w,
    y: b.baseY + b.amp * Math.sin(a * b.freq * 2 + b.phase),
  };
}
const BULLET_SPEED = 900, BULLET_GRAVITY = 300; // px/s, px/s^2
const birdGone = (b, t) => (t - b.spawnT) * b.speed > W + b.w * 2 + 4;

export class Game {
  /**
   * opts: { mode: 'single'|'duel', seed, duration, getClock, onHud, onBanner, onEnd, onPause }
   */
  constructor(canvas, opts) {
    this.canvas = canvas;
    // 3.2x backing store (1024x576): game logic stays 320x180, the map keeps its full detail
    canvas.width = W * 3.2; canvas.height = H * 3.2;
    this.ctx = canvas.getContext("2d");
    this.ctx.imageSmoothingEnabled = false;
    this.o = opts;
    this.mode = opts.mode;
    this.score = 0;
    this.kills = 0;
    this.streak = 0;
    this.gun = opts.gun || { id: "rifle", skin: "classic", stats: gunStats("rifle", 1) };
    this.gs = this.gun.stats; // damage, fire rate, ammo, spread... come from the equipped gun
    this.ammo = this.gs.startAmmo;
    this.level = 1;
    this.t = 0;
    this.birds = [];
    this.falling = [];
    this.eggs = [];
    this.fx = []; // little particle effects (feathers, coins, shards, rings)
    this.eye = 0; // Dead Eye meter 0..100 (single player)
    this.eyeOn = 0; // seconds of slow-mo left
    this.particles = [];
    this.bullets = [];
    this.popups = [];
    this.cooldown = 0;
    this.recoil = 0;
    this.flash = 0;
    this.over = false;
    this.paused = false;
    this.reloadUntil = 0;
    this.endAt = 0;
    this.pointer = { x: W / 2, y: 50 };
    this.hudSig = "";
    this.animT = 0;
    this.shots = 0;
    this.hits = 0;
    this.bestStreak = 0;
    this.shake = 0;

    if (this.mode === "duel") {
      this.schedule = buildSchedule(opts.seed, opts.duration);
      this.schedIdx = 0;
      this.rng = mulberry32((opts.seed ^ 0x5bd1e995) >>> 0);
    } else {
      this.rng = opts.seed === undefined ? Math.random : mulberry32(opts.seed); // ranked runs are seeded so the server can replay them
      this.nextSpawnT = 0.4;
    }
    this.refillNeed = this.rollNeed();
    this.refillAmt = this.rollAmt();

    this.tick = 0;
    this.queue = []; // inputs waiting for the next fixed step
    this.log = []; // [tick, kind (0 shot, 1 dead eye), x, y]
    this.acc = 0;

    this._onMove = (e) => this.setPointer(e);
    this._onDown = (e) => {
      this.setPointer(e);
      if (e.button === 2) { this.input(1); return; }
      if (this.paused) {
        this.setPaused(false);
        return;
      }
      this.input(0);
    };
    this._onKey = (e) => {
      if (this.mode === "single" && !this.paused && (e.code === "Space" || e.key === "Shift")) { e.preventDefault(); this.input(1); }
      if (this.mode === "single" && (e.key === "p" || e.key === "P" || e.key === "Escape")) this.setPaused(!this.paused);
    };
    this._onVis = () => {
      if (document.hidden && this.mode === "single" && !this.over) this.setPaused(true);
    };
    this._onCtx = (e) => e.preventDefault();
    if (opts.headless) return; // server replay: no screen, no listeners
    canvas.addEventListener("contextmenu", this._onCtx);
    canvas.addEventListener("pointermove", this._onMove);
    canvas.addEventListener("pointerdown", this._onDown);
    window.addEventListener("keydown", this._onKey);
    document.addEventListener("visibilitychange", this._onVis);

    this.last = performance.now();
    this._raf = requestAnimationFrame((n) => this.frame(n));
  }

  destroy() {
    cancelAnimationFrame(this._raf);
    this.canvas.removeEventListener("pointermove", this._onMove);
    this.canvas.removeEventListener("pointerdown", this._onDown);
    this.canvas.removeEventListener("contextmenu", this._onCtx);
    window.removeEventListener("keydown", this._onKey);
    document.removeEventListener("visibilitychange", this._onVis);
    this.dead = true;
  }

  input(kind) {
    if (this.over || this.paused) return;
    const x = Math.round(this.pointer.x * 100) / 100, y = Math.round(this.pointer.y * 100) / 100;
    if (this.mode === "duel" && !(this.t >= 0)) return; // no shots during the countdown
    this.queue.push([kind, x, y]);
  }

  // One fixed 1/60 s step of a run, solo or duel. The browser and the server both use exactly this.
  step(events) {
    for (const [kind, x, y] of events) {
      if (this.log.length < 20000) this.log.push([this.tick, kind, x, y]);
      this.pointer.x = x; this.pointer.y = y;
      if (kind === 1) this.fireEye(); else this.shoot(x, y);
    }
    const dt = 1 / 60;
    if (this.mode === "duel") this.t = (this.tick + 1) / 60; // duels follow the shared clock
    else if (!this.over) this.t += dt * (this.eyeOn > 0 ? 0.38 : 1);
    this.eyeOn = Math.max(0, this.eyeOn - dt);
    this.animT += dt;
    this.update(dt);
    this.tick++;
  }

  rollNeed() { return 2 + Math.floor(this.rng() * 3); } // 2..4 kills until a supply drop
  rollAmt() { return 3 + Math.floor(this.rng() * 3); } // 3..5 bullets

  setPaused(p) {
    if (this.over || this.mode !== "single") return;
    this.paused = p;
    this.last = performance.now();
    this.o.onPause && this.o.onPause(p);
  }

  setPointer(e) {
    const r = this.canvas.getBoundingClientRect();
    this.pointer.x = Math.max(0, Math.min(W - 1, ((e.clientX - r.left) / r.width) * W));
    this.pointer.y = Math.max(0, Math.min(H - 1, ((e.clientY - r.top) / r.height) * H));
  }

  get clock() { return this.t; }
  get reloading() { return this.mode === "duel" && this.t < this.reloadUntil; }
  get currentLevel() {
    return this.mode === "single"
      ? 1 + Math.floor(this.kills / KILLS_PER_LEVEL)
      : 1 + Math.floor(Math.max(0, this.t) / SECONDS_PER_LEVEL);
  }

  frame(now) {
    if (this.dead) return;
    const dt = Math.max(0, Math.min(0.05, (now - this.last) / 1000)); // first rAF stamp can predate this.last
    this.last = now;
    if (!this.paused && this.mode === "duel") {
      const clock = this.o.getClock();
      if (clock < 0) { this.t = clock; this.animT += dt; this.update(dt); } // countdown
      else while (!this.over && this.tick < Math.floor(clock * 60)) this.step(this.queue.splice(0));
    } else if (!this.paused) {
      this.acc = Math.min(this.acc + dt, 0.1);
      while (this.acc >= 1 / 60) { this.acc -= 1 / 60; this.step(this.queue.splice(0)); }
    }
    this.render();
    this.emitHud();
    this._raf = requestAnimationFrame((n) => this.frame(n));
  }

  update(dt) {
    const t = this.t;
    this.cooldown = Math.max(0, this.cooldown - dt);
    this.recoil = Math.max(0, this.recoil - dt * 6);
    this.flash = Math.max(0, this.flash - dt);
    this.fx = this.fx.filter((f) => {
      f.life -= dt; f.x += f.vx * dt; f.y += f.vy * dt;
      if (f.g) f.vy += f.g * dt;
      if (f.sway) f.x += Math.sin(f.life * 7 + f.ph) * f.sway * dt;
      return f.life > 0 && f.y < H + 10;
    });
    this.shake = Math.max(0, this.shake - dt * 8);

    if (!this.over && t >= 0) {
      // level changes
      const lvl = this.currentLevel;
      if (lvl > this.level) {
        this.level = lvl;
        sfx.level();
        const t2 = Object.entries(BIRD_TYPES).find(([, s]) => s.minLevel === lvl);
        this.o.onBanner && this.o.onBanner(`LEVEL ${lvl}`, t2 ? `${t2[1].label.toUpperCase()}S INCOMING` : "FASTER BIRDS", "level");
      }

      this.eggTick(t);
      this.ambient(t, dt);
      // spawning
      if (this.mode === "single") {
        const cap = Math.min(9, 3 + Math.floor(this.level / 2));
        if (t >= this.nextSpawnT && this.birds.length < cap) {
          this.birds.push(makeBird(this.rng, this.level, t));
          this.nextSpawnT = t + spawnGap(this.level, this.rng);
        }
      } else {
        while (this.schedIdx < this.schedule.length && this.schedule[this.schedIdx].spawnT <= t) {
          const b = { ...this.schedule[this.schedIdx++] };
          if (!birdGone(b, t)) this.birds.push(b);
        }
      }

      // duel reload finished
      if (this.mode === "duel" && this.reloadUntil && t >= this.reloadUntil) {
        this.reloadUntil = 0;
        this.ammo = this.gs.reloadAmmo;
        sfx.lever();
      }

      // single-player: out of bullets and nothing refilled = game over
      if (this.mode === "single" && this.endAt && t >= this.endAt) this.finish();
      if (this.mode === "duel" && t >= this.o.duration) this.finish();
    }
    if (!this.over && t >= 0) this.flyBullets(dt, t);
    this.birds = this.birds.filter((b) => !birdGone(b, t));

    for (const f of this.falling) {
      f.vy += 260 * dt;
      f.y += f.vy * dt;
      f.x += f.vx * dt;
      f.spin += dt * 9;
    }
    this.falling = this.falling.filter((f) => f.y < HORIZON + 50);
    for (const p of this.particles) {
      p.vy += (p.g === undefined ? 140 : p.g) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.life -= dt;
    }
    this.particles = this.particles.filter((p) => p.life > 0);
    for (const p of this.popups) {
      p.y -= 16 * dt;
      p.life -= dt;
    }
    this.popups = this.popups.filter((p) => p.life > 0);
  }

  finish() {
    if (this.over) return;
    this.over = true;
    this.o.onEnd && this.o.onEnd({ score: this.score, kills: this.kills, level: this.level, shots: this.shots, hits: this.hits, bestStreak: this.bestStreak, ticks: this.tick + 1, log: this.log });
  }

  shoot(px, py) {
    if (this.over || this.paused || this.t < 0 || this.cooldown > 0 || this.reloading) return;
    if (this.ammo <= 0) {
      sfx.empty();
      return;
    }
    const t = this.t;
    const gs = this.gs;
    this.ammo--;
    this.cooldown = gs.cooldown;
    this.recoil = 1;
    this.flash = 0.08;
    sfx.shoot();
    setTimeout(() => sfx.lever(), 80);
    this.shots++;
    this.shake = gs.multi ? 1.8 : gs.dmg > 1 ? 1.5 : 1;
    this.muzzleEffects();

    // bullet leaves the barrel; gravity is "zeroed" so it crosses your crosshair, then drops
    const dx = px - W / 2, dy = py - (H + 4), far = Math.hypot(dx, dy) || 1, ux = dx / far, uy = dy / far;
    const out = Math.max(0, Math.min(GUN_ART[this.gun.id].muzzle, far - 4));
    const x = W / 2 + ux * out, y = H + 4 + uy * out, time = (far - out) / BULLET_SPEED;
    this.bullets.push({ x, y, vx: ux * BULLET_SPEED, vy: uy * BULLET_SPEED - (BULLET_GRAVITY * time) / 2, seen: new Set(), trail: [{ x, y }] });
  }

  // move bullets in small steps so a fast bullet can't skip over a bird
  flyBullets(dt, t) {
    const gs = this.gs, pad = gs.pad + (this.eyeOn > 0 ? 3 : 0);
    this.bullets = this.bullets.filter((q) => {
      const steps = Math.ceil((Math.hypot(q.vx, q.vy) * dt) / 2) || 1, h = dt / steps;
      for (let n = 0; n < steps; n++) {
        q.vy += BULLET_GRAVITY * h; q.x += q.vx * h; q.y += q.vy * h;
        q.trail.push({ x: q.x, y: q.y });
        if (q.trail.length > 24) q.trail.shift();
        const egg = this.hitEgg(q.x, q.y, pad);
        if (egg) { this.collectEgg(egg); this.impact(q.x, q.y); if (!gs.multi) return false; q.scored = true; }
        const targets = [];
        for (let i = this.birds.length - 1; i >= 0; i--) {
          const b = this.birds[i];
          if (q.seen.has(b.id)) continue;
          const p = birdPos(b, t);
          const bx = p.x + (b.dir > 0 ? b.hx : b.w - b.hx - b.hw), by = p.y + b.hy; // sprite is mirrored when flying left
          if (q.x < bx - pad || q.x > bx + b.hw + pad || q.y < by - pad || q.y > by + b.hh + pad) continue;
          // headshot: the bullet's line of flight passes through the head
          const hx = p.x + (b.dir > 0 ? b.head.x : b.w - b.head.x), hy = p.y + b.head.y;
          const head = Math.abs((hx - q.x) * q.vy - (hy - q.y) * q.vx) / Math.hypot(q.vx, q.vy) <= b.head.r;
          q.seen.add(b.id);
          targets.push({ b, p, head });
          if (!gs.multi) break;
        }
        if (targets.length) {
          this.impact(q.x, q.y);
          this.strike(targets, q, t);
          if (!gs.multi) return false;
        }
        if (q.x < -10 || q.x > W + 10 || q.y < -10 || q.y > H) {
          if (!q.scored) this.streak = 0;
          return false;
        }
      }
      return true;
    });
    // out of bullets only once the last one has landed (it may still earn a refill)
    if (this.ammo <= 0 && !this.bullets.length) {
      if (this.mode === "single") {
        if (!this.endAt) this.endAt = t + 0.9;
      } else if (!this.reloadUntil) {
        this.reloadUntil = t + DUEL_RELOAD_TIME;
        this.o.onBanner && this.o.onBanner("RELOADING", "OUT OF AMMO", "reload");
      }
    }
  }

  strike(targets, q, t) {
    const gs = this.gs, px = q.x, py = q.y;
    let refilled = false;
    if (targets.length) {
      const onlyDove = targets.every(({ b }) => BIRD_TYPES[b.type].friendly);
      if (!onlyDove) { if (!q.scored) { this.hits++; this.streak++; } q.scored = true; }
      this.bestStreak = Math.max(this.bestStreak, this.streak);
      const combo = comboMult(this.streak);
      for (const { b, p, head } of targets) {
        const spec = BIRD_TYPES[b.type];
        if (spec.friendly) { // oops: that was the Sheriff's Dove
          this.score = Math.max(0, this.score + spec.points);
          this.streak = 0;
          this.birds = this.birds.filter((x) => x !== b);
          this.falling.push({ type: b.type, x: p.x, y: p.y, vx: b.dir * 14, vy: -30, dir: b.dir, spin: 0, w: b.w, h: b.h });
          this.burst(p.x + b.w / 2, p.y + b.h / 2, "#ffffff", 14);
          for (let i = 0; i < 16; i++) this.addFx({ kind: "feather", x: p.x + b.w / 2, y: p.y + b.h / 2, vx: (Math.random() - 0.5) * 90, vy: -10 - Math.random() * 40, g: 35, sway: 22, life: 1.4, color: i % 3 ? "#ffffff" : "#c9d2e4" });
          this.popups.push({ text: "-50", x: p.x + b.w / 2 - 6, y: p.y - 4, life: 1.1, color: "#ff5a4a" });
          sfx.empty();
          this.o.onBanner && this.o.onBanner("OH NO!", "THAT WAS THE SHERIFF'S DOVE", "reload");
          continue;
        }
        b.hp -= gs.dmg * (head ? 2 : 1);
        if (head) this.popups.push({ text: "HEADSHOT!", x: p.x + b.w / 2 - textWidth("HEADSHOT!") / 2, y: p.y - 13, life: 1.0, color: "#ff5a4a" });
        if (b.hp > 0) {
          b.flashUntil = performance.now() + 120;
          sfx.hit();
          this.burst(px, py, spec.body, 4);
          continue;
        }
        this.kills++;
        const lvl = this.mode === "single" ? this.currentLevel : this.level;
        const pts = Math.round(spec.points * pointsMult(lvl) * combo * gs.scoreMult * (b.wanted ? 3 : 1) * (head ? 1.5 : 1));
        this.score += pts;
        this.birds = this.birds.filter((x) => x !== b);
        this.falling.push({ type: b.type, x: p.x, y: p.y, vx: b.dir * 14, vy: -30, dir: b.dir, spin: 0, w: b.w, h: b.h });
        this.burst(p.x + b.w / 2, p.y + b.h / 2, spec.body, 10);
        this.burst(p.x + b.w / 2, p.y + b.h / 2, spec.belly, 5);
        this.popups.push({ text: `+${pts}`, x: p.x + b.w / 2 - textWidth(`+${pts}`) / 2, y: p.y - 4, life: 1.0, color: combo > 1 ? "#ffd75a" : "#ffffff" });
        if (combo > 1) this.popups.push({ text: `x${combo}`, x: p.x + b.w / 2 - 4, y: p.y - 12, life: 0.9, color: "#ff8ab0" });
        sfx.kill(combo);
        if (this.mode === "single" && !(this.eyeOn > 0)) this.eye = Math.min(100, this.eye + 14);
        if (b.wanted) {
          this.ammo = Math.min(gs.maxAmmo, this.ammo + 2);
          this.burst(p.x + b.w / 2, p.y + b.h / 2, "#ffd23a", 14, true);
          this.addFx({ kind: "poster", x: p.x + b.w / 2 - 6, y: p.y - 18, vx: b.dir * 12, vy: -30, g: 150, life: 1.2 });
          for (let i = 0; i < 10; i++) this.addFx({ kind: "coin", x: p.x + b.w / 2, y: p.y, vx: (Math.random() - 0.5) * 90, vy: -30 - Math.random() * 60, g: 190, life: 1.0 });
          this.o.onBanner && this.o.onBanner("BOUNTY!", "WANTED BIRD DOWN  x3  +2 AMMO", "ammo");
        }

        // supply drops: every few kills, random bullets (bigger with a lucky gun)
        this.refillNeed--;
        let gift = 0;
        if (this.refillNeed <= 0) {
          gift += Math.round(this.refillAmt * gs.luck);
          this.refillNeed = this.rollNeed();
          this.refillAmt = this.rollAmt();
        }
        if (spec.rare) gift += 3; // golden eagle always drops ammo
        if (gift > 0) {
          this.ammo = Math.min(gs.maxAmmo, this.ammo + gift);
          refilled = true;
          sfx.ammo();
          this.o.onBanner && this.o.onBanner(`+${gift} AMMO`, "SUPPLY DROP!", "ammo");
        }
        // lucky guns sometimes hand you a free bullet
        if (gs.killAmmoChance && this.rng() < gs.killAmmoChance && this.ammo < gs.maxAmmo) {
          this.ammo++;
          refilled = true;
          this.popups.push({ text: "+1", x: p.x + b.w / 2 + 8, y: p.y + 4, life: 0.8, color: "#9ff2a6" });
        }
      }
      const callout = { 3: ["NICE SHOT!", "3 IN A ROW"], 6: ["SHARPSHOOTER!", "6 IN A ROW"], 10: ["DEAD EYE!", "10 IN A ROW"], 15: ["LEGENDARY!", "15 IN A ROW"], 20: ["GUNSLINGER!", "20 IN A ROW"] }[this.streak];
      if (callout && this.o.onBanner) this.o.onBanner(callout[0], callout[1], "combo");
    }
  }

  // A slow, looping day cycle: sunset -> night -> dawn -> sunset. Duels run exactly one cycle on the synced clock
  // (same sky for both players); single player takes 4 minutes per cycle.
  duskNow() {
    const t = Math.max(0, this.t), period = this.mode === "duel" ? this.o.duration : 240;
    const c = (t / period) % 1, k = Math.min(1, (1 - Math.abs(2 * c - 1)) * 1.6);
    this._phase = c;
    return 0.85 * k * k * (3 - 2 * k); // smoothstep, with a long dark plateau in the middle of the night
  }
  addFx(o) { this.fx.push({ vx: 0, vy: 0, g: 0, ph: Math.random() * 6, ...o, max: o.life }); }
  // ambient life: dove feathers, owl dust, bounty glitter, egg sparkle trail
  ambient(t, dt) {
    const r = Math.random;
    for (const b of this.birds) {
      const s = BIRD_TYPES[b.type], p = birdPos(b, t), cx = p.x + b.w / 2, cy = p.y + b.h / 2;
      if (s.friendly && r() < dt * 7) this.addFx({ kind: "feather", x: cx, y: cy + 3, vx: -b.dir * 6 + (r() - 0.5) * 8, vy: 7, sway: 18, life: 1.3, color: "#ffffff" });
      if (s.night && r() < dt * 4) this.addFx({ kind: "feather", x: cx, y: cy + 4, vx: -b.dir * 8, vy: 6, sway: 14, life: 1.2, color: "#c9b890" });
      if (b.wanted && r() < dt * 9) this.addFx({ kind: "spark", x: cx + (r() - 0.5) * 12, y: p.y - 12, vy: -10, life: 0.6, color: "#ffd23a" });
    }
    for (const e of this.eggs) if (r() < dt * 14) this.addFx({ kind: "spark", x: this.eggX(e, t) + 4 + (r() - 0.5) * 6, y: this.eggY(e, t) + 2, vy: -6, life: 0.5, color: "#ffe27a" });
  }
  drawFx(ctx) {
    for (const f of this.fx) {
      const a = Math.max(0, Math.min(1, f.life / f.max)), x = Math.round(f.x), y = Math.round(f.y);
      ctx.globalAlpha = f.kind === "poster" || f.kind === "bullet" ? Math.min(1, a * 2) : a;
      ctx.fillStyle = f.color || "#fff";
      if (f.kind === "feather") { ctx.fillRect(x, y, 2, 1); ctx.fillRect(x + 1, y + 1, 1, 1); }
      else if (f.kind === "spark") { ctx.fillRect(x, y, 1, 1); if (a > 0.5) { ctx.fillRect(x - 1, y, 3, 1); ctx.fillRect(x, y - 1, 1, 3); } }
      else if (f.kind === "shard") ctx.fillRect(x, y, 2, 2);
      else if (f.kind === "coin") { const w = Math.abs(Math.sin(f.life * 16)) > 0.5 ? 3 : 1; ctx.fillStyle = "#150a05"; ctx.fillRect(x - 1, y - 1, w + 2, 4); ctx.fillStyle = "#ffd23a"; ctx.fillRect(x, y, w, 2); ctx.fillStyle = "#fff2c8"; ctx.fillRect(x, y, 1, 1); }
      else if (f.kind === "bullet") { ctx.fillStyle = "#150a05"; ctx.fillRect(x - 1, y - 1, 4, 7); ctx.fillStyle = "#e0b040"; ctx.fillRect(x, y + 1, 2, 4); ctx.fillStyle = "#c0764a"; ctx.fillRect(x, y, 2, 1); }
      else if (f.kind === "ring") { const r = f.r0 + (1 - a) * f.r1; for (let i = 0; i < 28; i++) ctx.fillRect(Math.round(x + Math.cos(i / 4.456) * r), Math.round(y + Math.sin(i / 4.456) * r), 1, 1); }
      else if (f.kind === "splat") { ctx.fillStyle = "#ffd23a"; ctx.fillRect(x - 5, y, 11, 2); ctx.fillRect(x - 3, y - 1, 7, 1); ctx.fillStyle = "#fff2c8"; ctx.fillRect(x - 2, y, 2, 1); }
      else if (f.kind === "poster") { const po = getProp("poster"); ctx.save(); ctx.translate(x + 6, y + 8); ctx.rotate(f.life * 7); ctx.drawImage(po, -9, -11, 18, 22); ctx.restore(); }
    }
    ctx.globalAlpha = 1;
  }

  // ---- golden eggs: some birds drop one; shoot it before it lands for points + 2 ammo ----
  eggTick(t) {
    for (const b of this.birds) {
      if (b.eggAt >= 0 && !b.egged && t - b.spawnT >= b.eggAt) {
        b.egged = true;
        const p = birdPos(b, t);
        this.eggs.push({ x: p.x + b.w / 2 - 4, y: p.y + b.h - 3, t0: t });
      }
    }
    this.eggs = this.eggs.filter((e) => {
      const y = this.eggY(e, t);
      if (y > HORIZON - 8) { this.burst(e.x + 4, HORIZON - 8, "#f4bd2c", 6); this.addFx({ kind: "splat", x: e.x + 4, y: HORIZON - 9, life: 1 }); return false; }
      return true;
    });
  }
  eggY(e, t) { return e.y + 24 * (t - e.t0); }
  eggX(e, t) { return e.x + Math.sin((t - e.t0) * 4) * 2; }
  hitEgg(px, py, pad) {
    const t = this.t;
    for (const e of this.eggs) {
      const x = this.eggX(e, t), y = this.eggY(e, t);
      if (px >= x - pad && px <= x + 9 + pad && py >= y - pad && py <= y + 11 + pad) return e;
    }
    return null;
  }
  collectEgg(e) {
    const t = this.t, x = this.eggX(e, t), y = this.eggY(e, t);
    this.eggs = this.eggs.filter((q) => q !== e);
    this.hits++; this.streak++;
    this.bestStreak = Math.max(this.bestStreak, this.streak);
    const pts = Math.round(100 * pointsMult(this.level) * comboMult(this.streak));
    this.score += pts;
    this.ammo = Math.min(this.gs.maxAmmo, this.ammo + 2);
    this.burst(x + 4, y + 5, "#ffd23a", 14, true);
    this.burst(x + 4, y + 5, "#fff2c8", 8);
    this.popups.push({ text: `+${pts}`, x: x - 2, y: y - 6, life: 1.0, color: "#ffd75a" });
    for (let i = 0; i < 9; i++) this.addFx({ kind: "shard", x: x + 4, y: y + 5, vx: (Math.random() - 0.5) * 80, vy: -20 - Math.random() * 45, g: 170, life: 0.75, color: ["#ffd23a", "#fff2c8", "#e2a21d", "#a8680c"][i % 4] });
    for (let i = 0; i < 2; i++) this.addFx({ kind: "bullet", x: x + 1 + i * 6, y: y - 2, vy: -26, life: 0.9 });
    this.addFx({ kind: "ring", x: x + 4, y: y + 5, r0: 2, r1: 16, life: 0.4, color: "#ffe27a" });
    sfx.ammo();
    this.o.onBanner && this.o.onBanner("GOLDEN EGG!", "+2 AMMO", "ammo");
  }

  // ---- Dead Eye: fill the meter with kills, then slow time for a few seconds (single player) ----
  fireEye() {
    if (this.mode !== "single" || this.over || this.eye < 100 || this.eyeOn > 0) return;
    this.eye = 0;
    this.eyeOn = 4;
    this.addFx({ kind: "ring", x: this.pointer.x, y: this.pointer.y, r0: 4, r1: 130, life: 0.6, color: "#ff8a4a" });
    sfx.level();
    this.o.onBanner && this.o.onBanner("DEAD EYE", "TIME SLOWS - BIGGER AIM", "combo");
  }
  drawEyeFx(ctx) {
    if (this.mode !== "single") return;
    if (this.eyeOn > 0) { // sepia wash + red corner vignette
      const a = Math.min(1, this.eyeOn * 2) * 0.22;
      ctx.fillStyle = `rgba(90,40,10,${a})`;
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = `rgba(150,20,10,${a * 1.4})`;
      for (let i = 0; i < 6; i++) { ctx.fillRect(i, i, W - i * 2, 1); ctx.fillRect(i, H - 1 - i, W - i * 2, 1); ctx.fillRect(i, i, 1, H - i * 2); ctx.fillRect(W - 1 - i, i, 1, H - i * 2); }
    }
    const x = 5, y = H - 14, w = 46, ready = this.eye >= 100 && !(this.eyeOn > 0);
    const pulse = ready && Math.floor(this.animT * 4) % 2 === 0;
    ctx.fillStyle = "#150a05"; ctx.fillRect(x - 1, y - 1, w + 2, 9);
    ctx.fillStyle = pulse ? "#ff5a4a" : "#4a2a14"; ctx.fillRect(x, y, w, 7);
    const fill = this.eyeOn > 0 ? (this.eyeOn / 4) * w : (this.eye / 100) * w;
    ctx.fillStyle = this.eyeOn > 0 ? "#ff8a4a" : ready ? "#ffe27a" : "#e2a21d"; ctx.fillRect(x, y, Math.round(fill), 7);
    ctx.fillStyle = "#fff2c8"; ctx.fillRect(x, y, Math.round(fill), 1);
    // little eye icon
    ctx.fillStyle = "#150a05"; ctx.fillRect(x + 2, y - 8, 9, 5); ctx.fillStyle = "#fff2c8"; ctx.fillRect(x + 3, y - 7, 7, 3);
    ctx.fillStyle = ready && pulse ? "#ff5a4a" : "#b3261e"; ctx.fillRect(x + 5, y - 7, 3, 3); ctx.fillStyle = "#150a05"; ctx.fillRect(x + 6 + Math.max(-1, Math.min(1, Math.round((this.pointer.x - W / 2) / (W / 5)))), y - 6, 1, 1);
    if (ready) { ctx.fillStyle = "rgba(255,255,255,0.55)"; ctx.fillRect(x + ((this.animT * 34) % w), y, 2, 7); }
    if (ready) drawText(ctx, "SPACE", x + 14, y - 8, "#ffe27a");
  }

  rifleAngle() {
    const px = W / 2, py = H + 4;
    const a = Math.atan2(this.pointer.y - py, this.pointer.x - px);
    return Math.max(-Math.PI + 0.25, Math.min(-0.25, a));
  }

  // Christmas skins: glowing tracer, shockwave ring, star and snow burst where you aim
  impact(x, y) {
    if (this.gun.skin !== "xmas") return;
    const C = skinOf(this.gun.id, "xmas").shot;
    (this.xshots = this.xshots || []).push({ x, y, t0: this.animT, C, big: this.gs.multi ? 2 : this.gs.dmg > 1 ? 1.5 : 1 });
    for (let i = 0; i < 22; i++) {
      const d = (i / 22) * Math.PI * 2, v = 18 + Math.random() * 40;
      this.particles.push({ x, y, vx: Math.cos(d) * v, vy: Math.sin(d) * v - 10, g: 45, life: 0.4 + Math.random() * 0.6, color: C[i % 3], size: i % 5 ? 1 : 2 });
    }
  }

  drawBullets(ctx) {
    const C = this.gun.skin === "xmas" ? skinOf(this.gun.id, "xmas").shot : ["#ffb347"];
    ctx.save();
    ctx.lineCap = "round";
    for (const q of this.bullets) {
      const n = q.trail.length;
      for (let i = 1; i < n; i++) {
        ctx.globalAlpha = i / n; ctx.strokeStyle = C[0]; ctx.lineWidth = this.gs.multi ? 2.5 : 1.2;
        ctx.beginPath(); ctx.moveTo(q.trail[i - 1].x, q.trail[i - 1].y); ctx.lineTo(q.trail[i].x, q.trail[i].y); ctx.stroke();
      }
      ctx.globalAlpha = 1; ctx.fillStyle = "#fff4c2";
      ctx.fillRect(q.x - 1, q.y - 1, 2, 2);
    }
    ctx.restore();
  }

  drawXmasShots(ctx) {
    this.xshots = (this.xshots || []).filter((s) => this.animT - s.t0 < 0.4);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const s of this.xshots) {
      const k = (this.animT - s.t0) / 0.4, fade = Math.max(0, 1 - k);
      ctx.shadowColor = s.C[0]; ctx.shadowBlur = 8 * 3.2;
      ctx.globalAlpha = fade; ctx.strokeStyle = s.C[2]; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(s.x, s.y, (4 + k * 16) * s.big, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = s.C[1]; ctx.lineWidth = 1; ctx.beginPath();
      for (let i = 0; i < 6; i++) { // spinning snowflake
        const d = (i * Math.PI) / 3 + k * 2, r = (6 + k * 6) * s.big;
        ctx.moveTo(s.x, s.y); ctx.lineTo(s.x + Math.cos(d) * r, s.y + Math.sin(d) * r);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  muzzleEffects() {
    const a = this.rifleAngle();
    const mz = GUN_ART[this.gun.id].muzzle;
    const tx = W / 2 + Math.cos(a) * mz, ty = H + 4 + Math.sin(a) * mz;
    for (let i = 0; i < 7; i++) {
      this.particles.push({
        x: tx + (Math.random() - 0.5) * 3, y: ty + (Math.random() - 0.5) * 3,
        vx: Math.cos(a) * (10 + Math.random() * 25) + (Math.random() - 0.5) * 14,
        vy: Math.sin(a) * (10 + Math.random() * 25) - 6, g: -8,
        life: 0.5 + Math.random() * 0.6, color: i % 2 ? "rgba(215,215,225,0.7)" : "rgba(150,150,165,0.6)", size: 2,
      });
    }
    // ejected brass casing
    this.particles.push({ x: W / 2 + 4, y: H - 14, vx: 28 + Math.random() * 22, vy: -55 - Math.random() * 20, life: 0.8, color: "#e0a82e", size: 2 });
  }

  burst(x, y, color, n, dust = false) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, s = 10 + Math.random() * 40;
      this.particles.push({
        x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s - (dust ? 5 : 25),
        life: 0.4 + Math.random() * 0.5, color, size: dust ? 1 : Math.random() < 0.4 ? 2 : 1,
      });
    }
  }

  emitHud() {
    const timeLeft = this.mode === "duel" ? Math.max(0, Math.ceil(this.o.duration - this.t)) : null;
    const state = {
      score: this.score,
      ammo: this.ammo,
      level: this.level,
      streak: this.streak,
      mult: comboMult(this.streak),
      reloading: this.reloading,
      timeLeft,
      countdown: this.mode === "duel" && this.t < 0 ? Math.ceil(-this.t) : 0,
      draw: this.mode === "duel" && this.t >= 0 && this.t < 0.9,
    };
    const sig = JSON.stringify(state);
    if (sig !== this.hudSig) {
      this.hudSig = sig;
      this.o.onHud && this.o.onHud(state);
    }
  }

  render() {
    const ctx = this.ctx;
    ctx.setTransform(3.2, 0, 0, 3.2, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.save();
    if (this.shake > 0.05) ctx.translate(Math.round((Math.random() - 0.5) * 3 * this.shake), Math.round((Math.random() - 0.5) * 3 * this.shake));
    const dusk = this.duskNow(), nightN = Math.max(0, Math.min(1, (dusk - 0.2) / 0.5));
    drawBackdropGame(ctx, this.animT, { dusk, phase: this._phase });
    const t = this.t;
    const nowMs = performance.now();

    for (const b of this.birds) {
      const spec = BIRD_TYPES[b.type];
      const p = birdPos(b, t);
      const frame = Math.floor((t - b.spawnT) * spec.flap * 1.5) % FRAMES; // x1.5: same wingbeat speed, 6 frames per cycle
      const gold = !!spec.sparkle;
      // golden bird: a diagonal glint sweeps over it every ~1.6s
      let shine = -1;
      if (gold) {
        const ph = (this.animT * 0.62 + b.id * 0.37) % 1;
        if (ph < 0.55) shine = Math.round(-6 + (ph / 0.55) * (b.w + b.h * 0.55 + 12));
      }
      const blink = b.type === "owl" && (this.animT * 0.37 + b.id * 0.53) % 1 < 0.06; // owls blink
      const spr = getSprite(blink ? "owlb" : b.type, Math.abs(frame), nowMs < b.flashUntil, shine);
      const x = Math.round(p.x), y = Math.round(p.y);
      if (gold) this.drawGoldAura(ctx, b, x, y);
      const draw = (sp, ox, oy) => {
        if (b.dir > 0) ctx.drawImage(sp, x + ox, y + oy);
        else { ctx.save(); ctx.translate(x + sp.width + ox, y + oy); ctx.scale(-1, 1); ctx.drawImage(sp, 0, 0); ctx.restore(); }
      };
      if (nightN > 0.05) { // moonlit rim so dark birds stay readable against the night sky
        ctx.globalAlpha = 0.34 * nightN;
        const rim = getSprite(b.type, Math.abs(frame), true);
        for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) draw(rim, ox, oy);
        ctx.globalAlpha = 1;
      }
      if (this.eyeOn > 0) for (const k of [0.3, 0.6]) { // Dead Eye afterimages
        const q = birdPos(b, t - k);
        ctx.globalAlpha = 0.3 - k * 0.3; draw(spr, Math.round(q.x) - x, Math.round(q.y) - y); ctx.globalAlpha = 1;
      }
      draw(spr, 0, 0);
      if (b.maxHp > 1) {
        const hx0 = x + (b.dir > 0 ? b.hx : b.w - b.hx - b.hw), hy0 = y + b.hy - 6;
        ctx.fillStyle = "#150a05";
        ctx.fillRect(hx0, hy0, b.hw, 4);
        ctx.fillStyle = "#ff5a4a";
        ctx.fillRect(hx0 + 1, hy0 + 1, Math.round(((b.hw - 2) * b.hp) / b.maxHp), 2);
      }
      if (gold) this.drawGoldSparkles(ctx, b, x, y);
      if (spec.friendly) { // sheriff's badge on the dove's chest, with a passing glint
        const sx = x + Math.round(b.w / 2) - 3, sy = y + Math.round(b.h / 2) - 2 + (frame === 2 || frame === 3 ? 1 : 0);
        ctx.drawImage(getProp("star"), sx, sy);
        if ((this.animT * 0.5 + b.id * 0.31) % 1 < 0.1) { ctx.fillStyle = "#fff"; ctx.fillRect(sx + 1, sy + 3, 5, 1); ctx.fillRect(sx + 3, sy + 1, 1, 5); }
      }
      if (b.wanted) { // WANTED poster: sways above the bounty bird on a short rope
        const po = getProp("poster"), at = this.animT;
        const cx = x + b.w / 2 + Math.sin(at * 2.6 + b.id) * 1.2, top = Math.max(1, y - POSTER_H - 5 + Math.sin(at * 3 + b.id));
        ctx.save();
        ctx.strokeStyle = "#c9a870"; ctx.lineWidth = 0.7;
        ctx.beginPath(); ctx.moveTo(cx, top + POSTER_H - 1); ctx.lineTo(x + b.w / 2, y + 4); ctx.stroke();
        ctx.translate(cx, top);
        ctx.rotate(Math.sin(at * 2.6 + b.id) * 0.07);
        ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
        ctx.shadowColor = "#ffb02e"; ctx.shadowBlur = (7 + 3 * Math.sin(at * 5)) * 3.2; // gold bounty glow
        ctx.drawImage(po, -POSTER_W / 2, 0, POSTER_W, POSTER_H);
        ctx.restore();
      }
    }

    for (const e of this.eggs) { // golden eggs, falling slowly with a glint
      const ex = Math.round(this.eggX(e, t)), ey = Math.round(this.eggY(e, t));
      ctx.fillStyle = "rgba(255,210,70,0.16)"; ctx.fillRect(ex - 2, ey - 1, 13, 13);
      ctx.fillStyle = "rgba(255,210,70,0.14)"; ctx.fillRect(ex - 1, ey - 2, 11, 15);
      const eg = getProp("egg"), rk = Math.sin(this.animT * 6 + ex) * 1.6; // egg rocks as it falls
      for (let r = 0; r < eg.height; r++) ctx.drawImage(eg, 0, r, eg.width, 1, ex + Math.round(rk * ((r - 5) / 5)), ey + r, eg.width, 1);
      if (Math.sin(this.animT * 9 + ex) > 0.55) { ctx.fillStyle = "#ffffff"; ctx.fillRect(ex + 2, ey + 3, 1, 1); ctx.fillRect(ex + 1, ey + 3, 3, 1); ctx.fillRect(ex + 2, ey + 2, 1, 3); }
    }

    for (const f of this.falling) {
      const spr = getSprite(f.type, 3);
      ctx.save();
      ctx.translate(Math.round(f.x + f.w / 2), Math.round(f.y + f.h / 2));
      ctx.rotate((Math.floor(f.spin) * Math.PI) / 2 * f.dir * 0.5);
      ctx.scale(f.dir > 0 ? 1 : -1, -1);
      ctx.drawImage(spr, -Math.round(f.w / 2), -Math.round(f.h / 2));
      ctx.restore();
    }

    for (const p of this.particles) {
      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), p.size, p.size);
    }
    for (const p of this.popups) drawText(ctx, p.text, Math.round(p.x), Math.round(p.y), p.color);

    this.drawFx(ctx);
    this.drawEyeFx(ctx);
    this.drawBullets(ctx);
    this.drawXmasShots(ctx);
    this.drawRifle(ctx);
    ctx.restore();
    this.drawCrosshair(ctx);
  }

  // soft pulsing golden halo behind the Golden Eagle (drawn as stacked translucent ellipses = pixel-friendly)
  drawGoldAura(ctx, b, x, y) {
    const cx = x + b.hx + b.hw / 2, cy = y + b.hy + b.hh / 2;
    const pulse = 0.5 + 0.5 * Math.sin(this.animT * 5 + b.id);
    ctx.save();
    for (let i = 3; i >= 1; i--) {
      ctx.globalAlpha = (0.04 + 0.025 * pulse) * (4 - i);
      ctx.fillStyle = i === 1 ? "#fff0a8" : "#ffc933";
      ctx.beginPath();
      ctx.ellipse(cx, cy, b.hw * 0.5 + i * 4 + pulse * 1.5, b.hh * 0.5 + i * 3.5 + pulse, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // twinkling four-point stars around the Golden Eagle
  drawGoldSparkles(ctx, b, x, y) {
    for (let i = 0; i < 4; i++) {
      const ph = (this.animT * 1.7 + i * 0.27 + b.id * 0.13) % 1;
      if (ph > 0.38) continue;
      const k = Math.sin((ph / 0.38) * Math.PI); // 0 -> 1 -> 0
      const sx = x + b.hx + Math.floor(((Math.sin(b.id * 12.9 + i * 78.2) * 0.5 + 0.5) * b.hw));
      const sy = y + b.hy - 4 + Math.floor(((Math.sin(b.id * 7.7 + i * 31.1) * 0.5 + 0.5) * (b.hh + 8)));
      ctx.fillStyle = "#fff8d0";
      ctx.fillRect(sx, sy, 1, 1);
      if (k > 0.45) {
        ctx.fillStyle = "#ffe27a";
        ctx.fillRect(sx - 1, sy, 1, 1); ctx.fillRect(sx + 1, sy, 1, 1);
        ctx.fillRect(sx, sy - 1, 1, 1); ctx.fillRect(sx, sy + 1, 1, 1);
      }
      if (k > 0.85) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(sx - 2, sy, 1, 1); ctx.fillRect(sx + 2, sy, 1, 1);
        ctx.fillRect(sx, sy - 2, 1, 1); ctx.fillRect(sx, sy + 2, 1, 1);
      }
    }
  }

  drawRifle(ctx) {
    const px = W / 2, py = H + 4;
    const a = this.rifleAngle();
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(a);
    ctx.translate(-this.recoil * 4, 0);
    drawGun(ctx, this.gun.id, this.gun.skin, { flash: this.flash > 0 });
    ctx.restore();
  }

  drawCrosshair(ctx) {
    const { x, y } = this.pointer;
    const X = Math.round(x), Y = Math.round(y);
    const ready = this.cooldown <= 0 && this.ammo > 0 && !this.reloading && this.t >= 0;
    const c = ready ? "#ffffff" : "#ff7a6a";
    ctx.fillStyle = "#150a05";
    for (const [dx, dy, w, h] of [[-8, -1, 5, 3], [4, -1, 5, 3], [-1, -8, 3, 5], [-1, 4, 3, 5]]) ctx.fillRect(X + dx - 1, Y + dy - 1, w + 2, h + 2);
    ctx.fillStyle = c;
    for (const [dx, dy, w, h] of [[-8, 0, 5, 1], [4, 0, 5, 1], [0, -8, 1, 5], [0, 4, 1, 5]]) ctx.fillRect(X + dx, Y + dy, w, h);
    ctx.fillStyle = "#ff3b3b";
    ctx.fillRect(X, Y, 1, 1);
  }
}
