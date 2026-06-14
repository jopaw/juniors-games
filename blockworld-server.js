/**
 * BLOCKWORLD MULTIPLAYER SERVER
 * WebSocket game server with rooms, teams (1v1–7v7), bots, and wave PvE
 */

const http = require('http');
const express = require('express');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ── Constants ─────────────────────────────────────────────────────────────────
const TICK_RATE = 20; // ms per tick (50 ticks/s)
const WORLD_SIZE = 50;
const SPAWN_RADIUS = 8;
const KILL_TARGET = 50; // first team to 50 kills wins
const TEAM_COLORS = {
  red:  '#ff4444',
  blue: '#4488ff',
};
const TEAM_SPAWN = {
  red:  { x: -30, z: 0 },
  blue: { x:  30, z: 0 },
};

// ── Room manager ──────────────────────────────────────────────────────────────
const rooms = new Map(); // roomId → Room
let roomCounter = 0;

function createRoom(mode) {
  const id = `room_${++roomCounter}`;
  const [t1, t2] = mode.split('v').map(Number); // e.g. "3v3" → [3,3]
  const playersPerTeam = t1;
  const totalSlots = t1 + t2;

  const room = {
    id,
    mode,
    playersPerTeam,
    totalSlots,
    players: new Map(),   // ws → playerState
    bots: [],
    state: 'lobby',       // lobby | countdown | playing | ended
    countdown: 5,
    countdownTimer: null,
    tickInterval: null,
    teams: { red: [], blue: [] },
    scores: { red: 0, blue: 0 },     // gem/point score (secondary)
    teamKills: { red: 0, blue: 0 },  // KILLS — win metric (first to 50)
    matchStartTime: 0,               // ms timestamp when match began
    waveEnemies: [],
    gems: [],
    autofillTimer: null,       // fires after 20s to fill with bots
    autofillCountdown: 20,     // seconds remaining shown to clients
    autofillInterval: null,    // ticks every second
  };

  // Generate world gems
  for (let i = 0; i < 15; i++) {
    room.gems.push({
      id: `gem_${i}`,
      x: (Math.random() - 0.5) * WORLD_SIZE * 1.5,
      y: 1.2,
      z: (Math.random() - 0.5) * WORLD_SIZE * 1.5,
      value: [5, 10, 15, 25][i % 4],
      active: true,
    });
  }

  rooms.set(id, room);
  return room;
}

function getTeamForPlayer(room) {
  const redCount = room.teams.red.length;
  const blueCount = room.teams.blue.length;
  if (redCount <= blueCount && redCount < room.playersPerTeam) return 'red';
  if (blueCount < room.playersPerTeam) return 'blue';
  return null;
}

function spawnPosition(team) {
  const base = TEAM_SPAWN[team];
  return {
    x: base.x + (Math.random() - 0.5) * SPAWN_RADIUS,
    y: 2,
    z: base.z + (Math.random() - 0.5) * SPAWN_RADIUS,
  };
}

// ── Bot AI ────────────────────────────────────────────────────────────────────
function createBot(room, team, idx) {
  const sp = spawnPosition(team);
  const bot = {
    id: `bot_${room.id}_${team}_${idx}`,
    name: `Bot_${['Alpha','Bravo','Charlie','Delta','Echo','Foxtrot','Golf'][idx % 7]}`,
    isBot: true,
    team,
    x: sp.x, y: 2, z: sp.z,
    yaw: 0, pitch: 0,
    hp: 100, maxHp: 100,
    kills: 0, deaths: 0, score: 0,
    alive: true,
    respawnTimer: 0,
    state: 'roam',      // roam | chase | attack | retreat
    target: null,
    targetTimer: 0,
    moveTimer: 0,
    roamTarget: { x: 0, z: 0 },
    shootCooldown: 0,
    lastX: sp.x, lastZ: sp.z,
    stuckTimer: 0,
  };
  room.teams[team].push(bot.id);
  room.bots.push(bot);
  return bot;
}

