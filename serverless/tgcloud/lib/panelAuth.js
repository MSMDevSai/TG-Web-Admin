// احراز هویت پنل با یوزرنیم/پسورد (برای دسترسی خارج از تلگرام)
//
// قواعد امنیتی این فایل:
//  • رمزها با PBKDF2-SHA256 (lib/secure.js) هش می‌شوند؛ هش قدیمی فقط یک‌بار
//    برای مهاجرت خوانده و بعد از ورود موفق ارتقا می‌یابد.
//  • همه‌ی رازها (salt/token/کد بازیابی/رمز موقت) از CSPRNG می‌آیند.
//  • رمز پیش‌فرض قابل حدس برای ادمین ساخته نمی‌شود.
//  • کد بازیابی به یوزرنیم گره خورده، فقط هش‌شده ذخیره می‌شود و تعداد تلاش دارد.
//  • تغییر رمز خودکار در ورود بعدی با must_change اجباری می‌شود.
//  • هر اقدام حساس در panel_audit ثبت می‌شود.
import { db, EndpointError, api } from 'sdk';
import { eq, and, gt, desc } from 'sdk/db';
import {
  panelUsers, panelSessions, panelResetTokens, panelTickets, panelAudit,
} from '../schema.js';
import { now } from './util.js';
import { alertAdmins } from './notify.js';
import { BOOTSTRAP_ADMINS } from './config.js';
import {
  hashPassword, verifyPassword, newSalt, randomToken, randomDigits, randomPassword,
  safeEqual, sha256Hex, passwordProblem,
} from './secure.js';

const RESET_TTL_MS = 10 * 60 * 1000;        // کد بازیابی: ۱۰ دقیقه
const RESET_MAX_ATTEMPTS = 5;
const RESET_REQUESTS_PER_WINDOW = 3;        // حداکثر ۳ درخواست در ۱۵ دقیقه
const RESET_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;                  // قفل موقت بعد از ۵ رمز اشتباه
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;    // بی‌کاری بیش از ۱۲ ساعت → نشست می‌میرد
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // عمر کل نشست: ۳۰ روز
const TICKET_MAX_PER_DAY = 3;                 // سقف تیکت هر کاربر در ۲۴ ساعت
const TICKET_MAX_OPEN = 200;                  // سقف تیکت‌های باز در کل سیستم

const USERNAME_RE = /^[a-zA-Z0-9_]{3,32}$/;
const DUMMY_SALT = '00000000000000000000000000000000';

// ─── ابزارها ────────────────────────────────────────────────────────────────

function checkUsername(username) {
  username = String(username || '').trim();
  if (!USERNAME_RE.test(username)) throw new EndpointError('یوزرنیم نامعتبر است.', { code: 'BAD_USERNAME' });
  return username;
}

function invalidCredentials() {
  return new EndpointError('یوزرنیم یا رمز عبور اشتباه است.', { code: 'INVALID_CREDENTIALS' });
}

async function audit(actor, action, target, detail = '') {
  try {
    await db.insert(panelAudit).values({
      actor: String(actor || ''), action: String(action), target: String(target || ''),
      detail: String(detail || ''), ts: now(),
    }).run();
  } catch (e) { /* ثبت گزارش نباید عملیات اصلی را بشکند */ }
}

function publicUser(user, token) {
  return {
    ...(token ? { token } : {}),
    username: user.username,
    role: user.role,
    is_owner: isOwnerAccount(user),
    telegramId: user.telegramId,
    must_change: !!user.mustChange,
  };
}

function assertPassword(password, username) {
  const problem = passwordProblem(password, username);
  if (problem) throw new EndpointError(problem, { code: 'BAD_PASSWORD' });
}

