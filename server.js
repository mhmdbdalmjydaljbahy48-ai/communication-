/* ============================================================
   تواصل — الخادم (Server)
   ============================================================ */
const express      = require('express');
const http         = require('http');
const { Server }   = require('socket.io');
const jwt          = require('jsonwebtoken');
const multer       = require('multer');
const cors         = require('cors');
const fs           = require('fs');
const path         = require('path');
const crypto       = require('crypto');

// ==================== 2) الإعدادات ====================
const PORT           = process.env.PORT || 3000;
const JWT_SECRET     = process.env.JWT_SECRET || 'tawasul-secret-change-me-in-production';
// ✏️ كلمة سر المدير الجديدة
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '770mm712071';

const ADMIN_PHONE = '770712071';
const ADMIN_CODE  = '+967';

const DATA_DIR   = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(__dirname, 'uploads');

if (!fs.existsSync(DATA_DIR))   fs.mkdirSync(DATA_DIR,   { recursive: true });
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ==================== 4) قاعدة البيانات (JSON) ====================
const DB_FILES = {
  users:    path.join(DATA_DIR, 'users.json'),
  messages: path.join(DATA_DIR, 'messages.json'),
  statuses: path.join(DATA_DIR, 'statuses.json')
};

const db = { users: [], messages: {}, statuses: [] };

function loadDB() {
  Object.entries(DB_FILES).forEach(([key, file]) => {
    try {
      if (fs.existsSync(file)) db[key] = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) { console.error(`⚠️ خطأ في قراءة ${file}:`, err.message); }
  });
  if (!db.users.find(u => u.phone === ADMIN_PHONE && u.countryCode === ADMIN_CODE)) {
    db.users.push({
      phone: ADMIN_PHONE,
      countryCode: ADMIN_CODE,
      country: 'اليمن',
      countryFlag: '🇾🇪',
      name: 'المدير',
      username: 'admin',
      isAdmin: true,
      createdAt: Date.now()
    });
    saveDB();
    console.log('✅ تم بذر حساب المدير الرئيسي');
  }
}

function saveDB() {
  Object.entries(DB_FILES).forEach(([key, file]) => {
    try { fs.writeFileSync(file, JSON.stringify(db[key], null, 2), 'utf8'); }
    catch (err) { console.error(`⚠️ خطأ في حفظ ${file}:`, err.message); }
  });
}

loadDB();

// ==================== 5) خرائط الحالة الحية ====================
const onlineUsers = new Map();
const socketInfo = new Map();

// ==================== 6) أدوات مساعدة ====================
function uid(user) { return `${user.countryCode}:${user.phone}`; }
function convKey(u1, u2) { return [u1, u2].sort().join('__'); }
function getUserByUid(u) { return db.users.find(x => uid(x) === u); }
function getUserByPhone(countryCode, phone) {
  return db.users.find(u => u.countryCode === countryCode && u.phone === phone);
}

function subnet(ip) {
  if (!ip) return null;
  if (ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1') return 'localhost';
  const clean = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = clean.split('.');
  if (parts.length === 4) return parts.slice(0, 3).join('.');
  return clean;
}

// ==================== 7) Multer (يدعم الصوتيات) ====================
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    }
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    // ✏️ إضافة webm/ogg/m4a/aac/opus للرسائل الصوتية
    const allowed = /\.(jpg|jpeg|png|gif|webp|mp4|webm|mov|mp3|wav|ogg|m4a|aac|opus|pdf|doc|docx|xls|xlsx|txt|zip|rar)$/i;
    if (!allowed.test(path.extname(file.originalname))) {
      return cb(new Error('امتداد الملف غير مدعوم'));
    }
    cb(null, true);
  }
});

// ==================== 8) Express + Socket.IO ====================
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 15 * 1024 * 1024
});

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

app.use('/uploads', express.static(UPLOAD_DIR));

const STATIC_BLOCKLIST = ['/data', '/server.js', '/package.json', '/package-lock.json', '/.env', '/.git'];
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (STATIC_BLOCKLIST.some(b => p === b || p.startsWith(b + '/'))) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});

app.use(express.static(__dirname));

// ==================== 9) مصادقة JWT ====================
function signToken(user) {
  return jwt.sign(
    { uid: uid(user), phone: user.phone, countryCode: user.countryCode, isAdmin: !!user.isAdmin },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'لا يوجد رمز دخول' });

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = getUserByUid(payload.uid);
    if (!user) return res.status(401).json({ error: 'المستخدم غير موجود' });
    req.user = user;
    req.uid = uid(user);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'رمز الدخول غير صالح' });
  }
}

