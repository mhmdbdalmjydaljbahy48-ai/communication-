/* ============================================================
   تواصل — الخادم (Server) — مع نظام الصداقات والبلاغات
   ✏️ يدعم جميع امتدادات الملفات (بما فيها ملفات مشاريع البرمجة)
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
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '770mm712071';

// ✏️ المدير الرئيسي الآن: السعودية
const ADMIN_PHONE    = '55123457';
const ADMIN_CODE     = '+966';

// ✏️ بيانات المدير القديم (للترحيل التلقائي إن وُجد)
const OLD_ADMIN_PHONE = '770712071';
const OLD_ADMIN_CODE  = '+967';

const REPORTS_THRESHOLD = 50;

// ✏️ حدود حجم الملفات (تم رفعها لدعم ملفات المشاريع الكبيرة)
const MAX_UPLOAD_SIZE = 100 * 1024 * 1024;   // 100 ميغا
const MAX_JSON_SIZE   = '50mb';              // 50 ميغا
const MAX_SOCKET_SIZE = 50 * 1024 * 1024;    // 50 ميغا

const DATA_DIR   = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(DATA_DIR))   fs.mkdirSync(DATA_DIR,   { recursive: true });
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ==================== 4) قاعدة البيانات ====================
const DB_FILES = {
  users:        path.join(DATA_DIR, 'users.json'),
  messages:     path.join(DATA_DIR, 'messages.json'),
  statuses:     path.join(DATA_DIR, 'statuses.json'),
  requests:     path.join(DATA_DIR, 'requests.json'),
  reports:      path.join(DATA_DIR, 'reports.json'),
  bannedPhones: path.join(DATA_DIR, 'bannedPhones.json')
};

const db = {
  users: [], messages: {}, statuses: [],
  requests: [], reports: [], bannedPhones: []
};

// ==================== 5) الحالة الحية ====================
const onlineUsers = new Map();
const socketInfo  = new Map();
let io = null;   // يُعيَّن لاحقاً بعد تهيئة Socket.IO

// ==================== 6) أدوات ====================
function uid(user) { return `${user.countryCode}:${user.phone}`; }
function convKey(u1, u2) { return [u1, u2].sort().join('__'); }
function getUserByUid(u) { return db.users.find(x => uid(x) === u); }
function getUserByPhone(cc, p) { return db.users.find(u => u.countryCode === cc && u.phone === p); }

/* ✏️ يعتمد flag isMainAdmin أولاً (يصمد أمام تغيير الرقم) */
function isMainAdmin(user) {
  if (!user) return false;
  if (user.isMainAdmin === true) return true;
  return user.phone === ADMIN_PHONE && user.countryCode === ADMIN_CODE;
}

function isBanned(countryCode, phone) {
  return db.bannedPhones.some(b => b.countryCode === countryCode && b.phone === phone);
}

function areFriends(u1, u2) {
  return db.requests.some(r =>
    r.status === 'accepted' &&
    ((r.from === u1 && r.to === u2) || (r.from === u2 && r.to === u1))
  );
}

function getRequestBetween(u1, u2) {
  return db.requests.find(r =>
    (r.from === u1 && r.to === u2) || (r.from === u2 && r.to === u1)
  );
}

function userSummary(u) {
  if (!u) return null;
  return {
    uid: uid(u), name: u.name, username: u.username, avatar: u.avatar,
    country: u.country, countryFlag: u.countryFlag,
    countryCode: u.countryCode, phone: u.phone,
    isAdmin: u.isAdmin,
    isMainAdmin: isMainAdmin(u),
    createdAt: u.createdAt
  };
}

function emitToUser(userUid, event, payload) {
  if (!io) return;
  const socks = onlineUsers.get(userUid);
  if (socks) socks.forEach(sid => io.to(sid).emit(event, payload));
}

