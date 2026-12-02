// Lightweight panel i18n. Persian is the source language; every key also
// exists in English and Russian (translations.js). Static markup opts in with
// data-i18n / data-i18n-placeholder; JS-created UI calls t('key').
var PANEL_LANG = document.documentElement.lang || 'fa';

function t(key, fallback) {
    const d = (typeof TRANSLATIONS !== 'undefined' && (TRANSLATIONS[PANEL_LANG] || TRANSLATIONS.fa)) || {};
    const f = (typeof TRANSLATIONS !== 'undefined' && TRANSLATIONS.fa) || {};
    return d[key] || f[key] || fallback || key;
}

function applyLanguage(lang, persist) {
    if (!['fa', 'ru', 'en'].includes(lang)) lang = 'fa';
    PANEL_LANG = lang;
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr';
    try { localStorage.setItem('tg_lang', lang); } catch (e) {}
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const v = t(el.dataset.i18n);
        if (v) el.textContent = v;
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
        const v = t(el.dataset.i18nPlaceholder);
        if (v) el.placeholder = v;
    });
    const sel = document.getElementById('gLang');
    if (sel) sel.value = lang;
    // re-render language-sensitive generated UI
    if (typeof lastChatsHash !== 'undefined') lastChatsHash = '';
    if (typeof renderChatList === 'function') renderChatList(allChats);
    if (typeof renderAnonList === 'function' && activeView === 'anon') renderAnonList();
    if (persist !== false) {
        try {
            apiFetch('/api/settings', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ language: lang }),
            });
        } catch (e) {}
    }
}

// Start with the saved choice (or the server value once settings load).
try {
    const saved = localStorage.getItem('tg_lang');
    if (saved && ['fa', 'ru', 'en'].includes(saved)) PANEL_LANG = saved;
} catch (e) {}
document.addEventListener('DOMContentLoaded', () => applyLanguage(PANEL_LANG, false));
