import { alertAdmins } from './notify.js';
import { clip, faError } from './util.js';

// هر خطای مدیریت‌نشده در هندلرها باید به پیوی ادمین‌ها (و گروه ادمین) برسد؛
// وگرنه خطا فقط در لاگ پلتفرم می‌ماند و کاربر جوابی نمی‌گیرد.
export function guarded(name, fn) {
  return async function (...args) {
    try {
      return await fn.apply(this, args);
    } catch (e) {
      try {
        await alertAdmins(
          `❗ خطا در ${name}\n${clip(faError(e), 600)}`,
          { error: true },
        );
      } catch (e2) { /* اگر خود هشدار خطا داد، جلوی خطای اصلی را نگیر */ }
      throw e;
    }
  };
}