function tickBot(bot, room) {
  if (!bot.alive) {
    bot.respawnTimer--;
    if (bot.respawnTimer <= 0) {
      const sp = spawnPosition(bot.team);
      bot.x = sp.x; bot.y = 2; bot.z = sp.z;
      bot.hp = bot.maxHp; bot.alive = true;
    }
    return;
  }

  // Find nearest enemy
  const enemies = getAllPlayers(room).filter(p => p.team !== bot.team && p.alive);
  let nearest = null, nearestDist = 99999;
  for (const e of enemies) {
    const d = dist2(bot.x, bot.z, e.x, e.z);
    if (d < nearestDist) { nearestDist = d; nearest = e; }
  }

  const ENGAGE_RANGE = 20;
  const SHOOT_RANGE  = 15;
  const FLEE_HP      = 25;

  // State machine
  if (bot.hp < FLEE_HP) {
    bot.state = 'retreat';
  } else if (nearest && nearestDist < ENGAGE_RANGE) {
    bot.state = nearestDist < SHOOT_RANGE ? 'attack' : 'chase';
    bot.target = nearest;
  } else {
    bot.state = 'roam';
  }

  const speed = 0.18;

  if (bot.state === 'roam') {
    bot.moveTimer--;
    if (bot.moveTimer <= 0) {
      const base = TEAM_SPAWN[bot.team];
      bot.roamTarget = {
        x: base.x + (Math.random() - 0.5) * 25,
        z: base.z + (Math.random() - 0.5) * 25,
      };
      bot.moveTimer = 60 + Math.floor(Math.random() * 80);
    }
    moveToward(bot, bot.roamTarget.x, bot.roamTarget.z, speed * 0.6);
  }

  if (bot.state === 'chase' && bot.target) {
    moveToward(bot, bot.target.x, bot.target.z, speed);
  }

  if (bot.state === 'attack' && bot.target) {
    // Strafe while attacking
    const angle = Math.atan2(bot.target.z - bot.z, bot.target.x - bot.x);
    const strafe = bot.stuckTimer * 0.05;
    bot.x += Math.cos(angle + Math.PI / 2) * speed * 0.5;
    bot.z += Math.sin(angle + Math.PI / 2) * speed * 0.5;

    // Face target
    bot.yaw = -angle + Math.PI / 2;

    // Shoot
    bot.shootCooldown--;
    if (bot.shootCooldown <= 0 && nearestDist < SHOOT_RANGE) {
      fireBotBullet(bot, bot.target, room);
      bot.shootCooldown = 18 + Math.floor(Math.random() * 12);
    }
  }

  if (bot.state === 'retreat') {
    const base = TEAM_SPAWN[bot.team];
    moveToward(bot, base.x, base.z, speed * 1.2);
  }

  // Stuck detection
  if (Math.abs(bot.x - bot.lastX) < 0.01 && Math.abs(bot.z - bot.lastZ) < 0.01) {
    bot.stuckTimer++;
    if (bot.stuckTimer > 40) {
      bot.x += (Math.random() - 0.5) * 3;
      bot.z += (Math.random() - 0.5) * 3;
      bot.stuckTimer = 0;
    }
  } else { bot.stuckTimer = 0; }
  bot.lastX = bot.x; bot.lastZ = bot.z;

  // Gem collection
  for (const gem of room.gems) {
    if (!gem.active) continue;
    if (dist2(bot.x, bot.z, gem.x, gem.z) < 2) {
      gem.active = false;
      bot.score += gem.value;
      room.scores[bot.team] += gem.value;
      setTimeout(() => {
        gem.x = (Math.random() - 0.5) * WORLD_SIZE * 1.5;
        gem.z = (Math.random() - 0.5) * WORLD_SIZE * 1.5;
        gem.active = true;
        broadcast(room, { type: 'gemRespawn', gem });
      }, 10000);
      broadcast(room, { type: 'gemCollected', gemId: gem.id, by: bot.id, value: gem.value });
    }
  }

  // Clamp to world
  bot.x = Math.max(-WORLD_SIZE, Math.min(WORLD_SIZE, bot.x));
  bot.z = Math.max(-WORLD_SIZE, Math.min(WORLD_SIZE, bot.z));
}

function moveToward(bot, tx, tz, speed) {
  const dx = tx - bot.x, dz = tz - bot.z;
  const d = Math.sqrt(dx * dx + dz * dz);
  if (d < 0.5) return;
  bot.x += (dx / d) * speed;
  bot.z += (dz / d) * speed;
  bot.yaw = -Math.atan2(dx, dz);
}

const botBullets = new Map(); // room.id → bullets[]
function fireBotBullet(bot, target, room) {
  if (!botBullets.has(room.id)) botBullets.set(room.id, []);
  const dx = target.x - bot.x, dy = 0, dz = target.z - bot.z;
  const len = Math.sqrt(dx*dx + dz*dz);
  const bullet = {
    id: `bb_${Date.now()}_${Math.random()}`,
    x: bot.x, y: 2, z: bot.z,
    vx: (dx / len) * 1.8, vy: 0, vz: (dz / len) * 1.8,
    ownerId: bot.id,
    ownerTeam: bot.team,
    life: 60,
  };
  botBullets.get(room.id).push(bullet);
  broadcast(room, { type: 'botBulletSpawn', bullet });
}

