'use strict';
/*
 * Game logic. Relies on globals defined by vars.js / shared.js
 * (MSG, IActions, EVENTS, OBJECTS_ID, *Schema ...), loaded in server.js.
 */

const TICK_HZ = 30;
const DT = 1 / TICK_HZ;
const SYNC_EVERY = 2;            // send positions every 2nd tick (15 Hz)
const WORLD_W = 2400;
const HW = 5, HH = 5;            // player half size (client draws players 10x10)
const GRAVITY = 420;
const MOVE_SPEED = 55;
const JUMP_SPEED = 150;
const DAY_MS = 240000, NIGHT_MS = 60000;

const HAND_DAMAGE = 10;          // life is 0..100 on the wire for damage packets
const ATTACK_COOLDOWN = 350;
const ATTACK_REACH = 14;

const SOLID = new Set(['earth', 'grass', 'desert', 'ice', 'cave']);

// ------------------------------------------------------------------ world
function buildWorld() {
  const floors = [];
  let nextId = 10;
  // rect from bounds: x0..x1, y0..y1 (y up)
  const add = (name, x0, y0, x1, y1) => floors.push({
    id: nextId++, name, obj: OBJECTS_ID[name],
    x: Math.round((x0 + x1) / 2), y: Math.round((y0 + y1) / 2), r: 0,
    width: Math.round(x1 - x0), height: Math.round(y1 - y0),
    left: x0, right: x1, bottom: y0, top: y1,
  });

  // ground
  add('earth', 0, 0, 800, 46);      add('grass', 0, 46, 800, 50);
  add('earth', 800, 0, 1000, 6);    add('water', 800, 6, 1000, 50);   // lake
  add('earth', 1000, 0, 1700, 46);  add('grass', 1000, 46, 1700, 50);
  add('desert', 1700, 0, 2400, 50);

  // grass platforms (top = y1)
  [[100, 200, 75], [230, 330, 100], [360, 460, 125], [500, 620, 100], [650, 740, 75]]
    .forEach(([a, b, t]) => add('grass', a, t - 5, b, t));
  // ice platforms
  [[1050, 1150, 80], [1200, 1300, 110], [1350, 1450, 140], [1500, 1600, 110]]
    .forEach(([a, b, t]) => add('ice', a, t - 5, b, t));
  // desert platforms
  [[1750, 1850, 80], [1900, 2000, 105], [2050, 2150, 130], [2200, 2300, 105]]
    .forEach(([a, b, t]) => add('desert', a, t - 5, b, t));

  return floors;
}

// ------------------------------------------------------------------ helpers
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, v | 0));
const esc = (s) => String(s).replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));

class Game {
  constructor() {
    this.floors = buildWorld();
    this.solids = this.floors.filter((f) => SOLID.has(f.name));
    this.waters = this.floors.filter((f) => f.name === 'water');
    this.players = new Map();     // id -> player
    this.nextPlayerId = 1000;     // client treats ids <= 5 specially, 130 as a map hint
    this.tickCount = 0;
    this.night = false;
    this.phaseEnds = Date.now() + DAY_MS;

    // pre-encode the floor list. Root schema is an array, its first byte (array length = 1)
    // is overwritten with the message id; MSG.getfloors == 1 so both agree.
    const fl = this.floors.map((f) => ({ id: f.id, obj: f.obj, x: f.x, y: f.y, r: f.r, width: f.width, height: f.height }));
    this.floorsBuf = Buffer.from(floorSchema.encode([fl]));
    this.floorsBuf[0] = MSG.getfloors;
  }

  // ------------------------------------------------------------ transport
  sendBuf(ws, buf) {
    if (ws.readyState !== 1 || ws.bufferedAmount > 1e6) return;
    ws.send(buf, { binary: true });
  }
  encode(id, schema, data) {
    const buf = Buffer.from(schema.encode(data));
    buf[0] = id;
    return buf;
  }
  sendRaw(ws, id, schema, data) { this.sendBuf(ws, this.encode(id, schema, data)); }
  send(p, id, schema, data) { this.sendRaw(p.ws, id, schema, data); }
  broadcast(id, schema, data, exceptId) {
    const buf = this.encode(id, schema, data);
    for (const p of this.players.values()) {
      if (p.joined && p.id !== exceptId) this.sendBuf(p.ws, buf);
    }
  }

