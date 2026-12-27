import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const sessionLifetime = 7 * 24 * 3600 * 1000;
const digest = token => createHash('sha256').update(token).digest('hex');
const publicUser = ({ id, email, name, role }) => ({ id, email, name, role });
const normalizeEmail = email => typeof email === 'string' ? email.trim().toLowerCase() : '';
const validPassword = password => typeof password === 'string' && password.length >= 8 && Buffer.byteLength(password) <= 256;

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await derive(password, salt, 64, { N: 32768, maxmem: 64 * 1024 * 1024 });
  return `${salt}:${key.toString('hex')}`;
}

export function fault(status, message) {
  return Object.assign(new Error(message), { status });
}

export function createAuth(store) {
  const dummyHash = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;

  async function createUser({ email, password, name }, role) {
    email = normalizeEmail(email);
    name = typeof name === 'string' ? name.trim() : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fault(400, 'Enter a valid email address.');
    if (!validPassword(password)) throw fault(400, 'Use a password of at least 8 characters and at most 256 bytes.');
    if (name.length < 1 || name.length > 50 || /[\x00-\x1f\x7f]/.test(name)) throw fault(400, 'Enter a name between 1 and 50 characters.');
    const user = { id: randomUUID(), email, name, role };
    const hash = await hashPassword(password);
    const result = await store.run('INSERT OR IGNORE INTO users VALUES (?, ?, ?, ?, ?)', user.id, email, name, hash, role);
    if (!result.changes) throw fault(409, 'An account already uses this email.');
    return user;
  }

  async function issue(user) {
    const token = randomBytes(32).toString('base64url');
    await store.run('DELETE FROM sessions WHERE expires <= ?', Date.now());
    await store.run('INSERT INTO sessions VALUES (?, ?, ?)', digest(token), user.id, Date.now() + sessionLifetime);
    return { token, user: publicUser(user) };
  }

  async function viewer(request, required = false) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
    const user = token && await store.get('SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE token = ? AND expires > ?', digest(token), Date.now());
    if (!user && required) throw fault(401, 'Sign in to continue.');
    return user ? publicUser(user) : null;
  }

  return {
    viewer,
    async signup(data) { return issue(await createUser(data, 'fan')); },
    async login({ email, password }) {
      if (!validPassword(password)) throw fault(401, 'Email or password is incorrect.');
      const user = await store.get('SELECT * FROM users WHERE email = ?', normalizeEmail(email));
      const saved = user?.password ?? dummyHash;
      const hash = await hashPassword(password, saved.split(':')[0]);
      if (!timingSafeEqual(Buffer.from(saved), Buffer.from(hash)) || !user) throw fault(401, 'Email or password is incorrect.');
      return issue(user);
    },
    async logout(request) {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
      if (token) await store.run('DELETE FROM sessions WHERE token = ?', digest(token));
    },
    async bootstrap(email, password) {
      if (!email && !password) return;
      if (!email || !password) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD.');
      const existing = await store.get('SELECT role FROM users WHERE email = ?', normalizeEmail(email));
      if (existing?.role === 'admin') return;
      if (existing) throw new Error('ADMIN_EMAIL already belongs to a fan. Choose a different address.');
      try { await createUser({ email, password, name: 'Match Admin' }, 'admin'); }
      catch (error) {
        if (error.status !== 409 || (await store.get('SELECT role FROM users WHERE email = ?', normalizeEmail(email)))?.role !== 'admin') throw error;
      }
    }
  };
}
