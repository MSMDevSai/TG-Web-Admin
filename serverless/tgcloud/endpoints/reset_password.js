import { EndpointError } from 'sdk';
import { resetPassword } from '../lib/panelAuth.js';

// بازیابی رمز با یوزرنیم + کد یک‌بار مصرف + رمز جدید.
// یوزرنیم الزامی است تا کد به یک حساب مشخص قفل شود.
export default async function (input) {
  const { username, code, newPassword } = input || {};
  if (!username || !code || !newPassword) {
    throw new EndpointError('یوزرنیم، کد و رمز جدید الزامی است.', { code: 'MISSING_FIELDS' });
  }
  return await resetPassword(username, code, newPassword);
}