function subnet(ip) {
  if (!ip) return null;
  if (ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1') return 'localhost';
  const clean = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = clean.split('.');
  if (parts.length === 4) return parts.slice(0, 3).join('.');
  return clean;
}

/* ✏️ نقل كل البيانات من uid قديم إلى uid جديد (عند تغيير الرقم/الدولة) */
function migrateUid(oldUid, newUid) {
  if (!oldUid || !newUid || oldUid === newUid) return;

  // الطلبات (صداقات/طلبات معلقة)
  db.requests.forEach(r => {
    if (r.from === oldUid) r.from = newUid;
    if (r.to   === oldUid) r.to   = newUid;
  });

  // الحالات
  db.statuses.forEach(s => { if (s.uid === oldUid) s.uid = newUid; });

  // البلاغات
  db.reports.forEach(r => {
    if (r.reporter === oldUid) r.reporter = newUid;
    if (r.target   === oldUid) r.target   = newUid;
  });

  // الرسائل: إعادة بناء المفاتيح + تعديل from + deletedFor
  const newMessages = {};
  Object.entries(db.messages).forEach(([key, msgs]) => {
    const parts = key.split('__').map(p => p === oldUid ? newUid : p).sort();
    const newKey = parts.join('__');
    if (!newMessages[newKey]) newMessages[newKey] = [];
    msgs.forEach(m => {
      const copy = { ...m };
      if (copy.from === oldUid) copy.from = newUid;
      if (Array.isArray(copy.deletedFor)) {
        copy.deletedFor = copy.deletedFor.map(x => x === oldUid ? newUid : x);
      }
      newMessages[newKey].push(copy);
    });
  });
  Object.keys(newMessages).forEach(k => {
    newMessages[k].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const seen = new Set();
    newMessages[k] = newMessages[k].filter(m => {
      if (!m.id) return true;
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    });
  });
  db.messages = newMessages;

  // المتصلون الآن — انقل المفاتيح
  if (onlineUsers.has(oldUid)) {
    const oldSet = onlineUsers.get(oldUid);
    onlineUsers.delete(oldUid);
    const existing = onlineUsers.get(newUid) || new Set();
    oldSet.forEach(sid => existing.add(sid));
    onlineUsers.set(newUid, existing);
  }

  // socketInfo (مفتاحه socket.id)
  socketInfo.forEach(info => { if (info.uid === oldUid) info.uid = newUid; });

  // حدّث socket.uid في كل الجلسات النشطة (فقط إذا كان io جاهزاً)
  if (io && io.sockets && io.sockets.sockets) {
    io.sockets.sockets.forEach(sock => {
      if (sock.uid === oldUid) sock.uid = newUid;
    });
  }

  saveDB();
}

// ==================== حفظ/تحميل قاعدة البيانات ====================
function saveDB() {
  Object.entries(DB_FILES).forEach(([key, file]) => {
    try { fs.writeFileSync(file, JSON.stringify(db[key], null, 2), 'utf8'); }
    catch (err) { console.error(`⚠️ خطأ في حفظ ${file}:`, err.message); }
  });
}

/* ✏️ ترحيل المدير القديم إلى السعودي (يعمل مرة واحدة عند التشغيل) */
function migrateAdmin() {
  if (OLD_ADMIN_PHONE === ADMIN_PHONE && OLD_ADMIN_CODE === ADMIN_CODE) return;

  const oldUid = `${OLD_ADMIN_CODE}:${OLD_ADMIN_PHONE}`;
  const newUid = `${ADMIN_CODE}:${ADMIN_PHONE}`;
  if (oldUid === newUid) return;

  const oldAdmin = db.users.find(u => u.phone === OLD_ADMIN_PHONE && u.countryCode === OLD_ADMIN_CODE);
  const newAdmin = db.users.find(u => u.phone === ADMIN_PHONE && u.countryCode === ADMIN_CODE);

  if (oldAdmin && !newAdmin) {
    // ترحيل مباشر: نعدّل بيانات المدير القديم إلى السعودي
    oldAdmin.countryCode = ADMIN_CODE;
    oldAdmin.phone = ADMIN_PHONE;
    oldAdmin.country = 'السعودية';
    oldAdmin.countryFlag = '🇸🇦';
    oldAdmin.isAdmin = true;
    oldAdmin.isMainAdmin = true;
    migrateUid(oldUid, newUid);
    saveDB();
    console.log(`✅ تم ترحيل المدير الرئيسي: ${oldUid} → ${newUid}`);
  } else if (oldAdmin && newAdmin) {
    // نادر: وجود الاثنين — ندمج البيانات ونحذف القديم
    newAdmin.isAdmin = true;
    newAdmin.isMainAdmin = true;
    migrateUid(oldUid, newUid);
    db.users = db.users.filter(u => !(u.phone === OLD_ADMIN_PHONE && u.countryCode === OLD_ADMIN_CODE));
    saveDB();
    console.log(`✅ تم دمج حسابي المدير القديم والجديد في ${newUid}`);
  }
}

function loadDB() {
  Object.entries(DB_FILES).forEach(([key, file]) => {
    try { if (fs.existsSync(file)) db[key] = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (err) { console.error(`⚠️ خطأ في قراءة ${file}:`, err.message); }
  });

  // ✏️ إزالة أي حظر عن المدير الرئيسي (حماية إضافية)
  const beforeBan = db.bannedPhones.length;
  db.bannedPhones = db.bannedPhones.filter(
    b => !(b.countryCode === ADMIN_CODE && b.phone === ADMIN_PHONE)
  );
  if (db.bannedPhones.length !== beforeBan) {
    saveDB();
    console.log('✅ تم إزالة الحظر عن المدير الرئيسي');
  }

  // ✏️ ترحيل المدير القديم (إن وُجد)
  migrateAdmin();

  // ✏️ التأكد من وجود المدير الرئيسي (بذر أول مرة)
  const adminExists = db.users.some(
    u => u.phone === ADMIN_PHONE && u.countryCode === ADMIN_CODE
  );
  if (!adminExists) {
    db.users.push({
      phone: ADMIN_PHONE, countryCode: ADMIN_CODE,
      country: 'السعودية', countryFlag: '🇸🇦',
      name: 'المدير', username: 'admin',
      isAdmin: true, isMainAdmin: true,
      createdAt: Date.now()
    });
    saveDB();
    console.log(`✅ تم بذر حساب المدير الرئيسي (${ADMIN_CODE} ${ADMIN_PHONE})`);
  } else {
    // تأكد أن العلم isMainAdmin مضبوط
    const admin = db.users.find(u => u.phone === ADMIN_PHONE && u.countryCode === ADMIN_CODE);
    if (admin && admin.isMainAdmin !== true) {
      admin.isMainAdmin = true;
      admin.isAdmin = true;
      saveDB();
      console.log('✅ تم ضبط isMainAdmin للمدير الرئيسي');
    }
  }
}

loadDB();

// ==================== 7) Multer ====================
// ✏️ يدعم جميع الامتدادات بدون استثناء (صور، فيديو، صوت، مستندات، أرشيفات،
//    ملفات أكواد برمجية مثل .js .py .java .cpp .html .css .json .xml .php
//    .rb .go .rs .ts .sql .sh .bat .exe ... وأي امتداد آخر)
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    }
  }),
  limits: { fileSize: MAX_UPLOAD_SIZE },
  fileFilter: (req, file, cb) => cb(null, true)   // ✏️ يسمح بكل الامتدادات
});

