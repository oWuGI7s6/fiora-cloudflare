export interface Env {
  CHAT: DurableObjectNamespace;
  ASSETS: Fetcher;
  ADMIN_PASSWORD?: string;
}

type User = { id: string; username: string; displayName: string; avatar: string; role: 'admin' | 'user'; passwordSalt: string; passwordHash: string; friends: string[]; createdAt: number; banned?: boolean };
type Room = { id: string; name: string; description: string; type: 'group' | 'dm'; members: string[]; createdAt: number };
type Message = { id: string; roomId: string; userId: string; username: string; avatar: string; kind: 'text' | 'image' | 'file' | 'code' | 'command'; body: string; filename?: string; createdAt: number };
type SocketMeta = { userId: string; roomId: string };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const id = () => crypto.randomUUID();
const encoder = new TextEncoder();
const toHex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((n) => n.toString(16).padStart(2, '0')).join('');
async function derive(password: string, salt: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return toHex(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: encoder.encode(salt), iterations: 120000, hash: 'SHA-256' }, key, 256));
}
const safeUser = ({ id: userId, username, displayName, avatar, role, friends, banned }: User) => ({ id: userId, username, displayName, avatar, role, friends, banned: !!banned });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return env.CHAT.get(env.CHAT.idFromName('fiora-chat')).fetch(request);
    if (url.pathname === '/admin') return Response.redirect(new URL('/admin.html', request.url), 302);
    return env.ASSETS.fetch(request);
  },
};