  playerCount() { return this.players.size; }

  // ------------------------------------------------------------ connection
  connect(ws) {
    const p = {
      id: this.nextPlayerId++, ws, joined: false, name: '', skin: '',
      x: 0, y: 0, vx: 0, vy: 0, r: 0, left: false, right: false,
      onGround: false, inWater: false, life: 100, coins: 0,
      attackHeld: false, lastAttack: 0, lastJump: 0, lastDash: 0, lastChat: 0,
      lastSeen: Date.now(), lastSentX: null, lastSentY: null, lastSentR: null,
    };
    this.players.set(p.id, p);

    this.send(p, MSG.welcome, welcomeSchema, { empty: 0, userid: p.id });

    ws.on('message', (data, isBinary) => {
      if (!isBinary || !data || data.length < 1 || data.length > 1024) return;
      p.lastSeen = Date.now();
      try { this.handle(p, Buffer.isBuffer(data) ? data : Buffer.from(data)); } catch (e) { /* ignore malformed */ }
    });
    ws.on('close', () => this.remove(p));
    ws.on('error', () => {});
  }

  remove(p) {
    if (!this.players.has(p.id)) return;
    this.players.delete(p.id);
    if (p.joined) this.broadcast(MSG.itemDie, coinDieSchema, { __empty: 0, id: p.id });
    p.joined = false;
  }

  // ------------------------------------------------------------ incoming
  handle(p, msg) {
    const what = msg[0];
    switch (what) {
      case MSG.alive: break; // lastSeen already updated
      case MSG.join: return this.onJoin(p, joinSchema.decode(msg));
      case MSG.movement: return p.joined && this.onMovement(p, movementSchema.decode(msg));
      case MSG.rotation: {
        if (!p.joined) return;
        const r = rotationSchema.decode(msg).r;
        if (Number.isFinite(r)) p.r = clampInt(r, -40, 40);
        return;
      }
      case MSG.jump: return p.joined && this.onDash(p, jumpSchema.decode(msg));
      case MSG.send_chat: return p.joined && this.onChat(p, chatMessageSchema.decode(msg));
      case MSG.ally_get: return this.send(p, MSG.ally_get, allyGetSchema, { __empty: 0, list: [] });
      case MSG.users_get: return this.send(p, MSG.users_get, usersGetSchema, { __empty: 0, list: [] });
      default: break; // build / craft / slots / weapon / alliances: not implemented
    }
  }

  onJoin(p, d) {
    if (p.joined) return;
    p.name = esc(String(d.name || '').trim().slice(0, 15)) || 'Player';
    p.skin = String(d.skin || '').slice(0, 20);
    p.life = 100;
    p.x = 60 + Math.random() * 720;
    p.y = 56;
    p.vx = p.vy = 0;
    p.joined = true;

    // 1) world (client wipes all objects when it receives this)
    this.sendBuf(p.ws, this.floorsBuf);
    // 2) everybody already in the game + me
    const all = [...this.players.values()].filter((q) => q.joined).map((q) => this.objectData(q));
    this.send(p, MSG.getonearray, getOneArraySchema, { __empty: 0, list: all });
    // 3) tell the others about me
    this.broadcast(MSG.getonearray, getOneArraySchema, { __empty: 0, list: [this.objectData(p)] }, p.id);
    // 4) day/night
    if (this.night) this.send(p, MSG.event, eventSchema, { __empty: 0, id: 0, eventid: EVENTS.NightStart });
    this.sendSelfUpdate(p);
  }

  objectData(q) {
    return {
      id: q.id, name: q.name, x: Math.round(q.x), y: Math.round(q.y),
      sprite: OBJECTS_ID.player, scale: 100,
      data: [{ name: 'life', value: Math.max(1, Math.round(q.life / 10)) }, { name: 'max_life', value: 10 }],
      list: [],
    };
  }

