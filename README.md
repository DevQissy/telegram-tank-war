# Tank War 3D - Telegram Mini App

A real-time 3D tank combat Telegram Mini App featuring wave-based solo stages and 2-4 player online arenas. Built with Three.js on the client and Cloudflare Workers, Durable Objects, and D1 on the edge.

## Features

- **Stage Battle (Solo):** Endless wave progression against light, medium, and heavy AI tanks with score tracking and global rankings.
- **Online Multiplayer (2-4 Players):** Real-time WebSocket rooms powered by Cloudflare Durable Objects with server-authoritative hits, 8-kill / 3-minute matches, host-controlled lobbies, and obstacle-aware safe respawning.
- **3D WebGL Engine:** Custom Leopard 2 glTF tank models with procedural fallback, tapered 3D artillery shells, dynamic shadows, desert arena obstacles, live radar HUD, and Web Audio sound effects.
- **Mobile-First Telegram UX:** Landscape orientation handling with vertical swipe lock, touch joystick and fire controls, haptic feedback, and HMAC-SHA256 `initData` authentication.
- **Profiles & Leaderboard:** D1-backed player ratings, coins, kill counts, and match history.
- **Integrated Bot Webhook:** Handles `/start`, `/play`, direct room invites, and inline queries directly from the Worker.

## Tech Stack

- **Client:** Three.js (r128), GLTFLoader, Web Audio API, Telegram WebApp SDK
- **Edge Backend:** Cloudflare Workers (TypeScript), Durable Objects (SQLite storage), Cloudflare D1, Static Assets

## Project Structure

```text
.
├── wrangler.jsonc          # Cloudflare Workers, D1, Durable Objects, and Assets config
├── package.json            # Typecheck, migration, dev, and deploy scripts
├── tsconfig.json           # TypeScript configuration for the Worker
├── migrations/
│   └── 0001_init.sql       # D1 SQL schema (users, matches, match_players)
├── public/
│   ├── index.html          # Single-page 3D Three.js client and HUD
│   ├── models.js           # Embedded glTF tank models (hi/lo LOD)
│   ├── bullet.png          # Fire control icon
│   └── sfx/                # Cannon fire and movement audio assets
└── worker/
    ├── index.ts            # REST API router, WebSocket proxy, and Telegram webhook
    ├── tankRoom.ts         # Durable Object managing PvP rooms, combat, and respawns
    ├── db.ts               # D1 database queries and match recording
    ├── auth.ts             # Telegram WebApp initData HMAC-SHA256 verification
    └── telegramBot.ts      # Telegram Bot API webhook and inline query handler
```

## Local Development

```bash
npm install
npm run db:migrate:local
npm run dev
```

For local testing outside Telegram, copy `.dev.vars.example` to `.dev.vars`, temporarily set `ALLOW_DEV_AUTH` to `"true"` in `wrangler.jsonc`, and open `http://localhost:8787`.

## Configuration

### Public Variables (`wrangler.jsonc`)

| Variable | Description |
| --- | --- |
| `BOT_NAME` | Display title shown in the game header |
| `BOT_USERNAME` | Your Telegram bot username without `@` |
| `MINIAPP_SHORT_NAME` | Optional Mini App short name configured in `@BotFather` |
| `ALLOW_DEV_AUTH` | Set to `"false"` in production to enforce Telegram `initData` auth |

### Secrets (`wrangler secret put`)

| Secret | Description |
| --- | --- |
| `BOT_TOKEN` | Bot token from `@BotFather` |
| `WEBHOOK_SECRET` | Random secret string used to verify Telegram webhook requests |

## Deployment (Cloudflare Workers)

1. Create a D1 database and update `database_id` in `wrangler.jsonc`:
   ```bash
   npx wrangler d1 create tank-war-db
   npm run db:migrate:remote
   ```
2. Configure production secrets:
   ```bash
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   ```
3. Typecheck and deploy:
   ```bash
   npm run typecheck
   npm run deploy
   ```
4. Register the Telegram webhook:
   ```bash
   curl -X POST "https://<your-worker-domain>/telegram/setup-webhook" \
     -H "X-Setup-Secret: <YOUR_WEBHOOK_SECRET>"
   ```
5. In `@BotFather`, set the Menu Button or Mini App URL to `https://<your-worker-domain>` and enable inline mode (`/setinline`) for multiplayer invites.
