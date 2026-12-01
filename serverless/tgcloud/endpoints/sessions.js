import { EndpointError } from 'sdk';
import { db } from 'sdk';
import { eq } from 'sdk/db';
import { requireMember } from '../lib/auth.js';
import { panelUsers } from '../schema.js';
import {
  authenticateSession, listSessions, deleteSessionById, renameSessionById, publicSessionId,
} from '../lib/panelAuth.js';

// لیست/حذف/تغییر نام نشست‌ها.
//  • توکن کامل نشست هرگز برگردانده نمی‌شود؛ فقط شناسه‌ی هش‌شده.
//  • کاربر عادی فقط نشست‌های خودش را می‌بیند؛ ادمین می‌تواند یوزر را مشخص کند.
export default async function (input, ctx) {
  const me = await requireMember(ctx);          // همیشه لازم است (fail closed)
  const isAdmin = me.role === 'admin';

  const { op, token, name } = input || {};
  const self = token ? await authenticateSession(token) : null;

  // کاربران پنلِ متصل به این آیدی تلگرام (برای حالت داخل تلگرام که توکن نداریم).
  const linked = await db.select().from(panelUsers).where(eq(panelUsers.telegramId, Number(me.id))).all();
  const own = new Set(linked.map((u) => u.username));
  if (self) own.add(self.username);

  if (!own.size && !isAdmin) throw new EndpointError('کاربر پنل پیدا نشد.', { code: 'NOT_FOUND' });

  let target = String(input?.username || '').trim();
  if (!target) target = self ? self.username : [...own][0];
  if (!target) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
  if (!own.has(target) && !isAdmin) throw new EndpointError('دسترسی ندارید.', { code: 'FORBIDDEN' });

  if (op === 'list') {
    const rows = await listSessions(target);
    const sessions = [];
    for (const s of rows) {
      sessions.push({
        id: await publicSessionId(s),
        username: isAdmin ? s.username : undefined,
        device: { name: s.deviceName, platform: s.platform },
        current: !!(self && self.sessionToken === s.token),
        created: s.createdAt,
        last_seen: s.lastSeen,
      });
    }
    return { sessions };
  }

  if (op === 'delete') {
    const id = String(input?.id || '');
    if (!id) throw new EndpointError('شناسه نشست الزامی است.', { code: 'MISSING_TOKEN' });
    if (!(await deleteSessionById(target, id))) throw new EndpointError('نشست پیدا نشد.', { code: 'NOT_FOUND' });
    return { ok: true };
  }

  if (op === 'rename') {
    const id = String(input?.id || '');
    if (!id || !name) throw new EndpointError('شناسه و نام جدید الزامی است.', { code: 'MISSING_FIELDS' });
    if (!(await renameSessionById(target, id, name))) throw new EndpointError('نشست پیدا نشد.', { code: 'NOT_FOUND' });
    return { ok: true };
  }

  throw new EndpointError('عملیات نامعتبر است.', { code: 'BAD_OP' });
}
