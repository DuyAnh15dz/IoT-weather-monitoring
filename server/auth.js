const crypto = require('crypto');

const sessions = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const COOKIE_NAME = 'farmsense_session';

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieOptions() {
  const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  return 'HttpOnly; SameSite=Lax; Path=/; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000) + secure;
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => {
    const index = part.indexOf('=');
    if (index < 0) return ['', ''];
    return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}

function getSessionFromRequest(req) {
  const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
  const session = token ? sessions.get(token) : null;
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  return { token, user: session.user };
}

function requireSession(req, res, next) {
  const session = getSessionFromRequest(req);
  if (!session) return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Vui lòng đăng nhập để tiếp tục.' } });
  req.user = session.user;
  next();
}

function requireRole(roles) {
  const allowed = new Set(Array.isArray(roles) ? roles : [roles]);
  return (req, res, next) => {
    if (!req.user || !allowed.has(req.user.role)) return res.status(403).json({ error: { code: 'ROLE_FORBIDDEN', message: 'Tài khoản của bạn không có quyền thực hiện thao tác này.' } });
    next();
  };
}
const requireAdmin = requireRole('admin');
const requireThresholdManager = requireRole(['admin', 'manager']);

async function login(db, username, password, res) {
  const user = await db.findUserByUsername(username);
  if (!user || !['admin', 'manager', 'guest'].includes(user.role)) return null;
  const digest = crypto.scryptSync(String(password), user.password_salt, 64).toString('hex');
  if (!safeEqual(digest, user.password_hash)) return null;
  const token = crypto.randomBytes(32).toString('base64url');
  const publicUser = {
    id: user.id,
    business_id: user.business_id,
    username: user.username,
    display_name: user.display_name,
    role: user.role,
    business_name: user.business_name,
  };
  sessions.set(token, { user: publicUser, expiresAt: Date.now() + SESSION_TTL_MS });
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true',
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
  return publicUser;
}

function logout(req, res) {
  const session = getSessionFromRequest(req);
  if (session) sessions.delete(session.token);
  res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', path: '/' });
}

module.exports = { getSessionFromRequest, requireSession, requireRole, requireAdmin, requireThresholdManager, login, logout };