// ─── ادمین اولیه ────────────────────────────────────────────────────────────
// بدون رمز پیش‌فرض: یک رمز تصادفی ثبت می‌شود که کسی آن را نمی‌داند؛ ادمین از
// مسیر تلگرام (یا بازنشانی ادمین) رمز تعیین می‌کند و must_change روشن است.
export async function ensureBootstrapUser() {
  for (const id of BOOTSTRAP_ADMINS) {
    const ex = await db.select().from(panelUsers).where(eq(panelUsers.telegramId, id)).get();
    if (ex) continue;
    const salt = newSalt();
    try {
      await db.insert(panelUsers).values({
        username: 'admin_' + id,
        passwordHash: await hashPassword(randomToken(24) + randomToken(24), salt),
        salt,
        telegramId: id,
        role: 'admin',
        suspended: false,
        mustChange: true,
        failedAttempts: 0,
        lockedUntil: 0,
        createdAt: now(),
      }).run();
    } catch (e) {
      // دو فراخوانی همزمان روی نصب تازه: یکی برنده می‌شود، بقیه ادامه می‌دهند.
    }
  }
}

// ─── ورود ───────────────────────────────────────────────────────────────────

export async function loginWithPassword(username, password, deviceInfo) {
  username = String(username || '').trim();
  if (!USERNAME_RE.test(username) || !password) throw invalidCredentials();

  // روی نصب تازه هنوز هیچ کاربر پنلی نیست؛ ادمین اصلی بدون رمز پیش‌فرض ساخته
  // می‌شود و رمز را از مسیر «فراموشی رمز» در تلگرام خودش تعیین می‌کند.
  await ensureBootstrapUser();

  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user) {
    // همان هزینه‌ی هش را برای یوزرنیم ناموجود هم می‌پردازیم تا زمان پاسخ،
    // وجود یا نبود حساب را لو ندهد (جلوگیری از شمارش یوزرنیم).
    await hashPassword(String(password), DUMMY_SALT);
    throw invalidCredentials();
  }

  // هش همیشه محاسبه می‌شود تا زمان پاسخ یکنواخت بماند و وضعیت حساب لو نرود.
  const v = await verifyPassword(password, user.passwordHash, user.salt);

  if (Number(user.lockedUntil || 0) > now()) {
    // قفل موقت فقط وقتی اعلام می‌شود که رمز درست باشد؛ وگرنه مهاجم با رمز
    // اشتباه هم می‌تواند وجود حساب و قفل بودنش را تشخیص دهد.
    if (!v.ok) throw invalidCredentials();
    throw new EndpointError('تلاش‌های ناموفق زیاد است؛ چند دقیقه بعد دوباره امتحان کنید.', { code: 'ACCOUNT_LOCKED' });
  }
  if (user.suspended) {
    // تعلیق فقط بعد از بررسی رمز اعلام می‌شود تا وجود حساب لو نرود.
    if (!v.ok) throw invalidCredentials();
    throw new EndpointError('این یوزر تعلیق شده است. با مدیریت تماس بگیرید.', { code: 'SUSPENDED' });
  }

  if (!v.ok) {
    const failed = Number(user.failedAttempts || 0) + 1;
    const lock = failed >= LOGIN_MAX_FAILS;
    await db.update(panelUsers).set({
      failedAttempts: lock ? 0 : failed,
      lockedUntil: lock ? now() + LOGIN_LOCK_MS : Number(user.lockedUntil || 0),
    }).where(eq(panelUsers.username, username)).run();
    throw invalidCredentials();
  }

  const patch = { failedAttempts: 0, lockedUntil: 0, lastLoginAt: now() };
  if (v.needsUpgrade) {
    patch.salt = newSalt();
    patch.passwordHash = await hashPassword(password, patch.salt);
    patch.passwordUpdatedAt = now();
  }
  await db.update(panelUsers).set(patch).where(eq(panelUsers.username, username)).run();

  const token = randomToken(24);
  await db.insert(panelSessions).values({
    token: await hashSessionToken(token), username,
    deviceName: deviceInfo?.deviceName || 'مرورگر',
    platform: deviceInfo?.platform || 'web',
    createdAt: now(),
    lastSeen: now(),
  }).run();

  return publicUser(user, token);
}

