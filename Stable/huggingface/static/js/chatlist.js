// Avatar colours: flat tonal fills (M3 style) picked from the chat id's hash.
// Mid-lightness + moderate chroma keeps white initials readable.
function avGrad(id) {
    let h = 0; const s = String(id || "");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    const hue = (h % 12) * 30 + 8;
    return `hsl(${hue} 42% 38%)`;
}

let _markReadBusy = {};
let _chatsLoadedOnce = false;
function markChatRead(id) {
    if (!id || _markReadBusy[id]) return;
    _markReadBusy[id] = true;
    apiFetch('/api/mark-read', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: id }),
    }).finally(() => { setTimeout(() => { _markReadBusy[id] = false; }, 600); });
}

async function fetchChats(silent) {
    let chats = await apiFetchCond('/api/chats');
    if (!chats) return;
    const unchanged = !!chats.notModified;       // 304: same list as last time — skip the new-message scan
    let hasNew = false;
    if (unchanged) chats = allChats;
    else {
        if (chats.error) return;
        // Compare against the copy we already had BEFORE replacing it, so a
        // notification only fires for genuinely new unread messages — and
        // never on the first load, where every existing unread would count.
        const prev = {};
        allChats.forEach(c => { prev[c.id] = Number(c.unread) || 0; });
        const firstLoad = !_chatsLoadedOnce;
        _chatsLoadedOnce = true;
        allChats = chats;
        chats.forEach(c => {
            const u = Number(c.unread) || 0;
            // A chat that is open and already scrolled to the bottom is being
            // read right now — its unread gets cleared below, so it must not
            // also fire a notification/sound for every incoming message.
            const openHere = c.id === curChatId && !document.hidden && atBot();
            if (!firstLoad && u > (prev[c.id] || 0) && !c.muted && !openHere) hasNew = true;
            unreadPer[c.id] = u;
            lastChatText[c.id] = c.last_text;
        });
        // The server increments unread on every incoming message; while the
        // chat is actually on screen and at the bottom, clear it right away.
        if (curChatId && !document.hidden && atBot()) {
            const c = chats.find(x => x.id === curChatId);
            if (c && Number(c.unread) > 0) { unreadPer[curChatId] = 0; markChatRead(curChatId); }
        }
        Object.keys(unreadPer).forEach(id => { if (!chats.some(c => c.id === id)) delete unreadPer[id]; });
    }
    if (hasNew && typeof notify === 'function') notify();
    if (typeof updGlobalUnread === 'function') updGlobalUnread();

    const nh = JSON.stringify(chats) + '|' + JSON.stringify(unreadPer) + '|' + activeTab + '|' + activeView;
    if (nh === lastChatsHash) return;
    lastChatsHash = nh;
    if (activeView === 'anon') { updateViewBadges(chats); return; }
    renderChatList(chats);

    if (curChatId) {
        const c = allChats.find(x => x.id === curChatId);
        const sub = document.getElementById('hdrSub');
        if (sub) {
            if (c?.ai_pending) { sub.textContent = 'در حال آماده‌سازی پاسخ...'; sub.className = 'chat-info-subtitle pend'; }
            else { sub.textContent = 'شناسه: ' + curChatId; sub.className = 'chat-info-subtitle'; }
        }
    }
}

function filterChats() { renderChatList(allChats); }

function assignCurrentChatFolder() {
    const c = allChats.find(x => x.id === curChatId);
    if (c) assignChatFolder(c);
}

