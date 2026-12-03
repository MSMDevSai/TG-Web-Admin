// ══════════════════════════════════════════════════════════════
//  Anonymous tab: every visitor thread of this account's anonymous link.
//  The panel is the account owner's moderation view, so it may show who the
//  sender really is (the link owner never receives that identity).
// ══════════════════════════════════════════════════════════════
var anonThreads = [];
var curAnonId = null;
var anonLinkInfo = null;
// Last rendered thread-list snapshot — polling must not rebuild the list (and
// throw away its scroll position) when nothing actually changed.
var _anonListHash = '';

function anonTime(ts) {
    if (!ts) return '';
    try { return new Date(ts).toLocaleTimeString(PANEL_LANG === 'fa' ? 'fa-IR' : PANEL_LANG, { hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return ''; }
}

async function loadAnonThreads(silent) {
    const r = await apiFetch('/api/anon/threads');
    if (!r || r.error) return;
    anonThreads = r.threads || [];
    const badge = document.getElementById('vbAnonCount');
    if (badge) {
        badge.textContent = r.unread > 99 ? '99+' : r.unread;
        badge.classList.toggle('d-none', !r.unread);
    }
    if (activeView === 'anon' && curAnonId) {
        const th = anonThreads.find(x => x.peer === curAnonId);
        if (th && String(th.last_ts || '') !== String(_anonOpenTs || '')) {
            _anonOpenTs = th.last_ts || 0;
            refreshAnonThreadMessages();
        }
    }
    if (activeView === 'anon') {
        const nh = JSON.stringify(anonThreads);
        if (nh !== _anonListHash) { _anonListHash = nh; renderAnonList(); }
    }
}

function renderAnonList() {
    const cont = document.getElementById('chatList');
    if (!cont) return;
    if (!anonThreads.length) {
        cont.innerHTML = '<li class="anon-empty">' + t('anon_empty') + '</li>';
        return;
    }
    cont.innerHTML = '';
    anonThreads.forEach(th => {
        const li = document.createElement('li');
        li.className = 'chatlist-chat' + (curAnonId === th.peer ? ' active' : '');
        li.onclick = () => openAnonThread(th.peer);

        const av = document.createElement('div');
        av.className = 'dialog-avatar';
        av.style.background = avGrad(th.peer);
        av.textContent = (th.sender_name || '?')[0].toUpperCase();

        const info = document.createElement('div');
        info.className = 'dialog-subtitle-container';
        const row = document.createElement('div'); row.className = 'dialog-row';
        const title = document.createElement('div'); title.className = 'row-title';
        const strong = document.createElement('strong');
        strong.textContent = th.sender_name || th.peer;
        title.appendChild(strong);
        const meta = document.createElement('div'); meta.className = 'dialog-meta';
        const time = document.createElement('span'); time.className = 'dialog-time';
        time.textContent = anonTime(th.last_ts); meta.appendChild(time);
        row.append(title, meta);

        const sub = document.createElement('div'); sub.className = 'row-subtitle';
        const inner = document.createElement('span'); inner.className = 'dialog-subtitle-inner';
        inner.textContent = (th.last_dir === 'out' ? '↩ ' : '') + (th.last_text || '');
        sub.appendChild(inner);
        const ur = Number(th.unread || 0);
        if (ur > 0) {
            const b = document.createElement('span'); b.className = 'dialog-subtitle-badge';
            b.textContent = ur > 99 ? '99+' : ur; sub.appendChild(b);
        }
        info.append(row, sub);
        li.append(av, info);
        cont.appendChild(li);
    });
}

async function openAnonThread(peer) {
    if (!peer) return;
    curAnonId = peer;
    curChatId = null;
    anonTarget = 'guest';
    if (window.innerWidth <= 768) document.getElementById('sidebar').classList.add('mh');
    document.getElementById('noChat').classList.add('d-none');
    const box = document.getElementById('chatBox');
    box.classList.remove('d-none'); box.classList.add('d-flex');
    document.querySelector('.comp-wrap').classList.add('anon-mode');

    const th = anonThreads.find(x => x.peer === peer) || {};
    document.getElementById('hdrTitle').textContent = t('anon_title') + ' · ' + (th.sender_name || peer);
    document.getElementById('hdrSub').textContent =
        t('anon_owner') + ': ' + (th.owner_username ? '@' + th.owner_username : (th.owner_name || '—')) +
        ' · ' + t('anon_sender') + ': ' + (th.sender_username ? '@' + th.sender_username : peer);
    const av = document.getElementById('hdrAv');
    av.innerHTML = ''; av.style.background = avGrad(peer);
    av.textContent = (th.sender_name || '?')[0].toUpperCase();
    document.getElementById('gmodToggleBtn').style.display = 'none';
    document.getElementById('chatSearchBtn').style.display = 'none';
    document.getElementById('anonBlockBtn').style.display = 'flex';
    document.getElementById('anonDelBtn').style.display = 'flex';
    document.getElementById('anonReplyTo').textContent = th.sender_name || peer;
    document.getElementById('anonMsgIn').value = '';
    document.getElementById('anonTarget').value = 'guest';

    const msgsBox = document.getElementById('msgs');
    msgsBox.innerHTML = '<div class="anon-loading"><div class="spinner-border spinner-border-sm"></div></div>';
    const r = await apiFetch('/api/anon/thread?id=' + encodeURIComponent(peer));
    if (!r || r.error) {
        msgsBox.innerHTML = '<div class="anon-empty">' + ((r && r.error) || 'خطا') + '</div>';
        return;
    }
    renderAnonMessages(r.messages || []);
    _anonMsgsHash = JSON.stringify(r.messages || []);
    _anonOpenTs = (anonThreads.find(x => x.peer === peer) || {}).last_ts || 0;
    const t2 = anonThreads.find(x => x.peer === peer);
    if (t2) { t2.unread = 0; renderAnonList(); }
    setTimeout(() => { msgsBox.scrollTop = msgsBox.scrollHeight; }, 30);
    document.getElementById('anonMsgIn').focus();
}

// Refresh the OPEN anonymous conversation when its thread changed (a new
// message arrived while it is on screen). The thread list polling calls this;
// without it the open anon chat only refreshed when you reopened it.
var _anonMsgsHash = '';
var _anonOpenTs = 0;
async function refreshAnonThreadMessages() {
    const peer = curAnonId;
    if (!peer) return;
    const r = await apiFetch('/api/anon/thread?id=' + encodeURIComponent(peer));
    if (!r || r.error || curAnonId !== peer) return;
    const msgs = r.messages || [];
    const h = JSON.stringify(msgs);
    if (h === _anonMsgsHash) return;
    _anonMsgsHash = h;
    const box = document.getElementById('msgs');
    const atBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) < 70;
    renderAnonMessages(msgs);
    if (atBottom) box.scrollTop = box.scrollHeight;
}

function renderAnonMessages(messages) {
    const box = document.getElementById('msgs');
    box.innerHTML = '';
    if (!messages.length) {
        box.innerHTML = '<div class="anon-empty">' + t('anon_empty') + '</div>';
        return;
    }
    let lastDay = '';
    messages.forEach(m => {
        try {
            const day = new Date(m.ts).toDateString();
            if (day !== lastDay) {
                lastDay = day;
                const sep = document.createElement('div'); sep.className = 'date-sep';
                sep.textContent = dateLabel(m.ts); box.appendChild(sep);
            }
        } catch (e) {}
        const out = m.dir === 'out';
        const row = document.createElement('div');
        row.className = 'msg-row ' + (out ? 'out' : 'in');
        const bub = document.createElement('div');
        bub.className = 'bubble ' + (out ? 'b-bot' : 'b-user') + ' has-tail';
        const sn = document.createElement('div'); sn.className = 'msg-sender';
        sn.textContent = out
            ? (m.target === 'owner' ? '🖥 → ' + t('anon_owner') : '🖥 ' + t('anon_reply_guest'))
            : '📩 ' + t('anon_sender');
        bub.appendChild(sn);
        if (m.text) {
            const txt = document.createElement('div'); txt.style.whiteSpace = 'pre-wrap'; txt.textContent = m.text;
            bub.appendChild(txt);
        } else if (m.kind && m.kind !== 'text') {
            const txt = document.createElement('div'); txt.textContent = '[' + m.kind + ']'; bub.appendChild(txt);
        }
        if (m.file_id) {
            const w = document.createElement('div'); w.className = 'msg-media';
            if (m.kind === 'photo') {
                const im = document.createElement('img'); im.src = murl(m.file_id); im.loading = 'lazy';
                im.onclick = () => viewMedia(m.file_id, 'photo'); w.appendChild(im);
            } else if (m.kind === 'voice' || m.kind === 'audio') {
                const au = document.createElement('audio'); au.controls = true; au.preload = 'none'; au.src = murl(m.file_id); w.appendChild(au);
            } else if (m.kind === 'video_note' || m.kind === 'video' || m.kind === 'animation') {
                const v = document.createElement('video'); v.controls = true; v.preload = 'none'; v.src = murl(m.file_id); w.appendChild(v);
            } else {
                const a = document.createElement('a'); a.href = '#'; a.className = 'text-white';
                a.innerHTML = '<i class="bi bi-file-earmark-arrow-down"></i> دانلود';
                a.onclick = e => { e.preventDefault(); downloadFile(m.file_id, m.kind === 'sticker' ? 'sticker.webp' : 'file'); };
                w.appendChild(a);
            }
            bub.appendChild(w);
        }
        const foot = document.createElement('div'); foot.className = 'msg-foot';
        const ts = document.createElement('span'); ts.className = 'msg-time'; ts.textContent = anonTime(m.ts);
        foot.appendChild(ts); bub.appendChild(foot);
        row.appendChild(bub);
        box.appendChild(row);
    });
    applyEmojiImages(box);
}

async function sendAnonReply() {
    const ta = document.getElementById('anonMsgIn');
    const text = (ta.value || '').trim();
    if (!text || !curAnonId) return;
    const target = document.getElementById('anonTarget').value || 'guest';
    ta.value = '';
    const r = await apiFetch('/api/anon/reply', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId: curAnonId, text, target }),
    });
    if (!r || r.error) { showToast((r && r.error) || 'ارسال نشد', 'error'); ta.value = text; return; }
    await openAnonThread(curAnonId);
    loadAnonThreads(true);
}

