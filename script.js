/* ============================================================================
   REALM GUARD - Tower Defense
   Pure HTML5 Canvas + vanilla JavaScript. No frameworks, no external assets.

   Architecture:
     CONFIG        - tuning constants
     Utils         - math / helpers
     Audio         - Web Audio API procedural sound effects
     Data          - tower & enemy definitions
     Level         - grid + path generation
     Entities      - Enemy, Tower, Projectile, Particle, FloatingText
     WaveManager   - wave composition, spawning, countdown
     Game          - state, economy, update/render loop
     UI            - HUD, shop, panels, overlays
   ========================================================================== */

"use strict";

/* ============================================================================
   1. CONFIG
   ========================================================================== */
const CONFIG = {
  TILE: 64,
  COLS: 16,
  ROWS: 10,
  START_COINS: 250,
  START_LIVES: 20,
  MAX_SPEED: 2,              // fastest game speed multiplier
  WAVE_COUNTDOWN: 6,         // seconds between waves
  MAX_LEVEL: 4,              // level 1..4 => 3 upgrades
  SELL_RATIO: 0.6,           // refund ratio when selling
  HIGHSCORE_KEY: "realmguard_highscore",
};

Object.assign(CONFIG, {
  W: CONFIG.COLS * CONFIG.TILE,   // 1024
  H: CONFIG.ROWS * CONFIG.TILE,   // 640
});

/* ============================================================================
   2. UTILITIES
   ========================================================================== */
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const dist2 = (ax, ay, bx, by) => { const dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; };
const rand = (min, max) => min + Math.random() * (max - min);
const randInt = (min, max) => Math.floor(rand(min, max + 1));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const shuffle = (arr) => { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; };

/* ============================================================================
   3. AUDIO - procedural Web Audio API sound effects
   ========================================================================== */
const AudioSys = (() => {
  let ctx = null;
  let master = null;

  /** Create (or resume) the audio context - must follow a user gesture. */
  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.5;
      master.connect(ctx.destination);
    }
    if (ctx.state === "suspended") ctx.resume();
  }

  /** Simple oscillator tone with pitch slide. */
  function tone({ freq = 440, endFreq = null, dur = 0.15, type = "square", gain = 0.15, delay = 0 }) {
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq) osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), t0 + dur);
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  /** Filtered white-noise burst (explosions, impacts). */
  function noise({ dur = 0.3, gain = 0.3, freq = 800, delay = 0 }) {
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(freq, t0);
    filter.frequency.exponentialRampToValueAtTime(Math.max(40, freq * 0.1), t0 + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(filter).connect(g).connect(master);
    src.start(t0);
  }

  return {
    ensure,
    shoot(type) {
      ensure();
      switch (type) {
        case "archer": tone({ freq: 900, endFreq: 640, dur: 0.07, type: "square", gain: 0.06 }); break;
        case "cannon": tone({ freq: 200, endFreq: 90, dur: 0.18, type: "sawtooth", gain: 0.14 }); break;
        case "ice":    tone({ freq: 1500, endFreq: 2100, dur: 0.09, type: "sine", gain: 0.05 }); break;
        case "magic":  tone({ freq: 620, endFreq: 880, dur: 0.12, type: "triangle", gain: 0.08 }); break;
      }
    },
    explosion(big = false) {
      noise({ dur: big ? 0.6 : 0.32, gain: big ? 0.5 : 0.32, freq: big ? 500 : 900 });
      tone({ freq: big ? 80 : 110, endFreq: 30, dur: big ? 0.5 : 0.3, type: "sine", gain: 0.35 });
    },
    death() { tone({ freq: 330, endFreq: 80, dur: 0.22, type: "square", gain: 0.07 }); },
    coin() { tone({ freq: 1320, dur: 0.06, type: "square", gain: 0.05 }); tone({ freq: 1760, dur: 0.09, type: "square", gain: 0.05, delay: 0.06 }); },
    place() { tone({ freq: 330, endFreq: 440, dur: 0.1, type: "triangle", gain: 0.12 }); },
    sell() { tone({ freq: 520, endFreq: 260, dur: 0.16, type: "triangle", gain: 0.1 }); },
    upgrade() { tone({ freq: 523, dur: 0.08, type: "square", gain: 0.07 }); tone({ freq: 784, dur: 0.1, type: "square", gain: 0.07, delay: 0.08 }); },
    error() { tone({ freq: 140, dur: 0.18, type: "square", gain: 0.12 }); },
    wave(boss = false) {
      tone({ freq: 220, dur: 0.35, type: "sawtooth", gain: 0.1 });
      tone({ freq: 330, dur: 0.4, type: "sawtooth", gain: 0.08, delay: 0.12 });
      if (boss) tone({ freq: 110, dur: 0.7, type: "sawtooth", gain: 0.16, delay: 0.05 });
    },
    lifeLost() { tone({ freq: 240, endFreq: 90, dur: 0.4, type: "sawtooth", gain: 0.18 }); },
    gameOver() {
      tone({ freq: 392, dur: 0.25, type: "square", gain: 0.1 });
      tone({ freq: 311, dur: 0.25, type: "square", gain: 0.1, delay: 0.25 });
      tone({ freq: 233, dur: 0.5, type: "square", gain: 0.1, delay: 0.5 });
    },
  };
})();

/* ============================================================================
   4. GAME DATA - tower & enemy definitions
   ========================================================================== */
const TOWER_TYPES = {
  archer: {
    id: "archer", name: "Archer", icon: "🏹", cost: 50,
    damage: 9, range: 115, fireRate: 0.45, projSpeed: 520,
    color: "#4eaf6a", dark: "#2c7a45", special: "Fast single-target shots",
  },
  cannon: {
    id: "cannon", name: "Cannon", icon: "💣", cost: 100,
    damage: 34, range: 105, fireRate: 1.55, projSpeed: 340,
    splash: 55, color: "#8b8f98", dark: "#4b4e57", special: `Splash ${55}px`,
  },
  ice: {
    id: "ice", name: "Ice", icon: "❄️", cost: 75,
    damage: 5, range: 105, fireRate: 0.75, projSpeed: 420,
    slowFactor: 0.45, slowDur: 1.7, color: "#54c8e8", dark: "#1e7fa3", special: "Slows enemies 55%",
  },
  magic: {
    id: "magic", name: "Magic", icon: "🔮", cost: 150,
    damage: 24, range: 175, fireRate: 0.95, projSpeed: 460,
    ignoreArmor: true, color: "#a06ce8", dark: "#5d3a96", special: "Ignores armor",
  },
};

const TOWER_IDS = Object.keys(TOWER_TYPES);

