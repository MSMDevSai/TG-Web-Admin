// ══════════════════════════════════════════════════════════════
//  Background notifications (Web Push). The server already serves a service
//  worker at /sw.js with a `push` handler and the VAPID public key, so this
//  only has to subscribe the browser and store the subscription.
// ══════════════════════════════════════════════════════════════
function urlB64ToUint8Array(base64) {
    const pad = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
}

function setPushToggle(on) {
    const cb = document.getElementById('gPushToggle');
    if (cb) cb.checked = !!on;
}

async function syncPushToggle() {
    try {
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) { setPushToggle(false); return; }
        if (Notification.permission !== 'granted') { setPushToggle(false); return; }
        const reg = await navigator.serviceWorker.getRegistration('/');
        const sub = reg && await reg.pushManager.getSubscription();
        setPushToggle(!!sub);
    } catch (e) { setPushToggle(false); }
}

async function togglePushNotifications(on) {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        showToast('این مرورگر از اعلان پس‌زمینه پشتیبانی نمی‌کند', 'warn');
        setPushToggle(false);
        return;
    }
    try {
        if (!on) {
            const reg = await navigator.serviceWorker.getRegistration('/');
            const sub = reg && await reg.pushManager.getSubscription();
            if (sub) await sub.unsubscribe();
            showToast('اعلان پس‌زمینه خاموش شد', 'success');
            setPushToggle(false);
            return;
        }
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
            showToast('اجازهٔ نمایش اعلان داده نشد', 'warn');
            setPushToggle(false);
            return;
        }
        await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        const key = await apiFetch('/api/vapid-public-key');
        if (!key || !key.publicKey) { showToast('کلید اعلان در دسترس نیست', 'error'); setPushToggle(false); return; }
        const reg = await navigator.serviceWorker.getRegistration('/');
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
            sub = await reg.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlB64ToUint8Array(key.publicKey),
            });
        }
        const r = await apiFetch('/api/save-subscription', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sub),
        });
        if (r && r.success) showToast('اعلان پس‌زمینه فعال شد', 'success');
        else { showToast('ثبت اعلان ناموفق بود', 'error'); setPushToggle(false); }
    } catch (e) {
        showToast('خطا در فعال‌سازی اعلان', 'error');
        setPushToggle(false);
    }
}

document.addEventListener('DOMContentLoaded', syncPushToggle);