function dist2(ax, az, bx, bz) {
  return Math.sqrt((ax - bx) ** 2 + (az - bz) ** 2);
}

// ── Game tick ─────────────────────────────────────────────────────────────────
function getAllPlayers(room) {
  const humans = [...room.players.values()];
  return [...humans, ...room.bots];
}

function startGame(room) {
  room.state = 'playing';
  room.matchStartTime = Date.now();
  room.teamKills = { red: 0, blue: 0 };

  // Fill empty slots with bots
  const redNeeded  = room.playersPerTeam - room.teams.red.length;
  const blueNeeded = room.playersPerTeam - room.teams.blue.length;
  for (let i = 0; i < redNeeded;  i++) createBot(room, 'red',  i);
  for (let i = 0; i < blueNeeded; i++) createBot(room, 'blue', i);

  broadcast(room, {
    type: 'gameStart',
    teams: { red: room.teams.red, blue: room.teams.blue },
    bots: room.bots.map(b => ({ id: b.id, name: b.name, team: b.team, x: b.x, y: b.y, z: b.z })),
    gems: room.gems,
    scores: room.scores,
    teamKills: room.teamKills,
    killTarget: KILL_TARGET,
    mode: room.mode,
  });

  room.tickInterval = setInterval(() => gameTick(room), TICK_RATE);
}

function gameTick(room) {
  if (room.state !== 'playing') return;

  // Tick bots
  room.bots.forEach(b => tickBot(b, room));

  // Tick bot bullets
  const bbs = botBullets.get(room.id) || [];
  const deadBullets = [];
  for (let i = bbs.length - 1; i >= 0; i--) {
    const b = bbs[i];
    b.x += b.vx; b.z += b.vz; b.life--;
    if (b.life <= 0) { deadBullets.push(b.id); bbs.splice(i, 1); continue; }

    // Check hit on enemy players/bots
    const allP = getAllPlayers(room);
    for (const p of allP) {
      if (!p.alive) continue;
      if (p.team === b.ownerTeam) continue;
      if (dist2(b.x, b.z, p.x, p.z) < 1.2) {
        p.hp -= 34;
        deadBullets.push(b.id);
        bbs.splice(i, 1);
        if (p.hp <= 0) {
          p.alive = false; p.deaths = (p.deaths || 0) + 1;
          p.respawnTimer = 5 * (1000 / TICK_RATE);
          const killer = room.bots.find(bt => bt.id === b.ownerId);
          if (killer) {
            killer.kills++; killer.score += 100;
            room.scores[killer.team] += 50;
            room.teamKills[killer.team]++;
          }
          broadcast(room, { type: 'playerKilled', victimId: p.id, killerId: b.ownerId, killerName: killer ? killer.name : '?', team: p.team, teamKills: room.teamKills });
        } else {
          broadcast(room, { type: 'playerHit', victimId: p.id, hp: p.hp });
        }
        break;
      }
    }
  }
  if (deadBullets.length) broadcast(room, { type: 'bulletsExpired', ids: deadBullets });

  // Win check — first team to KILL_TARGET kills
  if (room.teamKills.red >= KILL_TARGET || room.teamKills.blue >= KILL_TARGET) {
    endGame(room);
    return;
  }

  // Elapsed stopwatch time (seconds)
  const elapsed = Math.floor((Date.now() - room.matchStartTime) / 1000);

  // State snapshot every tick
  const botStates = room.bots.map(b => ({
    id: b.id, x: b.x, y: b.y, z: b.z, yaw: b.yaw,
    hp: b.hp, alive: b.alive, state: b.state,
    kills: b.kills, deaths: b.deaths, score: b.score,
  }));

  broadcast(room, {
    type: 'tick',
    bots: botStates,
    scores: room.scores,
    teamKills: room.teamKills,
    elapsed,
  });
}