// ==================== 8) Express + Socket.IO ====================
const app = express();
const server = http.createServer(app);
io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: MAX_SOCKET_SIZE
});

app.use(cors());
app.use(express.json({ limit: MAX_JSON_SIZE }));
app.use(express.urlencoded({ extended: true, limit: MAX_JSON_SIZE }));

// ✏️ أمان: إجبار التحميل بدل العرض لملفات /uploads
//    (يمنع تنفيذ HTML/JS مرفوع داخل المتصفح = حماية من XSS)
app.use('/uploads', (req, res, next) => {
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}, express.static(UPLOAD_DIR));

const STATIC_BLOCKLIST = ['/data', '/server.js', '/package.json', '/package-lock.json', '/.env', '/.git'];
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (STATIC_BLOCKLIST.some(b => p === b || p.startsWith(b + '/'))) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
});
app.use(express.static(__dirname));

// ==================== 9) مصادقة ====================
function signToken(user) {
  return jwt.sign(
    { uid: uid(user), phone: user.phone, countryCode: user.countryCode, isAdmin: !!user.isAdmin },
    JWT_SECRET, { expiresIn: '30d' }
  );
}

function authMiddleware(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
  if (!token) return res.status(401).json({ error: 'لا يوجد رمز دخول' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = getUserByUid(payload.uid);
    if (!user) return res.status(401).json({ error: 'المستخدم غير موجود' });
    req.user = user; req.uid = uid(user);
    next();
  } catch { return res.status(401).json({ error: 'رمز الدخول غير صالح' }); }
}

function adminOnly(req, res, next) {
  if (!req.user?.isAdmin) return res.status(403).json({ error: 'هذه الصفحة للمدراء فقط' });
  next();
}

// ==================== 10) REST API ====================

app.get('/api/health', (req, res) => {
  res.json({ ok: true, users: db.users.length, conversations: Object.keys(db.messages).length, online: onlineUsers.size });
});

// ---------- Auth ----------
app.post('/api/auth/check-phone', (req, res) => {
  const { countryCode, phone } = req.body || {};
  if (!countryCode || !phone) return res.status(400).json({ error: 'countryCode و phone مطلوبان' });
  const existing = getUserByPhone(countryCode, phone);
  const banned = isBanned(countryCode, phone);
  res.json({ exists: !!existing, banned });
});

app.post('/api/auth/login', (req, res) => {
  const { countryCode, phone } = req.body || {};
  if (!countryCode || !phone) return res.status(400).json({ error: 'countryCode و phone مطلوبان' });
  if (isBanned(countryCode, phone)) {
    return res.status(403).json({ error: 'هذا الرقم محظور نهائياً' });
  }
  const user = getUserByPhone(countryCode, phone);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
  res.json({ token: signToken(user), user });
});

app.post('/api/auth/register', (req, res) => {
  const { countryCode, phone, country, countryFlag, name, username } = req.body || {};
  if (!countryCode || !phone || !name || !username) return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم: 3-20 حرفاً إنجليزياً أو رقماً أو _' });

  if (isBanned(countryCode, phone)) {
    return res.status(403).json({ error: 'هذا الرقم محظور نهائياً ولا يمكن التسجيل به مرة أخرى' });
  }
  if (getUserByPhone(countryCode, phone)) return res.status(409).json({ error: 'هذا الرقم مسجّل من قبل' });
  if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ error: 'اسم المستخدم محجوز' });

  const isMain = phone === ADMIN_PHONE && countryCode === ADMIN_CODE;
  const newUser = {
    phone, countryCode, country: country || 'غير محدد', countryFlag: countryFlag || '🌍',
    name: name.trim(), username: username.toLowerCase(),
    isAdmin: isMain,
    isMainAdmin: isMain,
    createdAt: Date.now()
  };
  db.users.push(newUser); saveDB();
  res.json({ token: signToken(newUser), user: newUser });
});

