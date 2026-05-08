const express  = require('express');
const http     = require('http');
const { Server } = require('socket.io');
const path     = require('path');
const crypto   = require('crypto');
const Database = require('better-sqlite3');
const fs       = require('fs');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  pingTimeout:  60000,
  pingInterval: 25000,
  cors: { origin: '*' },
  maxHttpBufferSize: 10e6
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '10mb' }));

/* ─── CONFIG ─────────────────────────────────────── */
const ADMIN_CODE  = process.env.ADMIN_CODE || 'CHATWAVE-ADMIN-2025';
const MAX_HISTORY = 150;
const COLORS      = ['#7c6dfa','#f0507e','#43d9a2','#ffd166','#e056fd','#fd9644','#45aaf2','#ff5e57','#00c9a7','#a29bfe'];
const ROLES       = { ADMIN:'admin', MOD:'moderator', MEMBER:'member', MUTED:'muted' };
const ROLE_RANK   = { admin:100, moderator:50, member:10, muted:0 };

/* ─── قاعدة البيانات SQLite ──────────────────────── */
const DB_DIR  = process.env.DB_PATH || __dirname;
const DB_FILE = path.join(DB_DIR, 'chatwave.db');
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    username_lower TEXT PRIMARY KEY,
    username       TEXT NOT NULL,
    password_hash  TEXT NOT NULL,
    hint           TEXT DEFAULT '',
    color          TEXT DEFAULT '#7c6dfa',
    created_at     INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS guild_servers (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    description  TEXT DEFAULT '',
    owner_name   TEXT DEFAULT 'System',
    invite_code  TEXT UNIQUE NOT NULL,
    created_at   INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS channels (
    id         TEXT PRIMARY KEY,
    server_id  TEXT NOT NULL,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL DEFAULT 'text',
    topic      TEXT DEFAULT '',
    ord        INTEGER DEFAULT 0,
    created_by TEXT DEFAULT 'system',
    created_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY(server_id) REFERENCES guild_servers(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS messages (
    id          TEXT PRIMARY KEY,
    channel_id  TEXT NOT NULL,
    server_id   TEXT NOT NULL,
    username    TEXT NOT NULL,
    color       TEXT DEFAULT '#7c6dfa',
    role        TEXT DEFAULT 'member',
    text        TEXT DEFAULT '',
    image_data  TEXT DEFAULT '',
    type        TEXT DEFAULT 'text',
    reply_to    TEXT DEFAULT NULL,
    reactions   TEXT DEFAULT '{}',
    time_str    TEXT DEFAULT '',
    timestamp   INTEGER DEFAULT (unixepoch()*1000),
    FOREIGN KEY(channel_id) REFERENCES channels(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS user_roles (
    server_id TEXT NOT NULL,
    username  TEXT NOT NULL,
    role      TEXT NOT NULL DEFAULT 'member',
    PRIMARY KEY(server_id, username)
  );
  CREATE TABLE IF NOT EXISTS banned_users (
    server_id TEXT NOT NULL,
    username  TEXT NOT NULL,
    PRIMARY KEY(server_id, username)
  );
  CREATE TABLE IF NOT EXISTS muted_users (
    server_id TEXT NOT NULL,
    username  TEXT NOT NULL,
    PRIMARY KEY(server_id, username)
  );
  CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, timestamp);
  CREATE INDEX IF NOT EXISTS idx_channels_server  ON channels(server_id, ord);
`);

/* ─── Prepared Statements ────────────────────────── */
const stmts = {
  accGet:    db.prepare('SELECT * FROM accounts WHERE username_lower = ?'),
  accInsert: db.prepare('INSERT INTO accounts(username_lower,username,password_hash,hint,color) VALUES(?,?,?,?,?)'),
  srvGet:    db.prepare('SELECT * FROM guild_servers WHERE id = ?'),
  srvAll:    db.prepare('SELECT * FROM guild_servers'),
  srvInsert: db.prepare('INSERT INTO guild_servers(id,name,description,owner_name,invite_code) VALUES(?,?,?,?,?)'),
  srvByCode: db.prepare('SELECT id FROM guild_servers WHERE invite_code = ?'),
  chGet:     db.prepare('SELECT * FROM channels WHERE id = ?'),
  chBySrv:   db.prepare('SELECT * FROM channels WHERE server_id = ? ORDER BY ord'),
  chInsert:  db.prepare('INSERT INTO channels(id,server_id,name,type,topic,ord,created_by) VALUES(?,?,?,?,?,?,?)'),
  chUpdate:  db.prepare('UPDATE channels SET name=?, topic=? WHERE id=?'),
  chDelete:  db.prepare('DELETE FROM channels WHERE id=?'),
  msgsByCh:  db.prepare('SELECT * FROM messages WHERE channel_id = ? ORDER BY timestamp DESC LIMIT ?'),
  msgGet:    db.prepare('SELECT * FROM messages WHERE id = ?'),
  msgInsert: db.prepare('INSERT INTO messages(id,channel_id,server_id,username,color,role,text,image_data,type,reply_to,reactions,time_str,timestamp) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'),
  msgUpdate: db.prepare('UPDATE messages SET reactions=? WHERE id=?'),
  msgDelete: db.prepare('DELETE FROM messages WHERE id=?'),
  msgCount:  db.prepare('SELECT COUNT(*) as cnt FROM messages WHERE channel_id=?'),
  msgOldest: db.prepare('SELECT id FROM messages WHERE channel_id=? ORDER BY timestamp ASC LIMIT 1'),
  roleGet:   db.prepare('SELECT role FROM user_roles WHERE server_id=? AND username=?'),
  roleSet:   db.prepare('INSERT OR REPLACE INTO user_roles(server_id,username,role) VALUES(?,?,?)'),
  banCheck:  db.prepare('SELECT 1 FROM banned_users WHERE server_id=? AND username=?'),
  banAdd:    db.prepare('INSERT OR IGNORE INTO banned_users(server_id,username) VALUES(?,?)'),
  muteCheck: db.prepare('SELECT 1 FROM muted_users WHERE server_id=? AND username=?'),
  muteAdd:   db.prepare('INSERT OR IGNORE INTO muted_users(server_id,username) VALUES(?,?)'),
  muteDel:   db.prepare('DELETE FROM muted_users WHERE server_id=? AND username=?'),
};

/* ─── Helpers ────────────────────────────────────── */
const hashPass     = p => crypto.createHash('sha256').update(p+'cw_salt_2025').digest('hex');
const getUserRole  = (sid,u) => stmts.roleGet.get(sid,u)?.role || ROLES.MEMBER;
const isBanned     = (sid,u) => !!stmts.banCheck.get(sid,u);
const isMuted      = (sid,u) => !!stmts.muteCheck.get(sid,u);
const getChannelList = sid => stmts.chBySrv.all(sid).map(ch=>({
  id:ch.id, name:ch.name, type:ch.type, topic:ch.topic,
  order:ch.ord, createdBy:ch.created_by, createdAt:ch.created_at*1000
}));
const getHistory = chId => stmts.msgsByCh.all(chId, MAX_HISTORY).reverse().map(m=>({
  id:m.id, channelId:m.channel_id, username:m.username, color:m.color,
  role:m.role, text:m.text, imageData:m.image_data||undefined,
  type:m.type, replyTo:m.reply_to||null,
  reactions:JSON.parse(m.reactions||'{}'), time:m.time_str, timestamp:m.timestamp
}));

function saveMessage(msg) {
  stmts.msgInsert.run(
    msg.id, msg.channelId, msg.serverId, msg.username, msg.color,
    msg.role, msg.text||'', msg.imageData||'', msg.type||'text',
    msg.replyTo||null, JSON.stringify(msg.reactions||{}), msg.time, msg.timestamp
  );
  const cnt = stmts.msgCount.get(msg.channelId).cnt;
  if (cnt > MAX_HISTORY) {
    const oldest = stmts.msgOldest.get(msg.channelId);
    if (oldest) stmts.msgDelete.run(oldest.id);
  }
}

function broadcastChannels(sid)    { io.to(`srv:${sid}`).emit('channels-update', getChannelList(sid)); }
function broadcastOnlineUsers(sid) {
  const online = [];
  users.forEach(u => {
    if (u.serverId===sid) online.push({
      id:u.id, username:u.username, color:u.color,
      role:getUserRole(sid,u.username), serverMuted:isMuted(sid,u.username)
    });
  });
  io.to(`srv:${sid}`).emit('online-users', online);
}
function broadcastVoiceRoom(sid, chId) {
  const room = voiceRooms.get(`${sid}:${chId}`);
  if (!room) return;
  const members = [];
  room.forEach(s => {
    const u = users.get(s);
    if (u) members.push({
      id:s, username:u.username, color:u.color,
      isMicMuted:u.isMicMuted, isDeafened:u.isDeafened,
      serverMuted:isMuted(sid,u.username), isScreenSharing:u.isScreenSharing||false
    });
  });
  io.to(`srv:${sid}`).emit('voice-room-update', { channelId:chId, members });
}

/* ─── In-Memory (active users + voice only) ─────── */
const users      = new Map();
const voiceRooms = new Map();

/* ─── Default Server ─────────────────────────────── */
function createGuildServer(name, description, ownerName='System') {
  const id = crypto.randomUUID();
  const inviteCode = crypto.randomBytes(6).toString('hex');
  stmts.srvInsert.run(id, name, description, ownerName, inviteCode);
  [
    {n:'عام',t:'مرحبًا بالجميع!',i:0},{n:'تقنية',t:'نقاشات تقنية وبرمجية',i:1},
    {n:'ألعاب',t:'كل ما يخص الألعاب',i:2},{n:'موسيقى',t:'شارك موسيقاك المفضلة',i:3},{n:'عشوائي',t:'أي شيء يخطر ببالك',i:4}
  ].forEach(c => stmts.chInsert.run(crypto.randomUUID(),id,c.n,'text',c.t,c.i,'system'));
  [
    {n:'صوت عام',i:100},{n:'ألعاب صوتي',i:101},{n:'موسيقى صوتي',i:102}
  ].forEach(c => stmts.chInsert.run(crypto.randomUUID(),id,c.n,'voice','',c.i,'system'));
  return stmts.srvGet.get(id);
}

let defaultServer = stmts.srvAll.all()[0];
if (!defaultServer) defaultServer = createGuildServer('ChatWave العام','السيرفر الرئيسي للجميع','System');
console.log(`\n🌐 Default invite: ${defaultServer.invite_code}`);

/* ─── REST API ───────────────────────────────────── */
app.post('/api/account/check', (req,res) => {
  const { username } = req.body||{};
  if (!username) return res.json({exists:false});
  const acc = stmts.accGet.get(username.trim().toLowerCase());
  res.json(acc ? {exists:true,hint:acc.hint||''} : {exists:false});
});
app.post('/api/account/register', (req,res) => {
  const {username,password,hint,color} = req.body||{};
  if (!username||!password) return res.status(400).json({error:'missing'});
  const key = username.trim().toLowerCase();
  if (stmts.accGet.get(key)) return res.status(409).json({error:'exists'});
  stmts.accInsert.run(key,username.trim(),hashPass(password),(hint||'').substring(0,50),color||COLORS[0]);
  res.json({ok:true});
});
app.post('/api/account/login', (req,res) => {
  const {username,password} = req.body||{};
  if (!username||!password) return res.status(400).json({error:'missing'});
  const acc = stmts.accGet.get(username.trim().toLowerCase());
  if (!acc) return res.status(404).json({error:'notfound'});
  if (acc.password_hash !== hashPass(password)) return res.status(401).json({error:'wrong'});
  res.json({ok:true,color:acc.color,username:acc.username});
});
app.get('/api/invite/:code', (req,res) => {
  const row = stmts.srvByCode.get(req.params.code);
  if (!row) return res.status(404).json({error:'رمز الدعوة غير صحيح'});
  const srv = stmts.srvGet.get(row.id);
  const memberCount = [...users.values()].filter(u=>u.serverId===srv.id).length;
  res.json({id:srv.id,name:srv.name,description:srv.description,ownerName:srv.owner_name,memberCount,inviteCode:srv.invite_code});
});
app.get('/api/servers', (req,res) => {
  res.json(stmts.srvAll.all().map(s=>({...s,memberCount:[...users.values()].filter(u=>u.serverId===s.id).length})));
});
app.get('/api/stats', (req,res) => {
  res.json({onlineUsers:users.size,servers:stmts.srvAll.all().length});
});

/* ─── Sockets ────────────────────────────────────── */
io.on('connection', socket => {
  const me = () => users.get(socket.id);

  socket.on('join-server', ({username,color,inviteCode,serverId}) => {
    let sid = serverId;
    if (inviteCode) { const r=stmts.srvByCode.get(inviteCode); if(r) sid=r.id; }
    if (!sid||!stmts.srvGet.get(sid)) sid=defaultServer.id;
    if (isBanned(sid,username)) { socket.emit('banned'); socket.disconnect(); return; }
    const role = getUserRole(sid,username);
    users.set(socket.id,{id:socket.id,username,color:color||COLORS[Math.floor(Math.random()*COLORS.length)],role,serverId:sid,channelId:null,voiceChannelId:null,isMicMuted:false,isDeafened:false,isScreenSharing:false});
    socket.join(`srv:${sid}`);
    socket.emit('server-joined',{server:stmts.srvGet.get(sid),channels:getChannelList(sid),role,isMuted:isMuted(sid,username)});
    broadcastOnlineUsers(sid);
  });

  socket.on('create-server', ({name,description}) => {
    const user=me(); if(!user||!name?.trim()) return;
    const srv=createGuildServer(name.trim().substring(0,48),description?.trim().substring(0,128)||'',user.username);
    stmts.roleSet.run(srv.id,user.username,ROLES.ADMIN);
    socket.emit('server-created',{server:srv,channels:getChannelList(srv.id),inviteCode:srv.invite_code});
  });

  socket.on('switch-server', ({inviteCode,serverId}) => {
    const user=me(); if(!user) return;
    let sid=serverId;
    if (inviteCode) { const r=stmts.srvByCode.get(inviteCode); if(r) sid=r.id; }
    if (!sid||!stmts.srvGet.get(sid)) { socket.emit('error-msg','السيرفر غير موجود'); return; }
    if (isBanned(sid,user.username)) { socket.emit('error-msg','أنت محظور'); return; }
    const oldSid=user.serverId;
    socket.leave(`srv:${oldSid}`);
    if (user.channelId) socket.leave(`ch:${user.channelId}`);
    leaveVoice(socket); broadcastOnlineUsers(oldSid);
    const role=getUserRole(sid,user.username);
    user.serverId=sid; user.channelId=null; user.voiceChannelId=null; user.role=role;
    socket.join(`srv:${sid}`);
    socket.emit('server-joined',{server:stmts.srvGet.get(sid),channels:getChannelList(sid),role,isMuted:isMuted(sid,user.username)});
    broadcastOnlineUsers(sid);
  });

  socket.on('join-channel', ({channelId}) => {
    const user=me(); if(!user) return;
    const ch=stmts.chGet.get(channelId);
    if (!ch||ch.type!=='text'||ch.server_id!==user.serverId) return;
    if (user.channelId) socket.leave(`ch:${user.channelId}`);
    user.channelId=channelId;
    socket.join(`ch:${channelId}`);
    socket.emit('history',{channelId,messages:getHistory(channelId)});
  });

  socket.on('message', ({channelId,text,replyTo}) => {
    const user=me();
    if (!user||!text?.trim()||isMuted(user.serverId,user.username)) return;
    const ch=stmts.chGet.get(channelId);
    if (!ch||ch.type!=='text') return;
    const msg={id:crypto.randomUUID(),channelId,serverId:user.serverId,username:user.username,color:user.color,role:getUserRole(user.serverId,user.username),text:text.trim().substring(0,2000),type:'text',time:new Date().toLocaleTimeString('ar',{hour:'2-digit',minute:'2-digit'}),timestamp:Date.now(),replyTo:replyTo||null,reactions:{}};
    saveMessage(msg);
    io.to(`ch:${channelId}`).emit('message',msg);
  });

  socket.on('image-message', ({channelId,imageData,replyTo}) => {
    const user=me();
    if (!user||!imageData||isMuted(user.serverId,user.username)) return;
    const ch=stmts.chGet.get(channelId);
    if (!ch||ch.type!=='text') return;
    if (!imageData.startsWith('data:image/')) return;
    if (imageData.length>7*1024*1024) { socket.emit('error-msg','حجم الصورة كبير جداً'); return; }
    const msg={id:crypto.randomUUID(),channelId,serverId:user.serverId,username:user.username,color:user.color,role:getUserRole(user.serverId,user.username),text:'',imageData,type:'image',time:new Date().toLocaleTimeString('ar',{hour:'2-digit',minute:'2-digit'}),timestamp:Date.now(),replyTo:replyTo||null,reactions:{}};
    saveMessage(msg);
    io.to(`ch:${channelId}`).emit('message',msg);
  });

  socket.on('react', ({channelId,msgId,emoji}) => {
    const user=me(); if(!user) return;
    const row=stmts.msgGet.get(msgId); if(!row) return;
    const reactions=JSON.parse(row.reactions||'{}');
    if (!reactions[emoji]) reactions[emoji]=[];
    const idx=reactions[emoji].indexOf(user.username);
    if (idx===-1) reactions[emoji].push(user.username); else reactions[emoji].splice(idx,1);
    if (reactions[emoji].length===0) delete reactions[emoji];
    stmts.msgUpdate.run(JSON.stringify(reactions),msgId);
    io.to(`ch:${channelId}`).emit('reaction-update',{msgId,reactions});
  });

  socket.on('typing', ({channelId,isTyping}) => {
    const user=me(); if(!user) return;
    socket.to(`ch:${channelId}`).emit('typing',{username:user.username,isTyping});
  });

  socket.on('delete-msg', ({channelId,msgId}) => {
    const user=me(); if(!user) return;
    const row=stmts.msgGet.get(msgId); if(!row) return;
    if (row.username!==user.username && ROLE_RANK[getUserRole(user.serverId,user.username)]<50) return;
    stmts.msgDelete.run(msgId);
    io.to(`ch:${channelId}`).emit('msg-deleted',{msgId});
  });

  /* VOICE */
  socket.on('join-voice', ({channelId}) => {
    const user=me(); if(!user) return;
    const ch=stmts.chGet.get(channelId);
    if (!ch||ch.type!=='voice') return;
    if (user.voiceChannelId) {
      const key=`${user.serverId}:${user.voiceChannelId}`;
      const prev=voiceRooms.get(key);
      if (prev) { prev.delete(socket.id); broadcastVoiceRoom(user.serverId,user.voiceChannelId); }
      socket.leave(`vc:${user.voiceChannelId}`);
      socket.to(`vc:${user.voiceChannelId}`).emit('peer-disconnected',socket.id);
    }
    user.voiceChannelId=channelId; user.isScreenSharing=false;
    const key=`${user.serverId}:${channelId}`;
    if (!voiceRooms.has(key)) voiceRooms.set(key,new Set());

    // Collect existing peers BEFORE adding new user
    const existingPeers=[];
    voiceRooms.get(key).forEach(s=>{ if(s!==socket.id) existingPeers.push(s); });

    voiceRooms.get(key).add(socket.id);
    socket.join(`vc:${channelId}`);

    // Tell the new user who's already here (they will initiate offers)
    socket.emit('voice-peers',{channelId,peers:existingPeers});

    // Tell ALL existing peers about the new user (they will initiate offers back)
    existingPeers.forEach(pid=>{
      io.to(pid).emit('peer-joined',{peerId:socket.id,channelId});
    });

    broadcastVoiceRoom(user.serverId,channelId);
  });

  socket.on('leave-voice', ()=>leaveVoice(socket));
  socket.on('offer',  ({to,offer})     => io.to(to).emit('offer',  {from:socket.id,offer}));
  socket.on('answer', ({to,answer})    => io.to(to).emit('answer', {from:socket.id,answer}));
  socket.on('ice',    ({to,candidate}) => io.to(to).emit('ice',    {from:socket.id,candidate}));
  socket.on('screen-offer',  ({to,offer})     => io.to(to).emit('screen-offer',  {from:socket.id,offer}));
  socket.on('screen-answer', ({to,answer})    => io.to(to).emit('screen-answer', {from:socket.id,answer}));
  socket.on('screen-ice',    ({to,candidate}) => io.to(to).emit('screen-ice',    {from:socket.id,candidate}));
  socket.on('screen-started', () => {
    const user=me(); if(!user||!user.voiceChannelId) return;
    user.isScreenSharing=true;
    socket.to(`vc:${user.voiceChannelId}`).emit('peer-screen-started',socket.id);
    broadcastVoiceRoom(user.serverId,user.voiceChannelId);
  });
  socket.on('screen-stopped', () => {
    const user=me(); if(!user) return;
    user.isScreenSharing=false;
    if (user.voiceChannelId) { socket.to(`vc:${user.voiceChannelId}`).emit('peer-screen-stopped',socket.id); broadcastVoiceRoom(user.serverId,user.voiceChannelId); }
  });
  socket.on('voice-state', ({isMicMuted,isDeafened,isScreenSharing}) => {
    const user=me(); if(!user||!user.voiceChannelId) return;
    user.isMicMuted=isMicMuted; user.isDeafened=isDeafened;
    if (isScreenSharing!==undefined) user.isScreenSharing=isScreenSharing;
    broadcastVoiceRoom(user.serverId,user.voiceChannelId);
  });

  /* ADMIN */
  socket.on('admin-login', ({code}) => {
    if (code!==ADMIN_CODE) { socket.emit('admin-denied'); return; }
    const user=me(); if(!user) return;
    stmts.roleSet.run(user.serverId,user.username,ROLES.ADMIN);
    user.role=ROLES.ADMIN;
    socket.emit('admin-granted',{role:ROLES.ADMIN});
    broadcastOnlineUsers(user.serverId);
  });
  socket.on('set-role', ({targetUsername,role}) => {
    const user=me(); if(!user) return;
    const myRole=getUserRole(user.serverId,user.username);
    if (ROLE_RANK[myRole]<=ROLE_RANK[getUserRole(user.serverId,targetUsername)]) return;
    if (!Object.values(ROLES).includes(role)) return;
    stmts.roleSet.run(user.serverId,targetUsername,role);
    io.to(`srv:${user.serverId}`).emit('role-changed',{username:targetUsername,role});
    broadcastOnlineUsers(user.serverId);
  });
  socket.on('server-mute', ({targetUsername,mute}) => {
    const user=me();
    if (!user||ROLE_RANK[getUserRole(user.serverId,user.username)]<50) return;
    if (mute) stmts.muteAdd.run(user.serverId,targetUsername);
    else stmts.muteDel.run(user.serverId,targetUsername);
    users.forEach((u,sid)=>{if(u.username===targetUsername&&u.serverId===user.serverId)io.to(sid).emit('you-are-muted',mute);});
    broadcastOnlineUsers(user.serverId);
  });
  socket.on('kick-user', ({targetUsername}) => {
    const user=me();
    if (!user||ROLE_RANK[getUserRole(user.serverId,user.username)]<50) return;
    users.forEach((u,sid)=>{if(u.username===targetUsername&&u.serverId===user.serverId){io.to(sid).emit('kicked','تم طردك');io.sockets.sockets.get(sid)?.disconnect();}});
  });
  socket.on('ban-user', ({targetUsername}) => {
    const user=me();
    if (!user||ROLE_RANK[getUserRole(user.serverId,user.username)]<100) return;
    stmts.banAdd.run(user.serverId,targetUsername);
    users.forEach((u,sid)=>{if(u.username===targetUsername&&u.serverId===user.serverId){io.to(sid).emit('banned');io.sockets.sockets.get(sid)?.disconnect();}});
  });
  socket.on('create-channel', ({name,type,topic}) => {
    const user=me();
    if (!user||ROLE_RANK[getUserRole(user.serverId,user.username)]<50||!name?.trim()) return;
    stmts.chInsert.run(crypto.randomUUID(),user.serverId,name.trim().substring(0,32),type==='voice'?'voice':'text',topic?.trim()||'',Date.now(),user.username);
    broadcastChannels(user.serverId);
  });
  socket.on('delete-channel', ({channelId}) => {
    const user=me();
    if (!user||ROLE_RANK[getUserRole(user.serverId,user.username)]<100) return;
    stmts.chDelete.run(channelId);
    broadcastChannels(user.serverId);
  });
  socket.on('edit-channel', ({channelId,name,topic}) => {
    const user=me();
    if (!user||ROLE_RANK[getUserRole(user.serverId,user.username)]<50) return;
    const ch=stmts.chGet.get(channelId); if(!ch) return;
    stmts.chUpdate.run(name?.trim()||ch.name,topic!==undefined?topic.trim():ch.topic,channelId);
    broadcastChannels(user.serverId);
  });

  socket.on('disconnect', () => {
    const user=me(); if(!user) return;
    leaveVoice(socket);
    const sid=user.serverId;
    users.delete(socket.id);
    broadcastOnlineUsers(sid);
  });
});

function leaveVoice(socket) {
  const user=users.get(socket.id);
  if (!user||!user.voiceChannelId) return;
  const cid=user.voiceChannelId;
  const key=`${user.serverId}:${cid}`;
  const room=voiceRooms.get(key);
  if (room) { room.delete(socket.id); broadcastVoiceRoom(user.serverId,cid); }
  socket.leave(`vc:${cid}`);
  socket.to(`vc:${cid}`).emit('peer-disconnected',socket.id);
  user.voiceChannelId=null; user.isScreenSharing=false;
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n✅ ChatWave Nexus — http://localhost:${PORT}`);
  console.log(`🗄️  Database: ${DB_FILE}`);
  console.log(`🔐 Admin Code: ${ADMIN_CODE}`);
  console.log(`🌐 Default invite: http://localhost:${PORT}/join/${defaultServer.invite_code}\n`);
});