function endGame(room) {
  clearInterval(room.tickInterval);
  room.state = 'ended';
  const winner = room.teamKills.red >= room.teamKills.blue ? 'red' : 'blue';
  const elapsed = Math.floor((Date.now() - room.matchStartTime) / 1000);
  broadcast(room, { type: 'gameEnd', winner, scores: room.scores, teamKills: room.teamKills, elapsed });
  setTimeout(() => {
    // Reset room
    room.state = 'lobby';
    room.scores = { red: 0, blue: 0 };
    room.teamKills = { red: 0, blue: 0 };
    room.bots = [];
    room.teams = { red: [], blue: [] };
    room.gems.forEach(g => { g.active = true; });
    botBullets.delete(room.id);
    room.autofillCountdown = 20;
    room.autofillInterval = null;
    // Re-assign existing human players
    room.players.forEach((p, ws) => {
      const team = getTeamForPlayer(room);
      if (team) {
        p.team = team;
        room.teams[team].push(p.id);
        const sp = spawnPosition(team);
        p.x = sp.x; p.y = 2; p.z = sp.z;
        p.hp = 100; p.alive = true;
        p.kills = 0; p.deaths = 0; p.score = 0;
      }
    });
    broadcast(room, { type: 'lobbyReset', players: [...room.players.values()].map(p => safeP(p)) });
    tryStartCountdown(room);
  }, 10000);
}

function tryStartCountdown(room) {
  if (room.state !== 'lobby') return;
  if (room.players.size < 1) return; // Need at least 1 human

  // If all slots are filled with humans, start immediately
  const totalHumans = room.players.size;
  if (totalHumans >= room.totalSlots) {
    cancelAutofill(room);
    beginCountdown(room);
    return;
  }

  // Otherwise start/reset the 20-second autofill timer
  startAutofillTimer(room);
}

function startAutofillTimer(room) {
  // Don't restart if already running
  if (room.autofillInterval) return;

  room.autofillCountdown = 20;
  broadcast(room, { type: 'autofill', secondsLeft: room.autofillCountdown, total: room.totalSlots, humans: room.players.size });

  room.autofillInterval = setInterval(() => {
    room.autofillCountdown--;

    broadcast(room, { type: 'autofill', secondsLeft: room.autofillCountdown, total: room.totalSlots, humans: room.players.size });

    if (room.autofillCountdown <= 0) {
      cancelAutofill(room);
      console.log(`[${room.id}] Auto-filling with bots and starting match`);
      beginCountdown(room);
    }
  }, 1000);
}

function cancelAutofill(room) {
  if (room.autofillInterval) {
    clearInterval(room.autofillInterval);
    room.autofillInterval = null;
  }
}

function beginCountdown(room) {
  if (room.state !== 'lobby') return;
  room.state = 'countdown';
  room.countdown = 5;
  broadcast(room, { type: 'countdown', value: room.countdown });

  room.countdownTimer = setInterval(() => {
    room.countdown--;
    if (room.countdown <= 0) {
      clearInterval(room.countdownTimer);
      startGame(room);
    } else {
      broadcast(room, { type: 'countdown', value: room.countdown });
    }
  }, 1000);
}

function safeP(p) {
  return { id: p.id, name: p.name, team: p.team, x: p.x, y: p.y, z: p.z, hp: p.hp, alive: p.alive, kills: p.kills, deaths: p.deaths, score: p.score };
}

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  room.players.forEach((_, ws) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  });
}

function send(ws, msg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }

// ── WebSocket handler ─────────────────────────────────────────────────────────
wss.on('connection', (ws) => {
  let playerRoom = null;
  let playerState = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {

      case 'joinLobby': {
        const { name, mode } = msg;

        // Find an existing room with this mode that has space, or create new
        let room = null;
        for (const r of rooms.values()) {
          if (r.mode === mode && (r.state === 'lobby' || r.state === 'countdown') && r.players.size < r.totalSlots) {
            room = r; break;
          }
        }
        if (!room) room = createRoom(mode);

        const team = getTeamForPlayer(room);
        if (!team) { send(ws, { type: 'error', msg: 'Room full' }); return; }

        const sp = spawnPosition(team);
        playerState = {
          id: `player_${Date.now()}_${Math.random().toString(36).slice(2,6)}`,
          name: name || 'Player',
          isBot: false,
          team,
          x: sp.x, y: 2, z: sp.z,
          yaw: 0, pitch: 0,
          hp: 100, maxHp: 100,
          kills: 0, deaths: 0, score: 0,
          alive: true,
          respawnTimer: 0,
        };

        room.players.set(ws, playerState);
        room.teams[team].push(playerState.id);
        playerRoom = room;

        send(ws, {
          type: 'joinedRoom',
          roomId: room.id,
          mode: room.mode,
          playerId: playerState.id,
          team,
          spawn: sp,
          players: [...room.players.values()].map(safeP),
          gems: room.gems,
          scores: room.scores,
          state: room.state,
          countdown: room.countdown,
        });

        // Tell others
        broadcast(room, { type: 'playerJoined', player: safeP(playerState) });

        // Start countdown if enough players (or immediately with 1 human + bots will fill)
        if (room.state === 'lobby') tryStartCountdown(room);
        break;
      }

      case 'move': {
        if (!playerState || !playerRoom) return;
        playerState.x = msg.x; playerState.y = msg.y; playerState.z = msg.z;
        playerState.yaw = msg.yaw; playerState.pitch = msg.pitch;
        // Forward to others
        broadcast(playerRoom, {
          type: 'playerMoved',
          id: playerState.id,
          x: msg.x, y: msg.y, z: msg.z,
          yaw: msg.yaw, pitch: msg.pitch,
          alive: playerState.alive,
        });
        break;
      }

      case 'shoot': {
        if (!playerState || !playerRoom || !playerState.alive) return;
        broadcast(playerRoom, {
          type: 'bulletFired',
          id: `bull_${Date.now()}_${Math.random()}`,
          ownerId: playerState.id,
          ownerTeam: playerState.team,
          x: msg.x, y: msg.y, z: msg.z,
          vx: msg.vx, vy: msg.vy, vz: msg.vz,
        });
        break;
      }

      case 'hit': {
        if (!playerState || !playerRoom) return;
        const room = playerRoom;
        // Validate the hit — find victim
        const allP = getAllPlayers(room);
        const victim = allP.find(p => p.id === msg.victimId);
        if (!victim || !victim.alive) return;
        if (victim.team === playerState.team) return; // no team kill

        victim.hp -= 34;
        if (victim.hp <= 0) {
          victim.alive = false;
          victim.deaths = (victim.deaths || 0) + 1;
          victim.respawnTimer = 5 * (1000 / TICK_RATE);
          playerState.kills++;
          playerState.score += 100;
          room.scores[playerState.team] += 50;
          room.teamKills[playerState.team]++;

          // If victim is human ws, notify them
          room.players.forEach((p, victimWs) => {
            if (p.id === msg.victimId) {
              send(victimWs, { type: 'youDied', killerId: playerState.id, killerName: playerState.name, respawnIn: 5 });
              setTimeout(() => {
                const sp = spawnPosition(p.team);
                p.x = sp.x; p.y = 2; p.z = sp.z;
                p.hp = 100; p.alive = true;
                send(victimWs, { type: 'respawn', x: sp.x, y: sp.y, z: sp.z });
              }, 5000);
            }
          });

          broadcast(room, { type: 'playerKilled', victimId: msg.victimId, killerId: playerState.id, killerName: playerState.name, victimTeam: victim.team, teamKills: room.teamKills });

          // Win check
          if (room.teamKills[playerState.team] >= KILL_TARGET) {
            endGame(room);
          }
        } else {
          broadcast(room, { type: 'playerHit', victimId: msg.victimId, hp: victim.hp });
        }
        break;
      }

      case 'gemCollect': {
        if (!playerState || !playerRoom) return;
        const gem = playerRoom.gems.find(g => g.id === msg.gemId && g.active);
        if (!gem) return;
        if (dist2(playerState.x, playerState.z, gem.x, gem.z) > 3) return; // cheat check
        gem.active = false;
        playerState.score += gem.value;
        playerRoom.scores[playerState.team] += gem.value;
        broadcast(playerRoom, { type: 'gemCollected', gemId: gem.id, by: playerState.id, value: gem.value });
        setTimeout(() => {
          gem.x = (Math.random() - 0.5) * WORLD_SIZE * 1.5;
          gem.z = (Math.random() - 0.5) * WORLD_SIZE * 1.5;
          gem.active = true;
          broadcast(playerRoom, { type: 'gemRespawn', gem });
        }, 10000);
        break;
      }

      case 'placeBlock': {
        if (!playerState || !playerRoom) return;
        broadcast(playerRoom, { type: 'blockPlaced', x: msg.x, y: msg.y, z: msg.z, color: msg.color, by: playerState.id });
        break;
      }

      case 'ping': {
        send(ws, { type: 'pong', t: msg.t });
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!playerRoom || !playerState) return;
    playerRoom.teams[playerState.team] = playerRoom.teams[playerState.team].filter(id => id !== playerState.id);
    playerRoom.players.delete(ws);
    broadcast(playerRoom, { type: 'playerLeft', id: playerState.id });
    if (playerRoom.players.size === 0 && playerRoom.state !== 'playing') {
      clearInterval(playerRoom.countdownTimer);
      cancelAutofill(playerRoom);
      playerRoom.state = 'lobby';
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🎮 BLOCKWORLD server running on http://localhost:${PORT}`));