app.get('/api/auth/me', authMiddleware, (req, res) => res.json({ user: req.user }));

// ---------- Users ----------
app.get('/api/users/check-username', (req, res) => {
  const u = String(req.query.u || '').trim().toLowerCase();
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(u)) return res.json({ available: false, reason: 'invalid' });
  const taken = db.users.some(x => x.username.toLowerCase() === u);
  res.json({ available: !taken });
});

app.get('/api/users', authMiddleware, (req, res) => {
  const users = db.users
    .filter(u => uid(u) !== req.uid)
    .map(userSummary)
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ar'));
  res.json({ users });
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
    .slice(0, 30)
    .map(userSummary);
  res.json({ users: results });
});

app.get('/api/users/:uid', authMiddleware, (req, res) => {
  const user = getUserByUid(req.params.uid);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
  res.json({ user: userSummary(user) });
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

// ---------- Friend Requests ----------
app.post('/api/requests', authMiddleware, (req, res) => {
  const { to } = req.body || {};
  if (!to) return res.status(400).json({ error: 'to مطلوب' });
  if (to === req.uid) return res.status(400).json({ error: 'لا يمكن إرسال طلب لنفسك' });
  if (!getUserByUid(to)) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (areFriends(req.uid, to)) return res.status(409).json({ error: 'أنتما صديقان بالفعل' });

  const existing = getRequestBetween(req.uid, to);
  if (existing && existing.status === 'pending') {
    if (existing.from === req.uid) return res.status(409).json({ error: 'الطلب مُرسل بالفعل' });
    existing.status = 'accepted';
    existing.acceptedAt = Date.now();
    saveDB();
    emitToUser(existing.from, 'request:accepted', { request: existing });
    emitToUser(existing.to,   'request:accepted', { request: existing });
    return res.json({ request: existing, accepted: true });
  }

  const request = {
    id: crypto.randomUUID(),
    from: req.uid, to,
    status: 'pending',
    createdAt: Date.now()
  };
  db.requests.push(request);
  saveDB();
  emitToUser(to, 'request:new', { request });
  res.json({ request });
});

app.get('/api/requests', authMiddleware, (req, res) => {
  const incoming = db.requests
    .filter(r => r.to === req.uid && r.status === 'pending')
    .map(r => ({ ...r, user: userSummary(getUserByUid(r.from)) }));
  const outgoing = db.requests
    .filter(r => r.from === req.uid && r.status === 'pending')
    .map(r => ({ ...r, user: userSummary(getUserByUid(r.to)) }));
  res.json({ incoming, outgoing });
});

app.post('/api/requests/:id/accept', authMiddleware, (req, res) => {
  const r = db.requests.find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: 'الطلب غير موجود' });
  if (r.to !== req.uid) return res.status(403).json({ error: 'لا يمكنك قبول هذا الطلب' });
  if (r.status !== 'pending') return res.status(400).json({ error: 'الطلب مُعالج' });
  r.status = 'accepted';
  r.acceptedAt = Date.now();
  saveDB();
  emitToUser(r.from, 'request:accepted', { request: r });
  emitToUser(r.to,   'request:accepted', { request: r });
  res.json({ request: r });
});

app.post('/api/requests/:id/reject', authMiddleware, (req, res) => {
  const r = db.requests.find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: 'الطلب غير موجود' });
  if (r.to !== req.uid) return res.status(403).json({ error: 'لا يمكنك رفض هذا الطلب' });
  if (r.status !== 'pending') return res.status(400).json({ error: 'الطلب مُعالج' });
  db.requests = db.requests.filter(x => x.id !== req.params.id);
  saveDB();
  emitToUser(r.from, 'request:rejected', { request: r });
  res.json({ ok: true });
});