// ─── نشست ───────────────────────────────────────────────────────────────────
// توکن نشست هرگز خام در دیتابیس ذخیره نمی‌شود: فقط هش آن (SHA-256) می‌نشیند.
// اگر دیتابیس افشا شود، مهاجم نمی‌تواند نشست‌های زنده را جعل کند.
const HASH_LEN = 64;

async function hashSessionToken(token) {
  return await sha256Hex('session:' + String(token || ''));
}

// نشست‌های قدیمی (که توکن خام در آن‌ها ذخیره شده بود) هنگام استفاده مهاجرت داده می‌شوند.
function isLegacyToken(stored) {
  return String(stored || '').length !== HASH_LEN;
}

function sessionExpired(sess) {
  const t = now();
  const created = Number(sess.createdAt || 0);
  const seen = Number(sess.lastSeen || created || 0);
  if (created && t > created + SESSION_MAX_AGE_MS) return true;
  if (seen && t > seen + SESSION_IDLE_MS) return true;
  return false;
}

export async function authenticateSession(token) {
  if (!token) return null;
  const raw = String(token);
  const hash = await hashSessionToken(raw);

  let sess = await db.select().from(panelSessions).where(eq(panelSessions.token, hash)).get();
  if (!sess) {
    // مهاجرت نشست‌های قدیمی: توکن خام در دیتابیس بود.
    const legacy = await db.select().from(panelSessions).where(eq(panelSessions.token, raw)).get();
    if (legacy) {
      try {
        await db.update(panelSessions).set({ token: hash }).where(eq(panelSessions.token, raw)).run();
        sess = { ...legacy, token: hash };
      } catch (e) {
        sess = legacy;
      }
    }
  }
  if (!sess) return null;

  if (sessionExpired(sess)) {
    await db.delete(panelSessions).where(eq(panelSessions.token, sess.token)).run();
    return null;
  }

  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, sess.username)).get();
  if (!user || user.suspended) return null;
  await db.update(panelSessions).set({ lastSeen: now() }).where(eq(panelSessions.token, sess.token)).run();
  return { ...user, sessionToken: sess.token };
}

export async function listSessions(username) {
  return await db.select().from(panelSessions)
    .where(eq(panelSessions.username, username))
    .orderBy(desc(panelSessions.createdAt)).all();
}

// شناسه‌ی عمومی نشست (۱۶ کاراکتر اول هش توکن) — توکن کامل هرگز به کلاینت نمی‌رود.
export async function sessionId(token) {
  return (await hashSessionToken(token)).slice(0, 16);
}

// شناسه‌ی عمومی از روی ردیف نشست (که فقط هش توکن را دارد).
export async function publicSessionId(row) {
  const stored = String(row?.token || '');
  if (!stored) return '';
  return (isLegacyToken(stored) ? await sessionId(stored) : stored).slice(0, 16);
}

async function sessionByPublicId(username, publicId) {
  if (!publicId) return null;
  const rows = await listSessions(username);
  for (const s of rows) if (safeEqual(await publicSessionId(s), String(publicId))) return s;
  return null;
}

export async function deleteSessionById(username, publicId) {
  const s = await sessionByPublicId(username, publicId);
  if (!s) return false;
  await db.delete(panelSessions).where(eq(panelSessions.token, s.token)).run();
  return true;
}

export async function renameSessionById(username, publicId, name) {
  const s = await sessionByPublicId(username, publicId);
  if (!s) return false;
  await db.update(panelSessions).set({ deviceName: String(name).slice(0, 80) }).where(eq(panelSessions.token, s.token)).run();
  return true;
}

export async function deleteSession(token) {
  const raw = String(token || '');
  if (!raw) return;
  const hash = await hashSessionToken(raw);
  await db.delete(panelSessions).where(eq(panelSessions.token, hash)).run();
  // نشست قدیمی که هنوز خام ذخیره شده است
  if (isLegacyToken(raw)) await db.delete(panelSessions).where(eq(panelSessions.token, raw)).run();
}

