import { WorkerEnv } from './auth';

interface TelegramUpdate {
  message?: {
    chat: { id: number };
    text?: string;
  };
  inline_query?: {
    id: string;
    query?: string;
  };
}

async function telegramApi(botToken: string, method: string, payload: Record<string, unknown>): Promise<Response> {
  return fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function buildMiniAppUrl(origin: string, roomCode?: string): string {
  const base = origin.replace(/\/$/, '');
  return roomCode ? `${base}/?room=${encodeURIComponent(roomCode.toUpperCase())}` : base;
}

function buildDeepLink(env: WorkerEnv, startParam: string): string {
  const cleanBot = (env.BOT_USERNAME || 'tank_war_bot').replace(/^@/, '');
  const shortName = (env.MINIAPP_SHORT_NAME || '').trim();
  if (shortName) {
    return `https://t.me/${cleanBot}/${shortName}?startapp=${encodeURIComponent(startParam)}`;
  }
  return `https://t.me/${cleanBot}?startapp=${encodeURIComponent(startParam)}`;
}

export async function handleTelegramWebhook(
  request: Request,
  env: WorkerEnv
): Promise<Response> {
  if (!env.BOT_TOKEN) {
    return Response.json({ ok: false, error: 'BOT_TOKEN not configured' }, { status: 500 });
  }

  const update = (await request.json().catch(() => null)) as TelegramUpdate | null;
  if (!update) {
    return Response.json({ ok: false }, { status: 400 });
  }

  const origin = new URL(request.url).origin;

  if (update.message?.text) {
    const chatId = update.message.chat.id;
    const text = update.message.text.trim();

    if (text.startsWith('/start')) {
      const arg = text.includes(' ') ? text.split(/\s+/, 2)[1].trim() : '';
      const roomCode = arg.toLowerCase().startsWith('room_') ? arg.slice(5).toUpperCase() : undefined;
      const appUrl = buildMiniAppUrl(origin, roomCode);

      const messageText = roomCode
        ? `*Tank War*\n\nYou have been invited to battle room \`${roomCode}\` — tap Start to deploy.`
        : '*Tank War*\n\nCommand your tank in real-time 3D battles across solo stages and multiplayer arenas.';

      await telegramApi(env.BOT_TOKEN, 'sendMessage', {
        chat_id: chatId,
        text: messageText,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: roomCode ? `Join ${roomCode}` : 'Start',
                web_app: { url: appUrl },
              },
            ],
            [
              {
                text: 'Share',
                switch_inline_query: roomCode ? `room_${roomCode}` : 'play',
              },
            ],
          ],
        },
      });
    } else if (text.startsWith('/play')) {
      await telegramApi(env.BOT_TOKEN, 'sendMessage', {
        chat_id: chatId,
        text: 'Your tank is ready for deployment.',
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Start', web_app: { url: buildMiniAppUrl(origin) } }],
          ],
        },
      });
    }
  }

  if (update.inline_query) {
    const q = (update.inline_query.query ?? '').trim();
    let roomCode: string | undefined;
    if (q.toUpperCase().startsWith('ROOM_')) {
      roomCode = q.slice(5).toUpperCase();
    } else if (/^[A-Za-z0-9]{6}$/.test(q)) {
      roomCode = q.toUpperCase();
    }

    const deepLink = buildDeepLink(env, roomCode ? `room_${roomCode}` : 'play');
    const title = roomCode ? `Tank War Invite (Room ${roomCode})` : 'Play Tank War 3D';
    const description = roomCode
      ? 'Send a direct link to join your Tank War battle room'
      : 'Invite friends to battle in real-time 3D tank combat';
    const content = roomCode
      ? `*Tank War*\n\nJoin my battle room \`${roomCode}\` and deploy now.`
      : '*Tank War*\n\nCommand your tank in real-time 3D battles — tap Start to play.';

    await telegramApi(env.BOT_TOKEN, 'answerInlineQuery', {
      inline_query_id: update.inline_query.id,
      cache_time: 5,
      is_personal: true,
      results: [
        {
          type: 'article',
          id: 'tank_invite',
          title,
          description,
          input_message_content: {
            message_text: content,
            parse_mode: 'Markdown',
          },
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: roomCode ? `Join ${roomCode}` : 'Start',
                  url: deepLink,
                },
              ],
            ],
          },
        },
      ],
    });
  }

  return Response.json({ ok: true });
}