// ---------- Friends ----------
app.get('/api/friends', authMiddleware, (req, res) => {
  const friends = db.requests
    .filter(r => r.status === 'accepted' && (r.from === req.uid || r.to === req.uid))
    .map(r => {
      const otherUid = r.from === req.uid ? r.to : r.from;
      const u = getUserByUid(otherUid);
      if (!u) return null;
      const key = convKey(req.uid, otherUid);
      const allMsgs = db.messages[key] || [];
      // ✏️ نستثني الرسائل المحذوفة "لدي"
      const visibleMsgs = allMsgs.filter(m => !(m.deletedFor || []).includes(req.uid));
      return {
        otherUid,
        otherUser: userSummary(u),
        lastMessage: visibleMsgs[visibleMsgs.length - 1] || null,
        count: visibleMsgs.length,
        since: r.acceptedAt || r.createdAt
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const at = a.lastMessage?.timestamp || a.since;
      const bt = b.lastMessage?.timestamp || b.since;
      return bt - at;
    });
  res.json({ friends });
});

app.delete('/api/friends/:uid', authMiddleware, (req, res) => {
  const otherUid = req.params.uid;
  db.requests = db.requests.filter(r => !(
    (r.from === req.uid && r.to === otherUid) ||
    (r.from === otherUid && r.to === req.uid)
  ));
  delete db.messages[convKey(req.uid, otherUid)];
  saveDB();
  emitToUser(otherUid, 'friend:deleted', { uid1: req.uid, uid2: otherUid });
  res.json({ ok: true });
});

// ---------- Reports ----------
app.post('/api/reports', authMiddleware, (req, res) => {
  const { targetUid, reason } = req.body || {};
  if (!targetUid) return res.status(400).json({ error: 'targetUid مطلوب' });
  if (targetUid === req.uid) return res.status(400).json({ error: 'لا يمكنك الإبلاغ عن نفسك' });

  const target = getUserByUid(targetUid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });

  // ✏️ منع الإبلاغ عن المدير الرئيسي
  if (isMainAdmin(target)) {
    return res.status(403).json({ error: 'لا يمكن الإبلاغ عن المدير الرئيسي' });
  }

  const already = db.reports.some(r => r.reporter === req.uid && r.target === targetUid);
  if (already) return res.status(409).json({ error: 'لقد أبلغت عن هذا المستخدم بالفعل' });

  db.reports.push({
    id: crypto.randomUUID(),
    reporter: req.uid,
    target: targetUid,
    reason: (reason || '').slice(0, 500),
    createdAt: Date.now()
  });
  saveDB();

  const reporters = new Set(db.reports.filter(r => r.target === targetUid).map(r => r.reporter));
  const count = reporters.size;

  if (count >= REPORTS_THRESHOLD) {
    db.bannedPhones.push({
      countryCode: target.countryCode,
      phone: target.phone,
      bannedAt: Date.now(),
      reason: 'تجاوز حد البلاغات',
      reportCount: count
    });
    db.users = db.users.filter(u => uid(u) !== targetUid);
    Object.keys(db.messages).forEach(k => { if (k.includes(targetUid)) delete db.messages[k]; });
    db.statuses = db.statuses.filter(s => s.uid !== targetUid);
    db.requests = db.requests.filter(r => r.from !== targetUid && r.to !== targetUid);
    saveDB();

    const socks = onlineUsers.get(targetUid);
    if (socks) socks.forEach(sid => io.sockets.sockets.get(sid)?.disconnect(true));

    return res.json({ ok: true, banned: true, reportCount: count });
  }

  res.json({ ok: true, reportCount: count });
});

// ---------- Messages ----------
/* ✏️ يستثني الرسائل المحذوفة "لدي" */
app.get('/api/messages/:otherUid', authMiddleware, (req, res) => {
  const key = convKey(req.uid, req.params.otherUid);
  const msgs = (db.messages[key] || []).filter(m => !(m.deletedFor || []).includes(req.uid));
  res.json({ messages: msgs });
});

app.post('/api/messages/:otherUid', authMiddleware, (req, res) => {
  const otherUid = req.params.otherUid;
  if (!areFriends(req.uid, otherUid)) return res.status(403).json({ error: 'يجب أن تكونا صديقين لإرسال الرسائل' });
  const { type = 'text', text, file, fileName, fileSize, mime, duration } = req.body || {};
  if (!text && !file) return res.status(400).json({ error: 'محتوى الرسالة مطلوب' });
  if (!getUserByUid(otherUid)) return res.status(404).json({ error: 'المستخدم المستقبِل غير موجود' });

  const key = convKey(req.uid, otherUid);
  if (!db.messages[key]) db.messages[key] = [];
  const msg = {
    id: crypto.randomUUID(), from: req.uid, timestamp: Date.now(),
    type, text, file, fileName, fileSize, mime, duration
  };
  db.messages[key].push(msg); saveDB();
  emitToUser(otherUid, 'message:new', { message: msg, from: req.uid });
  res.json({ message: msg });
});