export class ChatRoom {
  constructor(private state: DurableObjectState, private env: Env) {}
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      const token = url.searchParams.get('token') || '';
      const roomId = url.searchParams.get('room') || '';
      const user = await this.userForToken(token);
      if (!user || user.banned || !(await this.roomMember(roomId, user.id))) return json({ error: '未授权或账号已被封禁' }, 401);
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ userId: user.id, roomId } satisfies SocketMeta);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    try { return await this.route(request, url); }
    catch (error) { return json({ error: error instanceof Error ? error.message : 'Unexpected error' }, 500); }
  }
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return;
    let data: { type?: string };
    try { data = JSON.parse(message); } catch { return; }
    const meta = socket.deserializeAttachment() as SocketMeta | null;
    if (data.type === 'ping') { socket.send(JSON.stringify({ type: 'pong' })); return; }
    if (data.type === 'typing' && meta) this.broadcast(meta.roomId, { type: 'typing', userId: meta.userId }, meta.userId);
  }
  webSocketClose(socket: WebSocket) { socket.close(); }
  webSocketError(socket: WebSocket) { socket.close(); }

  private async get<T>(key: string, fallback: T): Promise<T> { return (await this.state.storage.get<T>(key)) ?? fallback; }
  private users() { return this.get<User[]>('users', []); }
  private rooms() { return this.get<Room[]>('rooms', [{ id: 'welcome', name: '广场', description: '欢迎来到 Fiora Cloudflare 聊天室', type: 'group', members: [], createdAt: Date.now() }]); }
  private async saveRooms(rooms: Room[]) { await this.state.storage.put('rooms', rooms); }
  private async userForToken(token: string): Promise<User | null> {
    if (!token) return null;
    const sessions = await this.get<Record<string, string>>('sessions', {});
    const userId = sessions[token];
    return userId ? (await this.users()).find((u) => u.id === userId) || null : null;
  }
  private token(request: Request) { return (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''); }
  private async auth(request: Request): Promise<User | null> { return this.userForToken(this.token(request)); }
  private async adminAuth(request: Request): Promise<User | null> {
    const token = this.token(request);
    const adminSessions = await this.get<Record<string, string>>('adminSessions', {});
    const userId = adminSessions[token];
    if (!userId) return null;
    return (await this.users()).find((u) => u.id === userId && !u.banned) || null;
  }
  private async roomMember(roomId: string, userId: string) {
    const room = (await this.rooms()).find((r) => r.id === roomId);
    return !!room && (room.type === 'dm' ? room.members.includes(userId) : room.members.length === 0 || room.members.includes(userId));
  }
  private async route(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const body = request.method === 'GET' || request.method === 'DELETE' ? {} : await request.json().catch(() => ({})) as Record<string, unknown>;
    if (path === '/api/register' && request.method === 'POST') {
      const username = String(body.username || '').trim().toLowerCase(); const password = String(body.password || '');
      if (!/^[a-z0-9_]{3,20}$/.test(username)) return json({ error: '用户名需为 3–20 位字母、数字或下划线' }, 400);
      if (password.length < 8 || password.length > 128) return json({ error: '密码长度需为 8–128 位' }, 400);
      const users = await this.users(); if (users.some((u) => u.username === username)) return json({ error: '用户名已被使用' }, 409);
      const salt = id(); const user: User = { id: id(), username, displayName: String(body.displayName || username).slice(0, 32), avatar: `https://api.dicebear.com/9.x/notionists/svg?seed=${encodeURIComponent(username)}`, role: users.length ? 'user' : 'admin', passwordSalt: salt, passwordHash: await derive(password, salt), friends: [], createdAt: Date.now() };
      users.push(user); await this.state.storage.put('users', users);
      const token = id() + id(); const sessions = await this.get<Record<string, string>>('sessions', {}); sessions[token] = user.id; await this.state.storage.put('sessions', sessions);
      const rooms = await this.rooms(); const welcome = rooms.find((r) => r.id === 'welcome'); if (welcome && !welcome.members.includes(user.id)) welcome.members.push(user.id); await this.saveRooms(rooms);
      return json({ token, user: safeUser(user) }, 201);
    }
    if (path === '/api/login' && request.method === 'POST') {
      const username = String(body.username || '').trim().toLowerCase(); const user = (await this.users()).find((u) => u.username === username);
      if (!user || user.banned || await derive(String(body.password || ''), user.passwordSalt) !== user.passwordHash) return json({ error: user?.banned ? '账号已被封禁' : '用户名或密码不正确' }, 401);
      const token = id() + id(); const sessions = await this.get<Record<string, string>>('sessions', {}); sessions[token] = user.id; await this.state.storage.put('sessions', sessions); return json({ token, user: safeUser(user) });
    }
    const user = await this.auth(request);
    if (!user || user.banned) return json({ error: user?.banned ? '账号已被封禁' : '请先登录' }, 401);
    if (path === '/api/me') return json({ user: safeUser(user) });
    if (path === '/api/logout' && request.method === 'POST') {
      const token = this.token(request); const sessions = await this.get<Record<string, string>>('sessions', {}); delete sessions[token]; await this.state.storage.put('sessions', sessions);
      const admins = await this.get<Record<string, string>>('adminSessions', {}); delete admins[token]; await this.state.storage.put('adminSessions', admins); return json({ ok: true });
    }
    if (path === '/api/rooms' && request.method === 'GET') return json({ rooms: (await this.rooms()).filter((r) => r.type === 'group' && (r.members.length === 0 || r.members.includes(user.id))) });
    if (path === '/api/discover' && request.method === 'GET') return json({ rooms: (await this.rooms()).filter((r) => r.type === 'group') });
    if (path === '/api/groups' && request.method === 'POST') {
      const name = String(body.name || '').trim().slice(0, 48); if (!name) return json({ error: '请输入群组名称' }, 400);
      const rooms = await this.rooms(); const room: Room = { id: id(), name, description: String(body.description || '').slice(0, 160), type: 'group', members: [user.id], createdAt: Date.now() }; rooms.push(room); await this.saveRooms(rooms); return json({ room }, 201);
    }
    const joinMatch = path.match(/^\/api\/rooms\/([^/]+)\/join$/);
    if (joinMatch && request.method === 'POST') { const rooms = await this.rooms(); const room = rooms.find((r) => r.id === joinMatch[1] && r.type === 'group'); if (!room) return json({ error: '群组不存在' }, 404); if (!room.members.includes(user.id)) room.members.push(user.id); await this.saveRooms(rooms); return json({ room }); }
    const messagesMatch = path.match(/^\/api\/rooms\/([^/]+)\/messages$/);
    if (messagesMatch) {
      const roomId = messagesMatch[1]; const rooms = await this.rooms(); const room = rooms.find((r) => r.id === roomId);
      if (!room || !(room.type === 'group' ? (room.members.length === 0 || room.members.includes(user.id)) : room.members.includes(user.id))) return json({ error: '无权访问该聊天室' }, 403);
      const key = `messages:${roomId}`;
      if (request.method === 'GET') return json({ messages: (await this.get<Message[]>(key, [])).slice(-100) });
      if (request.method === 'POST') {
        const text = String(body.body || '').slice(0, 1_000_000); if (!text.trim()) return json({ error: '消息不能为空' }, 400);
        const kind = ['text', 'image', 'file', 'code', 'command'].includes(String(body.kind)) ? String(body.kind) as Message['kind'] : 'text';
        const message: Message = { id: id(), roomId, userId: user.id, username: user.displayName, avatar: user.avatar, kind, body: text, filename: String(body.filename || '').slice(0, 160), createdAt: Date.now() };
        const messages = await this.get<Message[]>(key, []); messages.push(message); await this.state.storage.put(key, messages.slice(-500));
        // The sender already receives the POST response; broadcasting to them too produced duplicate messages.
        this.broadcast(roomId, { type: 'message', message }, user.id); return json({ message }, 201);
      }
    }
    if (path === '/api/friends' && request.method === 'GET') { const users = await this.users(); return json({ friends: user.friends.map((fid) => users.find((u) => u.id === fid)).filter((u): u is User => !!u && !u.banned).map(safeUser) }); }
    if (path === '/api/friends' && request.method === 'POST') {
      const username = String(body.username || '').trim().toLowerCase(); const users = await this.users(); const friend = users.find((u) => u.username === username && !u.banned); if (!friend) return json({ error: '没有找到这个用户' }, 404); if (friend.id === user.id) return json({ error: '不能添加自己' }, 400);
      if (!user.friends.includes(friend.id)) user.friends.push(friend.id); if (!friend.friends.includes(user.id)) friend.friends.push(user.id); await this.state.storage.put('users', users); return json({ friend: safeUser(friend) }, 201);
    }
    if (path === '/api/dm' && request.method === 'POST') {
      const friendId = String(body.userId || ''); if (!user.friends.includes(friendId)) return json({ error: '请先添加好友' }, 400);
      const rooms = await this.rooms(); let room = rooms.find((r) => r.type === 'dm' && r.members.includes(user.id) && r.members.includes(friendId));
      if (!room) { const other = (await this.users()).find((u) => u.id === friendId); room = { id: id(), name: other?.displayName || '私聊', description: '一对一私密聊天', type: 'dm', members: [user.id, friendId], createdAt: Date.now() }; rooms.push(room); await this.saveRooms(rooms); }
      return json({ room });
    }
    if (path === '/api/profile' && request.method === 'PATCH') {
      const users = await this.users(); const target = users.find((u) => u.id === user.id)!; if (typeof body.displayName === 'string') target.displayName = body.displayName.trim().slice(0, 32) || target.username; if (typeof body.avatar === 'string' && body.avatar.length < 2048) target.avatar = body.avatar; await this.state.storage.put('users', users); return json({ user: safeUser(target) });
    }
    if (path === '/api/admin/login' && request.method === 'POST') {
      if (!this.env.ADMIN_PASSWORD) return json({ error: '服务端尚未配置 ADMIN_PASSWORD' }, 503);
      const supplied = encoder.encode(String(body.password || '')); const expected = encoder.encode(this.env.ADMIN_PASSWORD);
      let mismatch = supplied.length ^ expected.length; for (let i = 0; i < Math.max(supplied.length, expected.length); i++) mismatch |= (supplied[i] || 0) ^ (expected[i] || 0);
      if (mismatch !== 0) return json({ error: '管理员密码不正确' }, 401);
      const adminToken = id() + id(); const adminSessions = await this.get<Record<string, string>>('adminSessions', {}); adminSessions[adminToken] = user.id; await this.state.storage.put('adminSessions', adminSessions); return json({ token: adminToken });
    }
    if (path.startsWith('/api/admin/')) return this.adminRoute(request, url, body);
    return json({ error: 'Not found' }, 404);
  }
  private async adminRoute(request: Request, url: URL, body: Record<string, unknown>): Promise<Response> {
    const admin = await this.adminAuth(request); if (!admin) return json({ error: '请先使用管理员密码登录' }, 401);
    const path = url.pathname;
    if (path === '/api/admin/logout' && request.method === 'POST') { const sessions = await this.get<Record<string, string>>('adminSessions', {}); delete sessions[this.token(request)]; await this.state.storage.put('adminSessions', sessions); return json({ ok: true }); }
    if (path === '/api/admin/users' && request.method === 'GET') return json({ users: (await this.users()).map(safeUser) });
    if (path === '/api/admin/messages' && request.method === 'GET') {
      const rooms = await this.rooms(); const messages: Message[] = [];
      for (const room of rooms) messages.push(...(await this.get<Message[]>(`messages:${room.id}`, [])).map((m) => ({ ...m, roomName: room.name } as Message & { roomName: string })));
      messages.sort((a, b) => b.createdAt - a.createdAt); return json({ messages: messages.slice(0, 300), rooms: rooms.map(({ id: roomId, name }) => ({ id: roomId, name })) });
    }
    const userMatch = path.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (userMatch && request.method === 'DELETE') {
      const targetId = userMatch[1]; if (targetId === admin.id) return json({ error: '不能删除当前管理员账号' }, 400);
      const users = await this.users(); const target = users.find((u) => u.id === targetId); if (!target) return json({ error: '用户不存在' }, 404);
      await this.state.storage.put('users', users.filter((u) => u.id !== targetId));
      const sessions = await this.get<Record<string, string>>('sessions', {}); for (const [token, uid] of Object.entries(sessions)) if (uid === targetId) delete sessions[token]; await this.state.storage.put('sessions', sessions);
      const admins = await this.get<Record<string, string>>('adminSessions', {}); for (const [token, uid] of Object.entries(admins)) if (uid === targetId) delete admins[token]; await this.state.storage.put('adminSessions', admins);
      const rooms = await this.rooms(); for (const room of rooms) room.members = room.members.filter((uid) => uid !== targetId); await this.saveRooms(rooms);
      for (const room of rooms) { const key = `messages:${room.id}`; const messages = await this.get<Message[]>(key, []); await this.state.storage.put(key, messages.filter((m) => m.userId !== targetId)); }
      for (const socket of this.state.getWebSockets()) { const meta = socket.deserializeAttachment() as SocketMeta | null; if (meta?.userId === targetId) socket.close(4001, 'Account deleted'); }
      return json({ ok: true });
    }
    const banMatch = path.match(/^\/api\/admin\/users\/([^/]+)\/ban$/);
    if (banMatch && request.method === 'POST') {
      const targetId = banMatch[1]; if (targetId === admin.id) return json({ error: '不能封禁当前管理员账号' }, 400);
      const users = await this.users(); const target = users.find((u) => u.id === targetId); if (!target) return json({ error: '用户不存在' }, 404);
      target.banned = body.banned !== false; await this.state.storage.put('users', users);
      if (target.banned) { const sessions = await this.get<Record<string, string>>('sessions', {}); for (const [token, uid] of Object.entries(sessions)) if (uid === targetId) delete sessions[token]; await this.state.storage.put('sessions', sessions); for (const socket of this.state.getWebSockets()) { const meta = socket.deserializeAttachment() as SocketMeta | null; if (meta?.userId === targetId) socket.close(4001, 'Account banned'); } }
      return json({ user: safeUser(target) });
    }
    const messageMatch = path.match(/^\/api\/admin\/messages\/([^/]+)\/([^/]+)$/);
    if (messageMatch && request.method === 'DELETE') {
      const roomId = messageMatch[1]; const messageId = messageMatch[2]; const key = `messages:${roomId}`; const messages = await this.get<Message[]>(key, []); const next = messages.filter((m) => m.id !== messageId); if (next.length === messages.length) return json({ error: '消息不存在' }, 404);
      await this.state.storage.put(key, next); this.broadcast(roomId, { type: 'message-deleted', messageId }); return json({ ok: true });
    }
    return json({ error: 'Not found' }, 404);
  }
  private broadcast(roomId: string, data: unknown, exceptUser?: string) {
    const encoded = JSON.stringify(data);
    for (const socket of this.state.getWebSockets()) { const meta = socket.deserializeAttachment() as SocketMeta | null; if (meta?.roomId === roomId && meta.userId !== exceptUser) { try { socket.send(encoded); } catch { socket.close(); } } }
  }
}
