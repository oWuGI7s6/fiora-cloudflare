export interface Env {
    CHAT: DurableObjectNamespace;
    ASSETS: Fetcher;
}

type User = { id: string; username: string; displayName: string; avatar: string; role: 'admin' | 'user'; passwordSalt: string; passwordHash: string; friends: string[]; createdAt: number };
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
const safeUser = ({ id: userId, username, displayName, avatar, role, friends }: User) => ({ id: userId, username, displayName, avatar, role, friends });

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname.startsWith('/api/') || url.pathname === '/ws') {
            return env.CHAT.get(env.CHAT.idFromName('fiora-chat')).fetch(request);
        }
        return env.ASSETS.fetch(request);
    },
};

export class ChatRoom {
    private state: DurableObjectState;
    constructor(state: DurableObjectState) { this.state = state; }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === '/ws') {
            if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
            const token = url.searchParams.get('token') || '';
            const roomId = url.searchParams.get('room') || '';
            const user = await this.userForToken(token);
            if (!user || !(await this.roomMember(roomId, user.id))) return json({ error: 'Unauthorized' }, 401);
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
    private async users(): Promise<User[]> { return this.get<User[]>('users', []); }
    private async rooms(): Promise<Room[]> { return this.get<Room[]>('rooms', [{ id: 'welcome', name: '广场', description: '欢迎来到 Fiora Cloudflare 聊天室', type: 'group', members: [], createdAt: Date.now() }]); }
    private async saveRooms(rooms: Room[]) { await this.state.storage.put('rooms', rooms); }
    private async userForToken(token: string): Promise<User | null> {
        if (!token) return null;
        const sessions = await this.get<Record<string, string>>('sessions', {});
        const userId = sessions[token];
        return userId ? (await this.users()).find((u) => u.id === userId) || null : null;
    }
    private async auth(request: Request): Promise<User | null> {
        return this.userForToken((request.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''));
    }
    private async roomMember(roomId: string, userId: string) {
        const room = (await this.rooms()).find((r) => r.id === roomId);
        return !!room && (room.type === 'dm' ? room.members.includes(userId) : room.members.length === 0 || room.members.includes(userId));
    }
    private async route(request: Request, url: URL): Promise<Response> {
        const path = url.pathname;
        const body = request.method === 'GET' ? {} : await request.json().catch(() => ({})) as Record<string, unknown>;
        if (path === '/api/register' && request.method === 'POST') {
            const username = String(body.username || '').trim().toLowerCase();
            const password = String(body.password || '');
            if (!/^[a-z0-9_]{3,20}$/.test(username)) return json({ error: '用户名需为 3–20 位字母、数字或下划线' }, 400);
            if (password.length < 8 || password.length > 128) return json({ error: '密码长度需为 8–128 位' }, 400);
            const users = await this.users();
            if (users.some((u) => u.username === username)) return json({ error: '用户名已被使用' }, 409);
            const salt = crypto.randomUUID();
            const user: User = { id: id(), username, displayName: String(body.displayName || username).slice(0, 32), avatar: `https://api.dicebear.com/9.x/notionists/svg?seed=${encodeURIComponent(username)}`, role: users.length ? 'user' : 'admin', passwordSalt: salt, passwordHash: await derive(password, salt), friends: [], createdAt: Date.now() };
            users.push(user); await this.state.storage.put('users', users);
            const token = crypto.randomUUID() + crypto.randomUUID();
            const sessions = await this.get<Record<string, string>>('sessions', {}); sessions[token] = user.id; await this.state.storage.put('sessions', sessions);
            const rooms = await this.rooms(); const welcome = rooms.find((r) => r.id === 'welcome'); if (welcome && !welcome.members.includes(user.id)) welcome.members.push(user.id); await this.saveRooms(rooms);
            return json({ token, user: safeUser(user) }, 201);
        }
        if (path === '/api/login' && request.method === 'POST') {
            const username = String(body.username || '').trim().toLowerCase();
            const user = (await this.users()).find((u) => u.username === username);
            if (!user || await derive(String(body.password || ''), user.passwordSalt) !== user.passwordHash) return json({ error: '用户名或密码不正确' }, 401);
            const token = crypto.randomUUID() + crypto.randomUUID(); const sessions = await this.get<Record<string, string>>('sessions', {}); sessions[token] = user.id; await this.state.storage.put('sessions', sessions);
            return json({ token, user: safeUser(user) });
        }
        const user = await this.auth(request);
        if (!user) return json({ error: '请先登录' }, 401);
        if (path === '/api/me') return json({ user: safeUser(user) });
        if (path === '/api/logout' && request.method === 'POST') { const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''); const sessions = await this.get<Record<string, string>>('sessions', {}); delete sessions[token]; await this.state.storage.put('sessions', sessions); return json({ ok: true }); }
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
                const messages = await this.get<Message[]>(key, []); messages.push(message); await this.state.storage.put(key, messages.slice(-500)); this.broadcast(roomId, { type: 'message', message }); return json({ message }, 201);
            }
        }
        if (path === '/api/friends' && request.method === 'GET') { const users = await this.users(); return json({ friends: user.friends.map((fid) => users.find((u) => u.id === fid)).filter((u): u is User => !!u).map(safeUser) }); }
        if (path === '/api/friends' && request.method === 'POST') {
            const username = String(body.username || '').trim().toLowerCase(); const users = await this.users(); const friend = users.find((u) => u.username === username); if (!friend) return json({ error: '没有找到这个用户' }, 404); if (friend.id === user.id) return json({ error: '不能添加自己' }, 400);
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
        if (path === '/api/admin/users' && request.method === 'GET') { if (user.role !== 'admin') return json({ error: '需要管理员权限' }, 403); return json({ users: (await this.users()).map(safeUser) }); }
        if (path === '/api/admin/users' && request.method === 'PATCH') { if (user.role !== 'admin') return json({ error: '需要管理员权限' }, 403); const targetId = String(body.userId || ''); if (targetId === user.id) return json({ error: '不能修改自己的角色' }, 400); const users = await this.users(); const target = users.find((u) => u.id === targetId); if (!target) return json({ error: '用户不存在' }, 404); target.role = body.role === 'admin' ? 'admin' : 'user'; await this.state.storage.put('users', users); return json({ user: safeUser(target) }); }
        return json({ error: 'Not found' }, 404);
    }
    private broadcast(roomId: string, data: unknown, exceptUser?: string) {
        const encoded = JSON.stringify(data);
        for (const socket of this.state.getWebSockets()) { const meta = socket.deserializeAttachment() as SocketMeta | null; if (meta?.roomId === roomId && meta.userId !== exceptUser) { try { socket.send(encoded); } catch { socket.close(); } } }
    }
}
