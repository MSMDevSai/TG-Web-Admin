import { EndpointError } from 'sdk';
import { createPasswordTicket } from '../lib/panelAuth.js';

// تیکت فراموشی رمز برای کاربری که بازیابی تلگرامی ندارد/ممکن نیست.
// پاسخ همیشه عمومی است تا وجود یوزرنیم لو نرود.
export default async function (input) {
  const { username, contact, text } = input || {};
  if (!username) throw new EndpointError('یوزرنیم الزامی است.', { code: 'MISSING_USERNAME' });
  return await createPasswordTicket(username, contact, text);
}