function adminOnly(req, res, next) {
  if (!req.user?.isAdmin) {
    return res.status(403).json({ error: 'هذه الصفحة للمدراء فقط' });
  }
  next();
}

// ==================== 10) REST API ====================

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    users: db.users.length,
    conversations: Object.keys(db.messages).length,
    online: onlineUsers.size
  });
});

// ---------- Auth ----------
app.post('/api/auth/check-phone', (req, res) => {
  const { countryCode, phone } = req.body || {};
  if (!countryCode || !phone) return res.status(400).json({ error: 'countryCode و phone مطلوبان' });
  const existing = getUserByPhone(countryCode, phone);
  res.json({ exists: !!existing });
});

app.post('/api/auth/login', (req, res) => {
  const { countryCode, phone } = req.body || {};
  if (!countryCode || !phone) return res.status(400).json({ error: 'countryCode و phone مطلوبان' });
  const user = getUserByPhone(countryCode, phone);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
  res.json({ token: signToken(user), user });
});

app.post('/api/auth/register', (req, res) => {
  const { countryCode, phone, country, countryFlag, name, username } = req.body || {};
  if (!countryCode || !phone || !name || !username) return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم: 3-20 حرفاً إنجليزياً أو رقماً أو _' });
  if (getUserByPhone(countryCode, phone)) return res.status(409).json({ error: 'هذا الرقم مسجّل من قبل' });
  if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ error: 'اسم المستخدم محجوز' });

  const newUser = {
    phone, countryCode,
    country: country || 'غير محدد',
    countryFlag: countryFlag || '🌍',
    name: name.trim(),
    username: username.toLowerCase(),
    isAdmin: phone === ADMIN_PHONE && countryCode === ADMIN_CODE,
    createdAt: Date.now()
  };
  db.users.push(newUser);
  saveDB();
  res.json({ token: signToken(newUser), user: newUser });
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  res.json({ user: req.user });
});

// ---------- Users ----------
app.get('/api/users/check-username', (req, res) => {
  const u = String(req.query.u || '').trim().toLowerCase();
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(u)) return res.json({ available: false, reason: 'invalid' });
  const taken = db.users.some(x => x.username.toLowerCase() === u);
  res.json({ available: !taken });
});

app.get('/api/users/search', authMiddleware, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (!q) return res.json({ users: [] });
  const results = db.users
    .filter(u => uid(u) !== req.uid)
    .filter(u =>
      (u.name || '').toLowerCase().includes(q) ||
      (u.username || '').toLowerCase().includes(q) ||
      (u.phone || '').includes(q)
    )
    .slice(0, 30);
  res.json({ users: results });
});

app.get('/api/users/:uid', authMiddleware, (req, res) => {
  const user = getUserByUid(req.params.uid);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
  res.json({
    user: {
      uid: uid(user), name: user.name, username: user.username,
      avatar: user.avatar, country: user.country,
      countryFlag: user.countryFlag, isAdmin: user.isAdmin
    }
  });
});

app.put('/api/users/me', authMiddleware, (req, res) => {
  const { name, username, avatar } = req.body || {};
  const user = req.user;

  if (name !== undefined) {
    if (name.trim().length < 2) return res.status(400).json({ error: 'الاسم قصير جداً' });
    user.name = name.trim();
  }
  if (username !== undefined) {
    const u = username.trim().toLowerCase();
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(u)) return res.status(400).json({ error: 'اسم المستخدم غير صالح' });
    if (db.users.some(x => uid(x) !== req.uid && x.username.toLowerCase() === u)) return res.status(409).json({ error: 'اسم المستخدم محجوز' });
    user.username = u;
  }
  if (avatar !== undefined) user.avatar = avatar;

  saveDB();
  io.emit('user:update', { uid: req.uid, name: user.name, username: user.username, avatar: user.avatar });
  res.json({ user });
});

// ---------- Messages ----------
app.get('/api/messages/:otherUid', authMiddleware, (req, res) => {
  const key = convKey(req.uid, req.params.otherUid);
  res.json({ messages: db.messages[key] || [] });
});

