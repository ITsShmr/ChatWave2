const express  = require('express');
const http     = require('http');
const { Server } = require('socket.io');
const path     = require('path');
const crypto   = require('crypto');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  pingTimeout:  60000,
  pingInterval: 25000,
  cors: { origin: '*' },
  maxHttpBufferSize: 10e6  // 10MB for images
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '10mb' }));

/* ─── CONFIG ──────────────────────────────────────────── */
const ADMIN_CODE   = process.env.ADMIN_CODE || 'CHATWAVE-ADMIN-2025';
const MAX_HISTORY  = 150;
const COLORS       = ['#7c6dfa','#f0507e','#43d9a2','#ffd166','#e056fd','#fd9644','#45aaf2','#ff5e57','#00c9a7','#a29bfe'];
const ROLES        = { ADMIN:'admin', MOD:'moderator', MEMBER:'member', MUTED:'muted' };
const ROLE_RANK    = { admin:100, moderator:50, member:10, muted:0 };

/* ─── In-Memory Store ─────────────────────────────────── */
const guildServers    = new Map();
const serverChannels  = new Map();
const serverMessages  = new Map();
const serverVoiceRooms= new Map();
const serverUserRoles = new Map();
const serverMutedMap  = new Map();
const serverBannedMap = new Map();
const users           = new Map();
const inviteCodes     = new Map();
const accountStore    = new Map(); // username_lower -> { username, passwordHash, hint, color }

function hashPass(p) {
  return crypto.createHash('sha256').update(p + 'cw_salt_2025').digest('hex');
}

/* ─── Account REST ──────────────────────────────────── */
app.post('/api/account/check', (req, res) => {
  const { username } = req.body || {};
  if (!username) return res.json({ exists: false });
  const acc = accountStore.get(username.trim().toLowerCase());
  if (!acc) return res.json({ exists: false });
  res.json({ exists: true, hint: acc.hint || '' });
});

app.post('/api/account/register', (req, res) => {
  const { username, password, hint, color } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'missing' });
  const key = username.trim().toLowerCase();
  if (accountStore.has(key)) return res.status(409).json({ error: 'exists' });
  accountStore.set(key, { username: username.trim(), passwordHash: hashPass(password), hint: (hint||'').substring(0,50), color: color || COLORS[0] });
  res.json({ ok: true });
});

app.post('/api/account/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'missing' });
  const acc = accountStore.get(username.trim().toLowerCase());
  if (!acc) return res.status(404).json({ error: 'notfound' });
  if (acc.passwordHash !== hashPass(password)) return res.status(401).json({ error: 'wrong' });
  res.json({ ok: true, color: acc.color, username: acc.username });
});

/* ─── Create a server helper ─────────────────────────── */
function createGuildServer(name, description, ownerName = 'System') {
  const id = crypto.randomUUID();
  const inviteCode = crypto.randomBytes(6).toString('hex');
  const srv = { id, name, description, ownerName, createdAt: Date.now(), inviteCode };
  guildServers.set(id, srv);
  inviteCodes.set(inviteCode, id);
  serverChannels.set(id, new Map());
  serverMessages.set(id, new Map());
  serverVoiceRooms.set(id, new Map());
  serverUserRoles.set(id, new Map());
  serverMutedMap.set(id, new Set());
  serverBannedMap.set(id, new Set());

  const textChs = [
    { name:'عام',    topic:'مرحبًا بالجميع!' },
    { name:'تقنية',  topic:'نقاشات تقنية وبرمجية' },
    { name:'ألعاب',  topic:'كل ما يخص الألعاب' },
    { name:'موسيقى', topic:'شارك موسيقاك المفضلة' },
    { name:'عشوائي', topic:'أي شيء يخطر ببالك' },
  ];
  const voiceChs = [{ name:'صوت عام' }, { name:'ألعاب صوتي' }, { name:'موسيقى صوتي' }];

  const chMap = serverChannels.get(id);
  const msgMap = serverMessages.get(id);
  const vrMap  = serverVoiceRooms.get(id);

  textChs.forEach((c,i) => {
    const cid = crypto.randomUUID();
    chMap.set(cid, { id:cid, name:c.name, type:'text', topic:c.topic||'', order:i, createdBy:'system', createdAt:Date.now() });
    msgMap.set(cid, []);
  });
  voiceChs.forEach((c,i) => {
    const cid = crypto.randomUUID();
    chMap.set(cid, { id:cid, name:c.name, type:'voice', topic:'', order:100+i, createdBy:'system', createdAt:Date.now() });
    vrMap.set(cid, new Set());
  });
  return srv;
}