  onMovement(p, d) {
    const on = d.state ? true : false;
    switch (d.id) {
      case IActions.left: p.left = on; break;
      case IActions.right: p.right = on; break;
      case IActions.jump:
        if (on) this.tryJump(p);
        break;
      case IActions.attack:
        p.attackHeld = on;
        if (on) this.tryAttack(p);
        break;
      default: break;
    }
  }

  tryJump(p) {
    const now = Date.now();
    if (p.inWater) {
      if (now - p.lastJump > 250) { p.vy = 75; p.lastJump = now; }
    } else if (p.onGround) {
      p.vy = JUMP_SPEED; p.onGround = false; p.lastJump = now;
      this.broadcast(MSG.event, eventSchema, { __empty: 0, id: p.id, eventid: EVENTS.Jumped });
    }
  }

  // "jump" packet from the client = dash / dive in the mouse direction (S key = straight down)
  onDash(p, d) {
    const now = Date.now();
    if (now - p.lastDash < 600 || !Number.isFinite(d.r)) return;
    p.lastDash = now;
    const a = d.r / 100;
    p.vx = Math.cos(a) * 110;
    p.vy = -Math.sin(a) * 110;     // screen y is down
    p.onGround = false;
  }

  onChat(p, d) {
    const now = Date.now();
    if (now - p.lastChat < 700) return;
    p.lastChat = now;
    const text = esc(String(d.text || '').trim().slice(0, 125));
    if (!text) return;
    this.broadcast(MSG.send_chat, chatMessageClientSchema, { __empty: 0, id: p.id, name: p.name, text });
  }

  // ------------------------------------------------------------ combat
  tryAttack(p) {
    const now = Date.now();
    if (now - p.lastAttack < ATTACK_COOLDOWN) return;
    p.lastAttack = now;
    this.broadcast(MSG.event, eventSchema, { __empty: 0, id: p.id, eventid: EVENTS.Attacked });
    const dir = Math.cos(p.r / 10) >= 0 ? 1 : -1;
    for (const t of this.players.values()) {
      if (t === p || !t.joined) continue;
      const dx = (t.x - p.x) * dir, dy = Math.abs(t.y - p.y);
      if (dx > -2 && dx <= ATTACK_REACH && dy <= 10) this.damage(t, p, HAND_DAMAGE, dir);
    }
  }

  damage(t, attacker, amount, dir) {
    t.life = Math.max(0, t.life - amount);
    t.vx += dir * 70; t.vy = Math.max(t.vy, 55); t.onGround = false;
    this.broadcast(MSG.receiveDamage, inflingeDamageSchema, { __empty: 0, id: t.id, related_id: attacker.id, life: t.life });
    if (t.life <= 0) {
      attacker.coins += 100;
      this.broadcast(MSG.itemDie, coinDieSchema, { __empty: 0, id: t.id });
      // keep the socket; the player may join again after the death screen
      t.joined = false; t.left = t.right = t.attackHeld = false;
    }
  }

  // ------------------------------------------------------------ simulation
  start() {
    this.timer = setInterval(() => this.tick(), 1000 / TICK_HZ);
  }

  tick() {
    const now = Date.now();
    this.tickCount++;

    // day / night
    if (now >= this.phaseEnds) {
      this.night = !this.night;
      this.phaseEnds = now + (this.night ? NIGHT_MS : DAY_MS);
      this.broadcast(MSG.event, eventSchema, { __empty: 0, id: 0, eventid: this.night ? EVENTS.NightStart : EVENTS.NightEnd });
    }

    for (const p of this.players.values()) {
      if (now - p.lastSeen > 30000) { try { p.ws.terminate(); } catch (e) {} this.remove(p); continue; }
      if (!p.joined) continue;
      this.step(p);
      if (p.attackHeld) this.tryAttack(p);
    }

    if (this.tickCount % SYNC_EVERY === 0) this.sync();
    if (this.tickCount % (TICK_HZ * 2) === 0) {
      for (const p of this.players.values()) if (p.joined) { p.coins += 2; this.sendSelfUpdate(p); }
    }
    if (this.tickCount % (TICK_HZ * 2) === 1) {
      this.broadcast(MSG.alive, aliveSchema, { __empty: 0 });
    }
  }

