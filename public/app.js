const $ = (selector) => document.querySelector(selector);
const state = {
  token: localStorage.getItem('fiora-token'),
  user: null,
  rooms: [],
  friends: [],
  room: null,
  socket: null,
  messages: [],
  authMode: 'login',
  typingTimer: null,
  search: '',
};

const html = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove('show'), 2500);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || '请求失败');
  return data;
}

// Render a deliberately small Markdown subset. Text is escaped before markup is
// generated, and links are restricted to http(s) and mailto to prevent HTML injection.
function renderMarkdown(source = '') {
  const codeBlocks = [];
  let text = String(source).replace(/\r\n?/g, '\n').replace(/```([^\n]*)\n([\s\S]*?)\n```/g, (_, language, code) => {
    const index = codeBlocks.push(`<pre><code${language.trim() ? ` class="language-${html(language.trim().slice(0, 30))}"` : ''}>${html(code)}</code></pre>`) - 1;
    return `\nFioraCodeBlock${index}Token\n`;
  });

  text = html(text);
  const inlineCode = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const index = inlineCode.push(`<code>${code}</code>`) - 1;
    return `FioraInlineCode${index}Token`;
  });
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (match, label, escapedUrl) => {
    const url = escapedUrl.replace(/&amp;/g, '&');
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return match;
      return `<a href="${html(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    } catch { return match; }
  });
  text = text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  const lines = text.split('\n');
  const output = [];
  let paragraph = [];
  let listType = '';
  const flushParagraph = () => {
    if (paragraph.length) output.push(`<p>${paragraph.join('<br>')}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (listType) output.push(`</${listType}>`);
    listType = '';
  };

  for (const line of lines) {
    const codeToken = line.match(/^FioraCodeBlock(\d+)Token$/);
    if (codeToken) {
      flushParagraph(); closeList(); output.push(codeBlocks[Number(codeToken[1])]); continue;
    }
    if (!line.trim()) { flushParagraph(); closeList(); continue; }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph(); closeList(); const level = heading[1].length;
      output.push(`<h${level}>${heading[2]}</h${level}>`); continue;
    }
    const quote = line.match(/^&gt;\s?(.*)$/);
    if (quote) { flushParagraph(); closeList(); output.push(`<blockquote>${quote[1]}</blockquote>`); continue; }
    const listItem = line.match(/^\s*([-*]|\d+\.)\s+(.+)$/);
    if (listItem) {
      flushParagraph(); const nextType = /^\d/.test(listItem[1]) ? 'ol' : 'ul';
      if (listType !== nextType) { closeList(); output.push(`<${nextType}>`); listType = nextType; }
      output.push(`<li>${listItem[2]}</li>`); continue;
    }
    closeList(); paragraph.push(line);
  }
  flushParagraph(); closeList();
  return output.join('').replace(/FioraInlineCode(\d+)Token/g, (_, index) => inlineCode[Number(index)] || '');
}

function setAuthMode(mode) {
  state.authMode = mode;
  const registering = mode === 'register';
  $('#authEyebrow').textContent = registering ? '开始连接' : '欢迎回来';
  $('#authTitle').textContent = registering ? '创建你的空间' : '登录你的空间';
  $('#authHint').textContent = registering ? '设置账号信息，加入 Fiora 聊天。' : '输入账号密码，继续和大家聊天。';
  $('#authSubmit').innerHTML = registering ? '创建账号 <span>→</span>' : '登录 <span>→</span>';
  $('#displayNameLabel').classList.toggle('hidden', !registering);
  $('#switchCopy').textContent = registering ? '已经有账号？' : '还没有账号？';
  $('#authSwitch').textContent = registering ? '去登录' : '创建一个';
  $('#authPassword').autocomplete = registering ? 'new-password' : 'current-password';
}

$('#authSwitch').onclick = () => setAuthMode(state.authMode === 'login' ? 'register' : 'login');
$('#authForm').onsubmit = async (event) => {
  event.preventDefault();
  const button = $('#authSubmit');
  button.disabled = true;
  button.textContent = '请稍候…';
  try {
    const result = await api(`/api/${state.authMode}`, {
      method: 'POST',
      body: JSON.stringify({
        username: $('#authUsername').value,
        password: $('#authPassword').value,
        displayName: $('#authDisplayName').value,
      }),
    });
    state.token = result.token;
    state.user = result.user;
    localStorage.setItem('fiora-token', state.token);
    await showApp();
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; setAuthMode(state.authMode); }
};