// ─── تغییر رمز توسط خود کاربر ───────────────────────────────────────────────

export async function changePasswordByToken(token, currentPassword, newPassword, deviceInfo) {
  const user = await authenticateSession(token);
  if (!user) throw new EndpointError('جلسه منقضی شده است.', { code: 'SESSION_EXPIRED' });
  assertPassword(newPassword, user.username);
  if (newPassword === currentPassword) throw new EndpointError('رمز جدید باید با رمز فعلی متفاوت باشد.', { code: 'SAME_PASSWORD' });

  const v = await verifyPassword(currentPassword, user.passwordHash, user.salt);
  if (!v.ok) throw new EndpointError('رمز فعلی اشتباه است.', { code: 'WRONG_PASSWORD' });

  const salt = newSalt();
  await db.update(panelUsers).set({
    passwordHash: await hashPassword(newPassword, salt),
    salt,
    mustChange: false,
    passwordUpdatedAt: now(),
  }).where(eq(panelUsers.username, user.username)).run();

  // همه‌ی نشست‌های قبلی باطل می‌شوند و یک نشست تازه برای همین دستگاه ساخته می‌شود.
  await db.delete(panelSessions).where(eq(panelSessions.username, user.username)).run();
  const newToken = randomToken(24);
  await db.insert(panelSessions).values({
    token: await hashSessionToken(newToken), username: user.username,
    deviceName: deviceInfo?.deviceName || 'تغییر رمز',
    platform: deviceInfo?.platform || 'web',
    createdAt: now(), lastSeen: now(),
  }).run();

  await audit(user.username, 'password_change', user.username);
  return { token: newToken, ...publicUser(user, newToken), must_change: false };
}

// ─── بازیابی با کد تلگرام ────────────────────────────────────────────────────

function resetCodeHash(username, token, code) {
  return sha256Hex(`reset:${username}:${token}:${code}`);
}

// پاسخ برای «یوزر موجود» و «ناموجود» یکسان است تا حساب‌ها قابل شمارش نباشند.
const GENERIC_RESET = {
  message: 'اگر این یوزرنیم وجود داشته باشد و به تلگرام وصل باشد، کد بازیابی ارسال شد. اگر کد نرسید، از «فراموشی رمز» تیکت ادمین ثبت کنید.',
};

export async function requestPasswordReset(username) {
  username = String(username || '').trim();
  if (!USERNAME_RE.test(username)) return GENERIC_RESET;

  await ensureBootstrapUser();
  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user || user.suspended || !user.telegramId) return GENERIC_RESET;

  const windowStart = now() - RESET_WINDOW_MS;
  // شمارش از گزارش حسابرسی انجام می‌شود، نه از ردیف‌های کد؛ چون هر درخواست
  // ردیف قبلی را پاک می‌کند و شمارش روی همان جدول همیشه ۱ می‌ماند.
  const recentRequests = await db.$count(panelAudit, and(
    eq(panelAudit.action, 'password_reset_request'),
    eq(panelAudit.target, username),
    gt(panelAudit.ts, windowStart),
  ));
  if (recentRequests >= RESET_REQUESTS_PER_WINDOW) return GENERIC_RESET;

  // فقط یک کد فعال در هر لحظه
  await db.delete(panelResetTokens).where(eq(panelResetTokens.username, username)).run();

  const token = randomToken(24);
  const code = randomDigits(8);
  await db.insert(panelResetTokens).values({
    token, username, codeHash: await resetCodeHash(username, token, code),
    attempts: 0, expiresAt: now() + RESET_TTL_MS, used: false, createdAt: now(),
  }).run();

  try {
    await api.sendMessage({
      chat_id: user.telegramId,
      text: `🔐 کد بازیابی رمز پنل برای یوزر «${username}»: ${code}\nاین کد ۱۰ دقیقه معتبر است. اگر شما درخواست نداده‌اید، نادیده بگیرید.`,
    });
  } catch (e) {
    await db.delete(panelResetTokens).where(eq(panelResetTokens.token, token)).run();
    return GENERIC_RESET;
  }

  await audit(username, 'password_reset_request', username);
  try { await alertAdmins(`🔐 درخواست بازیابی رمز پنل\nیوزر: ${username}\nآیدی تلگرام: ${user.telegramId}`); } catch (e) { /* ignore */ }
  return GENERIC_RESET;
}