async function togglePin(id, v) {
    await apiFetch('/api/pin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: id, pinned: v }) });
    lastChatsHash = ''; fetchChats(false);
}
async function toggleMute(id, v) {
    await apiFetch('/api/mute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: id, muted: v }) });
    lastChatsHash = ''; fetchChats(false);
}
function togglePinCurrent() { if (!curChatId) return; const c = allChats.find(x => x.id === curChatId); togglePin(curChatId, !(c && c.pinned)); }
function toggleMuteCurrent() { if (!curChatId) return; const c = allChats.find(x => x.id === curChatId); toggleMute(curChatId, !(c && c.muted)); }

// Profile-modal versions: update the button's icon/label IMMEDIATELY
// (optimistic) instead of waiting for the next poll — previously you had
// to close and reopen the modal to see the new pin/mute state.
async function profileTogglePin() {
    if (!curChatId) return;
    const c = allChats.find(x => x.id === curChatId);
    const next = !(c && c.pinned);
    const btn = document.getElementById('paPin');
    btn.querySelector('i').className = 'bi ' + (next ? 'bi-pin-angle-fill' : 'bi-pin-angle');
    btn.querySelector('span').textContent = next ? 'لغو پین' : 'پین گفتگو';
    if (c) c.pinned = next; // keep local cache in sync until the next poll confirms it
    await togglePin(curChatId, next);
}
async function profileToggleMute() {
    if (!curChatId) return;
    const c = allChats.find(x => x.id === curChatId);
    const next = !(c && c.muted);
    const btn = document.getElementById('paMute');
    btn.querySelector('i').className = 'bi ' + (next ? 'bi-bell-slash-fill' : 'bi-bell');
    btn.querySelector('span').textContent = next ? 'لغو بی‌صدا' : 'بی‌صدا کردن';
    if (c) c.muted = next;
    await toggleMute(curChatId, next);
}

// li.chatlist-chat > .dialog-avatar + .dialog-subtitle-container(.row-title/.row-subtitle)
// — real tweb class names, confirmed against _chatlist.scss.
// Counts CHATS with at least one unread message (not total unread
// messages) in each view, e.g. one user sent 10 unread messages and
// another sent 20 → the badge shows "2" (two chats), not "30".
function updateViewBadges(chats) {
    // Exclusive: a conversation that has a Business connection is answered
    // through it and lives on the Telegram tab; everything else is the bot.
    const botChats = chats.filter(c => !c.business_connection_id);
    const bizChats = chats.filter(c => c.business_connection_id);
    const botUnread = botChats.filter(c => (unreadPer[c.id] || 0) > 0).length;
    const bizUnread = bizChats.filter(c => (unreadPer[c.id] || 0) > 0).length;
    const botBadge = document.getElementById('vbBotCount');
    const bizBadge = document.getElementById('vbBizCount');
    botBadge.textContent = botUnread > 99 ? '99+' : botUnread;
    botBadge.classList.toggle('d-none', botUnread === 0);
    bizBadge.textContent = bizUnread > 99 ? '99+' : bizUnread;
    bizBadge.classList.toggle('d-none', bizUnread === 0);
}

function renderChatList(chats) {
    if (activeView === 'anon') { renderAnonList(); return; }
    updateViewBadges(chats);
    renderFolderChips();
    const cont = document.getElementById('chatList');
    const term = (document.getElementById('searchInput').value || '').toLowerCase();
    let base = chats.filter(c => (c.title || '').toLowerCase().includes(term));

    // view filter: "biz" shows chats with a business connection; "bot" shows
    // everything EXCEPT business-only chats (a chat with both a business
    // connection AND a proven direct bot chat legitimately shows in both).
    if (activeView === 'biz') base = base.filter(c => c.business_connection_id);
    else base = base.filter(c => !c.business_connection_id);

    document.getElementById('cntAll').textContent = base.length;
    document.getElementById('cntUnread').textContent = base.filter(c => (unreadPer[c.id] || 0) > 0).length;
    document.getElementById('cntPinned').textContent = base.filter(c => c.pinned).length;
    document.getElementById('cntGroups').textContent = base.filter(c => c.is_group).length;

    let list = base;
    if (activeTab === 'unread') list = list.filter(c => (unreadPer[c.id] || 0) > 0);
    else if (activeTab === 'pinned') list = list.filter(c => c.pinned);
    else if (activeTab === 'groups') list = list.filter(c => c.is_group);
    else if (customFolders.some(f => f.id === activeTab)) list = list.filter(c => c.folder === activeTab);
    list = [...list].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));

    cont.innerHTML = '';
    list.forEach(c => {
        const li = document.createElement('li');
        li.className = 'chatlist-chat' + (curChatId === c.id ? ' active' : '');
        li.onclick = () => selChat(c.id, c.title, c.business_connection_id);
        li.oncontextmenu = e => { e.preventDefault(); assignChatFolder(c); };

        const av = document.createElement('div');
        av.className = 'dialog-avatar';
        av.style.background = avGrad(c.id);
        const img = document.createElement('img');
        img.src = `/api/user-photo?id=${encodeURIComponent(c.id)}&auth=${encodeURIComponent(PASS)}`;
        img.onerror = () => { av.textContent = c.title ? c.title[0].toUpperCase() : '?'; };
        av.appendChild(img);

        const info = document.createElement('div');
        info.className = 'dialog-subtitle-container';

        const row = document.createElement('div');
        row.className = 'dialog-row';
        const title = document.createElement('div');
        title.className = 'row-title';
        const strong = document.createElement('strong');
        strong.textContent = c.title || '';
        title.appendChild(strong);
        if (c.business_connection_id) {
            const bi = document.createElement('i');
            bi.className = 'bi bi-briefcase-fill';
            bi.title = 'اتصال بیزینسی';
            bi.style.cssText = 'color:var(--md-sys-color-tertiary);font-size:.9rem';
            title.appendChild(bi);
        }
        if (c.is_group) {
            const gi = document.createElement('i');
            gi.className = 'bi bi-people-fill';
            gi.style.cssText = 'color:var(--md-sys-color-on-surface-variant);font-size:.9rem';
            title.appendChild(gi);
        }
        if (c.muted) {
            const mi = document.createElement('i');
            mi.className = 'bi bi-bell-slash';
            mi.style.cssText = 'color:var(--md-sys-color-on-surface-variant);font-size:1rem';
            title.appendChild(mi);
        }
        if (c.ai_pending) {
            const dot = document.createElement('span');
            dot.className = 'ai-dot';
            dot.title = 'در حال آماده‌سازی پاسخ';
            title.appendChild(dot);
        }

        const meta = document.createElement('div');
        meta.className = 'dialog-meta';
        const pt = document.createElement('i');
        pt.className = 'bi ' + (c.pinned ? 'bi-pin-angle-fill' : 'bi-pin-angle') + ' dialog-pin';
        pt.onclick = e => { e.stopPropagation(); togglePin(c.id, !c.pinned); };
        meta.appendChild(pt);
        const time = document.createElement('span');
        time.className = 'dialog-time';
        time.textContent = c.time || '';
        meta.appendChild(time);

        row.appendChild(title);
        row.appendChild(meta);

        const sub = document.createElement('div');
        sub.className = 'row-subtitle';
        const subText = document.createElement('span');
        subText.className = 'dialog-subtitle-inner';
        subText.textContent = (c.last_sender ? c.last_sender + ': ' : '') + (c.last_text || '');
        sub.appendChild(subText);
        const ur = unreadPer[c.id] || 0;
        if (ur > 0) {
            const badge = document.createElement('span');
            badge.className = 'badge dialog-subtitle-badge' + (c.muted ? ' muted' : '');
            badge.textContent = ur > 99 ? '99+' : ur;
            sub.appendChild(badge);
        } else if (c.pinned) {
            const pi = document.createElement('i');
            pi.className = 'bi bi-pin-angle-fill';
            pi.style.cssText = 'color:var(--md-sys-color-on-surface-variant);font-size:1rem';
            sub.appendChild(pi);
        }

        info.appendChild(row);
        info.appendChild(sub);
        li.appendChild(av);
        li.appendChild(info);
        cont.appendChild(li);
    });
}

// Right-click a conversation (or use the profile action) to file it into one
// of the account's custom folders. `<و>' = remove from every folder.
async function assignChatFolder(c) {
    if (!customFolders.length) {
        showToast('اول یک پوشه بساز', 'warn');
        return;
    }
    const options = customFolders.map((f, i) => (i + 1) + ') ' + f.name).join('\n');
    const answer = prompt('پوشه برای «' + (c.title || c.id) + '»:\n' + options + '\n0) بدون پوشه');
    if (answer === null) return;
    const n = parseInt(answer, 10);
    let folderId = null;
    if (n >= 1 && n <= customFolders.length) folderId = customFolders[n - 1].id;
    const r = await apiFetch('/api/folder/assign', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: c.id, folderId }),
    });
    if (r && !r.error) {
        if (folderId) c.folder = folderId; else delete c.folder;
        lastChatsHash = ''; renderChatList(allChats);
        showToast('پوشه ذخیره شد', 'success');
    } else showToast((r && r.error) || 'خطا', 'error');
}
