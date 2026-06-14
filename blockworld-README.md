# ⬛ BLOCKWORLD — Online Multiplayer

A Roblox-style 3D block arena shooter. Team battles, bots, and offline play.

## Quick Start (online multiplayer)

```bash
npm install
npm start
# Open http://localhost:3000 in one or more browser tabs
```

## Offline Play

Just open `public/index.html` (or the exported `blockworld-client.html`) directly
in a browser — no server needed. It auto-detects there's no server and runs a full
red-vs-blue team battle against local bots.

## Game Modes
- **1v1 → 7v7** — Team vs Team. Empty slots auto-fill with bots after 20 seconds.
- **🤖 BOTS** — Offline team battle vs bots (also the fallback when no server).

## Win Condition
**First team to 50 kills wins.** A stopwatch counts up from 0:00 so you can see
how long the match takes.

## Controls
| Key | Action |
|-----|--------|
| WASD | Move |
| Mouse | Look |
| Click | Shoot |
| Space | Jump |
| Shift | Sprint |
| E | Place block |
| Q | Cycle block colour |
| Tab | Scoreboard |
| Esc | Unlock mouse |

## Age Gate
Players enter their date of birth on launch and must be 6+ to play.

## Features
- Red & Blue team bases with flags, central spawn lobby (fountain, pillars, torches)
- Smart bot AI: roam / chase / attack / strafe / flee / respawn
- 20-second auto-fill countdown with live slot display
- Minimap, kill feed, scoreboard (Tab), health bars, block builder
- Stopwatch + first-to-50-kills win condition
- 5-second respawns; Victory / Defeat screen