export async function resetPassword(username, code, newPassword) {
  username = String(username || '').trim();
  code = String(code || '').trim();
  if (!USERNAME_RE.test(username) || !code) throw new EndpointError('کد بازیابی نامعتبر است.', { code: 'INVALID_RESET_CODE' });
  assertPassword(newPassword, username);

  const rows = await db.select().from(panelResetTokens).where(eq(panelResetTokens.username, username)).all();
  const active = rows
    .filter((r) => !r.used && now() <= Number(r.expiresAt || 0))
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const row = active[0];
  if (!row) throw new EndpointError('کد بازیابی نامعتبر یا منقضی است.', { code: 'INVALID_RESET_CODE' });

  if (Number(row.attempts || 0) >= RESET_MAX_ATTEMPTS) {
    await db.update(panelResetTokens).set({ used: true }).where(eq(panelResetTokens.token, row.token)).run();
    throw new EndpointError('تعداد تلاش‌های این کد تمام شده است؛ کد جدید بگیرید.', { code: 'RESET_CODE_LOCKED' });
  }

  // ردیف‌های قدیمی خودِ کد ۶ رقمی را در token داشتند (مهاجرت).
  const valid = row.codeHash
    ? safeEqual(await resetCodeHash(username, row.token, code), row.codeHash)
    : safeEqual(String(row.token), code);

  if (!valid) {
    const attempts = Number(row.attempts || 0) + 1;
    await db.update(panelResetTokens).set({ attempts, used: attempts >= RESET_MAX_ATTEMPTS }).where(eq(panelResetTokens.token, row.token)).run();
    throw new EndpointError('کد بازیابی نامعتبر است.', { code: 'INVALID_RESET_CODE' });
  }

  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user) throw new EndpointError('کد بازیابی نامعتبر است.', { code: 'INVALID_RESET_CODE' });

  const salt = newSalt();
  await db.update(panelUsers).set({
    passwordHash: await hashPassword(newPassword, salt),
    salt, mustChange: false, failedAttempts: 0, lockedUntil: 0, passwordUpdatedAt: now(),
  }).where(eq(panelUsers.username, username)).run();
  await db.update(panelResetTokens).set({ used: true }).where(eq(panelResetTokens.token, row.token)).run();
  await db.delete(panelSessions).where(eq(panelSessions.username, username)).run();

  const newToken = randomToken(24);
  await db.insert(panelSessions).values({
    token: await hashSessionToken(newToken), username, deviceName: 'بازیابی رمز', platform: 'web',
    createdAt: now(), lastSeen: now(),
  }).run();

  await audit(username, 'password_reset', username);
  try { await alertAdmins(`✅ رمز پنل بازیابی شد\nیوزر: ${username}\nآیدی تلگرام: ${user.telegramId}`); } catch (e) { /* ignore */ }
  return { token: newToken, ...publicUser(user, newToken), must_change: false };
}

// ─── تیکت «فراموشی رمز» ─────────────────────────────────────────────────────

