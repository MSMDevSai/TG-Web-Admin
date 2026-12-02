// ══════════════════════════════════════════════════════════════
//  Message search — current chat or every stored chat (/api/search).
//  Clicking a hit opens the right conversation and pages back until the
//  message is rendered, then flashes it. This never changes scroll unless
//  the user explicitly picked a result.
// ══════════════════════════════════════════════════════════════
var searchScope = 'chat';
var _searchTimer = null;

function openMsgSearch(scope) {
    searchScope = scope || 'chat';
    if (searchScope === 'chat' && !curChatId && !curAnonId) searchScope = 'global';
    const input = document.getElementById('msgSearchInput');
    const hint = document.getElementById('searchScopeHint');
    const title = document.getElementById('searchModalTitle');
    if (title) title.innerHTML = '<i class="bi bi-search"></i> ' + t(searchScope === 'chat' ? 'search_messages' : 'search_global');
    if (hint) hint.textContent = searchScope === 'chat' ? 'در همین گفتگو' : 'در همهٔ گفتگوها';
    if (input) input.value = '';
    document.getElementById('msgSearchResults').innerHTML = '';
    pushUiState({ level: 'overlay', chatId: curChatId || null });
    new bootstrap.Modal(document.getElementById('searchModal')).show();
    setTimeout(() => input && input.focus(), 320);
}

function wireSearchBox() {
    const el = document.getElementById('msgSearchInput');
    if (!el || el._wired) return;
    el._wired = true;
    el.addEventListener('input', () => {
        clearTimeout(_searchTimer);
        _searchTimer = setTimeout(runMsgSearch, 280);
    });
    el.addEventListener('keydown', e => { if (e.key === 'Enter') { clearTimeout(_searchTimer); runMsgSearch(); } });
}

async function runMsgSearch() {
    const q = (document.getElementById('msgSearchInput').value || '').trim();
    const host = document.getElementById('msgSearchResults');
    if (q.length < 2) { host.innerHTML = ''; return; }
    host.innerHTML = '<div class="pm-empty">' + t('loading') + '</div>';
    let url = '/api/search?q=' + encodeURIComponent(q) + '&limit=80';
    if (searchScope === 'chat' && curChatId) url += '&chatId=' + encodeURIComponent(curChatId);
    const r = await apiFetch(url);
    if (!r || r.error) { host.innerHTML = '<div class="pm-empty">' + ((r && r.error) || t('generic_error')) + '</div>'; return; }
    host.innerHTML = '';
    if (!r.results || !r.results.length) { host.innerHTML = '<div class="pm-empty">' + t('search_none') + '</div>'; return; }
    r.results.forEach(hit => {
        const row = document.createElement('div');
        row.className = 'search-hit';
        const top = document.createElement('div'); top.className = 'search-hit-top';
        const who = document.createElement('span'); who.className = 'search-hit-who';
        who.textContent = (hit.chatTitle || hit.chatId) + (hit.sender ? ' · ' + hit.sender : '');
        const time = document.createElement('span'); time.className = 'search-hit-time'; time.textContent = hit.time || '';
        top.append(who, time);
        const txt = document.createElement('div'); txt.className = 'search-hit-text';
        txt.textContent = hit.text || '[رسانه]';
        row.append(top, txt);
        row.onclick = () => {
            bootstrap.Modal.getInstance(document.getElementById('searchModal'))?.hide();
            jumpToSearchHit(hit);
        };
        host.appendChild(row);
    });
}

async function jumpToSearchHit(hit) {
    if (!hit) return;
    if (hit.chatId !== curChatId) {
        if (activeView === 'anon') switchView('bot');
        await selChat(hit.chatId, hit.chatTitle, null);
    }
    let found = loadedMsgs.find(m => String(m.id) === String(hit.id) || (hit.msgId != null && String(m.msg_id) === String(hit.msgId)));
    let guard = 0;
    while (!found && hasMoreOlder && guard++ < 80) {
        await loadOlderMessages();
        found = loadedMsgs.find(m => String(m.id) === String(hit.id) || (hit.msgId != null && String(m.msg_id) === String(hit.msgId)));
    }
    if (!found) { showToast('پیام پیدا نشد (شاید حذف شده)', 'warn'); return; }
    const row = document.querySelector('#msgs .msg-row[data-mid="' + CSS.escape(String(found.id)) + '"]');
    if (!row) return;
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.remove('msg-flash'); void row.offsetWidth; row.classList.add('msg-flash');
    setTimeout(() => row.classList.remove('msg-flash'), 1800);
}

document.addEventListener('DOMContentLoaded', wireSearchBox);