async function boot() {
  if (!state.token) { $('#authView').classList.remove('hidden'); return; }
  try { const { user } = await api('/api/me'); state.user = user; await showApp(); }
  catch { localStorage.removeItem('fiora-token'); state.token = null; $('#authView').classList.remove('hidden'); }
}

async function showApp() {
  $('#authView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#profileName').textContent = state.user.displayName || state.user.username;
  setAvatar($('#profileAvatar'), state.user.avatar, state.user.displayName);
  setAvatar($('#myAvatar'), state.user.avatar, state.user.displayName);
  await refreshLists();
  if (!state.room) await selectRoom(state.rooms[0] || null);
}

function setAvatar(element, source, label) {
  if (source) element.innerHTML = `<img class="avatar-img" src="${html(source)}" alt="">`;
  else element.textContent = (label || 'F').slice(0, 1).toUpperCase();
}

async function refreshLists() {
  const [rooms, friends] = await Promise.all([api('/api/rooms'), api('/api/friends')]);
  state.rooms = rooms.rooms;
  state.friends = friends.friends;
  renderNav();
}

function renderNav() {
  const query = state.search.toLowerCase();
  $('#roomList').innerHTML = state.rooms
    .filter((room) => `${room.name} ${room.description}`.toLowerCase().includes(query))
    .map((room) => `<div class="nav-item ${state.room?.id === room.id ? 'active' : ''}" data-room="${html(room.id)}"><span class="nav-symbol">#</span><span>${html(room.name)}</span></div>`)
    .join('') || '<div class="empty-state">还没有群组</div>';
  $('#friendList').innerHTML = state.friends
    .filter((friend) => `${friend.displayName} ${friend.username}`.toLowerCase().includes(query))
    .map((friend) => `<div class="nav-item" data-friend="${html(friend.id)}"><span class="nav-symbol">◉</span><span>${html(friend.displayName || friend.username)}</span></div>`)
    .join('') || '<div class="empty-state">添加好友开始私聊</div>';
  document.querySelectorAll('[data-room]').forEach((element) => element.onclick = () => selectRoom(state.rooms.find((room) => room.id === element.dataset.room)));
  document.querySelectorAll('[data-friend]').forEach((element) => element.onclick = () => openDm(element.dataset.friend));
}

async function selectRoom(room) {
  if (!room) return;
  state.room = room;
  renderNav();
  $('#roomTitle').textContent = room.name;
  $('#roomSubtitle').textContent = room.type === 'dm' ? '一对一私聊' : room.description || '群组聊天';
  $('#roomIcon').textContent = room.type === 'dm' ? '◉' : '#';
  if (state.socket) { state.socket.onclose = null; state.socket.close(); state.socket = null; }
  try {
    const { messages } = await api(`/api/rooms/${encodeURIComponent(room.id)}/messages`);
    if (state.room?.id !== room.id) return;
    state.messages = messages;
    renderMessages();
    connectSocket(room.id);
  } catch (error) { toast(error.message); }
}

async function openDm(userId) {
  try { const { room } = await api('/api/dm', { method: 'POST', body: JSON.stringify({ userId }) }); await selectRoom(room); }
  catch (error) { toast(error.message); }
}

function connectSocket(roomId) {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${scheme}//${location.host}/ws?token=${encodeURIComponent(state.token)}&room=${encodeURIComponent(roomId)}`);
  state.socket = socket;
  socket.onmessage = (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === 'message' && data.message) {
      appendMessage(data.message);
      if (document.hidden && data.message.userId !== state.user.id) notify(data.message);
    }
    if (data.type === 'message-deleted') {
      state.messages = state.messages.filter((message) => message.id !== data.messageId);
      renderMessages();
    }
    if (data.type === 'typing' && data.userId !== state.user.id) {
      $('#typingIndicator').textContent = '有人正在输入…';
      clearTimeout(state.typingTimer);
      state.typingTimer = setTimeout(() => { $('#typingIndicator').textContent = ''; }, 1800);
    }
  };
  socket.onclose = () => {
    if (state.room?.id === roomId && state.token) setTimeout(() => {
      if (state.room?.id === roomId) connectSocket(roomId);
    }, 4000);
  };
}

function appendMessage(message) {
  if (state.messages.some((item) => item.id === message.id)) return;
  state.messages.push(message);
  renderMessages(true);
}