const ENEMY_TYPES = {
  normal: { name: "Grunt", hp: 34, speed: 88, reward: 6, armor: 0, radius: 14, flying: false, color: "#53c25e", dark: "#2e7d38" },
  fast:   { name: "Runner", hp: 20, speed: 165, reward: 7, armor: 0, radius: 11, flying: false, color: "#ffd23f", dark: "#a88613" },
  tank:   { name: "Brute", hp: 135, speed: 52, reward: 14, armor: 0.5, radius: 19, flying: false, color: "#9aa0a8", dark: "#5b6068" },
  flying: { name: "Wraith", hp: 42, speed: 128, reward: 9, armor: 0.15, radius: 12, flying: true, color: "#7cc4ff", dark: "#3578c4" },
  boss:   { name: "OVERLORD", hp: 950, speed: 42, reward: 60, armor: 0.3, radius: 26, flying: false, color: "#ff5c6c", dark: "#9c2536" },
};

/* ============================================================================
   5. LEVEL - grid & enemy path
   ========================================================================== */
// Path waypoints in tile coordinates. Off-grid points (-1 / COLS) are the
// spawn point and the exit, so enemies enter and leave the screen cleanly.
const PATH_TILES = [
  { col: -1, row: 1 }, { col: 13, row: 1 }, { col: 13, row: 4 },
  { col: 2, row: 4 }, { col: 2, row: 7 }, { col: 16, row: 7 },
];

const Level = (() => {
  const pathPts = PATH_TILES.map(p => ({ x: p.col * CONFIG.TILE + CONFIG.TILE / 2, y: p.row * CONFIG.TILE + CONFIG.TILE / 2 }));
  const segLen = [];
  let total = 0;
  for (let i = 0; i < pathPts.length - 1; i++) {
    const l = Math.hypot(pathPts[i + 1].x - pathPts[i].x, pathPts[i + 1].y - pathPts[i].y);
    segLen.push(l);
    total += l;
  }

  // Build the set of tiles covered by the road (as "col,row" keys).
  const pathSet = new Set();
  for (let i = 0; i < PATH_TILES.length - 1; i++) {
    const a = PATH_TILES[i], b = PATH_TILES[i + 1];
    if (a.row === b.row) {
      const y = a.row;
      for (let x = Math.min(a.col, b.col); x <= Math.max(a.col, b.col); x++) {
        if (x >= 0 && x < CONFIG.COLS && y >= 0 && y < CONFIG.ROWS) pathSet.add(`${x},${y}`);
      }
    } else {
      const x = a.col;
      for (let y = Math.min(a.row, b.row); y <= Math.max(a.row, b.row); y++) {
        if (x >= 0 && x < CONFIG.COLS && y >= 0 && y < CONFIG.ROWS) pathSet.add(`${x},${y}`);
      }
    }
  }

  /** Returns position + heading angle for a distance travelled along the path. */
  function pointAt(d) {
    d = clamp(d, 0, total);
    if (d <= 0) return { x: pathPts[0].x, y: pathPts[0].y, angle: 0 };
    if (d >= total) return { x: pathPts[pathPts.length - 1].x, y: pathPts[pathPts.length - 1].y, angle: 0 };
    let acc = 0;
    for (let i = 0; i < segLen.length; i++) {
      if (acc + segLen[i] >= d) {
        const t = (d - acc) / segLen[i];
        const angle = Math.atan2(pathPts[i + 1].y - pathPts[i].y, pathPts[i + 1].x - pathPts[i].x);
        return {
          x: lerp(pathPts[i].x, pathPts[i + 1].x, t),
          y: lerp(pathPts[i].y, pathPts[i + 1].y, t),
          angle,
        };
      }
      acc += segLen[i];
    }
    return { x: pathPts[pathPts.length - 1].x, y: pathPts[pathPts.length - 1].y, angle: 0 };
  }

  function isPath(col, row) { return pathSet.has(`${col},${row}`); }

  return {
    pathPts,
    total,
    pointAt,
    isPath,
    pathSet,
    spawn: { x: pathPts[0].x, y: pathPts[0].y },
    exit: { x: pathPts[pathPts.length - 1].x, y: pathPts[pathPts.length - 1].y },
  };
})();

/* ============================================================================
   6. ENTITIES
   ========================================================================== */

/* ---------------- Enemy ---------------- */
class Enemy {
  constructor(typeId, wave) {
    const def = ENEMY_TYPES[typeId];
    const hpScale = Math.pow(1.14, wave - 1);
    const speedScale = 1 + 0.025 * (wave - 1);
    this.type = typeId;
    this.name = def.name;
    this.radius = def.radius;
    this.flying = def.flying;
    this.color = def.color;
    this.dark = def.dark;
    this.armor = def.armor;
    this.maxHp = Math.round(def.hp * hpScale);
    this.hp = this.maxHp;
    this.speed = def.speed * speedScale;
    this.reward = def.reward + Math.floor(wave / 5);
    this.progress = 0;                 // distance along the path
    this.slowFactor = 1;
    this.slowUntil = 0;
    this.alive = true;
    this.wave = wave;
    this.flash = 0;                    // white flash timer when hit
    this.wingPhase = Math.random() * Math.PI * 2;
    this.bobPhase = Math.random() * Math.PI * 2;
  }

  get effectiveSpeed() {
    return this.speed * (performance.now() < this.slowUntil ? this.slowFactor : 1);
  }

  update(dt) {
    if (!this.alive) return;
    this.progress += this.effectiveSpeed * dt;
    const p = Level.pointAt(this.progress);
    this.x = p.x;
    this.y = p.y;
    this.angle = p.angle;
    if (this.flash > 0) this.flash -= dt;
    this.wingPhase += dt * 12;
    this.bobPhase += dt * 6;
    if (this.progress >= Level.total) {
      this.alive = false;
      this.reachedEnd = true;
    }
  }

  /** Apply damage. Magic towers can bypass armor. Returns actual damage dealt. */
  takeDamage(amount, ignoreArmor = false) {
    if (!this.alive) return 0;
    const mult = ignoreArmor ? 1 : (1 - this.armor);
    const dmg = Math.max(1, Math.round(amount * mult));
    this.hp -= dmg;
    this.flash = 0.12;
    if (this.hp <= 0) {
      this.hp = 0;
      this.alive = false;
    }
    return dmg;
  }

  applySlow(factor, duration) {
    const now = performance.now();
    this.slowFactor = Math.min(this.slowFactor, factor);
    this.slowUntil = Math.max(this.slowUntil, now + duration * 1000);
  }

