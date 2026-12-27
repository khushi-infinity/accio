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
  const attempts = new Map();
  const dummyHash = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;
  function throttle(address) {
    const now = Date.now();
    if (attempts.size >= 4000) {
      for (const [key, record] of attempts) if (record.until <= now) attempts.delete(key);
      if (attempts.size >= 4000 && !attempts.has(address)) throw fault(429, 'Too many authentication requests. Try again shortly.');
    }
    let entry = attempts.get(address);
    if (!entry || entry.until <= now) {
      entry = { count: 0, until: now + 60_000 };
      attempts.set(address, entry);
    }
    if (++entry.count > 20) throw fault(429, 'Too many authentication attempts. Try again in a minute.');
  }

  async function createUser({ email, password, name }, role) {
    email = normalizeEmail(email);
    name = typeof name === 'string' ? name.trim() : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fault(400, 'Enter a valid email address.');
    if (!validPassword(password)) throw fault(400, 'Use a password of at least 8 characters and at most 256 bytes.');
    if (name.length < 1 || name.length > 50 || /[\x00-\x1f\x7f]/.test(name)) throw fault(400, 'Enter a name between 1 and 50 characters.');
    const user = { id: randomUUID(), email, name, role };
    const hash = await hashPassword(password);
    const result = store.run('INSERT OR IGNORE INTO users VALUES (?, ?, ?, ?, ?)', user.id, email, name, hash, role);
    if (!result.changes) throw fault(409, 'An account already uses this email.');
    return user;
  }

  function issue(user) {
    const token = randomBytes(32).toString('base64url');
    store.run('DELETE FROM sessions WHERE expires <= ?', Date.now());
    store.run('INSERT INTO sessions VALUES (?, ?, ?)', digest(token), user.id, Date.now() + sessionLifetime);
    return { token, user: publicUser(user) };
  }

  function viewer(request, required = false) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
    const user = token && store.get('SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE token = ? AND expires > ?', digest(token), Date.now());
    if (!user && required) throw fault(401, 'Sign in to continue.');
    return user ? publicUser(user) : null;
  }

  return {
    viewer,
    throttle,
    async signup(data) { return issue(await createUser(data, 'fan')); },
    async login({ email, password }) {
      if (!validPassword(password)) throw fault(401, 'Email or password is incorrect.');
      const user = store.get('SELECT * FROM users WHERE email = ?', normalizeEmail(email));
      const saved = user?.password ?? dummyHash;
      const hash = await hashPassword(password, saved.split(':')[0]);
      if (!timingSafeEqual(Buffer.from(saved), Buffer.from(hash)) || !user) throw fault(401, 'Email or password is incorrect.');
      return issue(user);
    },
    logout(request) {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
      if (token) store.run('DELETE FROM sessions WHERE token = ?', digest(token));
    },
    async bootstrap(email, password) {
      if (!email && !password) return;
      if (!email || !password) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD.');
      const existing = store.get('SELECT role FROM users WHERE email = ?', normalizeEmail(email));
      if (existing?.role === 'admin') return;
      if (existing) throw new Error('ADMIN_EMAIL already belongs to a fan. Choose a different address.');
      await createUser({ email, password, name: 'Match Admin' }, 'admin');
    }
  };
}