const defaultServer = createGuildServer('ChatWave العام', 'السيرفر الرئيسي للجميع', 'System');
console.log(`\n🌐 Default server invite: ${defaultServer.inviteCode}`);

/* ─── REST API ────────────────────────────────────────── */
app.get('/api/invite/:code', (req, res) => {
  const serverId = inviteCodes.get(req.params.code);
  if (!serverId) return res.status(404).json({ error: 'رمز الدعوة غير صحيح' });
  const srv = guildServers.get(serverId);
  if (!srv) return res.status(404).json({ error: 'السيرفر غير موجود' });
  const memberCount = [...users.values()].filter(u => u.serverId === serverId).length;
  res.json({ id:srv.id, name:srv.name, description:srv.description, ownerName:srv.ownerName, memberCount, inviteCode: srv.inviteCode });
});

app.get('/api/servers', (req, res) => {
  res.json([...guildServers.values()].map(srv => ({ ...srv, memberCount: [...users.values()].filter(u => u.serverId === srv.id).length })));
});

app.get('/api/stats', (req, res) => {
  res.json({ onlineUsers: users.size, servers: guildServers.size });
});

/* ─── Helpers ─────────────────────────────────────────── */
const getChannelList = (sid) => [...(serverChannels.get(sid)?.values() || [])].sort((a,b)=>a.order-b.order);
const getUserRole = (sid, username) => serverUserRoles.get(sid)?.get(username) || ROLES.MEMBER;

function broadcastChannels(serverId) {
  io.to(`srv:${serverId}`).emit('channels-update', getChannelList(serverId));
}

function broadcastVoiceRoom(serverId, channelId) {
  const room = serverVoiceRooms.get(serverId)?.get(channelId);
  if (!room) return;
  const muted = serverMutedMap.get(serverId);
  const members = [];
  room.forEach(sid => {
    const u = users.get(sid);
    if (u) members.push({ id:sid, username:u.username, color:u.color, isMicMuted:u.isMicMuted, isDeafened:u.isDeafened, serverMuted:muted?.has(u.username), isScreenSharing:u.isScreenSharing||false });
  });
  io.to(`srv:${serverId}`).emit('voice-room-update', { channelId, members });
}

function broadcastOnlineUsers(serverId) {
  const muted = serverMutedMap.get(serverId);
  const online = [];
  users.forEach(u => {
    if (u.serverId === serverId) online.push({ id:u.id, username:u.username, color:u.color, role:getUserRole(serverId,u.username), serverMuted:muted?.has(u.username) });
  });
  io.to(`srv:${serverId}`).emit('online-users', online);
}