app.post('/api/messages/:otherUid', authMiddleware, (req, res) => {
  const otherUid = req.params.otherUid;
  const { type = 'text', text, file, fileName, fileSize, mime, duration } = req.body || {};
  if (!text && !file) return res.status(400).json({ error: 'محتوى الرسالة مطلوب' });
  if (!getUserByUid(otherUid)) return res.status(404).json({ error: 'المستخدم المستقبِل غير موجود' });

  const key = convKey(req.uid, otherUid);
  if (!db.messages[key]) db.messages[key] = [];

  const msg = {
    id: crypto.randomUUID(),
    from: req.uid, timestamp: Date.now(),
    type, text, file, fileName, fileSize, mime, duration
  };
  db.messages[key].push(msg);
  saveDB();

  const targetSockets = onlineUsers.get(otherUid) || new Set();
  targetSockets.forEach(sid => io.to(sid).emit('message:new', { message: msg, from: req.uid }));

  res.json({ message: msg });
});

app.get('/api/conversations', authMiddleware, (req, res) => {
  const convs = [];
  Object.entries(db.messages).forEach(([key, msgs]) => {
    if (msgs.length === 0) return;
    const parts = key.split('__');
    if (!parts.includes(req.uid)) return;
    const otherUid = parts.find(p => p !== req.uid);
    const otherUser = getUserByUid(otherUid);
    if (!otherUser) return;
    convs.push({
      otherUid,
      otherUser: {
        name: otherUser.name, username: otherUser.username, avatar: otherUser.avatar,
        country: otherUser.country, countryFlag: otherUser.countryFlag
      },
      lastMessage: msgs[msgs.length - 1],
      count: msgs.length
    });
  });
  convs.sort((a, b) => b.lastMessage.timestamp - a.lastMessage.timestamp);
  res.json({ conversations: convs });
});

// ---------- Statuses ----------
app.get('/api/statuses', authMiddleware, (req, res) => {
  const now = Date.now();
  const valid = db.statuses.filter(s => now - s.timestamp < 24 * 3600 * 1000);
  const withAuthor = (s) => {
    const u = getUserByUid(s.uid);
    return {
      ...s,
      author: u ? { uid: s.uid, name: u.name, username: u.username, avatar: u.avatar }
                : { uid: s.uid, name: s.uid, username: '' }
    };
  };
  const others = valid.filter(s => s.uid !== req.uid).map(withAuthor);
  const mine   = valid.filter(s => s.uid === req.uid).map(withAuthor);
  res.json({ statuses: others, myStatuses: mine });
});

app.post('/api/statuses', authMiddleware, (req, res) => {
  const { text, image } = req.body || {};
  if (!text && !image) return res.status(400).json({ error: 'محتوى الحالة مطلوب' });

  const status = { id: crypto.randomUUID(), uid: req.uid, text: text || '', image: image || null, timestamp: Date.now() };
  db.statuses.push(status);
  const now = Date.now();
  db.statuses = db.statuses.filter(s => now - s.timestamp < 24 * 3600 * 1000);
  saveDB();

  io.emit('status:new', {
    status,
    author: { uid: req.uid, name: req.user.name, username: req.user.username, avatar: req.user.avatar }
  });
  res.json({ status });
});

app.delete('/api/statuses/:id', authMiddleware, (req, res) => {
  const idx = db.statuses.findIndex(s => s.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'الحالة غير موجودة' });
  if (db.statuses[idx].uid !== req.uid && !req.user.isAdmin) return res.status(403).json({ error: 'لا يمكنك حذف حالة غيرك' });
  db.statuses.splice(idx, 1);
  saveDB();
  res.json({ ok: true });
});

// ---------- Upload ----------
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'لم يتم إرسال ملف' });
  res.json({
    url: `/uploads/${req.file.filename}`,
    name: req.file.originalname,
    size: req.file.size,
    mime: req.file.mimetype
  });
});

// ---------- Admin ----------
app.post('/api/admin/verify', authMiddleware, adminOnly, (req, res) => {
  const { password } = req.body || {};
  if (password === ADMIN_PASSWORD) return res.json({ ok: true });
  res.status(401).json({ error: 'كلمة السر غير صحيحة' });
});

app.get('/api/admin/users', authMiddleware, adminOnly, (req, res) => {
  const users = db.users.map(u => ({ ...u, _online: onlineUsers.has(uid(u)) }));
  res.json({ users });
});