export async function createPasswordTicket(username, contact, text) {
  username = String(username || '').trim();
  const generic = { message: 'درخواست شما ثبت شد. ادمین رمز را بازنشانی می‌کند و شما در ورود بعدی باید رمز را عوض کنید.' };
  if (!USERNAME_RE.test(username)) return generic;

  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user || user.suspended) return generic;

  // یک تیکت باز برای هر یوزر کافی است؛ از انبار شدن تیکت تکراری جلوگیری می‌کند.
  const openCount = await db.$count(panelTickets, and(
    eq(panelTickets.username, username),
    eq(panelTickets.status, 'open'),
  ));
  if (openCount > 0) return generic;

  // سقف تیکت در ۲۴ ساعت: جلوگیری از اسپم کردن ادمین‌ها با تیکت‌های تکراری.
  const dayAgo = now() - 24 * 60 * 60 * 1000;
  const recentCount = await db.$count(panelTickets, and(
    eq(panelTickets.username, username),
    gt(panelTickets.ts, dayAgo),
  ));
  if (recentCount >= TICKET_MAX_PER_DAY) return generic;

  // سقف تیکت‌های باز در کل سیستم (محافظ DoS/اسپم).
  const openTotal = await db.$count(panelTickets, eq(panelTickets.status, 'open'));
  if (openTotal >= TICKET_MAX_OPEN) return generic;

  await db.insert(panelTickets).values({
    username,
    telegramId: user.telegramId || null,
    contact: String(contact || '').slice(0, 200),
    text: String(text || '').slice(0, 1000),
    kind: 'password_reset',
    status: 'open',
    ts: now(),
  }).run();

  try {
    await alertAdmins(`🎫 تیکت فراموشی رمز پنل\nیوزر: ${username}${user.telegramId ? `\nآیدی تلگرام: ${user.telegramId}` : ''}${contact ? `\nتماس: ${contact}` : ''}${text ? `\nتوضیح: ${text}` : ''}`);
  } catch (e) { /* ignore */ }
  return generic;
}

export async function listPasswordTickets(status = 'open') {
  return await db.select().from(panelTickets)
    .where(eq(panelTickets.status, String(status || 'open')))
    .orderBy(desc(panelTickets.ts)).all();
}

export async function closePasswordTicket(actor, ticketId, status = 'resolved') {
  const id = Number(ticketId);
  if (!id) throw new EndpointError('شناسه تیکت نامعتبر است.', { code: 'BAD_TICKET' });
  const st = ['resolved', 'rejected', 'open'].includes(status) ? status : 'resolved';
  const row = await db.select().from(panelTickets).where(eq(panelTickets.id, id)).get();
  if (!row) throw new EndpointError('تیکت پیدا نشد.', { code: 'NOT_FOUND' });
  await db.update(panelTickets).set({
    status: st, handledBy: String(actor || ''), handledAt: st === 'open' ? null : now(),
  }).where(eq(panelTickets.id, id)).run();
  await audit(actor, 'ticket_' + st, row.username, 'ticket #' + id);
  return { message: st === 'open' ? 'تیکت باز شد.' : st === 'rejected' ? 'تیکت رد شد.' : 'تیکت بسته شد.' };
}

export async function listAudit(limit) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  return await db.select().from(panelAudit).orderBy(desc(panelAudit.ts)).limit(n).all();
}

// ─── مدیریت کاربران (ادمین) ────────────────────────────────────────────────

export async function listPanelUsers() {
  const rows = await db.select().from(panelUsers).all();
  return rows.map((u) => ({
    username: u.username,
    role: u.role,
    suspended: !!u.suspended,
    must_change: !!u.mustChange,
    locked: Number(u.lockedUntil || 0) > now(),
    telegramId: u.telegramId,
    hasBot: !!u.telegramId,
    lastLoginAt: u.lastLoginAt || null,
    createdAt: u.createdAt,
  }));
}

export async function createPanelUser(username, password, telegramId, role) {
  username = checkUsername(username);
  const ex = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (ex) throw new EndpointError('یوزرنیم قبلاً وجود دارد.', { code: 'USER_EXISTS' });

  const temp = password || randomPassword(16);
  assertPassword(temp, username);
  const salt = newSalt();
  await db.insert(panelUsers).values({
    username,
    passwordHash: await hashPassword(temp, salt),
    salt,
    telegramId: telegramId || null,
    role: role === 'admin' ? 'admin' : 'user',
    suspended: false,
    mustChange: true,
    failedAttempts: 0,
    lockedUntil: 0,
    createdAt: now(),
  }).run();

  return {
    message: `کاربر «${username}» ساخته شد؛ کاربر در اولین ورود باید رمز را عوض کند.`,
    must_change: true,
    ...(password ? {} : { temp_password: temp }),
  };
}

