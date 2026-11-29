import { createHash, randomBytes, randomUUID, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './contracts.ts';
import { transaction } from './database.ts';

const deriveKey = promisify(derive);
const sessionMs = 12 * 60 * 60 * 1000;
const usernamePattern = /^[A-Za-z0-9_.-]{1,64}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const dummySalt = Buffer.alloc(16);
const dummyHash = Buffer.alloc(64);
export const token = () => randomBytes(32).toString('base64url');
export const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
export const sameSecret = (left: string, right: string) =>
  timingSafeEqual(Buffer.from(digest(left), 'hex'), Buffer.from(digest(right), 'hex'));
export const utc = (timestamp: number) => new Date(timestamp).toISOString();

type User = { id: string; username: string; password: string };
export type Session = { hash: string; id: string; username: string; csrf: string; expires_at: number };

export function hasAdministrator(db: DatabaseSync) {
  return Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get());
}

export async function bootstrap(db: DatabaseSync, setupToken: string | undefined,
    input: { username: string; password: string; setupToken: string }) {
  if (hasAdministrator(db)) throw new HttpError(409, 'conflict', 'O primeiro administrador já foi criado.');
  if (!setupToken || !sameSecret(input.setupToken, setupToken)) {
    throw new HttpError(403, 'forbidden', 'Token de setup inválido.');
  }
  if (!usernamePattern.test(input.username)) {
    throw new HttpError(400, 'invalid_input', 'Usuário aceita letras, números, ponto, sublinhado e hífen.', 'username');
  }
  const salt = randomBytes(16);
  const hash = await deriveKey(input.password, salt, 64) as Buffer;
  const stored = salt.toString('base64url') + ':' + hash.toString('base64url');
  const user = { id: randomUUID(), username: input.username };
  return transaction(db, () => {
    if (hasAdministrator(db)) throw new HttpError(409, 'conflict', 'O primeiro administrador já foi criado.');
    db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run(user.id, user.username, stored, Date.now());
    return user;
  });
}

export async function login(db: DatabaseSync, input: { username: string; password: string }) {
  const user = db.prepare('SELECT id,username,password FROM users WHERE username=?').get(input.username) as User | undefined;
  let salt = dummySalt;
  let expected = dummyHash;
  if (user) {
    const [encodedSalt, encodedHash] = user.password.split(':');
    salt = Buffer.from(encodedSalt, 'base64url');
    expected = Buffer.from(encodedHash, 'base64url');
  }
  const actual = await deriveKey(input.password, salt, 64) as Buffer;
  if (!user || !timingSafeEqual(actual, expected)) throw new HttpError(401, 'unauthorized', 'Usuário ou senha inválidos.');
  const secret = token();
  const now = Date.now();
  const session = { hash: digest(secret), id: user.id, username: user.username, csrf: token(), expires_at: now + sessionMs };
  transaction(db, () => {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(session.hash, user.id, session.csrf, session.expires_at);
  });
  return { secret, session };
}

export function authenticate(db: DatabaseSync, cookie: string | undefined): Session {
  const value = cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('nexapanel_session='))?.slice(18);
  const session = value && tokenPattern.test(value)
    ? db.prepare('SELECT s.hash,u.id,u.username,s.csrf,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires_at>?').get(digest(value), Date.now()) as Session | undefined
    : undefined;
  if (!session) throw new HttpError(401, 'unauthorized', 'Sessão administrativa necessária.');
  return session;
}

export function sessionView(session: Session) {
  return { user: { id: session.id, username: session.username }, csrfToken: session.csrf, expiresAt: utc(session.expires_at) };
}

export function sessionCookie(secret: string, tls: boolean) {
  return 'nexapanel_session=' + secret + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
    (secret ? sessionMs / 1000 : 0) + (tls ? '; Secure' : '');
}

export function bearer(header: string | undefined) {
  const value = /^Bearer ([A-Za-z0-9_-]{1,256})$/i.exec(header ?? '')?.[1];
  if (!value) throw new HttpError(401, 'unauthorized', 'Credencial de dispositivo necessária.');
  return value;
}