/* ✏️ حذف رسالة (لدي / لدى الطرفين) */
app.delete('/api/messages/:otherUid/:messageId', authMiddleware, (req, res) => {
  const otherUid = req.params.otherUid;
  const messageId = req.params.messageId;
  const scope = String(req.query.scope || 'me');

  const key = convKey(req.uid, otherUid);
  const msgs = db.messages[key];
  if (!msgs) return res.status(404).json({ error: 'المحادثة غير موجودة' });

  const idx = msgs.findIndex(m => String(m.id) === String(messageId));
  if (idx < 0) return res.status(404).json({ error: 'الرسالة غير موجودة' });

  if (scope === 'both') {
    msgs.splice(idx, 1);
    saveDB();
    emitToUser(req.uid, 'message:deleted', { messageId, scope: 'both', otherUid });
    emitToUser(otherUid, 'message:deleted', { messageId, scope: 'both', otherUid: req.uid });
  } else {
    const m = msgs[idx];
    if (!Array.isArray(m.deletedFor)) m.deletedFor = [];
    if (!m.deletedFor.includes(req.uid)) m.deletedFor.push(req.uid);
    saveDB();
    emitToUser(req.uid, 'message:deleted', { messageId, scope: 'me', otherUid });
  }

  res.json({ ok: true, scope });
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
    const visible = msgs.filter(m => !(m.deletedFor || []).includes(req.uid));
    if (visible.length === 0) return;
    convs.push({
      otherUid, otherUser: userSummary(otherUser),
      lastMessage: visible[visible.length - 1], count: visible.length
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
    return { ...s, author: u ? userSummary(u) : { uid: s.uid, name: s.uid, username: '' } };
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
  io.emit('status:new', { status, author: userSummary(req.user) });
  res.json({ status });
});

app.delete('/api/statuses/:id', authMiddleware, (req, res) => {
  const idx = db.statuses.findIndex(s => s.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'الحالة غير موجودة' });
  if (db.statuses[idx].uid !== req.uid && !req.user.isAdmin) return res.status(403).json({ error: 'لا يمكنك حذف حالة غيرك' });
  db.statuses.splice(idx, 1); saveDB();
  res.json({ ok: true });
});

// ---------- Upload ----------
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'لم يتم إرسال ملف' });
  res.json({ url: `/uploads/${req.file.filename}`, name: req.file.originalname, size: req.file.size, mime: req.file.mimetype });
});

// ---------- Admin ----------
app.post('/api/admin/verify', authMiddleware, adminOnly, (req, res) => {
  const { password } = req.body || {};
  if (password === ADMIN_PASSWORD) return res.json({ ok: true });
  res.status(401).json({ error: 'كلمة السر غير صحيحة' });
});

app.get('/api/admin/users', authMiddleware, adminOnly, (req, res) => {
  const users = db.users.map(u => ({
    ...u,
    isMainAdmin: isMainAdmin(u),
    _online: onlineUsers.has(uid(u))
  }));
  res.json({ users });
});

app.post('/api/admin/users', authMiddleware, adminOnly, (req, res) => {
  const { countryCode, phone, country, countryFlag, name, username, isAdmin } = req.body || {};
  if (!countryCode || !phone || !name || !username) return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم غير صالح' });
  if (getUserByPhone(countryCode, phone)) return res.status(409).json({ error: 'هذا الرقم مسجّل من قبل' });
  if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ error: 'اسم المستخدم محجوز' });

  const isMain = phone === ADMIN_PHONE && countryCode === ADMIN_CODE;
  const newUser = {
    phone, countryCode, country: country || 'غير محدد', countryFlag: countryFlag || '🌍',
    name: name.trim(), username: username.toLowerCase(),
    isAdmin: !!isAdmin || isMain,
    isMainAdmin: isMain,
    createdAt: Date.now()
  };
  db.users.push(newUser); saveDB();
  res.json({ user: newUser });
});