function renderMessages(scroll = false) {
  const list = $('#messageList');
  if (!state.messages.length) {
    list.innerHTML = '<div class="welcome-card"><div class="welcome-spark">✦</div><h2>每一次对话，都是新的开始。</h2><p>发一条消息，和大家打个招呼吧。</p></div>';
    return;
  }
  list.innerHTML = state.messages
    .filter((message) => !state.search || message.body.toLowerCase().includes(state.search.toLowerCase()))
    .map((message) => {
      const mine = message.userId === state.user.id;
      let body;
      if (message.kind === 'image') body = `<img src="${html(message.body)}" alt="图片" loading="lazy">`;
      else if (message.kind === 'file') body = `<a class="file-link" href="${html(message.body)}" download="${html(message.filename || 'download')}">⇩ ${html(message.filename || '下载文件')}</a>`;
      else body = renderMarkdown(message.kind === 'command' && message.body.startsWith('/me ') ? `✧ ${message.body.slice(4)}` : message.body);
      return `<article class="message-row ${mine ? 'mine' : ''}"><div class="message-avatar">${message.avatar ? `<img class="avatar-img" src="${html(message.avatar)}" alt="">` : html(message.username.slice(0, 1))}</div><div class="message-content"><div class="message-meta"><span class="message-name">${html(message.username)}</span><span class="message-time">${new Date(message.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span></div><div class="bubble">${body}</div></div></article>`;
    }).join('');
  if (scroll || state.messages.length) list.scrollTop = list.scrollHeight;
}

async function sendMessage(body, kind = 'text', filename = '') {
  if (!state.room || !body.trim()) return;
  try {
    const { message } = await api(`/api/rooms/${encodeURIComponent(state.room.id)}/messages`, {
      method: 'POST', body: JSON.stringify({ body, kind, filename }),
    });
    appendMessage(message);
    $('#messageInput').value = '';
    $('#messageInput').style.height = 'auto';
  } catch (error) { toast(error.message); }
}

$('#sendBtn').onclick = sendFromInput;
$('#messageInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendFromInput(); }
  else if (state.socket?.readyState === 1) state.socket.send(JSON.stringify({ type: 'typing' }));
});
$('#messageInput').addEventListener('input', (event) => {
  event.target.style.height = 'auto';
  event.target.style.height = `${Math.min(event.target.scrollHeight, 130)}px`;
});
function sendFromInput() { const text = $('#messageInput').value.trim(); if (text) sendMessage(text, text.startsWith('/') ? 'command' : 'text'); }

$('#createGroup').onclick = () => openModal('<h2>创建群组</h2><p class="muted">邀请大家加入一个新的对话空间。</p><form id="groupForm" class="modal-form"><label>群组名称<input name="name" required maxlength="48" placeholder="例如：设计灵感"></label><label>介绍<textarea name="description" maxlength="160" placeholder="这个群组聊些什么？"></textarea></label><button class="primary-btn">创建群组</button></form>');
$('#modalContent').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const values = Object.fromEntries(new FormData(form));
  try {
    if (form.id === 'groupForm') {
      const { room } = await api('/api/groups', { method: 'POST', body: JSON.stringify(values) });
      closeModal(); await refreshLists(); await selectRoom(room); toast('群组创建成功');
    } else if (form.id === 'friendForm') {
      const { friend } = await api('/api/friends', { method: 'POST', body: JSON.stringify(values) });
      closeModal(); await refreshLists(); toast(`已添加 ${friend.displayName}`);
    } else if (form.id === 'profileForm') {
      const { user } = await api('/api/profile', { method: 'PATCH', body: JSON.stringify(values) });
      state.user = user; $('#profileName').textContent = user.displayName;
      setAvatar($('#profileAvatar'), user.avatar, user.displayName); setAvatar($('#myAvatar'), user.avatar, user.displayName);
      closeModal(); toast('个人资料已更新');
    }
  } catch (error) { toast(error.message); }
});

