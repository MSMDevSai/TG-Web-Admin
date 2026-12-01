import { EndpointError } from 'sdk';
import { requireMember } from '../lib/auth.js';
import {
  listPanelUsers, createPanelUser, setSuspended, deletePanelUser,
  setTelegramId, setBotToken, setPasswordByAdmin, unlockAccount,
  listPasswordTickets, closePasswordTicket, listAudit,
} from '../lib/panelAuth.js';

// مدیریت کاربران پنل و تیکت‌های رمز — فقط ادمین.
// در محیط واقعی هر فراخوانی HTTP حتماً ctx.initData تأییدشده دارد؛ نبودِ آن یعنی
// فراخوانی معتبر نیست و باید رد شود (fail closed) — نه اینکه «معتبر» فرض شود.
export default async function (input, ctx) {
  const me = await requireMember(ctx, true);
  const actor = me.name || ('tg_' + me.id);

  const { op, username, password, telegramId, role, ticketId, status } = input || {};

  if (op === 'list') {
    return { users: await listPanelUsers() };
  }

  if (op === 'create') {
    if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_FIELDS' });
    return await createPanelUser(username, password, telegramId, role);
  }

  if (op === 'suspend' || op === 'unsuspend') {
    if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
    return await setSuspended(actor, username, op === 'suspend');
  }

  if (op === 'delete') {
    if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
    return await deletePanelUser(actor, username);
  }

  if (op === 'telegram-id') {
    if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
    return await setTelegramId(username, telegramId);
  }

  if (op === 'bot') {
    if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
    return await setBotToken();
  }

  // تغییر رمز هر کاربر توسط ادمین؛ بدون رمز، رمز موقت ساخته و یک‌بار برگردانده می‌شود.
  if (op === 'password') {
    if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
    return await setPasswordByAdmin(actor, username, password, ticketId, me.id);
  }

  if (op === 'unlock') {
    if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
    return await unlockAccount(actor, username);
  }

  if (op === 'tickets') {
    return { tickets: await listPasswordTickets(status || 'open') };
  }

  if (op === 'ticket-close') {
    if (!ticketId) throw new EndpointError('شناسه تیکت الزامی است.', { code: 'MISSING_FIELDS' });
    return await closePasswordTicket(actor, ticketId, status);
  }

  if (op === 'audit') {
    return { entries: await listAudit(input?.limit) };
  }

  throw new EndpointError('عملیات نامعتبر است.', { code: 'BAD_OP' });
}