/* ✏️ يدعم تعديل countryCode و phone و country مع نقل البيانات */
app.put('/api/admin/users/:uid', authMiddleware, adminOnly, (req, res) => {
  const target = getUserByUid(req.params.uid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const { name, username, isAdmin, countryCode, phone, country, countryFlag } = req.body || {};

  if (name !== undefined) {
    if (name.trim().length < 2) return res.status(400).json({ error: 'الاسم قصير' });
    target.name = name.trim();
  }

  if (username !== undefined) {
    const u = username.trim().toLowerCase();
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(u)) return res.status(400).json({ error: 'اسم مستخدم غير صالح' });
    if (db.users.some(x => uid(x) !== req.params.uid && x.username.toLowerCase() === u)) {
      return res.status(409).json({ error: 'اسم المستخدم محجوز' });
    }
    target.username = u;
  }

  if (isAdmin !== undefined) {
    if (isMainAdmin(target) && !isAdmin) {
      return res.status(403).json({ error: 'لا يمكن تخفيض صلاحية المدير الرئيسي' });
    }
    target.isAdmin = !!isAdmin;
  }

  // ✏️ تعديل الرقم/الدولة مع الترحيل
  const oldUid = uid(target);
  const newCountryCode = countryCode !== undefined ? String(countryCode).trim() : target.countryCode;
  const newPhone = phone !== undefined ? String(phone).trim() : target.phone;

  if (!/^\+\d{1,4}$/.test(newCountryCode)) {
    return res.status(400).json({ error: 'رمز الدولة غير صالح' });
  }
  if (!/^\d{7,15}$/.test(newPhone)) {
    return res.status(400).json({ error: 'رقم الهاتف غير صالح' });
  }

  if (newCountryCode !== target.countryCode || newPhone !== target.phone) {
    if (db.users.some(u => uid(u) !== oldUid && u.countryCode === newCountryCode && u.phone === newPhone)) {
      return res.status(409).json({ error: 'هذا الرقم مسجّل لمستخدم آخر' });
    }
    target.countryCode = newCountryCode;
    target.phone = newPhone;
    const newUid = uid(target);
    migrateUid(oldUid, newUid);
  }

  if (country !== undefined) target.country = String(country).trim() || target.country;
  if (countryFlag !== undefined) target.countryFlag = String(countryFlag).trim() || target.countryFlag;

  saveDB();

  const result = { user: target };
  if (oldUid === req.uid || uid(target) === req.uid) {
    result.token = signToken(target);
  }
  res.json(result);
});

app.delete('/api/admin/users/:uid', authMiddleware, adminOnly, (req, res) => {
  const target = getUserByUid(req.params.uid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (isMainAdmin(target)) return res.status(403).json({ error: 'لا يمكن حذف المدير الرئيسي' });
  db.users = db.users.filter(u => uid(u) !== req.params.uid);
  Object.keys(db.messages).forEach(k => { if (k.includes(req.params.uid)) delete db.messages[k]; });
  db.statuses = db.statuses.filter(s => s.uid !== req.params.uid);
  db.requests = db.requests.filter(r => r.from !== req.params.uid && r.to !== req.params.uid);
  saveDB();
  const socks = onlineUsers.get(req.params.uid);
  if (socks) socks.forEach(sid => io.sockets.sockets.get(sid)?.disconnect(true));
  res.json({ ok: true });
});

/* ✏️ حظر رقم — مع حماية المدير الرئيسي */
app.post('/api/admin/ban', authMiddleware, adminOnly, (req, res) => {
  let { targetUid, countryCode, phone, reason } = req.body || {};

  if (targetUid) {
    const target = getUserByUid(targetUid);
    if (target) {
      // ✏️ منع حظر المدير الرئيسي
      if (isMainAdmin(target)) {
        return res.status(403).json({ error: 'لا يمكن حظر المدير الرئيسي' });
      }
      countryCode = target.countryCode;
      phone = target.phone;
    }
  }

  if (!countryCode || !phone) {
    return res.status(400).json({ error: 'countryCode و phone مطلوبان' });
  }
  if (!/^\+\d{1,4}$/.test(countryCode)) {
    return res.status(400).json({ error: 'رمز الدولة غير صالح' });
  }
  if (!/^\d{7,15}$/.test(phone)) {
    return res.status(400).json({ error: 'رقم الهاتف غير صالح' });
  }

  // ✏️ منع حظر رقم المدير الرئيسي حتى بدون targetUid
  if (countryCode === ADMIN_CODE && phone === ADMIN_PHONE) {
    return res.status(403).json({ error: 'لا يمكن حظر المدير الرئيسي' });
  }

  if (isBanned(countryCode, phone)) {
    return res.status(409).json({ error: 'هذا الرقم محظور بالفعل' });
  }

  db.bannedPhones.push({
    countryCode,
    phone,
    bannedAt: Date.now(),
    reason: (reason || '').slice(0, 300),
    bannedBy: req.uid
  });

  const u = getUserByPhone(countryCode, phone);
  if (u) {
    const uUid = uid(u);
    db.users = db.users.filter(x => uid(x) !== uUid);
    Object.keys(db.messages).forEach(k => { if (k.includes(uUid)) delete db.messages[k]; });
    db.statuses = db.statuses.filter(s => s.uid !== uUid);
    db.requests = db.requests.filter(r => r.from !== uUid && r.to !== uUid);

    const socks = onlineUsers.get(uUid);
    if (socks) socks.forEach(sid => io.sockets.sockets.get(sid)?.disconnect(true));
  }

  saveDB();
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
    statusesCount: activeStatuses.length,
    requestsCount: db.requests.filter(r => r.status === 'pending').length,
    reportsCount: db.reports.length,
    bannedCount: db.bannedPhones.length
  });
});

