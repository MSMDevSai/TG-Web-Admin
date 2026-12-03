// Shared mutable state. Every static/js/*.js file (and the remaining inline
// script in index.html) reads/writes these as plain globals — this file is
// the single place they're declared, so later phases just add to it instead
// of each file guessing its own copy.
var PASS = localStorage.getItem("TG_PASS") || "";
var curChatId = null, curBizId = null, allChats = [], pollerID = null, pollMs = 3000;
var lastHistHash = "", unreadCnt = 0, unreadPer = {}, lastChatText = {}, firstPoll = true, lastChatsHash = "";
// Per-chat "read up to this millisecond" marks, persisted so unread badges
// survive a reload instead of resetting to zero every time the panel opens.
var seenTs = {};
try { seenTs = JSON.parse(localStorage.getItem('tg_seen_ts') || '{}') || {}; } catch (e) { seenTs = {}; }
function saveSeenTs() {
    try { localStorage.setItem('tg_seen_ts', JSON.stringify(seenTs)); } catch (e) {}
}
var replyTarget = null, activeTab = "all", activeView = "bot";
var mrec = null, rchunks = [], recInt = null, recSec = 0;
var isGroup = false;
var gmodOpen = false;
var emojiOpen = false;
var gmodChatId = null;
var curEmojiCat = 0;

// Emoji are drawn by the self-hosted PanelEmoji color font (see fonts.css and
// --md-font), so the old Twemoji <img> substitution is gone. The function is
// kept as a no-op because many render paths still call it after adding DOM.
function applyEmojiImages(el) { /* font-based emoji: nothing to transform */ }

// M3 snackbar — replaces every alert() in the app. type is 'error', 'warn' or
// 'success'; auto-closes after 2s or on clicking the × button, whichever is first.
function showToast(msg, type, ms) {
    const host = document.getElementById('toastHost');
    if (!host) { console.log(msg); return; }
    const t = document.createElement('div');
    t.className = 'snackbar ' + (type || 'error');
    const span = document.createElement('span'); span.className = 'sb-msg'; span.textContent = msg;
    const close = document.createElement('button'); close.className = 'sb-close'; close.innerHTML = '<i class="bi bi-x-lg"></i>';
    t.append(span, close);
    host.appendChild(t);
    let done = false;
    const dismiss = () => {
        if (done) return; done = true;
        t.classList.remove('in'); t.classList.add('out');
        setTimeout(() => t.remove(), 160);
    };
    close.onclick = dismiss;
    requestAnimationFrame(() => t.classList.add('in'));
    setTimeout(dismiss, ms || 2000);
}

// Shorthand for the extremely common "if (res.success) toast success else
// toast res.error" pattern that most API calls in this app follow.
function toastResult(res, successMsg) {
    if (res && res.success) showToast(successMsg, 'success');
    else showToast((res && res.error) || 'خطا', 'error');
}