/* ─── Socket Logic ──────────────────────────────────── */
io.on('connection', (socket) => {
  const me = () => users.get(socket.id);

  socket.on('join-server', ({ username, color, inviteCode, serverId }) => {
    let sid = serverId;
    if (inviteCode) sid = inviteCodes.get(inviteCode) || sid;
    if (!sid || !guildServers.has(sid)) sid = defaultServer.id;
    if (serverBannedMap.get(sid)?.has(username)) { socket.emit('banned'); socket.disconnect(); return; }

    const role = getUserRole(sid, username);
    users.set(socket.id, { id:socket.id, username, color:color||COLORS[Math.floor(Math.random()*COLORS.length)], role, serverId:sid, channelId:null, voiceChannelId:null, isMicMuted:false, isDeafened:false, isScreenSharing:false });

    socket.join(`srv:${sid}`);
    socket.emit('server-joined', { server:guildServers.get(sid), channels:getChannelList(sid), role, isMuted:serverMutedMap.get(sid)?.has(username) });
    broadcastOnlineUsers(sid);
  });

  socket.on('create-server', ({ name, description }) => {
    const user = me();
    if (!user || !name?.trim()) return;
    const srv = createGuildServer(name.trim().substring(0,48), description?.trim().substring(0,128)||'', user.username);
    serverUserRoles.get(srv.id).set(user.username, ROLES.ADMIN);
    socket.emit('server-created', { server:srv, channels:getChannelList(srv.id), inviteCode:srv.inviteCode });
  });

  socket.on('switch-server', ({ inviteCode, serverId }) => {
    const user = me();
    if (!user) return;
    let sid = serverId;
    if (inviteCode) sid = inviteCodes.get(inviteCode) || sid;
    if (!sid || !guildServers.has(sid)) { socket.emit('error-msg','السيرفر غير موجود'); return; }
    if (serverBannedMap.get(sid)?.has(user.username)) { socket.emit('error-msg','أنت محظور'); return; }

    const oldSid = user.serverId;
    socket.leave(`srv:${oldSid}`);
    if (user.channelId) socket.leave(`ch:${user.channelId}`);
    leaveVoice(socket);
    broadcastOnlineUsers(oldSid);

    const role = getUserRole(sid, user.username);
    user.serverId=sid; user.channelId=null; user.voiceChannelId=null; user.role=role;
    socket.join(`srv:${sid}`);
    socket.emit('server-joined', { server:guildServers.get(sid), channels:getChannelList(sid), role, isMuted:serverMutedMap.get(sid)?.has(user.username) });
    broadcastOnlineUsers(sid);
  });

  socket.on('join-channel', ({ channelId }) => {
    const user = me();
    if (!user) return;
    const ch = serverChannels.get(user.serverId)?.get(channelId);
    if (!ch || ch.type !== 'text') return;
    if (user.channelId) socket.leave(`ch:${user.channelId}`);
    user.channelId = channelId;
    socket.join(`ch:${channelId}`);
    const history = serverMessages.get(user.serverId)?.get(channelId) || [];
    socket.emit('history', { channelId, messages: history });
  });

  socket.on('message', ({ channelId, text, replyTo }) => {
    const user = me();
    if (!user || !text?.trim() || serverMutedMap.get(user.serverId)?.has(user.username)) return;
    const ch = serverChannels.get(user.serverId)?.get(channelId);
    if (!ch || ch.type !== 'text') return;
    const msg = { id:crypto.randomUUID(), channelId, username:user.username, color:user.color, role:getUserRole(user.serverId,user.username), text:text.trim().substring(0,2000), time:new Date().toLocaleTimeString('ar',{hour:'2-digit',minute:'2-digit'}), timestamp:Date.now(), replyTo:replyTo||null, reactions:{}, type:'text' };
    const msgArr = serverMessages.get(user.serverId)?.get(channelId) || [];
    msgArr.push(msg);
    if (msgArr.length > MAX_HISTORY) msgArr.shift();
    serverMessages.get(user.serverId)?.set(channelId, msgArr);
    io.to(`ch:${channelId}`).emit('message', msg);
  });

  socket.on('image-message', ({ channelId, imageData, replyTo }) => {
    const user = me();
    if (!user || !imageData || serverMutedMap.get(user.serverId)?.has(user.username)) return;
    const ch = serverChannels.get(user.serverId)?.get(channelId);
    if (!ch || ch.type !== 'text') return;
    if (!imageData.startsWith('data:image/')) return;
    if (imageData.length > 7*1024*1024) { socket.emit('error-msg','حجم الصورة كبير جداً'); return; }
    const msg = { id:crypto.randomUUID(), channelId, username:user.username, color:user.color, role:getUserRole(user.serverId,user.username), text:'', imageData, time:new Date().toLocaleTimeString('ar',{hour:'2-digit',minute:'2-digit'}), timestamp:Date.now(), replyTo:replyTo||null, reactions:{}, type:'image' };
    const msgArr = serverMessages.get(user.serverId)?.get(channelId) || [];
    msgArr.push(msg);
    if (msgArr.length > MAX_HISTORY) msgArr.shift();
    serverMessages.get(user.serverId)?.set(channelId, msgArr);
    io.to(`ch:${channelId}`).emit('message', msg);
  });

  socket.on('react', ({ channelId, msgId, emoji }) => {
    const user = me();
    if (!user) return;
    const arr = serverMessages.get(user.serverId)?.get(channelId) || [];
    const msg = arr.find(m=>m.id===msgId);
    if (!msg) return;
    if (!msg.reactions[emoji]) msg.reactions[emoji]=[];
    const idx = msg.reactions[emoji].indexOf(user.username);
    if (idx===-1) msg.reactions[emoji].push(user.username); else msg.reactions[emoji].splice(idx,1);
    if (msg.reactions[emoji].length===0) delete msg.reactions[emoji];
    io.to(`ch:${channelId}`).emit('reaction-update',{msgId,reactions:msg.reactions});
  });

  socket.on('typing', ({ channelId, isTyping }) => {
    const user = me();
    if (!user) return;
    socket.to(`ch:${channelId}`).emit('typing', { username:user.username, isTyping });
  });

  socket.on('delete-msg', ({ channelId, msgId }) => {
    const user = me();
    if (!user) return;
    const arr = serverMessages.get(user.serverId)?.get(channelId) || [];
    const idx = arr.findIndex(m=>m.id===msgId);
    if (idx===-1) return;
    const msg = arr[idx];
    const myRole = getUserRole(user.serverId, user.username);
    if (msg.username !== user.username && ROLE_RANK[myRole] < 50) return;
    arr.splice(idx,1);
    io.to(`ch:${channelId}`).emit('msg-deleted',{msgId});
  });

  /* VOICE */
  socket.on('join-voice', ({ channelId }) => {
    const user = me();
    if (!user) return;
    const ch = serverChannels.get(user.serverId)?.get(channelId);
    if (!ch || ch.type !== 'voice') return;
    if (user.voiceChannelId) {
      const prev = serverVoiceRooms.get(user.serverId)?.get(user.voiceChannelId);
      if (prev) { prev.delete(socket.id); broadcastVoiceRoom(user.serverId, user.voiceChannelId); }
      socket.leave(`vc:${user.voiceChannelId}`);
      socket.to(`vc:${user.voiceChannelId}`).emit('peer-disconnected', socket.id);
    }
    user.voiceChannelId = channelId; user.isScreenSharing = false;
    if (!serverVoiceRooms.get(user.serverId).has(channelId)) serverVoiceRooms.get(user.serverId).set(channelId, new Set());
    serverVoiceRooms.get(user.serverId).get(channelId).add(socket.id);
    socket.join(`vc:${channelId}`);
    const peers = [];
    serverVoiceRooms.get(user.serverId).get(channelId).forEach(sid => { if(sid!==socket.id) peers.push(sid); });
    socket.emit('voice-peers', { channelId, peers });
    broadcastVoiceRoom(user.serverId, channelId);
  });

  socket.on('leave-voice', () => leaveVoice(socket));
  socket.on('offer',  ({to,offer})     => io.to(to).emit('offer',  {from:socket.id,offer}));
  socket.on('answer', ({to,answer})    => io.to(to).emit('answer', {from:socket.id,answer}));
  socket.on('ice',    ({to,candidate}) => io.to(to).emit('ice',    {from:socket.id,candidate}));

  // Screen share signaling
  socket.on('screen-offer',  ({to,offer})     => io.to(to).emit('screen-offer',  {from:socket.id,offer}));
  socket.on('screen-answer', ({to,answer})    => io.to(to).emit('screen-answer', {from:socket.id,answer}));
  socket.on('screen-ice',    ({to,candidate}) => io.to(to).emit('screen-ice',    {from:socket.id,candidate}));
  socket.on('screen-started', () => {
    const user = me();
    if (!user || !user.voiceChannelId) return;
    user.isScreenSharing = true;
    socket.to(`vc:${user.voiceChannelId}`).emit('peer-screen-started', socket.id);
    broadcastVoiceRoom(user.serverId, user.voiceChannelId);
  });
  socket.on('screen-stopped', () => {
    const user = me();
    if (!user) return;
    user.isScreenSharing = false;
    if (user.voiceChannelId) {
      socket.to(`vc:${user.voiceChannelId}`).emit('peer-screen-stopped', socket.id);
      broadcastVoiceRoom(user.serverId, user.voiceChannelId);
    }
  });

  socket.on('voice-state', ({ isMicMuted, isDeafened, isScreenSharing }) => {
    const user = me();
    if (!user || !user.voiceChannelId) return;
    user.isMicMuted = isMicMuted; user.isDeafened = isDeafened;
    if (isScreenSharing !== undefined) user.isScreenSharing = isScreenSharing;
    broadcastVoiceRoom(user.serverId, user.voiceChannelId);
  });

  /* ADMIN */
  socket.on('admin-login', ({ code }) => {
    if (code !== ADMIN_CODE) { socket.emit('admin-denied'); return; }
    const user = me();
    if (!user) return;
    serverUserRoles.get(user.serverId)?.set(user.username, ROLES.ADMIN);
    user.role = ROLES.ADMIN;
    socket.emit('admin-granted', { role: ROLES.ADMIN });
    broadcastOnlineUsers(user.serverId);
  });

  socket.on('set-role', ({ targetUsername, role }) => {
    const user = me();
    if (!user) return;
    const myRole = getUserRole(user.serverId, user.username);
    if (ROLE_RANK[myRole] <= ROLE_RANK[getUserRole(user.serverId, targetUsername)]) return;
    if (!Object.values(ROLES).includes(role)) return;
    serverUserRoles.get(user.serverId)?.set(targetUsername, role);
    io.to(`srv:${user.serverId}`).emit('role-changed', { username:targetUsername, role });
    broadcastOnlineUsers(user.serverId);
  });

  socket.on('server-mute', ({ targetUsername, mute }) => {
    const user = me();
    if (!user || ROLE_RANK[getUserRole(user.serverId,user.username)] < 50) return;
    const muted = serverMutedMap.get(user.serverId);
    if (mute) muted?.add(targetUsername); else muted?.delete(targetUsername);
    users.forEach((u,sid) => { if(u.username===targetUsername&&u.serverId===user.serverId) io.to(sid).emit('you-are-muted',mute); });
    broadcastOnlineUsers(user.serverId);
  });

  socket.on('kick-user', ({ targetUsername }) => {
    const user = me();
    if (!user || ROLE_RANK[getUserRole(user.serverId,user.username)] < 50) return;
    users.forEach((u,sid) => { if(u.username===targetUsername&&u.serverId===user.serverId) { io.to(sid).emit('kicked','تم طردك'); io.sockets.sockets.get(sid)?.disconnect(); } });
  });

  socket.on('ban-user', ({ targetUsername }) => {
    const user = me();
    if (!user || ROLE_RANK[getUserRole(user.serverId,user.username)] < 100) return;
    serverBannedMap.get(user.serverId)?.add(targetUsername);
    users.forEach((u,sid) => { if(u.username===targetUsername&&u.serverId===user.serverId) { io.to(sid).emit('banned'); io.sockets.sockets.get(sid)?.disconnect(); } });
  });

  socket.on('create-channel', ({ name, type, topic }) => {
    const user = me();
    if (!user || ROLE_RANK[getUserRole(user.serverId,user.username)] < 50 || !name?.trim()) return;
    const id = crypto.randomUUID();
    const ch = { id, name:name.trim().substring(0,32), type:type==='voice'?'voice':'text', topic:topic?.trim()||'', order:Date.now(), createdBy:user.username, createdAt:Date.now() };
    serverChannels.get(user.serverId)?.set(id, ch);
    if (ch.type==='text') serverMessages.get(user.serverId)?.set(id,[]);
    else serverVoiceRooms.get(user.serverId)?.set(id, new Set());
    broadcastChannels(user.serverId);
  });

  socket.on('delete-channel', ({ channelId }) => {
    const user = me();
    if (!user || ROLE_RANK[getUserRole(user.serverId,user.username)] < 100) return;
    serverChannels.get(user.serverId)?.delete(channelId);
    serverMessages.get(user.serverId)?.delete(channelId);
    serverVoiceRooms.get(user.serverId)?.delete(channelId);
    broadcastChannels(user.serverId);
  });

  socket.on('edit-channel', ({ channelId, name, topic }) => {
    const user = me();
    if (!user || ROLE_RANK[getUserRole(user.serverId,user.username)] < 50) return;
    const ch = serverChannels.get(user.serverId)?.get(channelId);
    if (!ch) return;
    if (name?.trim()) ch.name = name.trim().substring(0,32);
    if (topic !== undefined) ch.topic = topic.trim();
    broadcastChannels(user.serverId);
  });

  socket.on('disconnect', () => {
    const user = me();
    if (!user) return;
    leaveVoice(socket);
    const sid = user.serverId;
    users.delete(socket.id);
    broadcastOnlineUsers(sid);
  });
});

function leaveVoice(socket) {
  const user = users.get(socket.id);
  if (!user || !user.voiceChannelId) return;
  const cid = user.voiceChannelId;
  const room = serverVoiceRooms.get(user.serverId)?.get(cid);
  if (room) { room.delete(socket.id); broadcastVoiceRoom(user.serverId, cid); }
  socket.leave(`vc:${cid}`);
  socket.to(`vc:${cid}`).emit('peer-disconnected', socket.id);
  user.voiceChannelId = null; user.isScreenSharing = false;
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n✅ ChatWave Nexus — http://localhost:${PORT}`);
  console.log(`🔐 Admin Code: ${ADMIN_CODE}`);
  console.log(`🌐 Default: http://localhost:${PORT}/join/${defaultServer.inviteCode}\n`);
});
