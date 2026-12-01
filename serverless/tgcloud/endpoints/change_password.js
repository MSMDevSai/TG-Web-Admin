import { EndpointError } from 'sdk';
import { changePasswordByToken } from '../lib/panelAuth.js';

// تغییر رمز توسط خود کاربر. فقط با توکن نشستِ همان کاربر انجام می‌شود؛
// پارامتر username از ورودی پذیرفته نمی‌شود (جلوگیری از تغییر رمز دیگران).
export default async function (input) {
  const { token, currentPassword, newPassword, deviceInfo } = input || {};
  if (!token) throw new EndpointError('ابتدا وارد شوید.', { code: 'UNAUTHORIZED' });
  if (!currentPassword || !newPassword) throw new EndpointError('رمز فعلی و رمز جدید الزامی است.', { code: 'MISSING_FIELDS' });
  return await changePasswordByToken(token, currentPassword, newPassword, deviceInfo || {});
}