export async function setSuspended(actor, username, suspended) {
  username = checkUsername(username);
  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user) throw new EndpointError('یوزر پیدا نشد.', { code: 'USER_NOT_FOUND' });
  if (isOwnerAccount(user)) {
    throw new EndpointError('ادمین اصلی قابل تعلیق نیست.', { code: 'FORBIDDEN' });
  }
  await db.update(panelUsers).set({ suspended: !!suspended }).where(eq(panelUsers.username, username)).run();
  if (suspended) await db.delete(panelSessions).where(eq(panelSessions.username, username)).run();
  await audit(actor, suspended ? 'suspend' : 'unsuspend', username);
  return { message: suspended ? 'کاربر تعلیق شد.' : 'تعلیق برداشته شد.' };
}

export async function deletePanelUser(actor, username) {
  username = checkUsername(username);
  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user) throw new EndpointError('یوزر پیدا نشد.', { code: 'USER_NOT_FOUND' });
  if (isOwnerAccount(user)) {
    throw new EndpointError('ادمین اصلی قابل حذف نیست.', { code: 'FORBIDDEN' });
  }
  await db.delete(panelUsers).where(eq(panelUsers.username, username)).run();
  await db.delete(panelSessions).where(eq(panelSessions.username, username)).run();
  await db.delete(panelResetTokens).where(eq(panelResetTokens.username, username)).run();
  await audit(actor, 'delete_user', username);
  return { message: 'کاربر حذف شد.' };
}

// آیا این کاربر، حساب ادمین اصلی است؟
// هم با telegramId و هم با نام کاربری بررسی می‌شود تا با تغییر آیدی تلگرام
// (یا ساختن حساب هم‌نام) نتوان حفاظت مالک را دور زد.
export function isOwnerAccount(user) {
  if (!user) return false;
  if (BOOTSTRAP_ADMINS.includes(Number(user.telegramId))) return true;
  return BOOTSTRAP_ADMINS.some((id) => user.username === 'admin_' + id);
}

export async function setTelegramId(username, telegramId) {
  username = checkUsername(username);
  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user) throw new EndpointError('یوزر پیدا نشد.', { code: 'USER_NOT_FOUND' });
  // آیدی تلگرامِ حساب ادمین اصلی قابل تغییر نیست: وگرنه رمز موقتِ ریست‌شده
  // به تلگرامِ فرد دیگری می‌رود و حساب تصاحب می‌شود.
  if (isOwnerAccount(user)) {
    throw new EndpointError('آیدی تلگرام حساب ادمین اصلی قابل تغییر نیست.', { code: 'FORBIDDEN' });
  }
  const tg = telegramId === '' || telegramId === null || telegramId === undefined ? null : Number(telegramId);
  if (tg !== null && (!Number.isSafeInteger(tg) || tg <= 0)) {
    throw new EndpointError('آیدی تلگرام نامعتبر است.', { code: 'BAD_TELEGRAM_ID' });
  }
  await db.update(panelUsers).set({ telegramId: tg }).where(eq(panelUsers.username, username)).run();
  return { message: 'آیدی تلگرام ذخیره شد.' };
}

