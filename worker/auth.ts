import { upsertUser } from './db';

export type WorkerEnv = Env & {
  BOT_TOKEN?: string;
  WEBHOOK_SECRET?: string;
};

export interface TelegramUser {
  tg_id: number;
  user_id: string;
  first_name: string;
  last_name: string;
  username: string;
  photo_url: string;
  display_name: string;
}

const encoder = new TextEncoder();

async function hmacSha256Bytes(keyData: Uint8Array | ArrayBuffer, msg: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(msg));
  return new Uint8Array(sig);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

export async function verifyTelegramInitData(
  initData: string,
  botToken: string,
  maxAgeSec = 86400
): Promise<TelegramUser> {
  if (!initData || !botToken) {
    throw new Error('Missing initData or BOT_TOKEN');
  }

  const params = new URLSearchParams(initData);
  const receivedHash = params.get('hash');
  if (!receivedHash) {
    throw new Error('Missing hash in initData');
  }

  const entries: Array<[string, string]> = [];
  params.forEach((value, key) => {
    if (key !== 'hash') entries.push([key, value]);
  });
  entries.sort(([a], [b]) => a.localeCompare(b));

  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = await hmacSha256Bytes(encoder.encode('WebAppData'), botToken);
  const expectedBytes = await hmacSha256Bytes(secretKey, dataCheckString);
  const expectedHex = bytesToHex(expectedBytes);

  if (!constantTimeEqual(expectedHex, receivedHash.toLowerCase())) {
    throw new Error('Invalid Telegram initData signature');
  }

  const authDate = Number(params.get('auth_date') ?? '0');
  const nowSec = Math.floor(Date.now() / 1000);
  if (authDate > 0 && Math.abs(nowSec - authDate) > maxAgeSec) {
    throw new Error('Telegram initData expired');
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    throw new Error('Missing user payload in initData');
  }

  const userJson = JSON.parse(userRaw) as {
    id: number;
    first_name?: string;
    last_name?: string;
    username?: string;
    photo_url?: string;
  };

  const tgId = Number(userJson.id);
  const firstName = String(userJson.first_name ?? 'Commander');
  const lastName = String(userJson.last_name ?? '');
  const username = String(userJson.username ?? '');
  const photoUrl = String(userJson.photo_url ?? '');
  const displayName = `${firstName} ${lastName}`.trim() || username || `Tank ${tgId % 10000}`;

  return {
    tg_id: tgId,
    user_id: String(tgId),
    first_name: firstName,
    last_name: lastName,
    username,
    photo_url: photoUrl,
    display_name: displayName,
  };
}

function safeDecode(raw: string | null): string {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function resolveRequestUser(
  request: Request,
  env: WorkerEnv,
  fromQuery = false
): Promise<TelegramUser> {
  const url = new URL(request.url);
  const initData = fromQuery
    ? url.searchParams.get('init_data')
    : request.headers.get('X-Telegram-Init-Data');
  const devId = fromQuery
    ? url.searchParams.get('dev_id')
    : request.headers.get('X-Dev-User-Id');
  const devNameRaw = fromQuery
    ? url.searchParams.get('dev_name')
    : request.headers.get('X-Dev-User-Name');

  const allowDev = String(env.ALLOW_DEV_AUTH ?? 'false').toLowerCase() === 'true';

  if (initData && env.BOT_TOKEN) {
    try {
      const user = await verifyTelegramInitData(initData, env.BOT_TOKEN);
      await upsertUser(env.DB, {
        tg_id: user.tg_id,
        first_name: user.first_name,
        last_name: user.last_name,
        username: user.username,
        photo_url: user.photo_url,
      });
      return user;
    } catch (err) {
      if (!allowDev) {
        throw new Error(`Invalid Telegram authentication: ${err instanceof Error ? err.message : 'unknown'}`);
      }
    }
  }

  if (allowDev) {
    let parsedId = Number.parseInt(devId ?? '', 10);
    if (!Number.isFinite(parsedId) || parsedId <= 0) {
      parsedId = 900001;
    }
    const decodedName = safeDecode(devNameRaw).trim().slice(0, 32);
    const firstName = decodedName || `Commander ${parsedId % 1000}`;
    const username = `commander_${parsedId % 10000}`;

    await upsertUser(env.DB, {
      tg_id: parsedId,
      first_name: firstName,
      username,
    });

    return {
      tg_id: parsedId,
      user_id: String(parsedId),
      first_name: firstName,
      last_name: '',
      username,
      photo_url: '',
      display_name: firstName,
    };
  }

  throw new Error('Telegram authentication is required.');
}