  render(ctx) {
    if (!this.alive) return;
    const x = this.x, y = this.y - (this.flying ? 10 + Math.sin(this.bobPhase) * 3 : 0);
    const r = this.radius;

    ctx.save();
    ctx.translate(x, y);

    // Wings for flying enemies
    if (this.flying) {
      ctx.fillStyle = this.color;
      const flap = Math.sin(this.wingPhase) * 0.5;
      ctx.beginPath();
      ctx.moveTo(-r, 0);
      ctx.lineTo(-r - 12, -8 - flap * 6);
      ctx.lineTo(-r, 2);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(r, 0);
      ctx.lineTo(r + 12, -8 - flap * 6);
      ctx.lineTo(r, 2);
      ctx.closePath();
      ctx.fill();
    }

    ctx.rotate(this.angle);
    ctx.lineWidth = 2;
    ctx.strokeStyle = this.dark;
    ctx.fillStyle = this.color;

    if (this.type === "fast") {
      // Arrow-shaped runner pointing along the path
      ctx.beginPath();
      ctx.moveTo(r + 4, 0);
      ctx.lineTo(-r, -r * 0.8);
      ctx.lineTo(-r * 0.4, 0);
      ctx.lineTo(-r, r * 0.8);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (this.type === "tank") {
      // Armored slab
      ctx.beginPath();
      ctx.roundRect(-r, -r, r * 2, r * 2, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = this.dark;
      ctx.fillRect(-r * 0.5, -r * 0.5, r, r * 0.4);
    } else if (this.type === "boss") {
      // Spiked boss core
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        const rr = i % 2 === 0 ? r + 6 : r;
        ctx[i === 0 ? "moveTo" : "lineTo"](Math.cos(a) * rr, Math.sin(a) * rr);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = this.dark;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.5, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Direction indicator
      ctx.fillStyle = this.dark;
      ctx.beginPath();
      ctx.arc(r * 0.35, 0, r * 0.28, 0, Math.PI * 2);
      ctx.fill();
    }

    // Slow aura
    if (performance.now() < this.slowUntil) {
      ctx.strokeStyle = "rgba(120,220,255,0.7)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, r + 4, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();

    // Hit flash
    if (this.flash > 0) {
      ctx.save();
      ctx.globalAlpha = clamp(this.flash / 0.12, 0, 1);
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Health bar
    const bw = Math.max(26, r * 2.2);
    const pct = clamp(this.hp / this.maxHp, 0, 1);
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(x - bw / 2, y - r - 12, bw, 5);
    ctx.fillStyle = pct > 0.5 ? "#3ddc84" : pct > 0.25 ? "#ffd23f" : "#ff5c6c";
    ctx.fillRect(x - bw / 2 + 0.5, y - r - 11.5, bw * pct - 1, 4);
  }
}

/* ---------------- Tower ---------------- */
class Tower {
  constructor(typeId, col, row) {
    this.type = typeId;
    this.col = col;
    this.row = row;
    this.x = col * CONFIG.TILE + CONFIG.TILE / 2;
    this.y = row * CONFIG.TILE + CONFIG.TILE / 2;
    this.level = 1;
    this.invested = TOWER_TYPES[typeId].cost;
    this.cooldown = 0;
    this.angle = 0;          // turret facing
    this.target = null;
    this.recoil = 0;         // recoil animation value
    this.pulse = 0;          // placement pulse animation
  }

  get def() { return TOWER_TYPES[this.type]; }

  /** Per-level scaling: damage up, range up, fire rate faster. */
  get stats() {
    const l = this.level - 1;
    const d = this.def;
    return {
      damage: Math.round(d.damage * Math.pow(1.55, l)),
      range: Math.round(d.range * Math.pow(1.12, l)),
      fireRate: d.fireRate * Math.pow(0.85, l),
    };
  }

  get maxed() { return this.level >= CONFIG.MAX_LEVEL; }

  get upgradeCost() {
    if (this.maxed) return 0;
    return Math.round(this.def.cost * this.level * 0.9 / 5) * 5;
  }

  get sellValue() {
    return Math.floor(this.invested * CONFIG.SELL_RATIO);
  }

  upgrade() {
    if (this.maxed) return false;
    const cost = this.upgradeCost;
    this.level++;
    this.invested += cost;
    this.pulse = 1;
    return true;
  }

  /** True if this tower can shoot at the given enemy (flying rule). */
  canTarget(e) {
    return !e.flying || this.type === "archer" || this.type === "magic";
  }

  update(dt, enemies) {
    const s = this.stats;
    if (this.cooldown > 0) this.cooldown -= dt;
    if (this.recoil > 0) this.recoil -= dt * 4;
    if (this.pulse > 0) this.pulse -= dt * 3;

    // Re-acquire target if current one is invalid.
    if (!this.target || !this.target.alive || dist2(this.x, this.y, this.target.x, this.target.y) > s.range * s.range || !this.canTarget(this.target)) {
      this.target = null;
      let best = null, bestProg = -1;
      for (const e of enemies) {
        if (!e.alive || !this.canTarget(e)) continue;
        if (dist2(this.x, this.y, e.x, e.y) > s.range * s.range) continue;
        if (e.progress > bestProg) { bestProg = e.progress; best = e; }
      }
      this.target = best;
    }

    // Track the target with the turret.
    if (this.target) {
      this.angle = Math.atan2(this.target.y - this.y, this.target.x - this.x);
      if (this.cooldown <= 0) {
        this.cooldown = s.fireRate;
        return this.target; // signal the game to fire
      }
    }
    return null;
  }

  render(ctx, selected, hoverColor = null) {
    const d = this.def;
    const x = this.x, y = this.y;

    ctx.save();
    ctx.translate(x, y);

    // Placement pulse ring
    if (this.pulse > 0) {
      ctx.globalAlpha = this.pulse;
      ctx.strokeStyle = d.color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, CONFIG.TILE * 0.5 * (1.4 - this.pulse * 0.4), 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Base platform
    ctx.fillStyle = "#26303f";
    ctx.strokeStyle = "#0d1118";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(-CONFIG.TILE / 2 + 4, -CONFIG.TILE / 2 + 4, CONFIG.TILE - 8, CONFIG.TILE - 8, 8);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = d.dark;
    ctx.beginPath();
    ctx.roundRect(-20, -20, 40, 40, 7);
    ctx.fill();

    // Turret (rotates toward target)
    const recoil = this.recoil > 0 ? this.recoil * 4 : 0;
    ctx.rotate(this.angle);
    ctx.fillStyle = d.color;
    ctx.strokeStyle = d.dark;
    ctx.lineWidth = 2;
    if (this.type === "archer") {
      ctx.beginPath();
      ctx.arc(-recoil, 0, 9, -Math.PI / 2.6, Math.PI / 2.6);
      ctx.lineTo(14 - recoil, 0);
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(-recoil, 0, 5, 0, Math.PI * 2);
      ctx.fill();
    } else if (this.type === "cannon") {
      ctx.fillRect(2 - recoil, -6, 20, 12);
      ctx.beginPath();
      ctx.arc(-recoil, 0, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#14161c";
      ctx.beginPath();
      ctx.arc(-recoil, 0, 4, 0, Math.PI * 2);
      ctx.fill();
    } else if (this.type === "ice") {
      ctx.beginPath();
      ctx.moveTo(12 - recoil, 0);
      ctx.lineTo(0, -10);
      ctx.lineTo(-12 - recoil, 0);
      ctx.lineTo(0, 10);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#dff6ff";
      ctx.beginPath();
      ctx.arc(0 - recoil, 0, 3.5, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Magic orb with pulsing glow
      ctx.beginPath();
      ctx.arc(0, 0, 11 + Math.sin(performance.now() / 150) * 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "rgba(255,255,255,0.85)";
      ctx.beginPath();
      ctx.arc(0, 0, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();

    // Level pips
    if (this.level > 1) {
      ctx.fillStyle = "#ffd166";
      for (let i = 0; i < this.level - 1; i++) {
        ctx.beginPath();
        ctx.arc(x - 10 + i * 10, y - 22, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Selection highlight
    if (selected) {
      ctx.save();
      ctx.strokeStyle = "rgba(255,209,102,0.9)";
      ctx.lineWidth = 3;
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.roundRect(x - CONFIG.TILE / 2 + 2, y - CONFIG.TILE / 2 + 2, CONFIG.TILE - 4, CONFIG.TILE - 4, 8);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
  }
}

/* ---------------- Projectile ---------------- */
class Projectile {
  constructor(tower, target) {
    const s = tower.stats;
    this.tower = tower;
    this.type = tower.type;
    this.x = tower.x;
    this.y = tower.y;
    this.target = target;
    this.speed = TOWER_TYPES[tower.type].projSpeed;
    this.damage = s.damage;
    this.range = s.range;
    this.radius = this.type === "cannon" ? 7 : 4;
    this.aimX = target.x;   // for cannon: fixed aim point
    this.aimY = target.y;
    this.dead = false;
    this.life = 4;          // max lifetime in seconds
    this.trail = [];
  }

  update(dt, enemies) {
    if (this.dead) return;
    this.life -= dt;
    if (this.life <= 0) { this.dead = true; return; }

    if (this.type === "cannon") {
      // Straight ballistic shell toward the aim point.
      const dx = this.aimX - this.x, dy = this.aimY - this.y;
      const d = Math.hypot(dx, dy);
      const step = this.speed * dt;
      if (d <= step + 6) {
        this.explode(enemies);
        return;
      }
      this.x += (dx / d) * step;
      this.y += (dy / d) * step;
      this.pushTrail();
      return;
    }

    // Homing projectile: retarget if the enemy died.
    if (!this.target || !this.target.alive) {
      let best = null, bestD = this.range * this.range;
      for (const e of enemies) {
        if (!e.alive || !this.tower.canTarget(e)) continue;
        const dd = dist2(this.x, this.y, e.x, e.y);
        if (dd < bestD) { bestD = dd; best = e; }
      }
      this.target = best;
      if (!this.target) { this.dead = true; return; }
    }

    const dx = this.target.x - this.x, dy = this.target.y - this.y;
    const d = Math.hypot(dx, dy);
    const step = this.speed * dt;
    const hitRange = this.target.radius + this.radius;
    if (d <= Math.max(step, hitRange)) {
      this.hit();
      return;
    }
    this.x += (dx / d) * step;
    this.y += (dy / d) * step;
    this.pushTrail();
  }

  pushTrail() {
    this.trail.push({ x: this.x, y: this.y });
    if (this.trail.length > 6) this.trail.shift();
  }

  /** Apply the hit effect to the target. */
  hit() {
    const e = this.target;
    if (!e || !e.alive) { this.dead = true; return; }
    if (this.type === "cannon") {
      this.explode([]); // handled via explode using position
      return;
    }
    const dmg = e.takeDamage(this.damage, TOWER_TYPES[this.type].ignoreArmor);
    if (this.type === "ice") {
      e.applySlow(TOWER_TYPES.ice.slowFactor, TOWER_TYPES.ice.slowDur);
      game.particles.spark(this.x, this.y, "#bfeaff", 6, 2);
    } else if (this.type === "magic") {
      game.particles.spark(this.x, this.y, "#d9c2ff", 8, 3);
    } else {
      game.particles.spark(this.x, this.y, "#fff3c4", 4, 2);
    }
    game.floatingText.add(this.x, this.y - 16, `-${dmg}`, "#ffd166", 10);
    this.dead = true;
  }

  /** Cannon splash damage. */
  explode(enemies) {
    this.dead = true;
    const def = TOWER_TYPES.cannon;
    game.particles.explosion(this.x, this.y, def.color);
    AudioSys.explosion();
    game.shake = Math.min(1, game.shake + 0.35);
    let hit = false;
    for (const e of enemies) {
      if (!e.alive) continue;
      if (dist2(this.x, this.y, e.x, e.y) <= def.splash * def.splash) {
        const dmg = e.takeDamage(this.damage, false);
        game.floatingText.add(e.x, e.y - 20, `-${dmg}`, "#ff9b83", 10);
        hit = true;
      }
    }
    if (hit) game.particles.spark(this.x, this.y, "#ffc766", 10, 3);
  }

  render(ctx) {
    if (this.dead) return;
    // Trail
    for (let i = 0; i < this.trail.length; i++) {
      const t = this.trail[i];
      const a = (i / this.trail.length) * 0.5;
      ctx.save();
      ctx.globalAlpha = a;
      ctx.fillStyle = this.type === "cannon" ? "#ff9a3c" : this.type === "ice" ? "#aee9ff" : this.type === "magic" ? "#c9a4ff" : "#ffe9a3";
      ctx.beginPath();
      ctx.arc(t.x, t.y, 3 * (i / this.trail.length), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    // Body
    ctx.save();
    ctx.fillStyle = this.type === "cannon" ? "#2b2e35" : "#fff";
    ctx.strokeStyle = this.type === "cannon" ? "#ff9a3c" : this.color();
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  color() {
    switch (this.type) {
      case "archer": return "#8fd46a";
      case "ice": return "#aee9ff";
      case "magic": return "#c9a4ff";
      default: return "#ff9a3c";
    }
  }
}

/* ---------------- Particles ---------------- */
class ParticleSystem {
  constructor() {
    this.particles = [];
    this.cap = 450;
  }

  spawn(p) {
    if (this.particles.length < this.cap) this.particles.push(p);
  }

  spark(x, y, color, count = 6, power = 2) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = rand(40, 90) * power;
      this.spawn({
        type: "spark", x, y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 30,
        life: rand(0.25, 0.5), maxLife: 0.5,
        size: rand(2, 3.5), color,
      });
    }
  }

  explosion(x, y, color) {
    // Ring shockwave
    this.spawn({ type: "ring", x, y, vx: 0, vy: 0, life: 0.4, maxLife: 0.4, size: 10, color });
    // Core flash
    this.spawn({ type: "flash", x, y, vx: 0, vy: 0, life: 0.18, maxLife: 0.18, size: 22, color: "#fff" });
    // Sparks
    for (let i = 0; i < 14; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = rand(120, 320);
      this.spawn({
        type: "spark", x, y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: rand(0.3, 0.6), maxLife: 0.6,
        size: rand(2, 4), color: pick([color, "#ffd166", "#fff"]),
      });
    }
  }

  death(x, y, color) {
    for (let i = 0; i < 10; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = rand(40, 160);
      this.spawn({
        type: "spark", x, y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: rand(0.3, 0.55), maxLife: 0.55,
        size: rand(2, 4), color,
      });
    }
    this.spawn({ type: "ring", x, y, vx: 0, vy: 0, life: 0.3, maxLife: 0.3, size: 6, color });
  }

  update(dt) {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      if (p.life <= 0) { this.particles.splice(i, 1); continue; }
      if (p.type === "spark") {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vy += 240 * dt; // gravity
      } else if (p.type === "ring") {
        p.size += 220 * dt;
      }
    }
  }

  render(ctx) {
    for (const p of this.particles) {
      const t = clamp(p.life / p.maxLife, 0, 1);
      ctx.save();
      ctx.globalAlpha = t;
      if (p.type === "ring") {
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 3 * t + 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * t + 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }
}

/* ---------------- Floating text ---------------- */
class FloatingText {
  constructor() {
    this.items = [];
    this.cap = 60;
  }

  add(x, y, text, color, size = 11) {
    if (this.items.length >= this.cap) this.items.shift();
    this.items.push({ x: x + rand(-6, 6), y, text, color, size, life: 0.9, maxLife: 0.9 });
  }

  update(dt) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const t = this.items[i];
      t.life -= dt;
      t.y -= 26 * dt;
      if (t.life <= 0) this.items.splice(i, 1);
    }
  }

  render(ctx) {
    for (const t of this.items) {
      ctx.save();
      ctx.globalAlpha = clamp(t.life / t.maxLife, 0, 1);
      ctx.font = `700 ${t.size}px "Segoe UI", sans-serif`;
      ctx.textAlign = "center";
      ctx.strokeStyle = "rgba(0,0,0,0.7)";
      ctx.lineWidth = 3;
      ctx.strokeText(t.text, t.x, t.y);
      ctx.fillStyle = t.color;
      ctx.fillText(t.text, t.x, t.y);
      ctx.restore();
    }
  }
}

/* ============================================================================
   7. WAVE MANAGER
   ========================================================================== */
class WaveManager {
  constructor() {
    this.wave = 0;          // next wave number to start
    this.queue = [];        // enemy types waiting to spawn
    this.spawnTimer = 0;
    this.spawnInterval = 1;
    this.countdown = CONFIG.WAVE_COUNTDOWN; // time until next wave auto-starts
    this.phase = "countdown"; // countdown | active | cleared
    this.cleared = false;
  }

  get remaining() {
    return this.queue.length;
  }

  /** Compose the enemy roster for a given wave. */
  buildWave(n) {
    const list = [];
    const add = (t, c) => { for (let i = 0; i < c; i++) list.push(t); };
    add("normal", 6 + n);
    if (n >= 2) add("fast", Math.floor(n * 1.3));
    if (n >= 3) add("tank", Math.floor((n - 1) / 2));
    if (n >= 4) add("flying", Math.floor((n - 2) / 1.6));
    if (n % 10 === 0) add("boss", 1);
    return shuffle(list);
  }

  start() {
    this.wave++;
    this.queue = this.buildWave(this.wave);
    this.spawnInterval = clamp(1.35 - this.wave * 0.055, 0.45, 1.35);
    this.spawnTimer = 0.5;
    this.phase = "active";
    this.cleared = false;
    const isBoss = this.wave % 10 === 0;
    game.showBanner(isBoss ? `☠ WAVE ${this.wave} - OVERLORD INCOMING ☠` : `WAVE ${this.wave}`, isBoss);
    AudioSys.wave(isBoss);
  }

  update(dt) {
    if (this.phase === "active") {
      // Spawn queued enemies
      if (this.queue.length > 0) {
        this.spawnTimer -= dt;
        while (this.spawnTimer <= 0 && this.queue.length > 0) {
          const t = this.queue.shift();
          game.enemies.push(new Enemy(t, this.wave));
          this.spawnTimer += this.spawnInterval;
        }
      }
      // Wave cleared when everything is spawned and no enemies remain.
      if (this.queue.length === 0 && game.enemies.every(e => !e.alive)) {
        this.phase = "cleared";
        this.cleared = true;
        this.countdown = CONFIG.WAVE_COUNTDOWN;
        game.onWaveCleared();
      }
    } else if (this.phase === "cleared") {
      this.countdown -= dt;
      game.showBanner(`WAVE ${this.wave + 1} IN ${Math.ceil(this.countdown)}s`, false);
      if (this.countdown <= 0) this.start();
    }
  }
}

/* ============================================================================
   8. GAME - core state machine & loop
   ========================================================================== */
const game = {
  state: "menu",          // menu | playing | paused | gameover
  speed: 1,
  coins: CONFIG.START_COINS,
  lives: CONFIG.START_LIVES,
  score: 0,
  kills: 0,
  waveTotal: 0,
  highScore: 0,
  towers: [],
  enemies: [],
  projectiles: [],
  particles: null,
  floatingText: null,
  waveMgr: null,
  selectedTower: null,
  shopType: null,         // tower type selected for placement
  hoverTile: null,        // {col,row} under cursor
  shake: 0,
  lastTime: 0,
  running: false,
  bannerTimer: 0,
  bannerText: "",
  bannerBoss: false,

  /* ---------- setup ---------- */
  init() {
    this.particles = new ParticleSystem();
    this.floatingText = new FloatingText();
    this.waveMgr = new WaveManager();
    this.highScore = this.loadHighScore();
    this.buildBackground();
    this.buildShop();
    this.bindUI();
    this.renderMenuStats();
    this.reset();
    this.lastTime = performance.now();
    this.running = true;
    requestAnimationFrame((t) => this.loop(t));
  },

  reset() {
    this.coins = CONFIG.START_COINS;
    this.lives = CONFIG.START_LIVES;
    this.score = 0;
    this.kills = 0;
    this.waveTotal = 0;
    this.towers = [];
    this.enemies = [];
    this.projectiles = [];
    this.particles.particles = [];
    this.floatingText.items = [];
    this.selectedTower = null;
    this.shopType = null;
    this.waveMgr = new WaveManager();
    this.waveMgr.countdown = 4;
    this.waveMgr.phase = "cleared"; // triggers the countdown -> first wave
    this.updateHUD();
    this.updateShop();
    this.showTowerInfo(null);
    this.updateWaveButton();
  },

  /* ---------- flow control ---------- */
  startGame() {
    this.reset();
    this.setState("playing");
    this.hide("main-menu");
    this.hide("game-over");
    this.showBanner(`WAVE 1 INCOMING...`, false);
  },

  setState(s) {
    this.state = s;
    document.getElementById("btn-pause").textContent = s === "paused" ? "▶ Resume" : "⏸ Pause";
  },

  togglePause() {
    if (this.state === "playing") {
      this.setState("paused");
      this.show("pause-menu");
    } else if (this.state === "paused") {
      this.setState("playing");
      this.hide("pause-menu");
      this.lastTime = performance.now();
    }
  },

  toggleSpeed() {
    this.speed = this.speed === 1 ? CONFIG.MAX_SPEED : 1;
    document.getElementById("btn-speed").textContent = `⏩ x${this.speed}`;
  },

  quitToMenu() {
    this.setState("menu");
    this.hide("pause-menu");
    this.hide("game-over");
    this.show("main-menu");
    this.renderMenuStats();
  },

  gameOver() {
    this.setState("gameover");
    AudioSys.gameOver();
    this.saveHighScore();
    document.getElementById("go-wave").textContent = this.waveTotal;
    document.getElementById("go-score").textContent = this.score;
    document.getElementById("go-kills").textContent = this.kills;
    document.getElementById("go-best").textContent = this.highScore;
    const isRecord = this.score >= this.highScore && this.score > 0;
    document.getElementById("new-record").classList.toggle("hidden", !isRecord);
    this.show("game-over");
  },

  /* ---------- economy & scoring ---------- */
  onWaveCleared() {
    const bonusCoins = 20 + this.waveMgr.wave * 5;
    const bonusScore = 50 + this.waveMgr.wave * 10;
    this.coins += bonusCoins;
    this.score += bonusScore;
    this.waveTotal = this.waveMgr.wave;
    this.floatingText.add(CONFIG.W / 2, CONFIG.H / 2, `WAVE CLEARED  +${bonusCoins}🪙`, "#ffd166", 18);
    this.updateHUD();
    this.updateShop();
    this.updateWaveButton();
  },

  killEnemy(e) {
    this.coins += e.reward;
    this.score += e.reward * 2;
    this.kills++;
    this.particles.death(e.x, e.y, e.color);
    this.floatingText.add(e.x, e.y - 10, `+${e.reward}`, "#ffd166", 11);
    AudioSys.death();
    if (e.type === "boss") {
      this.shake = Math.min(1, this.shake + 0.7);
      AudioSys.explosion(true);
    }
    this.updateHUD();
  },

  loseLife() {
    if (this.state !== "playing") return;
    this.lives--;
    this.shake = Math.min(1, this.shake + 0.5);
    AudioSys.lifeLost();
    this.updateHUD();
    if (this.lives <= 0) this.gameOver();
  },

  /* ---------- towers ---------- */
  selectShopType(type) {
    if (this.coins < TOWER_TYPES[type].cost) {
      AudioSys.error();
      return;
    }
    this.shopType = type;
    this.selectedTower = null;
    this.showTowerInfo(null);
    this.updateShop();
  },

  placeTower(col, row) {
    if (!this.shopType) return false;
    const def = TOWER_TYPES[this.shopType];
    if (this.coins < def.cost) { AudioSys.error(); this.updateShop(); return false; }
    if (Level.isPath(col, row)) return false;
    if (this.towers.some(t => t.col === col && t.row === row)) return false;
    const t = new Tower(this.shopType, col, row);
    this.towers.push(t);
    this.coins -= def.cost;
    this.selectedTower = t;
    this.shopType = null;
    AudioSys.place();
    this.updateHUD();
    this.updateShop();
    this.showTowerInfo(t);
    return true;
  },

  upgradeTower() {
    const t = this.selectedTower;
    if (!t || t.maxed) return;
    const cost = t.upgradeCost;
    if (this.coins < cost) { AudioSys.error(); return; }
    this.coins -= cost;
    t.upgrade();
    AudioSys.upgrade();
    game.particles.spark(t.x, t.y, "#ffd166", 10, 3);
    this.updateHUD();
    this.updateShop();
    this.showTowerInfo(t);
  },

  sellTower() {
    const t = this.selectedTower;
    if (!t) return;
    const val = t.sellValue;
    this.coins += val;
    this.towers = this.towers.filter(x => x !== t);
    this.selectedTower = null;
    AudioSys.sell();
    this.floatingText.add(t.x, t.y, `+${val}`, "#ffd166", 13);
    this.updateHUD();
    this.updateShop();
    this.showTowerInfo(null);
  },

  /** Fire a projectile from a tower. Called from update. */
  fireTower(tower, target) {
    tower.recoil = 1;
    this.projectiles.push(new Projectile(tower, target));
    AudioSys.shoot(tower.type);
    // Muzzle flash
    this.particles.spark(
      tower.x + Math.cos(tower.angle) * 18,
      tower.y + Math.sin(tower.angle) * 18,
      TOWER_TYPES[tower.type].color, 3, 1.2
    );
  },

  /* ---------- high score ---------- */
  loadHighScore() {
    try {
      return parseInt(localStorage.getItem(CONFIG.HIGHSCORE_KEY) || "0", 10) || 0;
    } catch { return 0; }
  },

  saveHighScore() {
    if (this.score > this.highScore) {
      this.highScore = this.score;
      try { localStorage.setItem(CONFIG.HIGHSCORE_KEY, String(this.highScore)); } catch { /* ignore */ }
    }
  },

  /* ---------- banners ---------- */
  showBanner(text, boss) {
    const el = document.getElementById("wave-banner");
    const changed = text !== this.bannerText;
    this.bannerText = text;
    this.bannerBoss = boss;
    this.bannerTimer = 1.6;
    el.textContent = text;
    el.classList.toggle("boss", !!boss);
    el.classList.remove("hidden");
    if (changed) {
      el.style.animation = "none";
      void el.offsetWidth; // restart CSS animation only when text changes
      el.style.animation = "";
    }
  },

  hideBanner() {
    document.getElementById("wave-banner").classList.add("hidden");
  },

  /* ---------- main loop ---------- */
  loop(now) {
    if (!this.running) return;
    const dtRaw = clamp((now - this.lastTime) / 1000, 0, 0.05);
    this.lastTime = now;
    const dt = dtRaw * this.speed;

    if (this.state === "playing") {
      this.update(dt, dtRaw);
    }
    this.render();
    requestAnimationFrame((t) => this.loop(t));
  },

  update(dt, dtRaw) {
    this.waveMgr.update(dt);

    // Enemies
    const dead = [];
    for (const e of this.enemies) {
      e.update(dt);
      if (!e.alive) {
        if (e.reachedEnd) this.loseLife();
        else this.killEnemy(e);
        dead.push(e);
        if (this.state !== "playing") break;
      }
    }
    this.enemies = this.enemies.filter(e => !dead.includes(e));

    // Towers -> fire
    for (const t of this.towers) {
      const target = t.update(dt, this.enemies);
      if (target) this.fireTower(t, target);
    }

    // Projectiles
    for (const p of this.projectiles) p.update(dt, this.enemies);
    this.projectiles = this.projectiles.filter(p => !p.dead);

    this.particles.update(dt);
    this.floatingText.update(dt);

    // Banner auto-hide (countdown banner persists between waves)
    if (this.bannerTimer > 0) {
      this.bannerTimer -= dtRaw;
      if (this.bannerTimer <= 0 && this.waveMgr.phase !== "cleared") this.hideBanner();
    }
    if (this.waveMgr.phase === "cleared") this.bannerTimer = 1;
    this.shake = Math.max(0, this.shake - dtRaw * 3);
    this.updateHUD();
    this.updateWaveButton();
  },

  /* ---------- UI helpers ---------- */
  updateHUD() {
    document.getElementById("coins-val").textContent = this.coins;
    document.getElementById("lives-val").textContent = this.lives;
    document.getElementById("wave-val").textContent = Math.max(1, this.waveMgr.wave + (this.waveMgr.phase === "cleared" ? 1 : 0));
    document.getElementById("enemies-val").textContent = this.enemies.length + this.waveMgr.remaining;
    document.getElementById("score-val").textContent = this.score;
    document.getElementById("best-val").textContent = Math.max(this.highScore, this.score);
    document.getElementById("lives-val").parentElement.classList.toggle("low-lives", this.lives <= 5);
  },

  updateWaveButton() {
    const btn = document.getElementById("btn-wave");
    if (this.state === "playing" && this.waveMgr.phase === "cleared") {
      btn.classList.remove("hidden");
    } else {
      btn.classList.add("hidden");
    }
  },

  show(id) { document.getElementById(id).classList.remove("hidden"); },
  hide(id) { document.getElementById(id).classList.add("hidden"); },

  renderMenuStats() {
    document.getElementById("menu-best").textContent = this.highScore;
    document.getElementById("best-val").textContent = this.highScore;
  },
};

/* ============================================================================
   9. BACKGROUND - pre-rendered offscreen layer (performance)
   ========================================================================== */
game.bgCanvas = document.createElement("canvas");
game.bgCanvas.width = CONFIG.W;
game.bgCanvas.height = CONFIG.H;

game.buildBackground = function () {
  const ctx = game.bgCanvas.getContext("2d");

  // Grass checkerboard
  for (let r = 0; r < CONFIG.ROWS; r++) {
    for (let c = 0; c < CONFIG.COLS; c++) {
      const isPath = Level.isPath(c, r);
      if (isPath) continue;
      ctx.fillStyle = (c + r) % 2 === 0 ? "#3f9c63" : "#439f66";
      ctx.fillRect(c * CONFIG.TILE, r * CONFIG.TILE, CONFIG.TILE, CONFIG.TILE);
      // Grass tufts
      ctx.fillStyle = "rgba(0,0,0,0.05)";
      for (let i = 0; i < 5; i++) {
        ctx.beginPath();
        ctx.arc(c * CONFIG.TILE + rand(8, 56), r * CONFIG.TILE + rand(8, 56), rand(1.5, 3), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Road (path tiles)
  for (const key of Level.pathSet) {
    const [c, r] = key.split(",").map(Number);
    const x = c * CONFIG.TILE, y = r * CONFIG.TILE;
    ctx.fillStyle = "#b5986b";
    ctx.fillRect(x + 2, y + 2, CONFIG.TILE - 4, CONFIG.TILE - 4);
    ctx.fillStyle = "rgba(0,0,0,0.12)";
    ctx.fillRect(x + 2, y + 2, CONFIG.TILE - 4, CONFIG.TILE - 4);
    ctx.fillStyle = "#c8ab7c";
    ctx.fillRect(x + 4, y + 4, CONFIG.TILE - 8, CONFIG.TILE - 8);
  }
  // Center lane dashes
  ctx.strokeStyle = "rgba(255,235,200,0.5)";
  ctx.lineWidth = 3;
  ctx.setLineDash([14, 12]);
  for (let i = 0; i < Level.pathPts.length - 1; i++) {
    ctx.beginPath();
    ctx.moveTo(Level.pathPts[i].x, Level.pathPts[i].y);
    ctx.lineTo(Level.pathPts[i + 1].x, Level.pathPts[i + 1].y);
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Road edges
  for (const key of Level.pathSet) {
    const [c, r] = key.split(",").map(Number);
    ctx.strokeStyle = "rgba(90,70,40,0.55)";
    ctx.lineWidth = 2;
    ctx.strokeRect(c * CONFIG.TILE + 3, r * CONFIG.TILE + 3, CONFIG.TILE - 6, CONFIG.TILE - 6);
  }

  // Spawn gate (left)
  const s = Level.spawn;
  ctx.fillStyle = "#2c3644";
  ctx.fillRect(0, s.y - 26, 8, 52);
  ctx.fillStyle = "#141a24";
  ctx.beginPath();
  ctx.moveTo(8, s.y - 30);
  ctx.lineTo(30, s.y - 44);
  ctx.lineTo(52, s.y - 30);
  ctx.lineTo(52, s.y - 6);
  ctx.lineTo(8, s.y - 6);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = "#4c5b70";
  ctx.lineWidth = 2;
  ctx.stroke();

  // Exit portal (right edge - partially visible at the gate)
  const ex = { x: CONFIG.W - 20, y: Level.exit.y };
  ctx.fillStyle = "#3a1220";
  ctx.beginPath();
  ctx.arc(ex.x, ex.y, 26, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#ff5c6c";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(ex.x, ex.y, 26, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(ex.x, ex.y, 14, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = "rgba(255,92,108,0.25)";
  ctx.beginPath();
  ctx.arc(ex.x, ex.y, 40, 0, Math.PI * 2);
  ctx.fill();
};

/* ============================================================================
   10. SHOP & UI WIRING
   ========================================================================== */
game.buildShop = function () {
  const shopEl = document.getElementById("shop");
  shopEl.innerHTML = "";
  for (const id of TOWER_IDS) {
    const d = TOWER_TYPES[id];
    const el = document.createElement("div");
    el.className = "shop-item";
    el.dataset.type = id;
    el.innerHTML = `
      <span class="shop-icon">${d.icon}</span>
      <span class="shop-name">${d.name}</span>
      <span class="shop-cost">${d.cost}🪙</span>`;
    el.addEventListener("click", () => game.selectShopType(id));
    shopEl.appendChild(el);
  }
};

game.updateShop = function () {
  const items = document.querySelectorAll(".shop-item");
  for (const el of items) {
    const d = TOWER_TYPES[el.dataset.type];
    el.classList.toggle("selected", game.shopType === el.dataset.type);
    el.classList.toggle("disabled", game.coins < d.cost);
  }
};

game.showTowerInfo = function (tower) {
  const body = document.querySelector(".ti-body");
  const empty = document.querySelector(".ti-empty");
  if (!tower) {
    body.classList.add("hidden");
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");
  body.classList.remove("hidden");
  const d = TOWER_TYPES[tower.type];
  const s = tower.stats;
  document.getElementById("ti-icon").textContent = d.icon;
  document.getElementById("ti-name").textContent = d.name;
  document.getElementById("ti-level").textContent = tower.maxed ? "MAX LEVEL" : `Level ${tower.level} / ${CONFIG.MAX_LEVEL}`;
  document.getElementById("ti-dmg").textContent = s.damage;
  document.getElementById("ti-range").textContent = s.range;
  document.getElementById("ti-rate").textContent = `${(1 / s.fireRate).toFixed(1)}/s`;
  document.getElementById("ti-special").textContent = d.special;
  const upBtn = document.getElementById("btn-upgrade");
  const upCost = document.getElementById("upgrade-cost");
  if (tower.maxed) {
    upBtn.disabled = true;
    upCost.textContent = "MAX";
  } else {
    upBtn.disabled = game.coins < tower.upgradeCost;
    upCost.textContent = tower.upgradeCost;
  }
  document.getElementById("sell-value").textContent = tower.sellValue;
};

game.bindUI = function () {
  document.getElementById("btn-start").addEventListener("click", () => game.startGame());
  document.getElementById("btn-again").addEventListener("click", () => game.startGame());
  document.getElementById("btn-menu").addEventListener("click", () => game.quitToMenu());
  document.getElementById("btn-quit").addEventListener("click", () => game.quitToMenu());
  document.getElementById("btn-resume").addEventListener("click", () => game.togglePause());
  document.getElementById("btn-pause").addEventListener("click", () => game.togglePause());
  document.getElementById("btn-speed").addEventListener("click", () => game.toggleSpeed());
  document.getElementById("btn-restart").addEventListener("click", () => game.startGame());
  document.getElementById("btn-restart-side").addEventListener("click", () => game.startGame());
  document.getElementById("btn-wave").addEventListener("click", () => game.waveMgr.start());
  document.getElementById("btn-upgrade").addEventListener("click", () => game.upgradeTower());
  document.getElementById("btn-sell").addEventListener("click", () => game.sellTower());

  // Canvas input
  const canvas = document.getElementById("game");
  canvas.addEventListener("pointerdown", (e) => game.onPointerDown(e));
  canvas.addEventListener("pointermove", (e) => game.onPointerMove(e));
  canvas.addEventListener("pointerleave", () => { game.hoverTile = null; });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  // Keyboard
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (game.state === "playing" || game.state === "paused") game.togglePause();
      else if (game.shopType) { game.shopType = null; game.updateShop(); }
    }
    if (e.key === " " && game.state === "playing" && game.waveMgr.phase === "cleared") {
      e.preventDefault();
      game.waveMgr.start();
    }
    if (e.key === "p" || e.key === "P") game.togglePause();
    if (["1", "2", "3", "4"].includes(e.key) && game.state === "playing") {
      game.selectShopType(TOWER_IDS[Number(e.key) - 1]);
    }
  });

  // First interaction unlocks audio
  document.addEventListener("pointerdown", () => AudioSys.ensure(), { once: true });
  document.addEventListener("keydown", () => AudioSys.ensure(), { once: true });
};

/* ============================================================================
   11. INPUT - placement preview & clicks
   ========================================================================== */
game.canvasPos = function (e) {
  const canvas = document.getElementById("game");
  const rect = canvas.getBoundingClientRect();
  return {
    x: (e.clientX - rect.left) * (canvas.width / rect.width),
    y: (e.clientY - rect.top) * (canvas.height / rect.height),
  };
};

game.tileAt = function (px) {
  const col = Math.floor(px.x / CONFIG.TILE);
  const row = Math.floor(px.y / CONFIG.TILE);
  if (col < 0 || col >= CONFIG.COLS || row < 0 || row >= CONFIG.ROWS) return null;
  return { col, row };
};

game.tileValid = function (tile) {
  if (!tile) return false;
  if (Level.isPath(tile.col, tile.row)) return false;
  if (this.towers.some(t => t.col === tile.col && t.row === tile.row)) return false;
  if (this.shopType && this.coins < TOWER_TYPES[this.shopType].cost) return false;
  return true;
};

game.onPointerMove = function (e) {
  const p = this.canvasPos(e);
  this.hoverTile = this.tileAt(p);
};

game.onPointerDown = function (e) {
  if (this.state !== "playing") return;
  AudioSys.ensure();
  const p = this.canvasPos(e);
  const tile = this.tileAt(p);

  if (e.button === 2) {
    this.shopType = null;
    this.updateShop();
    return;
  }

  if (this.shopType) {
    if (tile && this.placeTower(tile.col, tile.row)) {
      // placed - selection already handled in placeTower
    } else {
      AudioSys.error();
    }
    return;
  }

  // Click an existing tower
  const hit = this.towers.find(t => dist2(p.x, p.y, t.x, t.y) <= (CONFIG.TILE / 2 - 6) ** 2);
  if (hit) {
    this.selectedTower = hit;
    this.showTowerInfo(hit);
  } else {
    this.selectedTower = null;
    this.showTowerInfo(null);
  }
};

/* ============================================================================
   12. RENDER
   ========================================================================== */
game.render = function () {
  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");

  ctx.save();
  if (this.shake > 0) {
    ctx.translate(rand(-1, 1) * this.shake * 6, rand(-1, 1) * this.shake * 6);
  }

  // Background
  ctx.drawImage(this.bgCanvas, 0, 0);

  // Placement preview
  if (this.shopType && this.state === "playing" && this.hoverTile) {
    this.renderPreview(ctx);
  }

  // Towers
  for (const t of this.towers) {
    t.render(ctx, t === this.selectedTower);
  }

  // Selected tower range + info ring
  if (this.selectedTower) {
    const s = this.selectedTower.stats;
    ctx.save();
    ctx.strokeStyle = "rgba(255,209,102,0.35)";
    ctx.fillStyle = "rgba(255,209,102,0.05)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(this.selectedTower.x, this.selectedTower.y, s.range, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Enemies
  for (const e of this.enemies) e.render(ctx);

  // Projectiles
  for (const p of this.projectiles) p.render(ctx);

  // Particles & floating text
  this.particles.render(ctx);
  this.floatingText.render(ctx);

  ctx.restore();
};

game.renderPreview = function (ctx) {
  const def = TOWER_TYPES[this.shopType];
  const tile = this.hoverTile;
  const cx = tile.col * CONFIG.TILE + CONFIG.TILE / 2;
  const cy = tile.row * CONFIG.TILE + CONFIG.TILE / 2;
  const valid = this.tileValid(tile);
  const range = def.range;

  ctx.save();

  // Tile highlight
  ctx.fillStyle = valid ? "rgba(80,220,130,0.35)" : "rgba(255,80,80,0.4)";
  ctx.fillRect(tile.col * CONFIG.TILE, tile.row * CONFIG.TILE, CONFIG.TILE, CONFIG.TILE);
  ctx.strokeStyle = valid ? "#3ddc84" : "#ff5c6c";
  ctx.lineWidth = 3;
  ctx.strokeRect(tile.col * CONFIG.TILE + 2, tile.row * CONFIG.TILE + 2, CONFIG.TILE - 4, CONFIG.TILE - 4);

  // Range circle
  ctx.strokeStyle = valid ? "rgba(80,220,130,0.6)" : "rgba(255,92,108,0.6)";
  ctx.fillStyle = valid ? "rgba(80,220,130,0.08)" : "rgba(255,92,108,0.08)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, range, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Ghost tower
  ctx.globalAlpha = 0.7;
  ctx.fillStyle = def.dark;
  ctx.beginPath();
  ctx.roundRect(cx - 20, cy - 20, 40, 40, 7);
  ctx.fill();
  ctx.fillStyle = def.color;
  ctx.beginPath();
  ctx.arc(cx, cy, 10, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.restore();
};

/* ============================================================================
   13. BOOT
   ========================================================================== */
window.addEventListener("load", () => game.init());
