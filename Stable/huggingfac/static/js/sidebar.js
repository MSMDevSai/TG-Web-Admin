function switchView(v) {
    activeView = v;
    document.querySelectorAll('.view-btn').forEach(b => b.classList.toggle('active', b.dataset.view === v));
    // Leaving a normal chat for the anonymous tab must not leave its
    // composer/chat view half-open.
    if (v === 'anon') {
        if (curChatId && typeof backList === 'function') backList();
        curAnonId = null;
        document.querySelector('.comp-wrap')?.classList.remove('anon-mode');
        document.getElementById('noChat')?.classList.remove('d-none');
        document.getElementById('chatBox')?.classList.add('d-none');
        loadAnonThreads(true);
    } else if (curAnonId) {
        curAnonId = null;
        document.querySelector('.comp-wrap')?.classList.remove('anon-mode');
        backList();
    }
    lastChatsHash = '';
    if (v === 'anon') renderAnonList();
    else renderChatList(allChats);
}

function setTab(t) {
    activeTab = t;
    document.querySelectorAll('.ftab').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
    lastChatsHash = '';
    renderChatList(allChats);
}

// Custom folder chips live next to the built-in tabs. They are stored per
// account (GET/POST /api/folders) and chats are tagged in the chat index.
var customFolders = [];

async function loadFolders() {
    const r = await apiFetch('/api/folders');
    if (!r || r.error) return;
    customFolders = r.folders || [];
    renderFolderChips();
}

function renderFolderChips() {
    const host = document.querySelector('.folder-tabs');
    if (!host) return;
    host.querySelectorAll('.ftab.folder-custom').forEach(el => el.remove());
    let plus = document.getElementById('folderAdd');
    if (!plus) {
        plus = document.createElement('div');
        plus.className = 'ftab'; plus.id = 'folderAdd'; plus.textContent = '+';
        plus.title = t('folder_new');
        plus.onclick = newFolderDialog;
        host.appendChild(plus);
    }
    customFolders.forEach(f => {
        const d = document.createElement('div');
        d.className = 'ftab folder-custom' + (activeTab === f.id ? ' active' : '');
        d.dataset.tab = f.id;
        d.textContent = f.name;
        const cnt = document.createElement('span'); cnt.className = 'cnt';
        cnt.textContent = (allChats || []).filter(c => c.folder === f.id).length;
        d.appendChild(cnt);
        d.onclick = () => setTab(f.id);
        d.oncontextmenu = e => { e.preventDefault(); folderMenu(f); };
        host.insertBefore(d, plus);
    });
    plus.title = t('folder_new');
}

async function newFolderDialog() {
    const name = prompt(t('folder_name') + ':');
    if (!name || !name.trim()) return;
    const r = await apiFetch('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim() }) });
    if (!r || r.error) { showToast((r && r.error) || 'خطا', 'error'); return; }
    customFolders = r.folders || [];
    renderFolderChips();
    lastChatsHash = '';
    renderChatList(allChats);
}

function folderMenu(f) {
    const name = prompt(t('folder_name') + ':', f.name);
    if (name === null) return;
    if (!name.trim()) {
        if (!confirm('حذف پوشهٔ «' + f.name + '»؟')) return;
        apiFetch('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete: f.id }) }).then(r => {
            if (r && !r.error) { customFolders = r.folders || []; if (activeTab === f.id) activeTab = 'all'; renderFolderChips(); lastChatsHash = ''; renderChatList(allChats); }
        });
        return;
    }
    apiFetch('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: f.id, name: name.trim() }) }).then(r => {
        if (r && !r.error) { customFolders = r.folders || []; renderFolderChips(); lastChatsHash = ''; renderChatList(allChats); }
    });
}