app.post('/api/admin/users', authMiddleware, adminOnly, (req, res) => {
  const { countryCode, phone, country, countryFlag, name, username, isAdmin } = req.body || {};
  if (!countryCode || !phone || !name || !username) return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم: 3-20 حرفاً إنجليزياً أو رقماً أو _' });
  if (getUserByPhone(countryCode, phone)) return res.status(409).json({ error: 'هذا الرقم مسجّل من قبل' });
  if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ error: 'اسم المستخدم محجوز' });

  const newUser = {
    phone, countryCode,
    country: country || 'غير محدد',
    countryFlag: countryFlag || '🌍',
    name: name.trim(),
    username: username.toLowerCase(),
    isAdmin: !!isAdmin,
    createdAt: Date.now()
  };
  db.users.push(newUser);
  saveDB();
  res.json({ user: newUser });
});

app.put('/api/admin/users/:uid', authMiddleware, adminOnly, (req, res) => {
  const target = getUserByUid(req.params.uid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const { name, username, isAdmin } = req.body || {};

  if (name !== undefined) {
    if (name.trim().length < 2) return res.status(400).json({ error: 'الاسم قصير' });
    target.name = name.trim();
  }
  if (username !== undefined) {
    const u = username.trim().toLowerCase();
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(u)) return res.status(400).json({ error: 'اسم مستخدم غير صالح' });
    if (db.users.some(x => uid(x) !== req.params.uid && x.username.toLowerCase() === u)) return res.status(409).json({ error: 'اسم المستخدم محجوز' });
    target.username = u;
  }
  if (isAdmin !== undefined) {
    const isMainAdmin = target.phone === ADMIN_PHONE && target.countryCode === ADMIN_CODE;
    if (isMainAdmin && !isAdmin) return res.status(403).json({ error: 'لا يمكن تخفيض صلاحية المدير الرئيسي' });
    target.isAdmin = !!isAdmin;
  }

  saveDB();
  res.json({ user: target });
});

app.delete('/api/admin/users/:uid', authMiddleware, adminOnly, (req, res) => {
  const target = getUserByUid(req.params.uid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (target.phone === ADMIN_PHONE && target.countryCode === ADMIN_CODE) return res.status(403).json({ error: 'لا يمكن حذف المدير الرئيسي' });

  db.users = db.users.filter(u => uid(u) !== req.params.uid);
  Object.keys(db.messages).forEach(k => { if (k.includes(req.params.uid)) delete db.messages[k]; });
  db.statuses = db.statuses.filter(s => s.uid !== req.params.uid);
  saveDB();

  const socks = onlineUsers.get(req.params.uid);
  if (socks) socks.forEach(sid => io.sockets.sockets.get(sid)?.disconnect(true));

  res.json({ ok: true });
});

app.get('/api/admin/stats', authMiddleware, adminOnly, (req, res) => {
  let totalMsgs = 0, totalImages = 0, totalFiles = 0, totalAudios = 0;
  Object.values(db.messages).forEach(arr => {
    totalMsgs += arr.length;
    arr.forEach(m => {
      if (m.type === 'image') totalImages++;
      else if (m.type === 'file' || m.type === 'video') totalFiles++;
      else if (m.type === 'audio') totalAudios++;
    });
  });
  const now = Date.now();
  const activeStatuses = db.statuses.filter(s => now - s.timestamp < 24 * 3600 * 1000);

  res.json({
    usersCount: db.users.length,
    adminsCount: db.users.filter(u => u.isAdmin).length,
    onlineCount: onlineUsers.size,
    messagesCount: totalMsgs,
    imagesCount: totalImages,
    filesCount: totalFiles,
    audiosCount: totalAudios,
    conversationsCount: Object.keys(db.messages).length,
    statusesCount: activeStatuses.length
  });
});

app.get('/api/admin/conversations', authMiddleware, adminOnly, (req, res) => {
  const convs = [];
  Object.entries(db.messages).forEach(([key, msgs]) => {
    if (msgs.length === 0) return;
    const [u1, u2] = key.split('__');
    const user1 = getUserByUid(u1);
    const user2 = getUserByUid(u2);
    convs.push({
      key,
      party1: user1 ? { uid: u1, name: user1.name, username: user1.username, avatar: user1.avatar }
                     : { uid: u1, name: u1, username: '' },
      party2: user2 ? { uid: u2, name: user2.name, username: user2.username, avatar: user2.avatar }
                     : { uid: u2, name: u2, username: '' },
      count: msgs.length,
      lastMessage: msgs[msgs.length - 1]
    });
  });
  convs.sort((a, b) => b.count - a.count);
  res.json({ conversations: convs });
});

app.delete('/api/admin/statuses/expired', authMiddleware, adminOnly, (req, res) => {
  const now = Date.now();
  const before = db.statuses.length;
  db.statuses = db.statuses.filter(s => now - s.timestamp < 24 * 3600 * 1000);
  const removed = before - db.statuses.length;
  saveDB();
  res.json({ ok: true, removed });
});

// ==================== 11) Socket.IO ====================
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('no token'));
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = getUserByUid(payload.uid);
    if (!user) return next(new Error('user not found'));
    socket.user = user;
    socket.uid = uid(user);
    next();
  } catch {
    next(new Error('invalid token'));
  }
});