async function anonBlockCurrent() {
    if (!curAnonId) return;
    const th = anonThreads.find(x => x.peer === curAnonId) || {};
    if (!confirm((th.sender_name || curAnonId) + ' بلاک شود؟')) return;
    await apiFetch('/api/anon/block', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: curAnonId, blocked: true }) });
    showToast('فرستنده بلاک شد', 'success');
}

async function anonDeleteCurrent() {
    if (!curAnonId) return;
    if (!confirm(t('anon_delete') + '؟')) return;
    await apiFetch('/api/anon/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: curAnonId }) });
    curAnonId = null;
    backList();
    await loadAnonThreads(true);
}

async function loadAnonLink() {
    anonLinkInfo = await apiFetch('/api/anon/link');
    renderAnonLink();
}

function renderAnonLink() {
    const box = document.getElementById('anonLinkBox');
    if (!box) return;
    const l = anonLinkInfo || {};
    const createBtn = document.getElementById('anonCreateBtn');
    if (createBtn) createBtn.classList.toggle('d-none', !!l.exists);
    if (!l.exists) {
        box.innerHTML = '<div class="pm-empty">' + t('anon_link') + ' — ' + t('anon_create') + '</div>';
        return;
    }
    box.innerHTML = '';
    const url = document.createElement('div');
    url.className = 'anon-link-url'; url.dir = 'ltr'; url.textContent = l.url || '—';
    const meta = document.createElement('div'); meta.className = 'anon-link-meta';
    meta.textContent = (l.enabled ? '✅ ' + t('anon_enable') : '⛔ ' + t('anon_disable')) +
        ' · ' + t('anon_visits') + ': ' + (l.uses || 0);
    const row = document.createElement('div'); row.className = 'd-flex gap-2 mt-2 flex-wrap';
    const mk = (label, action, cls) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'u-btn ' + (cls || '');
        b.textContent = label; b.onclick = () => anonLinkAction(action); return b;
    };
    row.append(
        mk(l.enabled ? '⛔ ' + t('anon_disable') : '✅ ' + t('anon_enable'), 'toggle'),
        mk('🔄 ' + t('anon_new_link'), 'new'),
    );
    const copy = mk('📋', 'copy'); copy.title = 'copy'; copy.onclick = () => { navigator.clipboard?.writeText(l.url || ''); showToast('کپی شد', 'success'); };
    if (l.url) row.appendChild(copy);
    box.append(url, meta, row);
}

async function anonLinkAction(action) {
    if (action === 'copy') return;
    const r = await apiFetch('/api/anon/link', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    });
    if (!r || r.error) { showToast((r && r.error) || 'خطا', 'error'); return; }
    anonLinkInfo = r;
    renderAnonLink();
}

document.addEventListener('DOMContentLoaded', () => {
    const ta = document.getElementById('anonMsgIn');
    if (ta) ta.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAnonReply(); }
    });
});

async function anonEnsureLink() {
    const r = await apiFetch('/api/anon/link', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'ensure' }),
    });
    if (!r || r.error) { showToast((r && r.error) || 'خطا', 'error'); return; }
    anonLinkInfo = r; renderAnonLink();
}