$('#discoverBtn').onclick = async () => {
  try {
    const { rooms } = await api('/api/discover');
    openModal(`<h2>发现群组</h2><p class="muted">浏览社区中的公开群组。</p><div class="modal-list">${rooms.map((room) => `<div class="modal-list-item"><div><b># ${html(room.name)}</b><small>${html(room.description || '公开群组')} · ${room.members.length} 位成员</small></div><button data-join="${html(room.id)}">${room.members.includes(state.user.id) ? '已加入' : '加入'}</button></div>`).join('') || '<div class="empty-state">暂时没有群组</div>'}</div>`);
    document.querySelectorAll('[data-join]').forEach((button) => button.onclick = async () => {
      try { const { room } = await api(`/api/rooms/${encodeURIComponent(button.dataset.join)}/join`, { method: 'POST' }); await refreshLists(); closeModal(); await selectRoom(room); toast('已加入群组'); }
      catch (error) { toast(error.message); }
    });
  } catch (error) { toast(error.message); }
};
$('#addFriendBtn').onclick = () => openModal('<h2>添加好友</h2><p class="muted">输入对方的 Fiora 用户名。</p><form id="friendForm" class="modal-form"><label>用户名<input name="username" required placeholder="例如：alex_01"></label><button class="primary-btn">添加好友</button></form>');
function openModal(content) { $('#modalContent').innerHTML = content; $('#modalLayer').classList.remove('hidden'); }
function closeModal() { $('#modalLayer').classList.add('hidden'); }
$('#modalClose').onclick = closeModal;
$('#modalLayer').onclick = (event) => { if (event.target.id === 'modalLayer') closeModal(); };

$('#openSettings').onclick = $('#profileMenu').onclick = () => openModal(`<h2>个人设置</h2><p class="muted">完善资料和聊天空间。</p><form id="profileForm" class="modal-form"><label>显示昵称<input name="displayName" maxlength="32" value="${html(state.user.displayName || '')}"></label><label>头像图片 URL<input name="avatar" value="${html(state.user.avatar || '')}" placeholder="https://..."></label><button class="primary-btn">保存资料</button></form><div class="settings-grid" style="margin-top:20px"><label>主题颜色<input id="themeColor" type="color" value="${localStorage.getItem('fiora-accent') || '#7065e8'}"></label><div class="settings-actions"><a class="secondary-btn" href="/admin">管理员控制台</a><button class="secondary-btn" id="logoutBtn" type="button">退出登录</button></div></div>`);
$('#modalContent').addEventListener('input', (event) => {
  if (event.target.id !== 'themeColor') return;
  const color = event.target.value;
  document.documentElement.style.setProperty('--accent', color);
  document.documentElement.style.setProperty('--accent-soft', hexToRgba(color, .12));
  localStorage.setItem('fiora-accent', color);
});
$('#modalContent').addEventListener('click', async (event) => {
  if (event.target.id !== 'logoutBtn') return;
  try { await api('/api/logout', { method: 'POST' }); } catch { /* clear local session regardless */ }
  localStorage.removeItem('fiora-token');
  state.token = null;
  location.reload();
});

$('#notifyToggle').onclick = async () => {
  if (!('Notification' in window)) { toast('浏览器不支持桌面通知'); return; }
  const permission = await Notification.requestPermission();
  localStorage.setItem('fiora-notify', permission === 'granted');
  toast(permission === 'granted' ? '桌面通知已开启' : '通知权限未开启');
};
function notify(message) {
  if (localStorage.getItem('fiora-notify') === 'true' && 'Notification' in window && Notification.permission === 'granted') {
    new Notification(message.username, { body: message.kind === 'text' ? message.body : '发送了一条消息' });
  }
}
$('#searchInput').oninput = (event) => { state.search = event.target.value; renderNav(); };
$('#searchMessages').onclick = () => {
  const query = prompt('搜索当前聊天消息');
  if (query === null) return;
  state.search = query;
  renderMessages();
  $('#searchInput').value = '';
};
document.querySelectorAll('[data-rail]').forEach((button) => button.onclick = () => {
  if (button.dataset.rail === 'friends') $('#addFriendBtn').click();
  else if (innerWidth < 620) $('#appView').classList.toggle('show-sidebar');
});

$('#attachBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = (event) => {
  const file = event.target.files[0];
  if (!file) return;
  if (file.size > 700000) { toast('文件不能超过 700 KB'); event.target.value = ''; return; }
  const reader = new FileReader();
  reader.onload = () => sendMessage(String(reader.result), file.type.startsWith('image/') ? 'image' : 'file', file.name);
  reader.readAsDataURL(file);
  event.target.value = '';
};

function hexToRgba(hex, alpha) {
  const number = parseInt(hex.replace('#', ''), 16);
  return `rgba(${number >> 16},${(number >> 8) & 255},${number & 255},${alpha})`;
}
function applyPrefs() {
  const color = localStorage.getItem('fiora-accent');
  if (color) {
    document.documentElement.style.setProperty('--accent', color);
    document.documentElement.style.setProperty('--accent-soft', hexToRgba(color, .12));
  }
}
applyPrefs();
boot();