  step(p) {
    // water?
    let wasWater = p.inWater;
    p.inWater = this.waters.some((w) => p.x > w.left && p.x < w.right && p.y > w.bottom && p.y < w.top);
    if (p.inWater !== wasWater) {
      this.broadcast(MSG.event, eventSchema, { __empty: 0, id: p.id, eventid: p.inWater ? EVENTS.OnWater : EVENTS.OutOfWater });
    }

    const dirIn = (p.right ? 1 : 0) - (p.left ? 1 : 0);
    const speed = p.inWater ? MOVE_SPEED * 0.6 : MOVE_SPEED;
    const onIce = p.onGround && this.standingOn(p, 'ice');
    const target = dirIn * speed;
    if (onIce) p.vx += (target - p.vx) * 0.04;
    else if (p.onGround || p.inWater) p.vx += (target - p.vx) * (dirIn ? 0.5 : 0.35);
    else p.vx += (target - p.vx) * (dirIn ? 0.12 : 0.02);   // some air control

    if (p.inWater) {
      p.vy -= 80 * DT;
      if (p.vy < -30) p.vy = -30;
    } else {
      p.vy -= GRAVITY * DT;
      if (p.vy < -300) p.vy = -300;
    }

    // X axis
    p.x += p.vx * DT;
    for (const s of this.solids) {
      if (this.overlap(p, s)) {
        if (p.vx > 0) p.x = s.left - HW; else if (p.vx < 0) p.x = s.right + HW;
        p.vx = 0;
      }
    }
    // Y axis
    p.y += p.vy * DT;
    p.onGround = false;
    for (const s of this.solids) {
      if (this.overlap(p, s)) {
        if (p.vy <= 0) { p.y = s.top + HH; p.onGround = true; } else { p.y = s.bottom - HH; }
        p.vy = 0;
      }
    }

    if (p.x < HW) { p.x = HW; p.vx = 0; }
    if (p.x > WORLD_W - HW) { p.x = WORLD_W - HW; p.vx = 0; }
    if (p.y < HH) { p.y = HH; p.vy = 0; }
    if (p.y > 600) { p.y = 600; p.vy = 0; }
  }

  overlap(p, s) {
    const e = 0.01;
    return p.x + HW > s.left + e && p.x - HW < s.right - e && p.y + HH > s.bottom + e && p.y - HH < s.top - e;
  }

  standingOn(p, name) {
    return this.solids.some((s) => s.name === name && p.x + HW > s.left && p.x - HW < s.right && Math.abs((p.y - HH) - s.top) < 0.5);
  }

  sync() {
    const list = [];
    for (const p of this.players.values()) {
      if (!p.joined) continue;
      const x = clampInt(Math.round(p.x), 0, 65535), y = clampInt(Math.round(p.y), 0, 65535);
      if (x !== p.lastSentX || y !== p.lastSentY || p.r !== p.lastSentR) {
        p.lastSentX = x; p.lastSentY = y; p.lastSentR = p.r;
        list.push({ x, y, r: p.r, id: p.id });
      }
    }
    if (list.length) this.broadcast(MSG.sync, syncSchema, { __empty: 0, list });
  }

  sendSelfUpdate(p) {
    const sorted = [...this.players.values()].filter((q) => q.joined).sort((a, b) => b.coins - a.coins);
    const rows = sorted.slice(0, 5).map((q, i) => ({ id: q.id, rank: i + 1, name: q.name, coins: q.coins }));
    if (!rows.some((r) => r.id === p.id)) {
      rows.push({ id: p.id, rank: sorted.indexOf(p) + 1, name: p.name, coins: p.coins });
    }
    this.send(p, MSG.selfUpdate, updateSelfSchema, { __empty: 0, coins: p.coins, ranking: rows });
  }
}

module.exports = Game;