app.get('/api/admin/conversations', authMiddleware, adminOnly, (req, res) => {
  const convs = [];
  Object.entries(db.messages).forEach(([key, msgs]) => {
    if (msgs.length === 0) return;
    const [u1, u2] = key.split('__');
    const user1 = getUserByUid(u1), user2 = getUserByUid(u2);
    convs.push({
      key,
      party1: user1 ? userSummary(user1) : { uid: u1, name: u1, username: '' },
      party2: user2 ? userSummary(user2) : { uid: u2, name: u2, username: '' },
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
  saveDB();
  res.json({ ok: true, removed: before - db.statuses.length });
});

// ==================== 11) Socket.IO ====================
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('no token'));
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = getUserByUid(payload.uid);
    if (!user) return next(new Error('user not found'));
    socket.user = user; socket.uid = uid(user);
    next();
  } catch { next(new Error('invalid token')); }
});

io.on('connection', (socket) => {
  const ip = socket.handshake.address || '';
  const mySubnet = subnet(ip);

  const initUid = socket.uid;
  if (!onlineUsers.has(initUid)) onlineUsers.set(initUid, new Set());
  onlineUsers.get(initUid).add(socket.id);
  socketInfo.set(socket.id, { uid: initUid, ip, subnet: mySubnet });

  console.log(`✅ متصل: ${socket.user.name} (${initUid}) — IP: ${ip}`);

  io.emit('user:online', {
    uid: initUid, name: socket.user.name, username: socket.user.username,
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
      if (info.subnet === mySubnet && info.uid !== socket.uid) lanPeers.push({ uid: info.uid, ip: info.ip });
    });
    if (lanPeers.length > 0) socket.emit('lan:peers', { peers: lanPeers, mySubnet });
  }

  socket.on('message:send', (data) => {
    const userUid = socket.uid;
    const { to, type = 'text', text, file, fileName, fileSize, mime, duration } = data || {};
    if (!to || !getUserByUid(to)) return;

    if (!areFriends(userUid, to)) {
      socket.emit('message:error', { error: 'يجب أن تكونا صديقين لإرسال الرسائل' });
      return;
    }

    const key = convKey(userUid, to);
    if (!db.messages[key]) db.messages[key] = [];
    const msg = {
      id: crypto.randomUUID(), from: userUid, timestamp: Date.now(),
      type, text, file, fileName, fileSize, mime, duration
    };
    db.messages[key].push(msg); saveDB();
    emitToUser(to, 'message:new', { message: msg, from: userUid });
    socket.emit('message:sent', { message: msg });
  });

  socket.on('typing:start', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('typing:start', { from: socket.uid }));
  });

  socket.on('typing:stop', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('typing:stop', { from: socket.uid }));
  });

  socket.on('call:offer', ({ to, offer, type }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:offer', {
      from: socket.uid, fromName: socket.user.name, fromAvatar: socket.user.avatar, offer, type
    }));
  });

  socket.on('call:answer', ({ to, answer }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:answer', { from: socket.uid, answer }));
  });

  socket.on('call:ice', ({ to, candidate }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:ice', { from: socket.uid, candidate }));
  });

  socket.on('call:end', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:end', { from: socket.uid }));
  });

  socket.on('call:reject', ({ to }) => {
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:reject', { from: socket.uid }));
  });

  socket.on('disconnect', () => {
    const userUid = socket.uid;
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
║   👑  المدير: ${ADMIN_CODE} ${ADMIN_PHONE}                          ║
║   📎  الحد الأقصى للملف: ${(MAX_UPLOAD_SIZE / 1024 / 1024)}MB                    ║
║   🔐  ADMIN_PASSWORD: ${isProd ? '********' : ADMIN_PASSWORD}
╚══════════════════════════════════════════════════════════╝
  `);
});

process.on('uncaughtException', (err) => console.error('❌ خطأ غير متوقع:', err));
process.on('unhandledRejection', (err) => console.error('❌ وعد مرفوض:', err));