// تغییر رمز هر کاربر توسط ادمین.
//  • اگر رمز داده نشود، یک رمز موقت تصادفی ساخته و فقط یک‌بار برگردانده می‌شود
//    (و در صورت اتصال تلگرام، به خود کاربر هم پیام می‌رود).
//  • must_change همیشه روشن می‌شود: کاربر در ورود بعدی مجبور به تغییر رمز است.
//  • همه‌ی نشست‌های کاربر بسته می‌شوند.
//  • اگر ticketId داده شود، تیکت هم بسته می‌شود.
export async function setPasswordByAdmin(actor, username, password, ticketId, actorId) {
  username = checkUsername(username);
  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user) throw new EndpointError('یوزر پیدا نشد.', { code: 'USER_NOT_FOUND' });

  // ریست رمز توسط ادمین برای همه‌ی کاربران مجاز است (درخواست صریح کاربر).
  // برای ادمین اصلی، رمز موقت فقط از راه تلگرامِ خودِ او فرستاده می‌شود و در
  // پاسخ HTTP به ادمین برنمی‌گردد؛ وگرنه هر ادمین می‌توانست حساب مالک را تصاحب کند.
  // تشخیص مالک هم با telegramId و هم با نام کاربری انجام می‌شود تا ادمین نتواند
  // با تغییر آیدی تلگرامِ حساب مالک، آن را از این حفاظت خارج کند.
  const isOwner = isOwnerAccount(user);
  if (isOwner && !user.telegramId) {
    throw new EndpointError('برای حساب ادمین اصلی، اتصال تلگرام لازم است؛ ابتدا آیدی تلگرام را ثبت کنید.', { code: 'NO_TELEGRAM_ID' });
  }

  // برای حساب ادمین اصلی، رمزِ انتخابی ادمین استفاده نمی‌شود (وگرنه ادمین رمز را
  // می‌داند و می‌تواند حساب را تصاحب کند)؛ رمز موقت تصادفی ساخته و فقط به تلگرام
  // خودِ مالک فرستاده می‌شود.
  const temp = (password && !isOwner) ? password : randomPassword(16);
  assertPassword(temp, username);

  const salt = newSalt();
  await db.update(panelUsers).set({
    passwordHash: await hashPassword(temp, salt),
    salt,
    mustChange: true,
    failedAttempts: 0,
    lockedUntil: 0,
    passwordUpdatedAt: now(),
  }).where(eq(panelUsers.username, username)).run();
  await db.delete(panelSessions).where(eq(panelSessions.username, username)).run();

  if (user.telegramId) {
    try {
      await api.sendMessage({
        chat_id: user.telegramId,
        text: `🔑 رمز پنل شما توسط مدیریت بازنشانی شد.\nیوزرنیم: ${username}\nرمز موقت: ${temp}\nدر اولین ورود باید رمز را عوض کنید.`,
      });
    } catch (e) { /* کاربر ربات را بلاک کرده؛ ادمین رمز را دستی می‌دهد */ }
  }

  if (ticketId) {
    try { await closePasswordTicket(actor, ticketId, 'resolved'); } catch (e) { /* ignore */ }
  }

  await audit(actor, 'admin_set_password', username, ticketId ? 'ticket #' + ticketId : '');
  return {
    message: isOwner
      ? 'رمز ادمین اصلی بازنشانی شد و رمز موقت فقط به تلگرام خودش ارسال شد.'
      : 'رمز تغییر کرد؛ کاربر در ورود بعدی باید رمز را عوض کند.',
    must_change: true,
    ...(ticketId ? { ticket_closed: true } : {}),
    // برای ادمین اصلی رمز موقت هرگز به ادمین برنمی‌گردد (ضد تصاحب حساب).
    ...(password || isOwner ? {} : { temp_password: temp }),
  };
}

// باز کردن قفل موقت حساب (بعد از ۵ تلاش ناموفق). پاک‌سازی شمارنده‌ی تلاش.
export async function unlockAccount(actor, username) {
  username = checkUsername(username);
  const user = await db.select().from(panelUsers).where(eq(panelUsers.username, username)).get();
  if (!user) throw new EndpointError('یوزر پیدا نشد.', { code: 'USER_NOT_FOUND' });
  await db.update(panelUsers).set({ failedAttempts: 0, lockedUntil: 0 }).where(eq(panelUsers.username, username)).run();
  await audit(actor, 'account_unlock', username);
  return { message: 'قفل حساب باز شد.', username };
}

export async function setBotToken() {
  return { message: 'ربات در نسخه سرورلِس ثابت است.' };
}