io.on('connection', (socket) => {
  const userUid = socket.uid;
  const ip = socket.handshake.address || '';
  const mySubnet = subnet(ip);

  if (!onlineUsers.has(userUid)) onlineUsers.set(userUid, new Set());
  onlineUsers.get(userUid).add(socket.id);
  socketInfo.set(socket.id, { uid: userUid, ip, subnet: mySubnet });

  console.log(`✅ متصل: ${socket.user.name} (${userUid}) — IP: ${ip}`);

  io.emit('user:online', {
    uid: userUid, name: socket.user.name, username: socket.user.username,
    avatar: socket.user.avatar, subnet: mySubnet
  });

  const onlineList = [];
  onlineUsers.forEach((socks, u) => {
    if (socks.size === 0) return;
    const firstSock = Array.from(socks)[0];
    const info = socketInfo.get(firstSock);
    onlineList.push({ uid: u, ip: info?.ip || null, subnet: info?.subnet || null });
  });
  socket.emit('users:online-list', { users: onlineList });

  if (mySubnet) {
    const lanPeers = [];
    socketInfo.forEach((info, sid) => {
      if (sid === socket.id) return;
      if (info.subnet === mySubnet && info.uid !== userUid) {
        lanPeers.push({ uid: info.uid, ip: info.ip });
      }
    });
    if (lanPeers.length > 0) socket.emit('lan:peers', { peers: lanPeers, mySubnet });
  }

  socket.on('message:send', (data) => {
    const { to, type = 'text', text, file, fileName, fileSize, mime, duration } = data || {};
    if (!to || !getUserByUid(to)) return;

    const key = convKey(userUid, to);
    if (!db.messages[key]) db.messages[key] = [];

    const msg = {
      id: crypto.randomUUID(), from: userUid, timestamp: Date.now(),
      type, text, file, fileName, fileSize, mime, duration
    };
    db.messages[key].push(msg);
    saveDB();

    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('message:new', { message: msg, from: userUid }));
    socket.emit('message:sent', { message: msg });
  });

  socket.on('typing:start', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('typing:start', { from: userUid }));
  });

  socket.on('typing:stop', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('typing:stop', { from: userUid }));
  });

  socket.on('call:offer', ({ to, offer, type }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:offer', {
      from: userUid, fromName: socket.user.name, fromAvatar: socket.user.avatar, offer, type
    }));
  });

  socket.on('call:answer', ({ to, answer }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:answer', { from: userUid, answer }));
  });

  socket.on('call:ice', ({ to, candidate }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:ice', { from: userUid, candidate }));
  });

  socket.on('call:end', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:end', { from: userUid }));
  });

  socket.on('call:reject', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:reject', { from: userUid }));
  });

  socket.on('disconnect', () => {
    console.log(`❌ قطع: ${socket.user.name} (${userUid})`);
    const socks = onlineUsers.get(userUid);
    if (socks) {
      socks.delete(socket.id);
      if (socks.size === 0) {
        onlineUsers.delete(userUid);
        io.emit('user:offline', { uid: userUid });
      }
    }
    socketInfo.delete(socket.id);
  });
});

// ==================== 12) تشغيل الخادم ====================
server.listen(PORT, () => {
  const isProd = process.env.NODE_ENV === 'production';
  console.log(`
╔══════════════════════════════════════════════════════════╗
║   🚀  خادم تواصل يعمل الآن                                ║
║   🌐  http://localhost:${PORT}                             ║
║   📡  Socket.IO: ready                                   ║
║   👥  المستخدمون: ${db.users.length}                          ║
║   🔐  ADMIN_PASSWORD: ${isProd ? '********' : ADMIN_PASSWORD}
╚══════════════════════════════════════════════════════════╝
  `);
});

process.on('uncaughtException', (err) => console.error('❌ خطأ غير متوقع:', err));
process.on('unhandledRejection', (err) => console.error('❌ وعد مرفوض:', err));