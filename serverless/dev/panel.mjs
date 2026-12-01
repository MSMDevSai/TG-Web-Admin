// تست‌های امنیتی لایه‌ی ورود پنل: هش رمز، بازیابی، ریست ادمین و اجبار تغییر رمز.
// اجرا: بخشی از dev/test.sh (بعد از run.mjs صدا زده می‌شود).
import { db } from 'sdk';
import { eq } from 'sdk/db';
import { panelUsers, panelSessions, panelResetTokens, panelTickets } from './tgcloud/schema.js';
import { ensureBootstrapUser } from './tgcloud/lib/panelAuth.js';
import { sha256Hex } from './tgcloud/lib/secure.js';

const tries = async (fn) => { try { return { value: await fn() }; } catch (e) { return { error: e, code: e && e.parameters && e.parameters.code }; } };

export default async function panelTests({ E, ok, ctxOf, expectErr, ADMIN }) {
  const login = await E('login');
  const change = await E('change_password');
  const requestReset = await E('request_password_reset');
  const doReset = await E('reset_password');
  const requestHelp = await E('request_password_help');
  const users = await E('panelUsers');
  const sessions = await E('sessions');
  const adminCtx = ctxOf(ADMIN, 'Admin');
  // ── ۰) نصب تازه: ورود خودش ادمین اصلی را (بدون رمز پیش‌فرض) می‌سازد
  ok(await expectErr(login({ username: 'admin_' + ADMIN, password: 'admin' + ADMIN }), 'INVALID_CREDENTIALS'),
    'ورود روی نصب تازه رمز پیش‌فرض را نمی‌پذیرد');
  const freshRow = await db.select().from(panelUsers).where(eq(panelUsers.username, 'admin_' + ADMIN)).get();
  ok(!!freshRow && String(freshRow.passwordHash).startsWith('pbkdf2-sha256$') && freshRow.mustChange,
    'ورود، ادمین اصلی را با هش PBKDF2 و must_change ساخت');
  await ensureBootstrapUser();

  // ── ۱) ادمین بووت‌استرپ بدون رمز پیش‌فرض
  ok(await expectErr(login({ username: 'admin_' + ADMIN, password: 'admin' + ADMIN }), 'INVALID_CREDENTIALS'),
    'رمز پیش‌فرض قابل‌حدس admin<id> کار نمی‌کند');
  const bootRow = await db.select().from(panelUsers).where(eq(panelUsers.username, 'admin_' + ADMIN)).get();
  ok(bootRow && String(bootRow.passwordHash).startsWith('pbkdf2-sha256$') && bootRow.mustChange,
    'کاربر بووت‌استرپ با هش PBKDF2 و must_change ساخته شد');

  // ── ۲) ساخت کاربر توسط ادمین: رمز موقت و اجبار تغییر
  const created = await users({ op: 'create', username: 'sec_alice', telegramId: 2222 }, adminCtx);
  ok(created && created.temp_password && created.must_change === true, 'ادمین کاربر ساخت و رمز موقت یک‌بار برگشت');
  const tempA = created.temp_password;
  ok(await expectErr(users({ op: 'list' }, {}), 'UNAUTHORIZED'), 'panelUsers بدون initData معتبر رد می‌شود');

  const l1 = await login({ username: 'sec_alice', password: tempA, deviceInfo: { deviceName: 'T1' } });
  ok(l1.token && l1.must_change === true, 'ورود با رمز موقت موفق و must_change=true است');
  const tokenA = l1.token;

  // ── ۳) تغییر رمز شخصی فقط روی صاحب توکن (username ورودی نادیده گرفته می‌شود)
  const beforeAdmin = await db.select().from(panelUsers).where(eq(panelUsers.username, 'admin_' + ADMIN)).get();
  const c1 = await change({ token: tokenA, username: 'admin_' + ADMIN, currentPassword: tempA, newPassword: 'Alice#12345', deviceInfo: { deviceName: 'T1' } });
  ok(c1.token && c1.must_change === false, 'تغییر رمز با توکن موفق شد و must_change پاک شد');
  const afterAdmin = await db.select().from(panelUsers).where(eq(panelUsers.username, 'admin_' + ADMIN)).get();
  ok(beforeAdmin.passwordHash === afterAdmin.passwordHash, 'username ورودی نتوانست رمز ادمین را عوض کند');
  const tokenA2 = c1.token;
  ok(await expectErr(login({ username: 'sec_alice', password: tempA }), 'INVALID_CREDENTIALS'), 'رمز موقت قبلی بعد از تغییر بی‌اعتبار شد');
  const l2 = await login({ username: 'sec_alice', password: 'Alice#12345', deviceInfo: { deviceName: 'T2' } });
  ok(l2.token && l2.must_change === false, 'ورود با رمز جدید بدون اجبار به تغییر');
  ok((await db.select().from(panelSessions).where(eq(panelSessions.token, tokenA)).get()) === undefined ||
     (await db.select().from(panelSessions).where(eq(panelSessions.token, tokenA)).get()) === null,
    'نشست قبلی بعد از تغییر رمز باطل شد');

  // ── ۴) لیست نشست‌ها توکن کامل را لو نمی‌دهد
  const sl = await sessions({ op: 'list', token: l2.token }, ctxOf(2222));
  const raw = JSON.stringify(sl);
  ok(sl.sessions.length >= 1 && !raw.includes(l2.token), 'لیست نشست‌ها توکن کامل را برنمی‌گرداند');
  ok(sl.sessions.every((s) => /^[0-9a-f]{16}$/.test(s.id)), 'شناسه‌ی نشست هش ۱۶ کاراکتری است');

  // ── ۵) ریست توسط ادمین: رمز موقت جدید + must_change + بستن نشست‌ها
  const resetByAdmin = await users({ op: 'password', username: 'sec_alice' }, adminCtx);
  ok(resetByAdmin.temp_password && resetByAdmin.must_change === true, 'ادمین رمز موقت جدید ساخت');
  ok(await expectErr(change({ token: l2.token, currentPassword: 'Alice#12345', newPassword: 'Alice#67890' }), 'SESSION_EXPIRED'),
    'نشست کاربر بعد از ریست ادمین باطل شد');
  const l3 = await login({ username: 'sec_alice', password: resetByAdmin.temp_password });
  ok(l3.token && l3.must_change === true, 'ورود با رمز موقت ادمین، کاربر را مجبور به تغییر رمز می‌کند');

  // ── ۶) بازیابی با کد: پاسخ عمومی، اتصال به یوزرنیم، انقضا/تلاش
  const before = globalThis.__calls.length;
  const rr = await requestReset({ username: 'sec_alice' });
  ok(rr && /اگر این یوزرنیم/.test(rr.message), 'پاسخ بازیابی عمومی است (افشای وجود کاربر نیست)');
  const sent = globalThis.__calls.slice(before).filter((x) => x.method === 'sendMessage' && x.p.chat_id === 2222);
  const code = sent.length ? (String(sent[sent.length - 1].p.text).match(/(\d{8})/) || [])[1] : null;
  ok(!!code, 'کد ۸ رقمی به تلگرام کاربر رفت');
  ok(await expectErr(doReset({ username: 'sec_bob', code, newPassword: 'Alice#12345' }), 'INVALID_RESET_CODE'),
    'کد به یوزرنیم دیگری تعلق نمی‌گیرد');
  ok(await expectErr(doReset({ username: 'sec_alice', code: '00000000', newPassword: 'Alice#12345' })),
    'کد اشتباه رد می‌شود');
  const rOk = await doReset({ username: 'sec_alice', code, newPassword: 'Alice#12345' });
  ok(rOk.token && rOk.must_change === false, 'بازیابی با کد درست رمز را عوض کرد');
  ok(await expectErr(doReset({ username: 'sec_alice', code, newPassword: 'Alice#12345' }), 'INVALID_RESET_CODE'),
    'کد بازیابی یک‌بارمصرف است');

  // سقف تلاش: ۵ کد اشتباه، سپس کد درست هم کار نمی‌کند
  const before2 = globalThis.__calls.length;
  await requestReset({ username: 'sec_alice' });
  const sent2 = globalThis.__calls.slice(before2).filter((x) => x.method === 'sendMessage' && x.p.chat_id === 2222);
  const code2 = sent2.length ? (String(sent2[sent2.length - 1].p.text).match(/(\d{8})/) || [])[1] : null;
  for (let i = 0; i < 5; i++) await expectErr(doReset({ username: 'sec_alice', code: '1111111' + i, newPassword: 'Alice#12345' }));
  ok(await expectErr(doReset({ username: 'sec_alice', code: code2, newPassword: 'Alice#12345' }), 'INVALID_RESET_CODE'),
    'بعد از ۵ تلاش اشتباه، کد باطل می‌شود');

  // ── ۷) سقف درخواست بازیابی (نه فقط سقف تلاش روی کد)
  await users({ op: 'create', username: 'sec_rate', telegramId: 5555 }, adminCtx);
  const rateStart = globalThis.__calls.length;
  for (let i = 0; i < 4; i++) await requestReset({ username: 'sec_rate' });
  const rateSends = globalThis.__calls.slice(rateStart).filter((x) => x.method === 'sendMessage' && x.p.chat_id === 5555).length;
  ok(rateSends === 3, 'بیش از ۳ درخواست بازیابی در ۱۵ دقیقه کد نمی‌فرستد');

  // ── ۸) ضعف رمز رد می‌شود
  const weak = await tries(() => users({ op: 'password', username: 'sec_alice', password: '123' }, adminCtx));
  ok(weak.code === 'BAD_PASSWORD', 'رمز ضعیف برای ریست ادمین رد می‌شود');

  // ── ۹) تیکت فراموشی رمز → ریست ادمین + بستن تیکت
  await users({ op: 'create', username: 'sec_bob', telegramId: 3333 }, adminCtx);
  const help = await requestHelp({ username: 'sec_bob', contact: 'bob@example.com', text: 'به تلگرام دسترسی ندارم' });
  ok(help && /ثبت شد/.test(help.message), 'تیکت فراموشی رمز ثبت شد');
  const tickets = await users({ op: 'tickets', status: 'open' }, adminCtx);
  const t = (tickets.tickets || []).find((x) => x.username === 'sec_bob');
  ok(!!t, 'تیکت در فهرست ادمین دیده می‌شود');
  const closed = await users({ op: 'password', username: 'sec_bob', ticketId: t.id }, adminCtx);
  ok(closed.ticket_closed === true && closed.temp_password, 'ریست از روی تیکت، تیکت را بست و رمز موقت داد');
  const bobRow = await db.select().from(panelUsers).where(eq(panelUsers.username, 'sec_bob')).get();
  ok(bobRow.mustChange === true, 'کاربر تیکتی در ورود بعدی مجبور به تغییر رمز است');
  const bobLogin = await login({ username: 'sec_bob', password: closed.temp_password });
  ok(bobLogin.must_change === true, 'ورود کاربر تیکتی با must_change تأیید شد');

  // ── ۱۰) مهاجرت هش قدیمی SHA-256 به PBKDF2
  const legacySalt = 'aabbccddeeff00112233445566778899';
  const legacyHash = await sha256Hex('Legacy#12345:' + legacySalt);
  await db.insert(panelUsers).values({
    username: 'sec_legacy', passwordHash: legacyHash, salt: legacySalt, telegramId: 4444,
    role: 'user', suspended: false, mustChange: false, failedAttempts: 0, lockedUntil: 0, createdAt: Date.now(),
  }).run();
  const leg = await login({ username: 'sec_legacy', password: 'Legacy#12345' });
  const legRow = await db.select().from(panelUsers).where(eq(panelUsers.username, 'sec_legacy')).get();
  ok(leg.token && String(legRow.passwordHash).startsWith('pbkdf2-sha256$'), 'هش قدیمی بعد از ورود موفق به PBKDF2 ارتقا یافت');

  // ── ۱۱) ورود ناموفق پشت‌سرهم قفل می‌کند.
  // منطق امن: وقتی حساب قفل است، رمز اشتباه پاسخ عمومی می‌دهد (INVALID_CREDENTIALS)
  // تا وجود حساب و قفل بودنش لو نرود؛ فقط رمز درست پیام ACCOUNT_LOCKED می‌گیرد.
  for (let i = 0; i < 5; i++) await expectErr(login({ username: 'sec_legacy', password: 'Wrong#12345' }));
  ok(await expectErr(login({ username: 'sec_legacy', password: 'Wrong#12345' }), 'INVALID_CREDENTIALS'),
    'در حالت قفل، رمز اشتباه پاسخ عمومی می‌دهد (لو نمی‌دهد که حساب قفل است)');
  ok(await expectErr(login({ username: 'sec_legacy', password: 'Legacy#12345' }), 'ACCOUNT_LOCKED'),
    'بعد از ۵ رمز اشتباه، ورود موقتاً قفل می‌شود');

  // ── ۱۲) پاک‌سازی توکن‌های استفاده‌نشده‌ی قدیمی
  const leftovers = await db.select().from(panelResetTokens).where(eq(panelResetTokens.username, 'sec_alice')).all();
  ok(leftovers.filter((r) => !r.used).length <= 1, 'توکن بازیابی استفاده‌نشده‌ی روی هم انبار نمی‌شود');

  // ── ۱۳) ادمین می‌تواند رمز همه‌ی کاربران را بازنشانی کند (درخواست صریح کاربر)،
  //         ولی رمز موقتِ حساب ادمین اصلی هرگز به ادمین برنمی‌گردد (ضد تصاحب حساب).
  const ownerName = 'admin_' + ADMIN;
  const ownerReset = await users({ op: 'password', username: ownerName }, ctxOf(3333));
  ok(ownerReset.must_change === true, 'ادمین غیرمالک می‌تواند رمز ادمین اصلی را بازنشانی کند');
  ok(!ownerReset.temp_password, 'رمز موقت حساب ادمین اصلی به ادمین برنمی‌گردد');
  const ownerMsg = globalThis.__calls.filter((x) => x.method === 'sendMessage' && x.p.chat_id === ADMIN).pop();
  ok(!!ownerMsg && /رمز موقت/.test(String(ownerMsg.p.text)), 'رمز موقت ادمین اصلی فقط به تلگرام خودش فرستاده شد');
  const ownerSelf = await users({ op: 'password', username: ownerName }, adminCtx);
  ok(ownerSelf.must_change === true && !ownerSelf.temp_password, 'ادمین اصلی هم رمز خودش را بازنشانی می‌کند بدون دریافت رمز');

  // ── ۱۴) ادمین می‌تواند قفل موقت حساب را باز کند
  await users({ op: 'create', username: 'sec_lock', telegramId: 6666 }, adminCtx);
  for (let i = 0; i < 5; i++) await expectErr(login({ username: 'sec_lock', password: 'Wrong#12345' }));
  ok(await expectErr(login({ username: 'sec_lock', password: 'Wrong#12345' }), 'INVALID_CREDENTIALS'),
    'حساب پس از ۵ تلاش قفل می‌شود (پاسخ عمومی)');
  const unlocked = await users({ op: 'unlock', username: 'sec_lock' }, adminCtx);
  const lockRow = await db.select().from(panelUsers).where(eq(panelUsers.username, 'sec_lock')).get();
  ok(unlocked && Number(lockRow.lockedUntil || 0) === 0, 'ادمین قفل موقت حساب را باز می‌کند');

  // ── ۱۵) آیدی تلگرام حساب ادمین اصلی قابل تغییر نیست (جلوگیری از تصاحب)
  ok(await expectErr(users({ op: 'telegram-id', username: ownerName, telegramId: 7777 }, adminCtx), 'FORBIDDEN'),
    'آیدی تلگرام حساب ادمین اصلی قابل تغییر نیست');

  return 0;
}
