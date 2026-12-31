/* ============================================================
   تواصل — الخادم (Server)
   ------------------------------------------------------------
   الميزات الكاملة:
   - المصادقة (JWT) + كلمة سر اختيارية
   - الصداقات + الطلبات
   - الرسائل + الردود + التفاعلات + الحذف
   - الإيصالات (تم القراءة / آخر ظهور)
   - الحذف التلقائي (مباشر / 24س / 3أ / أسبوع / شهر)
   - القروبات + إدارة المدراء
   - الملصقات
   - الحالات + الرد على الحالة (تظهر للأصدقاء فقط إلا المدير)
   - المكالمات + المكالمات الفائتة
   - لقطات الشاشة + إجراءات الرسائل
   - إشعارات الإدارة الجماعية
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

// ==================== 1) الإعدادات ====================
const PORT           = process.env.PORT || 3000;
const JWT_SECRET     = process.env.JWT_SECRET || 'tawasul-secret-change-me-in-production';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '770mm712071';

// ✏️ المدير الرئيسي (السعودية)
const ADMIN_PHONE    = '55123457';
const ADMIN_CODE     = '+966';

// ✏️ المدير القديم (للترحيل التلقائي)
const OLD_ADMIN_PHONE = '770712071';
const OLD_ADMIN_CODE  = '+967';

const REPORTS_THRESHOLD = 50;

const STORAGE_ROOT = process.env.STORAGE_DIR || __dirname;
const DATA_DIR     = path.join(STORAGE_ROOT, 'data');
const UPLOAD_DIR   = path.join(STORAGE_ROOT, 'uploads');

if (!fs.existsSync(DATA_DIR))   fs.mkdirSync(DATA_DIR,   { recursive: true });
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ==================== 2) قاعدة البيانات ====================
const DB_FILES = {
  users:          path.join(DATA_DIR, 'users.json'),
  messages:       path.join(DATA_DIR, 'messages.json'),
  statuses:       path.join(DATA_DIR, 'statuses.json'),
  requests:       path.join(DATA_DIR, 'requests.json'),
  reports:        path.join(DATA_DIR, 'reports.json'),
  bannedPhones:   path.join(DATA_DIR, 'bannedPhones.json'),
  groups:         path.join(DATA_DIR, 'groups.json'),
  groupMessages:  path.join(DATA_DIR, 'groupMessages.json'),
  stickers:       path.join(DATA_DIR, 'stickers.json'),
  autoDelete:     path.join(DATA_DIR, 'autoDelete.json'),
  adminNotifs:    path.join(DATA_DIR, 'adminNotifications.json')
};

const db = {
  users:          [],
  messages:       {},   // { convKey: [msg] }
  statuses:       [],
  requests:       [],
  reports:        [],
  bannedPhones:   [],
  groups:         [],   // [{ id, name, creatorUid, admins:[], members:[], avatar, description, createdAt }]
  groupMessages:  {},   // { groupId: [msg] }
  stickers:       [],   // [{ id, uid, url, type, createdAt }]
  autoDelete:     {},   // { convKey: { setting, setBy, setAt } }
  adminNotifs:    []    // [{ id, text, type, createdBy, createdAt }]
};

// ==================== 3) الحالة الحية ====================
const onlineUsers = new Map();  // { uid: Set<socketId> }
const socketInfo  = new Map();  // { socketId: { uid, ip, subnet } }
const callState   = new Map();  // { convKey: { from, to, type, startedAt, answered } }
let io = null;

// ==================== 4) أدوات ====================
function uid(user) { return `${user.countryCode}:${user.phone}`; }
function convKey(u1, u2) { return [u1, u2].sort().join('__'); }
function getUserByUid(u) { return db.users.find(x => uid(x) === u); }
function getUserByPhone(cc, p) { return db.users.find(u => u.countryCode === cc && u.phone === p); }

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
    uid: uid(u),
    name: u.name,
    username: u.username,
    avatar: u.avatar,
    bio: u.bio || '',
    country: u.country,
    countryFlag: u.countryFlag,
    countryCode: u.countryCode,
    phone: u.phone,
    isAdmin: u.isAdmin,
    isMainAdmin: isMainAdmin(u),
    lastSeen: u.lastSeen || null,
    createdAt: u.createdAt,
    hasPassword: !!u.password
  };
}

/* ✏️ ملخص إداري يشمل كلمة السر (للمدير فقط) */
function adminUserSummary(u) {
  if (!u) return null;
  return {
    ...userSummary(u),
    email: u.email || '',
    password: u.password || null,
    _online: onlineUsers.has(uid(u))
  };
}

function hideAvatars(data, viewer) {
  const me = getUserByUid(viewer);
  if (!data || me?.isAdmin) return data;
  const copy = JSON.parse(JSON.stringify(data));
  const hidden = id => id && id !== viewer && getUserByUid(id) && !areFriends(viewer, id);
  const walk = o => {
    if (!o || typeof o !== 'object') return;
    if (o.avatar && hidden(o.uid || o.from)) o.avatar = null;
    if (o.senderAvatar && hidden(o.from)) o.senderAvatar = null;
    Object.values(o).forEach(walk);
  };
  walk(copy);
  return copy;
}
function emitToUser(userUid, event, payload) {
  const m = payload?.message;
  if (m && m.type !== 'system' && payload.from !== userUid) {
    if (event === 'message:new') notify(userUid, nameOf(payload.from), 'أرسل لك رسالة', 'msg-' + payload.from);
    if (event === 'group:message:new') notify(userUid, getGroup(payload.groupId)?.name || 'قروب', `${nameOf(payload.from)} أرسل رسالة`, 'grp-' + payload.groupId);
  }
  if (!io) return;
  const socks = onlineUsers.get(userUid);
  if (socks) { const safe = hideAvatars(payload, userUid); socks.forEach(sid => io.to(sid).emit(event, safe)); }
}

function emitToGroup(groupId, event, payload, excludeUid = null) {
  const group = db.groups.find(g => g.id === groupId);
  if (!group) return;
  group.members.forEach(memberUid => {
    if (excludeUid && memberUid === excludeUid) return;
    emitToUser(memberUid, event, payload);
  });
}

function subnet(ip) {
  if (!ip) return null;
  if (ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1') return 'localhost';
  const clean = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = clean.split('.');
  if (parts.length === 4) return parts.slice(0, 3).join('.');
  return clean;
}

/* ✏️ نقل كل بيانات uid قديم إلى uid جديد */
function migrateUid(oldUid, newUid) {
  if (!oldUid || !newUid || oldUid === newUid) return;

  db.requests.forEach(r => {
    if (r.from === oldUid) r.from = newUid;
    if (r.to   === oldUid) r.to   = newUid;
  });

  db.statuses.forEach(s => { if (s.uid === oldUid) s.uid = newUid; });

  db.reports.forEach(r => {
    if (r.reporter === oldUid) r.reporter = newUid;
    if (r.target   === oldUid) r.target   = newUid;
  });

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
      if (copy.reactions && typeof copy.reactions === 'object') {
        if (copy.reactions[oldUid]) {
          copy.reactions[newUid] = copy.reactions[oldUid];
          delete copy.reactions[oldUid];
        }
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

  // نقل القروبات
  db.groups.forEach(g => {
    g.members = g.members.map(x => x === oldUid ? newUid : x);
    g.admins  = g.admins.map(x => x === oldUid ? newUid : x);
    if (g.creatorUid === oldUid) g.creatorUid = newUid;
  });

  // نقل autoDelete
  Object.entries(db.autoDelete).forEach(([key, cfg]) => {
    if (key.includes(oldUid)) {
      const parts = key.split('__').map(p => p === oldUid ? newUid : p).sort();
      const newKey = parts.join('__');
      delete db.autoDelete[key];
      db.autoDelete[newKey] = cfg;
    }
  });

  // المتصلون
  if (onlineUsers.has(oldUid)) {
    const oldSet = onlineUsers.get(oldUid);
    onlineUsers.delete(oldUid);
    const existing = onlineUsers.get(newUid) || new Set();
    oldSet.forEach(sid => existing.add(sid));
    onlineUsers.set(newUid, existing);
  }

  socketInfo.forEach(info => { if (info.uid === oldUid) info.uid = newUid; });

  if (io && io.sockets && io.sockets.sockets) {
    io.sockets.sockets.forEach(sock => {
      if (sock.uid === oldUid) sock.uid = newUid;
    });
  }

  saveDB();
}

// ==================== 5) حفظ / تحميل ====================
function saveDB() {
  Object.entries(DB_FILES).forEach(([key, file]) => {
    try { fs.writeFileSync(file, JSON.stringify(db[key], null, 2), 'utf8'); }
    catch (err) { console.error(`⚠️ خطأ في حفظ ${file}:`, err.message); }
  });
}

function migrateAdmin() {
  if (OLD_ADMIN_PHONE === ADMIN_PHONE && OLD_ADMIN_CODE === ADMIN_CODE) return;

  const oldUid = `${OLD_ADMIN_CODE}:${OLD_ADMIN_PHONE}`;
  const newUid = `${ADMIN_CODE}:${ADMIN_PHONE}`;
  if (oldUid === newUid) return;

  const oldAdmin = db.users.find(u => u.phone === OLD_ADMIN_PHONE && u.countryCode === OLD_ADMIN_CODE);
  const newAdmin = db.users.find(u => u.phone === ADMIN_PHONE && u.countryCode === ADMIN_CODE);

  if (oldAdmin && !newAdmin) {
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

  // إزالة أي حظر عن المدير الرئيسي
  const beforeBan = db.bannedPhones.length;
  db.bannedPhones = db.bannedPhones.filter(
    b => !(b.countryCode === ADMIN_CODE && b.phone === ADMIN_PHONE)
  );
  if (db.bannedPhones.length !== beforeBan) {
    saveDB();
    console.log('✅ تم إزالة الحظر عن المدير الرئيسي');
  }

  // ترحيل المدير القديم
  migrateAdmin();

  // ✏️ ضبط الحقول الجديدة لكل المستخدمين
  db.users.forEach(u => {
    if (u.bio === undefined) u.bio = '';
    if (u.password === undefined) u.password = null;
    if (u.lastSeen === undefined) u.lastSeen = null;
  });

  // التأكد من وجود المدير الرئيسي
  const adminExists = db.users.some(
    u => u.phone === ADMIN_PHONE && u.countryCode === ADMIN_CODE
  );
  if (!adminExists) {
    db.users.push({
      phone: ADMIN_PHONE, countryCode: ADMIN_CODE,
      country: 'السعودية', countryFlag: '🇸🇦',
      name: 'المدير', username: 'admin',
      bio: '', password: null, lastSeen: null,
      isAdmin: true, isMainAdmin: true,
      createdAt: Date.now()
    });
    saveDB();
    console.log(`✅ تم بذر حساب المدير الرئيسي (${ADMIN_CODE} ${ADMIN_PHONE})`);
  } else {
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

// ==================== 6) Multer ====================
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
    const allowed = /\.(jpg|jpeg|png|gif|webp|mp4|webm|mov|mp3|wav|ogg|m4a|aac|opus|pdf|doc|docx|xls|xlsx|txt|zip|rar|html|htm)$/i;
    if (!allowed.test(path.extname(file.originalname))) return cb(new Error('امتداد الملف غير مدعوم'));
    cb(null, true);
  }
});

// ==================== 7) Express + Socket.IO ====================
const app = express();
const server = http.createServer(app);
io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 15 * 1024 * 1024
});

app.use(cors());
// حظر الجوال: معرّف ثابت للمتصفح في كوكي
app.use((req, res, next) => {
  let did = /(?:^|;\s*)did=([a-f0-9]{32})/.exec(req.headers.cookie || '')?.[1];
  if (!did) {
    did = crypto.randomBytes(16).toString('hex');
    res.append('Set-Cookie', `did=${did}; Path=/; Max-Age=315360000; HttpOnly; SameSite=Lax`);
  }
  req.did = did;
  if (req.path.startsWith('/api') && db.bannedPhones.some(b => b.device === did)) {
    return res.status(403).json({ error: 'هذا الجوال محظور من الموقع' });
  }
  const json = res.json.bind(res);
  res.json = body => {
    const id = req.uid || (body?.token && body.user?.uid);
    const user = id && getUserByUid(id);
    if (user && !user.devices?.includes(did)) { (user.devices = user.devices || []).push(did); saveDB(); }
    return json(body);
  };
  next();
});
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = body => json(req.uid ? hideAvatars(body, req.uid) : body);
  next();
});
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
// ملفات HTML تنزل تحميل ولا تشتغل داخل الموقع (حماية الحسابات)
app.use('/uploads', (req, res, next) => {
  if (/\.html?$/i.test(req.path)) {
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Security-Policy', 'sandbox');
  }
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
// منع تنزيل ملفات البيانات وكود السيرفر من المتصفح
app.use((req, res, next) => {
  let f;
  try { f = path.posix.normalize(decodeURIComponent(req.path)).toLowerCase(); } catch { return res.sendStatus(400); }
  if (!f.startsWith('/api') && f !== '/manifest.json' && /\.json$|^\/(data|node_modules)\/|^\/server[\w.-]*\.js$/.test(f)) return res.sendStatus(404);
  next();
});
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.send(`
    self.addEventListener('push', event => {
      let payload = {};
      try { payload = event.data ? event.data.json() : {}; }
      catch { payload = { body: event.data ? event.data.text() : 'لديك رسالة جديدة' }; }
      const title = payload.title || 'تواصل';
      const options = {
        body: payload.body || 'لديك رسالة جديدة',
        icon: payload.icon || '/favicon.ico',
        badge: payload.badge || '/favicon.ico',
        tag: payload.tag || 'tawasul',
        renotify: true,
        data: { url: payload.url || '/app-v2.html' }
      };
      event.waitUntil(self.registration.showNotification(title, options));
    });

    self.addEventListener('notificationclick', event => {
      event.notification.close();
      const target = new URL(event.notification.data?.url || '/app-v2.html', self.location.origin).href;
      event.waitUntil((async () => {
        const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of windows) {
          if (new URL(client.url).origin !== self.location.origin) continue;
          if (client.navigate && new URL(client.url).pathname !== new URL(target).pathname) await client.navigate(target);
          await client.focus();
          return;
        }
        await clients.openWindow(target);
      })());
    });
  `);
});

app.use(express.static(__dirname));

/* ===== إشعارات خارج الموقع (Web Push) ===== */
let webpush = null, pushSubs = [];
const pushFile = n => path.join(DATA_DIR, n);
const savePush = () => { try { fs.writeFileSync(pushFile('push.json'), JSON.stringify(pushSubs)); } catch {} };
try {
  webpush = require('web-push');
  let keys;
  try { keys = JSON.parse(fs.readFileSync(pushFile('vapid.json'), 'utf8')); }
  catch { keys = webpush.generateVAPIDKeys(); fs.mkdirSync(path.dirname(pushFile('vapid.json')), { recursive: true }); fs.writeFileSync(pushFile('vapid.json'), JSON.stringify(keys)); }
  webpush.setVapidDetails('mailto:mhmdbdalmjydaljbahy48@gmail.com', keys.publicKey, keys.privateKey);
  webpush.publicKeyValue = keys.publicKey;
  try { pushSubs = JSON.parse(fs.readFileSync(pushFile('push.json'), 'utf8')); } catch {}
} catch (e) { webpush = null; console.warn('الإشعارات متوقفة:', e.message); }
const disguise = { msg: 'تعال لكي ترفع مستواك', grp: 'تعال لكي ترفع مستواك', call: 'يتكلم', typing: 'تعال شوف الجديد' };
function sendPush(x, data) {
  return webpush.sendNotification(x.sub, JSON.stringify(data), { TTL: 60 * 60, urgency: 'high' }).catch(err => {
    console.warn('push:', err.statusCode, err.body || err.message);
    if ([401, 403, 404, 410].includes(err.statusCode)) { pushSubs = pushSubs.filter(y => y !== x); savePush(); }
    throw err;
  });
}
function notify(userUid, title, body, tag) {
  if (!webpush || !getUserByUid(userUid) || onlineUsers.has(userUid)) return;
  const kind = String(tag || '').split('-')[0];
  pushSubs.filter(x => x.uid === userUid).forEach(x => {
    const hide = x.custom && disguise[kind];
    sendPush(x, { title: hide ? x.custom : title, body: hide ? disguise[kind] : body, tag: hide ? kind : tag }).catch(() => {});
  });
}
const nameOf = u => getUserByUid(u)?.name || 'شخص';

// ==================== 8) المصادقة ====================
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

// ==================== 9) REST API ====================

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    users: db.users.length,
    conversations: Object.keys(db.messages).length,
    groups: db.groups.length,
    online: onlineUsers.size,
    stickers: db.stickers.length
  });
});

// ---------- Auth ----------
app.post('/api/auth/check-phone', (req, res) => {
  const { countryCode, phone } = req.body || {};
  if (!countryCode || !phone) return res.status(400).json({ error: 'countryCode و phone مطلوبان' });
  const existing = getUserByPhone(countryCode, phone);
  const banned = isBanned(countryCode, phone);
  // ✏️ needsPassword إذا كان الحساب له كلمة سر
  res.json({
    exists: !!existing,
    banned,
    needsPassword: !!(existing && existing.password)
  });
});

app.post('/api/auth/login', (req, res) => {
  const { countryCode, phone, password } = req.body || {};
  if (!countryCode || !phone) return res.status(400).json({ error: 'countryCode و phone مطلوبان' });
  if (isBanned(countryCode, phone)) {
    return res.status(403).json({ error: 'هذا الرقم محظور نهائياً' });
  }
  const user = getUserByPhone(countryCode, phone);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });

  // ✏️ التحقق من كلمة السر إذا كانت مفعّلة
  if (user.password) {
    if (!password) return res.status(401).json({ error: 'كلمة السر مطلوبة' });
    if (String(password) !== String(user.password)) {
      return res.status(401).json({ error: 'كلمة السر غير صحيحة' });
    }
  }

  res.json({ token: signToken(user), user: userSummary(user) });
});

/* ===== رمز تأكيد بالبريد عند إنشاء الحساب فقط ===== */
const mailCodes = new Map();
const mailOffFile = () => path.join(DATA_DIR, 'email-verify-off');
const mailVerifyConfigured = () => process.env.MAIL_VERIFY_ENABLED === 'true' && !!process.env.MAIL_URL;
const mailOn = () => mailVerifyConfigured() && !fs.existsSync(mailOffFile());
app.get('/api/admin/email-verify', authMiddleware, adminOnly, (req, res) => {
  res.json({ enabled: mailOn(), configured: mailVerifyConfigured() });
});
app.post('/api/admin/email-verify', authMiddleware, adminOnly, (req, res) => {
  if (req.body?.enabled && !mailVerifyConfigured()) {
    return res.status(400).json({ error: 'تأكيد الإيميل مؤجل حالياً أو إعدادات البريد غير مكتملة' });
  }
  if (req.body?.enabled) fs.rmSync(mailOffFile(), { force: true });
  else fs.writeFileSync(mailOffFile(), '1');
  res.json({ ok: true, enabled: mailOn() });
});
app.post('/api/auth/send-code', async (req, res) => {
  if (!mailOn()) return res.json({ required: false });
  const { countryCode, phone, email } = req.body || {};
  const mail = String(email || '').trim().toLowerCase();
  if (!mail) return res.json({ required: true });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return res.status(400).json({ error: 'البريد غير صالح' });
  if (db.users.some(u => u.email === mail)) return res.status(409).json({ error: 'البريد مستخدم لحساب آخر' });
  const key = countryCode + phone;
  if ([...mailCodes].some(([k, v]) => (k === key || v.mail === mail) && Date.now() - v.at < 60000)) return res.status(429).json({ error: 'انتظر دقيقة ثم حاول' });
  const code = String(crypto.randomInt(100000, 1000000));
  try {
    const r = await fetch(process.env.MAIL_URL, { method: 'POST', body: JSON.stringify({ key: process.env.MAIL_KEY, to: mail, code }) });
    if ((await r.text()).trim() !== 'ok') throw new Error('رفض');
  } catch { return res.status(502).json({ error: 'تعذّر إرسال الرمز' }); }
  mailCodes.set(key, { mail, code, at: Date.now(), tries: 0 });
  res.json({ required: true, sent: true });
});

app.post('/api/auth/verify-code', (req, res) => {
  const { countryCode, phone, code } = req.body || {};
  const c = mailCodes.get(String(countryCode) + phone);
  if (!c || Date.now() - c.at > 600000 || ++c.tries > 5 || c.code !== String(code || '').trim()) {
    return res.status(403).json({ error: 'الرمز خطأ، تأكد من إيميلك' });
  }
  c.tries = 0;
  c.at = Date.now();
  res.json({ ok: true });
});

app.post('/api/auth/register', (req, res) => {
  let verifiedEmail = null;
  if (mailOn() && !(req.body?.phone === ADMIN_PHONE && req.body?.countryCode === ADMIN_CODE)) {
    const c = mailCodes.get(String(req.body?.countryCode) + req.body?.phone);
    if (!c || Date.now() - c.at > 600000 || ++c.tries > 5 || c.code !== String(req.body?.code || '').trim()) {
      return res.status(403).json({ error: 'رمز التأكيد غير صحيح أو منتهي' });
    }
    verifiedEmail = c.mail;
  }
  const { countryCode, phone, country, countryFlag, name, username, password } = req.body || {};
  if (!countryCode || !phone || !name || !username) return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم: 3-20 حرفاً إنجليزياً أو رقماً أو _' });

  if (isBanned(countryCode, phone)) {
    return res.status(403).json({ error: 'هذا الرقم محظور نهائياً ولا يمكن التسجيل به مرة أخرى' });
  }
  if (getUserByPhone(countryCode, phone)) return res.status(409).json({ error: 'هذا الرقم مسجّل من قبل' });
  if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ error: 'اسم المستخدم محجوز' });

  const isMain = phone === ADMIN_PHONE && countryCode === ADMIN_CODE;
  const newUser = {
    email: verifiedEmail,
    phone, countryCode,
    country: country || 'غير محدد', countryFlag: countryFlag || '🌍',
    name: name.trim(), username: username.toLowerCase(),
    bio: '',
    password: password ? String(password) : null,   // ✏️ اختيارية
    lastSeen: null,
    isAdmin: isMain,
    isMainAdmin: isMain,
    createdAt: Date.now()
  };
  db.users.push(newUser); saveDB();
  res.json({ token: signToken(newUser), user: userSummary(newUser) });
});

app.get('/api/auth/me', authMiddleware, (req, res) => res.json({ user: userSummary(req.user) }));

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
  const me = req.params.uid === req.uid;
  const friend = me || areFriends(req.uid, req.params.uid) || isMainAdmin(user);
  const summary = userSummary(user);
  // صورة الملف الشخصي والخلفية والرقم فقط للأصدقاء (أو لنفسك)
  if (!friend) {
    summary.avatar = null;
    summary.phone = null;
  }
  res.json({
    user: {
      ...summary,
      cover: friend ? (user.cover || null) : null,
      phone: friend ? user.phone : null
    }
  });
});

/* ✏️ يدعم bio + password */
app.put('/api/users/me', authMiddleware, (req, res) => {
  const { name, username, avatar, bio, password, cover } = req.body || {};
  const user = req.user;
  if (cover !== undefined && /^\/uploads\/[\w.\-]+$/.test(cover)) user.cover = cover;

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
  if (bio !== undefined) user.bio = String(bio).slice(0, 150);

  // ✏️ كلمة السر
  if (password !== undefined) {
    if (password === null || password === '' || String(password).trim() === '') {
      user.password = null;   // إزالة كلمة السر
    } else {
      user.password = String(password);
    }
  }

  saveDB();
  io.emit('user:update', {
    uid: req.uid,
    name: user.name,
    username: user.username,
    avatar: user.avatar,
    bio: user.bio
  });
  res.json({ user: userSummary(user) });
});

/* ✏️ تغيير كلمة السر بمعرفة القديمة */
app.put('/api/users/me/password', authMiddleware, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const user = req.user;

  if (user.password) {
    if (!currentPassword || String(currentPassword) !== String(user.password)) {
      return res.status(401).json({ error: 'كلمة السر الحالية غير صحيحة' });
    }
  }

  if (!newPassword || String(newPassword).trim() === '') {
    user.password = null;
  } else {
    user.password = String(newPassword);
  }

  saveDB();
  res.json({ ok: true });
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
      const visibleMsgs = applyAutoDelete(key, db.messages[key] || [], req.uid);
      return {
        otherUid,
        otherUser: userSummary(u),
        lastMessage: visibleMsgs[visibleMsgs.length - 1] || null,
        count: visibleMsgs.length,
        unread: visibleMsgs.filter(m => m.from !== req.uid && !m.readAt).length,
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
  delete db.autoDelete[convKey(req.uid, otherUid)];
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

// ---------- Auto-Delete helpers ----------
function applyAutoDelete(key, msgs, currentUid) {
  // 1) إخفاء المحذوف "لدي"
  let list = msgs.filter(m => !(m.deletedFor || []).includes(currentUid));

  // 2) تطبيق الحذف التلقائي
  const cfg = db.autoDelete[key];
  if (!cfg || cfg.setting === 'never') return list;

  const now = Date.now();
  const setting = cfg.setting;

  if (setting === 'instant') {
    return list.filter(m => !m.readAt);
  }

  const limits = {
    '24h': 24 * 3600 * 1000,
    '3d':  3 * 24 * 3600 * 1000,
    '7d':  7 * 24 * 3600 * 1000,
    '30d': 30 * 24 * 3600 * 1000
  };
  const limit = limits[setting];
  if (!limit) return list;
  return list.filter(m => (now - m.timestamp) < limit);
}

// ---------- Messages ----------
app.get('/api/messages/:otherUid', authMiddleware, (req, res) => {
  const key = convKey(req.uid, req.params.otherUid);
  const msgs = applyAutoDelete(key, db.messages[key] || [], req.uid);
  res.json({ messages: msgs });
});

app.post('/api/messages/:otherUid', authMiddleware, (req, res) => {
  const otherUid = req.params.otherUid;
  if (!areFriends(req.uid, otherUid)) return res.status(403).json({ error: 'يجب أن تكونا صديقين لإرسال الرسائل' });
  const { type = 'text', text, file, fileName, fileSize, mime, duration, replyTo } = req.body || {};
  if (!text && !file) return res.status(400).json({ error: 'محتوى الرسالة مطلوب' });
  if (!getUserByUid(otherUid)) return res.status(404).json({ error: 'المستخدم المستقبِل غير موجود' });

  const key = convKey(req.uid, otherUid);
  if (!db.messages[key]) db.messages[key] = [];
  const msg = {
    id: crypto.randomUUID(),
    from: req.uid,
    timestamp: Date.now(),
    type, text, file, fileName, fileSize, mime, duration,
    replyTo: replyTo || null,
    reactions: {},
    readAt: null,
    deletedFor: []
  };
  db.messages[key].push(msg); saveDB();
  emitToUser(otherUid, 'message:new', { message: msg, from: req.uid });
  res.json({ message: msg });
});

/* ✏️ حذف رسالة (لدي / لدى الطرفين) */
app.delete('/api/messages/:otherUid/all', authMiddleware, (req, res) => {
  const scope = String(req.query.scope || 'me');
  const otherUid = req.params.otherUid;
  const key = convKey(req.uid, otherUid);
  const msgs = db.messages[key] || [];

  if (scope === 'both') {
    delete db.messages[key];
    saveDB();
    emitToUser(req.uid, 'messages:cleared', { otherUid, scope: 'both' });
    emitToUser(otherUid, 'messages:cleared', { otherUid: req.uid, scope: 'both' });
  } else {
    msgs.forEach(m => {
      if (!Array.isArray(m.deletedFor)) m.deletedFor = [];
      if (!m.deletedFor.includes(req.uid)) m.deletedFor.push(req.uid);
    });
    saveDB();
    emitToUser(req.uid, 'messages:cleared', { otherUid, scope: 'me' });
  }

  res.json({ ok: true, scope });
});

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

/* ✏️ جديد: حذف كل الرسائل في المحادثة (لدي / لدى الطرفين) */
/* ✏️ جديد: تعليق على رسالة (reaction) */
app.post('/api/messages/:otherUid/:messageId/react', authMiddleware, (req, res) => {
  const { emoji } = req.body || {};
  if (!emoji) return res.status(400).json({ error: 'emoji مطلوب' });

  const otherUid = req.params.otherUid;
  const messageId = req.params.messageId;
  const key = convKey(req.uid, otherUid);
  const msgs = db.messages[key] || [];
  const msg = msgs.find(m => String(m.id) === String(messageId));
  if (!msg) return res.status(404).json({ error: 'الرسالة غير موجودة' });

  if (!msg.reactions) msg.reactions = {};
  msg.reactions[req.uid] = String(emoji).slice(0, 8);
  saveDB();

  emitToUser(req.uid,   'message:reaction', { messageId, otherUid, emoji: msg.reactions[req.uid], from: req.uid });
  emitToUser(otherUid,  'message:reaction', { messageId, otherUid: req.uid, emoji: msg.reactions[req.uid], from: req.uid });

  res.json({ ok: true, reactions: msg.reactions });
});

app.delete('/api/messages/:otherUid/:messageId/react', authMiddleware, (req, res) => {
  const otherUid = req.params.otherUid;
  const messageId = req.params.messageId;
  const key = convKey(req.uid, otherUid);
  const msgs = db.messages[key] || [];
  const msg = msgs.find(m => String(m.id) === String(messageId));
  if (!msg) return res.status(404).json({ error: 'الرسالة غير موجودة' });

  if (msg.reactions) {
    delete msg.reactions[req.uid];
    saveDB();
  }

  emitToUser(req.uid,   'message:reaction', { messageId, otherUid, emoji: null, from: req.uid });
  emitToUser(otherUid,  'message:reaction', { messageId, otherUid: req.uid, emoji: null, from: req.uid });

  res.json({ ok: true });
});

const groupReact = remove => (req, res) => {
  const g = getGroup(req.params.id);
  if (!g || !isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });
  const msg = (db.groupMessages[g.id] || []).find(m => String(m.id) === req.params.messageId);
  if (!msg) return res.status(404).json({ error: 'الرسالة غير موجودة' });
  const emoji = remove ? null : String(req.body?.emoji || '').slice(0, 8);
  msg.reactions = msg.reactions || {};
  if (emoji) msg.reactions[req.uid] = emoji; else delete msg.reactions[req.uid];
  saveDB();
  emitToGroup(g.id, 'message:reaction', { messageId: msg.id, groupId: g.id, emoji, from: req.uid });
  res.json({ ok: true });
};
app.post('/api/groups/:id/messages/:messageId/react', authMiddleware, groupReact(false));
app.delete('/api/groups/:id/messages/:messageId/react', authMiddleware, groupReact(true));

/* ✏️ جديد: تعيين/قراءة الحذف التلقائي */
app.get('/api/messages/:otherUid/auto-delete', authMiddleware, (req, res) => {
  const key = convKey(req.uid, req.params.otherUid);
  const cfg = db.autoDelete[key];
  res.json({ setting: cfg?.setting || 'never' });
});

app.put('/api/messages/:otherUid/auto-delete', authMiddleware, (req, res) => {
  const { setting } = req.body || {};
  const allowed = ['never', 'instant', '24h', '3d', '7d', '30d'];
  if (!allowed.includes(setting)) return res.status(400).json({ error: 'قيمة غير صالحة' });

  const otherUid = req.params.otherUid;
  const key = convKey(req.uid, otherUid);
  db.autoDelete[key] = { setting, setBy: req.uid, setAt: Date.now() };
  saveDB();

  emitToUser(otherUid, 'chat:autodelete', { otherUid: req.uid, setting });
  res.json({ setting });
});

/* ✏️ جديد: إشعار قراءة عبر REST */
app.post('/api/messages/read', authMiddleware, (req, res) => {
  const { otherUid, messageIds } = req.body || {};
  if (!otherUid) return res.status(400).json({ error: 'otherUid مطلوب' });

  const key = convKey(req.uid, otherUid);
  const msgs = db.messages[key] || [];
  const now = Date.now();
  const updated = [];

  msgs.forEach(m => {
    if (m.from === req.uid) return;               // لا نحتفل برسائلي أنا
    if (m.readAt) return;                          // تمت قراءتها
    if (messageIds && Array.isArray(messageIds) && !messageIds.includes(m.id)) return;
    m.readAt = now;
    updated.push(m.id);
  });

  if (updated.length) {
    saveDB();
    updated.forEach(id => emitToUser(otherUid, 'message:read', { messageId: id, by: req.uid, readAt: now }));
  }

  res.json({ ok: true, updated });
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
    const visible = applyAutoDelete(key, msgs, req.uid);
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
/* ✏️ الحالات تظهر للأصدقاء فقط، إلا المدير الرئيسي تظهر للجميع */
app.get('/api/statuses', authMiddleware, (req, res) => {
  const now = Date.now();
  const valid = db.statuses.filter(s => now - s.timestamp < 24 * 3600 * 1000);

  const withAuthor = (s) => {
    const u = getUserByUid(s.uid);
    return { ...s, author: u ? userSummary(u) : { uid: s.uid, name: s.uid, username: '' } };
  };

  const mine = valid.filter(s => s.uid === req.uid).map(withAuthor);

  const others = valid
    .filter(s => s.uid !== req.uid)
    .filter(s => {
      const author = getUserByUid(s.uid);
      if (!author) return false;
      if (isMainAdmin(author)) return true;      // ✏️ المدير يظهر للجميع
      return areFriends(req.uid, s.uid);         // ✏️ غيره للأصدقاء فقط
    })
    .map(withAuthor);

  res.json({ statuses: others, myStatuses: mine });
});

app.post('/api/statuses', authMiddleware, (req, res) => {
  const { text, image } = req.body || {};
  if (!text && !image) return res.status(400).json({ error: 'محتوى الحالة مطلوب' });
  const status = {
    id: crypto.randomUUID(),
    uid: req.uid,
    text: text || '',
    image: image || null,
    timestamp: Date.now(),
    replies: [],
    views: []
  };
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
  const removed = db.statuses.splice(idx, 1)[0];
  saveDB();
  io.emit('status:deleted', { id: removed.id, uid: removed.uid });
  res.json({ ok: true });
});

/* ✏️ تسجيل مشاهدة الحالة + إشعار لصاحبها */
app.post('/api/statuses/:id/view', authMiddleware, (req, res) => {
  const status = db.statuses.find(s => s.id === req.params.id);
  if (!status) return res.status(404).json({ error: 'الحالة غير موجودة' });
  if (status.uid === req.uid) return res.json({ ok: true, views: status.views || [] });
  status.views = status.views || [];
  if (!status.views.some(v => v.uid === req.uid)) {
    status.views.push({ uid: req.uid, name: req.user.name, username: req.user.username, at: Date.now() });
    saveDB();
    emitToUser(status.uid, 'status:viewed', {
      statusId: status.id,
      viewer: { uid: req.uid, name: req.user.name, username: req.user.username },
      viewsCount: status.views.length
    });
  }
  res.json({ ok: true, views: status.views });
});

app.get('/api/statuses/:id/views', authMiddleware, (req, res) => {
  const status = db.statuses.find(s => s.id === req.params.id);
  if (!status) return res.status(404).json({ error: 'الحالة غير موجودة' });
  if (status.uid !== req.uid && !req.user.isAdmin) return res.status(403).json({ error: 'للمالك فقط' });
  res.json({ views: status.views || [] });
});

/* ✏️ جديد: الرد على الحالة */
app.post('/api/statuses/:id/reply', authMiddleware, (req, res) => {
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: 'نص الرد مطلوب' });

  const status = db.statuses.find(s => s.id === req.params.id);
  if (!status) return res.status(404).json({ error: 'الحالة غير موجودة' });
  if (status.uid === req.uid) return res.status(400).json({ error: 'لا يمكنك الرد على حالتك' });

  const author = getUserByUid(status.uid);
  if (!author) return res.status(404).json({ error: 'صاحب الحالة غير موجود' });

  const canReply = areFriends(req.uid, status.uid) || isMainAdmin(author);
  if (!canReply) return res.status(403).json({ error: 'يجب أن تكونا صديقين للرد على الحالة' });

  const key = convKey(req.uid, status.uid);
  if (!db.messages[key]) db.messages[key] = [];

  const msg = {
    id: crypto.randomUUID(),
    from: req.uid,
    timestamp: Date.now(),
    type: 'status-reply',
    text: text.trim(),
    statusId: status.id,
    statusText: status.text,
    statusImage: status.image,
    reactions: {},
    readAt: null,
    deletedFor: []
  };
  db.messages[key].push(msg);
  status.replies = status.replies || [];
  status.replies.push({ from: req.uid, text: text.trim(), timestamp: msg.timestamp, messageId: msg.id });
  saveDB();

  emitToUser(status.uid, 'message:new', { message: msg, from: req.uid });
  emitToUser(status.uid, 'status:reply', { statusId: status.id, from: req.uid, text: text.trim(), messageId: msg.id });

  res.json({ message: msg });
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

// ==================== 10) GROUPS ====================

/* ✏️ Helper: التحقق من عضوية/إدارة القروب */
function getGroup(id) { return db.groups.find(g => g.id === id); }
function isGroupMember(group, uUid) { return group && group.members.includes(uUid); }
function isGroupAdmin(group, uUid) { return group && group.admins.includes(uUid); }

/* ===== البحث عن قروب وطلبات الانضمام ===== */
app.get('/api/group-search', authMiddleware, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json({ groups: [] });
  res.json({ groups: db.groups.filter(g => g.name.toLowerCase().includes(q) && !g.members.includes(req.uid))
    .slice(0, 20).map(g => ({ id: g.id, name: g.name, joinByRequest: g.joinByRequest !== false })) });
});
app.post('/api/groups/:id/join', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (g.members.includes(req.uid)) return res.json({ joined: true });
  if (g.joinByRequest === false) {
    g.members.push(req.uid); setImmediate(systemGroupMsg, g, `انضم ${nameOf(req.uid)} للقروب`);
    saveDB();
    emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
    return res.json({ joined: true });
  }
  g.joinRequests = g.joinRequests || [];
  if (!g.joinRequests.includes(req.uid)) g.joinRequests.push(req.uid);
  saveDB();
  g.admins.forEach(a => emitToUser(a, 'message:action', { from: req.uid, fromName: req.user.name, action: 'joinRequest', data: { group: g.name } }));
  res.json({ pending: true });
});
app.get('/api/groups/:id/manage', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g || !isGroupAdmin(g, req.uid)) return res.status(403).json({ error: 'للمدراء فقط' });
  const info = u => ({ uid: u, name: getUserByUid(u)?.name || u, admin: g.admins.includes(u) });
  res.json({ group: groupSummary(g), requests: (g.joinRequests || []).map(info), members: g.members.map(info) });
});
app.post('/api/groups/:id/join-requests', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g || !isGroupAdmin(g, req.uid)) return res.status(403).json({ error: 'للمدراء فقط' });
  const { uid: target, accept } = req.body || {};
  if (!(g.joinRequests || []).includes(target)) return res.status(404).json({ error: 'الطلب غير موجود' });
  g.joinRequests = g.joinRequests.filter(x => x !== target);
  if (accept && !g.members.includes(target)) { g.members.push(target); setImmediate(systemGroupMsg, g, `انضم ${nameOf(target)} للقروب`); }
  saveDB();
  emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
  res.json({ ok: true });
});

app.get('/api/groups/:id/info', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });
  res.json({ group: groupSummary(g), creator: getUserByUid(g.createdBy || g.admins[0])?.name || '', members: g.members.map(u => ({
    uid: u, name: getUserByUid(u)?.name || u, admin: g.admins.includes(u), online: !!onlineUsers.get(u)?.size })) });
});
app.post('/api/groups/:id/seen', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });
  let changed = false;
  (db.groupMessages[g.id] || []).forEach(m => {
    if (m.from === req.uid || m.seenBy?.includes(req.uid)) return;
    (m.seenBy = m.seenBy || []).push(req.uid);
    changed = true;
  });
  if (changed) saveDB();
  res.json({ ok: true });
});
app.get('/api/groups/:id/messages/:messageId/seen', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });
  const m = (db.groupMessages[g.id] || []).find(x => String(x.id) === req.params.messageId);
  if (!m) return res.status(404).json({ error: 'الرسالة غير موجودة' });
  res.json({ names: (m.seenBy || []).map(u => getUserByUid(u)?.name || u) });
});

app.get('/api/push/key', authMiddleware, (req, res) => res.json({ key: webpush?.publicKeyValue || null }));
app.post('/api/push/subscribe', authMiddleware, (req, res) => {
  const { sub, off, custom } = req.body || {};
  if (!sub?.endpoint) return res.status(400).json({ error: 'اشتراك غير صالح' });
  pushSubs = pushSubs.filter(x => x.sub.endpoint !== sub.endpoint);
  if (!off) pushSubs.push({ uid: req.uid, sub, custom: String(custom || '').trim().slice(0, 40) });
  savePush();
  res.json({ ok: true });
});
app.post('/api/push/test', authMiddleware, async (req, res) => {
  if (!webpush) return res.status(500).json({ error: 'مكتبة web-push غير مثبتة في السيرفر' });
  const mine = pushSubs.filter(x => x.uid === req.uid);
  if (!mine.length) return res.status(400).json({ error: 'ما انحفظ اشتراك الجهاز' });
  try { await sendPush(mine[mine.length - 1], { title: 'تواصل', body: 'الإشعارات شغالة ✅', tag: 'test' }); res.json({ ok: true }); }
  catch (e) { res.status(502).json({ error: `خدمة الإشعارات رفضت (${e.statusCode || e.message})` }); }
});

/* ===== الاقتراحات ===== */
const suggestAt = new Map();
async function suggest(req, res) {
  const text = String(req.body?.text || '').trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: 'اكتب اقتراحك' });
  const who = req.uid || req.ip;
  if (Date.now() - (suggestAt.get(who) || 0) < 60000) return res.status(429).json({ error: 'انتظر دقيقة' });
  suggestAt.set(who, Date.now());
  const subject = req.uid ? 'اقتراح التواصل الاجتماعي' : 'اقتراح من خارج';
  const full = req.uid ? `${text}\n\nمن: ${req.user.name} (${req.user.countryCode} ${req.user.phone})` : text;
  try { fs.appendFileSync(path.join(DATA_DIR, 'suggestions.txt'), `${new Date().toISOString()} ${subject}\n${full}\n\n`); } catch {}
  let emailed = false;
  if (process.env.MAIL_URL) {
    try {
      const r = await fetch(process.env.MAIL_URL, { method: 'POST', body: JSON.stringify({ key: process.env.MAIL_KEY, to: 'mhmdbdalmjydaljbahy48@gmail.com', subject, text: full }) });
      emailed = (await r.text()).trim() === 'ok';
    } catch {}
  }
  res.json({ ok: true, emailed });
}
app.post('/api/suggest', suggest);
app.post('/api/suggest-in', authMiddleware, suggest);

function systemGroupMsg(g, text) {
  const msg = { id: crypto.randomUUID(), type: 'system', text, from: 'system', groupId: g.id, timestamp: Date.now(), deletedFor: [] };
  (db.groupMessages[g.id] = db.groupMessages[g.id] || []).push(msg);
  saveDB();
  emitToGroup(g.id, 'group:message:new', { message: msg, groupId: g.id, from: 'system' });
}

function groupSummary(g) {
  return {
    id: g.id,
    name: g.name,
    description: g.description || '',
    avatar: g.avatar || null,
    creatorUid: g.creatorUid,
    admins: g.admins,
    members: g.members,
    membersCount: g.members.length,
    adminsOnly: !!g.adminsOnly,
    hideMembers: !!g.hideMembers,
    background: g.background || null,
    joinByRequest: g.joinByRequest !== false,
    createdAt: g.createdAt
  };
}

app.get('/api/groups', authMiddleware, (req, res) => {
  const groups = db.groups
    .filter(g => g.members.includes(req.uid))
    .map(g => {
      const msgs = db.groupMessages[g.id] || [];
      return {
        ...groupSummary(g),
        lastMessage: msgs[msgs.length - 1] || null,
        isAdmin: g.admins.includes(req.uid)
      };
    })
    .sort((a, b) => (b.lastMessage?.timestamp || b.createdAt) - (a.lastMessage?.timestamp || a.createdAt));
  res.json({ groups });
});

app.post('/api/groups', authMiddleware, (req, res) => {
  const { name, description, members, avatar } = req.body || {};
  if (!name || name.trim().length < 2) return res.status(400).json({ error: 'اسم القروب مطلوب (حرفان على الأقل)' });

  const uniqueMembers = [...new Set([req.uid, ...(Array.isArray(members) ? members : [])])]
    .filter(u => getUserByUid(u));
  if (uniqueMembers.length < 2) return res.status(400).json({ error: 'القروب يحتاج عضوان على الأقل' });

  const group = {
    id: crypto.randomUUID(),
    name: name.trim(),
    description: description ? String(description).slice(0, 300) : '',
    avatar: avatar || null,
    creatorUid: req.uid,
    admins: [req.uid],
    members: uniqueMembers,
    createdAt: Date.now()
  };
  db.groups.push(group);
  db.groupMessages[group.id] = [];
  saveDB();

  emitToGroup(group.id, 'group:created', { group: groupSummary(group) });
  res.json({ group: groupSummary(group) });
});

app.get('/api/groups/:id', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً في هذا القروب' });
  res.json({ group: groupSummary(g), isAdmin: isGroupAdmin(g, req.uid) });
});

app.put('/api/groups/:id', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupAdmin(g, req.uid)) return res.status(403).json({ error: 'للمدراء فقط' });

  const { name, description, avatar, adminsOnly, joinByRequest, background, hideMembers } = req.body || {};
  if (background !== undefined && /^\/uploads\/[\w.\-]+$/.test(background)) g.background = background;
  if (adminsOnly !== undefined) g.adminsOnly = !!adminsOnly;
  if (joinByRequest !== undefined) g.joinByRequest = !!joinByRequest;
  if (hideMembers !== undefined) g.hideMembers = !!hideMembers;
  if (name !== undefined) {
    if (name.trim().length < 2) return res.status(400).json({ error: 'الاسم قصير' });
    g.name = name.trim();
  }
  if (description !== undefined) g.description = String(description).slice(0, 300);
  if (avatar !== undefined) g.avatar = avatar;

  saveDB();
  emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
  res.json({ group: groupSummary(g) });
});

app.delete('/api/groups/:id', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (g.creatorUid !== req.uid) return res.status(403).json({ error: 'فقط منشئ القروب يمكنه حذفه' });

  emitToGroup(g.id, 'group:deleted', { groupId: g.id });
  db.groups = db.groups.filter(x => x.id !== g.id);
  delete db.groupMessages[g.id];
  saveDB();
  res.json({ ok: true });
});

/* ✏️ مسح كل رسائل القروب — للمشرفين فقط */
app.delete('/api/groups/:id/messages/all', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });
  const scope = String(req.query.scope || 'me');
  if (scope === 'both') {
    if (!isGroupAdmin(g, req.uid)) return res.status(403).json({ error: 'حذف للجميع للمدراء فقط' });
    db.groupMessages[g.id] = [];
    saveDB();
    emitToGroup(g.id, 'group:messages:cleared', { groupId: g.id, scope: 'both' });
  } else {
    const list = db.groupMessages[g.id] || [];
    list.forEach(m => {
      m.deletedFor = m.deletedFor || [];
      if (!m.deletedFor.includes(req.uid)) m.deletedFor.push(req.uid);
    });
    saveDB();
    emitToUser(req.uid, 'group:messages:cleared', { groupId: g.id, scope: 'me' });
  }
  res.json({ ok: true });
});

app.post('/api/groups/:id/leave', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (g.creatorUid === req.uid) return res.status(403).json({ error: 'منشئ القروب لا يخرج — احذف القروب' });
  g.members = g.members.filter(x => x !== req.uid);
  g.admins = g.admins.filter(x => x !== req.uid);
  saveDB();
  emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
  res.json({ ok: true });
});

app.post('/api/groups/:id/report', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  const reason = String((req.body || {}).reason || '').slice(0, 300);
  g.reports = g.reports || [];
  if (g.reports.some(r => r.reporter === req.uid)) {
    return res.status(409).json({ error: 'أبلغت عن هذا القروب مسبقاً' });
  }
  g.reports.push({ reporter: req.uid, reason, at: Date.now() });
  saveDB();
  const count = g.reports.length;
  if (count >= REPORTS_THRESHOLD) {
    g.admins.forEach(adminUid => {
      const admin = getUserByUid(adminUid);
      if (!admin || isMainAdmin(admin)) return;
      for (let i = 0; i < 10; i++) {
        db.reports.push({
          id: crypto.randomUUID(),
          reporter: 'system:group-report',
          target: adminUid,
          reason: `بلاغ جماعي من قروب: ${g.name}`,
          createdAt: Date.now()
        });
      }
      emitToUser(adminUid, 'message:action', {
        from: req.uid, fromName: 'الإدارة', action: 'warning',
        data: { text: `تم حذف قروب «${g.name}» بسبب البلاغات.` }
      });
      const adminReportCount = new Set(db.reports.filter(r => r.target === adminUid).map(r => r.reporter)).size;
      if (adminReportCount >= REPORTS_THRESHOLD && !isBanned(admin.countryCode, admin.phone)) {
        db.bannedPhones.push({ countryCode: admin.countryCode, phone: admin.phone, bannedAt: Date.now(), reason: 'بلاغات قروب' });
        db.users = db.users.filter(u => uid(u) !== adminUid);
        const socks = onlineUsers.get(adminUid);
        if (socks) socks.forEach(sid => io.sockets.sockets.get(sid)?.disconnect(true));
      }
    });
    emitToGroup(g.id, 'group:deleted', { groupId: g.id });
    db.groups = db.groups.filter(x => x.id !== g.id);
    delete db.groupMessages[g.id];
    saveDB();
    return res.json({ ok: true, deleted: true, reportCount: count });
  }
  res.json({ ok: true, reportCount: count });
});

app.put('/api/messages/:otherUid/background', authMiddleware, (req, res) => {
  const otherUid = req.params.otherUid;
  if (!areFriends(req.uid, otherUid)) return res.status(403).json({ error: 'يجب أن تكونا صديقين' });
  const { background } = req.body || {};
  if (!background || !/^\/uploads\/[\w.\-]+$/.test(background)) {
    return res.status(400).json({ error: 'خلفية غير صالحة' });
  }
  const key = convKey(req.uid, otherUid);
  try {
    const bgFile = path.join(DATA_DIR, 'chatBackgrounds.json');
    let map = {};
    try { if (fs.existsSync(bgFile)) map = JSON.parse(fs.readFileSync(bgFile, 'utf8')); } catch {}
    map[key] = background;
    fs.writeFileSync(bgFile, JSON.stringify(map, null, 2), 'utf8');
  } catch (e) { console.error(e); }
  emitToUser(otherUid, 'chat:background', { from: req.uid, background });
  emitToUser(req.uid, 'chat:background', { from: req.uid, background });
  res.json({ ok: true, background });
});

app.get('/api/messages/:otherUid/background', authMiddleware, (req, res) => {
  const key = convKey(req.uid, req.params.otherUid);
  let background = null;
  try {
    const bgFile = path.join(DATA_DIR, 'chatBackgrounds.json');
    if (fs.existsSync(bgFile)) {
      const map = JSON.parse(fs.readFileSync(bgFile, 'utf8'));
      background = map[key] || null;
    }
  } catch {}
  res.json({ background });
});

/* ✏️ رسالة نظام (مثل: صديقك حفظ الصورة) */
app.post('/api/messages/system', authMiddleware, (req, res) => {
  const { to, text } = req.body || {};
  if (!to || !text) return res.status(400).json({ error: 'to و text مطلوبان' });
  if (!areFriends(req.uid, to)) return res.status(403).json({ error: 'يجب أن تكونا صديقين' });
  const key = convKey(req.uid, to);
  if (!db.messages[key]) db.messages[key] = [];
  const msg = {
    id: crypto.randomUUID(),
    from: req.uid,
    timestamp: Date.now(),
    type: 'system',
    text: String(text).slice(0, 200),
    reactions: {},
    readAt: null,
    deletedFor: []
  };
  db.messages[key].push(msg);
  saveDB();
  emitToUser(to, 'message:new', { message: msg, from: req.uid });
  emitToUser(req.uid, 'message:sent', { message: msg });
  res.json({ message: msg });
});

/* ✏️ إضافة عضو */
app.post('/api/groups/:id/members', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupAdmin(g, req.uid)) return res.status(403).json({ error: 'للمدراء فقط' });

  const { uid: newUid } = req.body || {};
  if (!newUid || !getUserByUid(newUid)) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (g.members.includes(newUid)) return res.status(409).json({ error: 'عضو بالفعل' });

  g.members.push(newUid); setImmediate(systemGroupMsg, g, `${nameOf(req.uid)} أضاف ${nameOf(newUid)} للقروب`);
  saveDB();
  emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
  emitToUser(newUid, 'group:added', { group: groupSummary(g) });
  res.json({ group: groupSummary(g) });
});

/* ✏️ إزالة عضو */
app.delete('/api/groups/:id/members/:uid', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  const targetUid = req.params.uid;

  // إما المدير يزيل، أو العضو نفسه يغادر
  if (!isGroupAdmin(g, req.uid) && req.uid !== targetUid) {
    return res.status(403).json({ error: 'غير مصرح' });
  }
  if (targetUid === g.creatorUid) return res.status(403).json({ error: 'لا يمكن إزالة منشئ القروب' });

  g.members = g.members.filter(x => x !== targetUid);
  g.admins  = g.admins.filter(x => x !== targetUid);
  saveDB();

  emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
  emitToUser(targetUid, 'group:removed', { groupId: g.id });
  res.json({ ok: true });
});

/* ✏️ ترقية عضو إلى مدير */
app.post('/api/groups/:id/admins', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupAdmin(g, req.uid)) return res.status(403).json({ error: 'للمدراء فقط' });

  const { uid: newAdminUid } = req.body || {};
  if (!newAdminUid || !g.members.includes(newAdminUid)) {
    return res.status(404).json({ error: 'العضو غير موجود في القروب' });
  }
  if (g.admins.includes(newAdminUid)) return res.status(409).json({ error: 'مدير بالفعل' });

  g.admins.push(newAdminUid);
  saveDB();
  emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
  res.json({ group: groupSummary(g) });
});

/* ✏️ إلغاء صلاحية مدير */
app.delete('/api/groups/:id/admins/:uid', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  // إنزال المشرف لمنشئ القروب فقط
  if (g.creatorUid !== req.uid) return res.status(403).json({ error: 'فقط منشئ القروب ينزل المشرفين' });

  const targetUid = req.params.uid;
  if (targetUid === g.creatorUid) return res.status(403).json({ error: 'لا يمكن تخفيض منشئ القروب' });

  g.admins = g.admins.filter(x => x !== targetUid);
  saveDB();
  emitToGroup(g.id, 'group:updated', { group: groupSummary(g) });
  res.json({ group: groupSummary(g) });
});

/* ✏️ رسائل القروب */
app.get('/api/groups/:id/messages', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });

  const msgs = (db.groupMessages[g.id] || []).filter(m => !(m.deletedFor || []).includes(req.uid));
  res.json({ messages: msgs });
});

app.post('/api/groups/:id/messages', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });

  if (g.adminsOnly && !isGroupAdmin(g, req.uid)) return res.status(403).json({ error: 'الإرسال للمشرفين فقط' });
  const { type = 'text', text, file, fileName, fileSize, mime, duration, replyTo } = req.body || {};
  if (!text && !file) return res.status(400).json({ error: 'محتوى الرسالة مطلوب' });

  if (!db.groupMessages[g.id]) db.groupMessages[g.id] = [];
  const msg = {
    id: crypto.randomUUID(),
    groupId: g.id,
    from: req.uid,
    timestamp: Date.now(),
    type, text, file, fileName, fileSize, mime, duration,
    replyTo: replyTo || null,
    reactions: {},
    readBy: [],
    deletedFor: []
  };
  db.groupMessages[g.id].push(msg);
  saveDB();

  emitToGroup(g.id, 'group:message:new', { message: msg, groupId: g.id, from: req.uid }, req.uid);
  res.json({ message: msg });
});

app.delete('/api/groups/:id/messages/:messageId', authMiddleware, (req, res) => {
  const g = getGroup(req.params.id);
  if (!g) return res.status(404).json({ error: 'القروب غير موجود' });
  if (!isGroupMember(g, req.uid)) return res.status(403).json({ error: 'لست عضواً' });

  const msgs = db.groupMessages[g.id] || [];
  const idx = msgs.findIndex(m => String(m.id) === String(req.params.messageId));
  if (idx < 0) return res.status(404).json({ error: 'الرسالة غير موجودة' });

  const scope = String(req.query.scope || 'me');
  if (scope === 'both') {
    // فقط المرسل أو المدير يمكنه حذف للجميع
    if (msgs[idx].from !== req.uid && !isGroupAdmin(g, req.uid)) {
      return res.status(403).json({ error: 'غير مصرح' });
    }
    msgs.splice(idx, 1);
    saveDB();
    emitToGroup(g.id, 'group:message:deleted', { groupId: g.id, messageId: req.params.messageId, scope: 'both' });
  } else {
    const m = msgs[idx];
    if (!Array.isArray(m.deletedFor)) m.deletedFor = [];
    if (!m.deletedFor.includes(req.uid)) m.deletedFor.push(req.uid);
    saveDB();
    emitToUser(req.uid, 'group:message:deleted', { groupId: g.id, messageId: req.params.messageId, scope: 'me' });
  }

  res.json({ ok: true });
});

// ==================== 11) STICKERS ====================
app.get('/api/stickers', authMiddleware, (req, res) => {
  const list = db.stickers.filter(s => s.uid === req.uid);
  res.json({ stickers: list });
});

app.post('/api/stickers', authMiddleware, (req, res) => {
  const { url, type = 'image' } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url مطلوب' });
  if (!['image', 'video'].includes(type)) return res.status(400).json({ error: 'type يجب أن يكون image أو video' });

  const sticker = {
    id: crypto.randomUUID(),
    uid: req.uid,
    url,
    type,
    createdAt: Date.now()
  };
  db.stickers.push(sticker);
  saveDB();
  res.json({ sticker });
});

app.delete('/api/stickers/:id', authMiddleware, (req, res) => {
  const idx = db.stickers.findIndex(s => s.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'الملصق غير موجود' });
  if (db.stickers[idx].uid !== req.uid) return res.status(403).json({ error: 'غير مصرح' });
  db.stickers.splice(idx, 1);
  saveDB();
  res.json({ ok: true });
});

// ==================== 12) ADMIN NOTIFICATIONS ====================
app.get('/api/admin/notification/current', authMiddleware, (req, res) => {
  // آخر إشعارين لم يقرأهما المستخدم
  const dismissed = (req.user.dismissedNotifs || []);
  const list = db.adminNotifs
    .filter(n => !dismissed.includes(n.id))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 3);
  res.json({ notifications: list });
});

app.post('/api/admin/notification', authMiddleware, adminOnly, (req, res) => {
  const { text, type = 'info' } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: 'نص الإشعار مطلوب' });

  const notif = {
    id: crypto.randomUUID(),
    text: text.trim().slice(0, 500),
    type: ['info', 'warning', 'success', 'danger'].includes(type) ? type : 'info',
    createdBy: req.uid,
    createdAt: Date.now()
  };
  db.adminNotifs.push(notif);
  // احتفظ بآخر 50 إشعاراً
  if (db.adminNotifs.length > 50) db.adminNotifs = db.adminNotifs.slice(-50);
  saveDB();

  // بث لجميع المتصلين
  if (io) io.emit('admin:notification', notif);
  [...new Set(pushSubs.map(x => x.uid))].forEach(u => notify(u, 'إشعار من الإدارة', String(notif.message || notif.text || notif.body || notif.title || 'إشعار جديد'), 'admin-' + notif.createdAt));
  res.json({ notification: notif });
});

app.delete('/api/admin/notification/:id', authMiddleware, adminOnly, (req, res) => {
  db.adminNotifs = db.adminNotifs.filter(n => n.id !== req.params.id);
  saveDB();
  res.json({ ok: true });
});

// إخفاء إشعار لمستخدم معين
app.post('/api/admin/notification/:id/dismiss', authMiddleware, (req, res) => {
  const user = req.user;
  if (!Array.isArray(user.dismissedNotifs)) user.dismissedNotifs = [];
  if (!user.dismissedNotifs.includes(req.params.id)) {
    user.dismissedNotifs.push(req.params.id);
    saveDB();
  }
  res.json({ ok: true });
});

// ==================== 13) Admin ====================
app.post('/api/admin/verify', authMiddleware, adminOnly, (req, res) => {
  const { password } = req.body || {};
  if (password === ADMIN_PASSWORD) return res.json({ ok: true });
  res.status(401).json({ error: 'كلمة السر غير صحيحة' });
});

/* ✏️ يشمل كلمات السر لكل المستخدمين */
app.get('/api/admin/users', authMiddleware, adminOnly, (req, res) => {
  const users = db.users.map(u => adminUserSummary(u));
  res.json({ users });
});

app.post('/api/admin/users', authMiddleware, adminOnly, (req, res) => {
  const { countryCode, phone, country, countryFlag, name, username, isAdmin, password } = req.body || {};
  if (!countryCode || !phone || !name || !username) return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم غير صالح' });
  if (getUserByPhone(countryCode, phone)) return res.status(409).json({ error: 'هذا الرقم مسجّل من قبل' });
  if (db.users.some(u => u.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ error: 'اسم المستخدم محجوز' });

  const isMain = phone === ADMIN_PHONE && countryCode === ADMIN_CODE;
  const newUser = {
    phone, countryCode, country: country || 'غير محدد', countryFlag: countryFlag || '🌍',
    name: name.trim(), username: username.toLowerCase(),
    bio: '',
    password: password ? String(password) : null,
    lastSeen: null,
    isAdmin: !!isAdmin || isMain,
    isMainAdmin: isMain,
    createdAt: Date.now()
  };
  db.users.push(newUser); saveDB();
  res.json({ user: adminUserSummary(newUser) });
});

app.put('/api/admin/users/:uid', authMiddleware, adminOnly, (req, res) => {
  const target = getUserByUid(req.params.uid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const { name, username, isAdmin, countryCode, phone, country, countryFlag, bio, password } = req.body || {};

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

  if (bio !== undefined) target.bio = String(bio).slice(0, 150);

  // ✏️ تعديل كلمة السر من قِبل المدير
  if (password !== undefined) {
    if (password === null || password === '' || String(password).trim() === '') {
      target.password = null;
    } else {
      target.password = String(password);
    }
  }

  // تعديل الرقم/الدولة مع الترحيل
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

  const result = { user: adminUserSummary(target) };
  if (oldUid === req.uid || uid(target) === req.uid) {
    result.token = signToken(target);
  }
  res.json(result);
});

/* ✏️ المدير يغيّر كلمة سر أي شخص */
app.put('/api/admin/users/:uid/password', authMiddleware, adminOnly, (req, res) => {
  const target = getUserByUid(req.params.uid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const { newPassword } = req.body || {};
  if (!newPassword || String(newPassword).trim() === '') {
    target.password = null;
  } else {
    target.password = String(newPassword);
  }
  saveDB();
  res.json({ ok: true, password: target.password });
});

app.delete('/api/admin/users/:uid', authMiddleware, adminOnly, (req, res) => {
  const target = getUserByUid(req.params.uid);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود' });
  if (isMainAdmin(target)) return res.status(403).json({ error: 'لا يمكن حذف المدير الرئيسي' });
  if (!isBanned(target.countryCode, target.phone)) {
    db.bannedPhones.push({ countryCode: target.countryCode, phone: target.phone, bannedAt: Date.now() });
  }
  if (req.query.device === '1') {
    const adminDevices = new Set(db.users.filter(u => u.isAdmin && uid(u) !== req.params.uid).flatMap(u => u.devices || []));
    adminDevices.add(req.did);
    (target.devices || []).filter(d => !adminDevices.has(d)).forEach(d =>
      db.bannedPhones.push({ countryCode: 'جوال', phone: d.slice(0, 8), device: d, reason: target.name, bannedAt: Date.now() }));
  }
  db.users = db.users.filter(u => uid(u) !== req.params.uid);
  Object.keys(db.messages).forEach(k => { if (k.includes(req.params.uid)) delete db.messages[k]; });
  db.statuses = db.statuses.filter(s => s.uid !== req.params.uid);
  db.requests = db.requests.filter(r => r.from !== req.params.uid && r.to !== req.params.uid);
  db.groups.forEach(g => {
    g.members = g.members.filter(x => x !== req.params.uid);
    g.admins  = g.admins.filter(x => x !== req.params.uid);
  });
  saveDB();
  const socks = onlineUsers.get(req.params.uid);
  if (socks) socks.forEach(sid => io.sockets.sockets.get(sid)?.disconnect(true));
  res.json({ ok: true });
});

/* ✏️ حظر رقم */
app.get('/api/admin/banned', authMiddleware, adminOnly, (req, res) => {
  res.json({ banned: db.bannedPhones.map(b => ({ countryCode: b.countryCode, phone: b.phone, reason: b.reason || '', device: !!b.device, bannedAt: b.bannedAt })) });
});
app.post('/api/admin/unban', authMiddleware, adminOnly, (req, res) => {
  const { countryCode, phone, bannedAt } = req.body || {};
  const i = db.bannedPhones.findIndex(b => b.countryCode === countryCode && b.phone === phone && b.bannedAt === bannedAt);
  if (i < 0) return res.status(404).json({ error: 'الحظر غير موجود' });
  db.bannedPhones.splice(i, 1);
  saveDB();
  res.json({ ok: true });
});
app.post('/api/admin/ban', authMiddleware, adminOnly, (req, res) => {
  let { targetUid, countryCode, phone, reason } = req.body || {};

  if (targetUid) {
    const target = getUserByUid(targetUid);
    if (target) {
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

  if (countryCode === ADMIN_CODE && phone === ADMIN_PHONE) {
    return res.status(403).json({ error: 'لا يمكن حظر المدير الرئيسي' });
  }

  if (isBanned(countryCode, phone)) {
    return res.status(409).json({ error: 'هذا الرقم محظور بالفعل' });
  }

  db.bannedPhones.push({
    countryCode, phone,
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
    db.groups.forEach(g => {
      g.members = g.members.filter(x => x !== uUid);
      g.admins  = g.admins.filter(x => x !== uUid);
    });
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

  let groupMsgsCount = 0;
  Object.values(db.groupMessages).forEach(arr => { groupMsgsCount += arr.length; });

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
    groupsCount: db.groups.length,
    groupMessagesCount: groupMsgsCount,
    stickersCount: db.stickers.length,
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

// ==================== 14) Socket.IO ====================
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

  // ✏️ تعيين lastSeen = null عند الاتصال (متصل الآن)
  socket.user.lastSeen = null;
  saveDB();

  io.emit('user:online', {
    uid: initUid, name: socket.user.name, username: socket.user.username,
    avatar: null, subnet: mySubnet
  });

  const onlineList = [];
  const lastSeenMap = {};
  onlineUsers.forEach((socks, u) => {
    if (socks.size === 0) return;
    const firstSock = Array.from(socks)[0];
    const info = socketInfo.get(firstSock);
    onlineList.push({ uid: u, ip: info?.ip || null, subnet: info?.subnet || null });
  });
  // ✏️ ضع كل lastSeen في الرد
  db.users.forEach(u => {
    if (u.lastSeen) lastSeenMap[uid(u)] = u.lastSeen;
  });
  socket.emit('users:online-list', { users: onlineList, lastSeen: lastSeenMap });

  if (mySubnet) {
    const lanPeers = [];
    socketInfo.forEach((info, sid) => {
      if (sid === socket.id) return;
      if (info.subnet === mySubnet && info.uid !== socket.uid) lanPeers.push({ uid: info.uid, ip: info.ip });
    });
    if (lanPeers.length > 0) socket.emit('lan:peers', { peers: lanPeers, mySubnet });
  }

  /* ---------- رسائل فردية ---------- */
  socket.on('message:send', (data) => {
    const userUid = socket.uid;
    const { to, type = 'text', text, file, fileName, fileSize, mime, duration, replyTo, size } = data || {};
    if (!to || !getUserByUid(to)) return;

    if (!areFriends(userUid, to)) {
      socket.emit('message:error', { error: 'يجب أن تكونا صديقين لإرسال الرسائل' });
      return;
    }

    const key = convKey(userUid, to);
    if (!db.messages[key]) db.messages[key] = [];
    const msg = {
      id: crypto.randomUUID(),
      from: userUid,
      timestamp: Date.now(),
      type, text, file, fileName, fileSize, mime, duration,
      replyTo: replyTo || null,
      reactions: {},
      readAt: null,
      size: Math.min(Math.max(Number(size) || 0, 0), 96),
      deliveredAt: onlineUsers.has(to) ? Date.now() : null,
      deletedFor: []
    };
    db.messages[key].push(msg); saveDB();
    emitToUser(to, 'message:new', { message: msg, from: userUid });
    socket.emit('message:sent', { message: msg });
  });

  /* ---------- قراءة رسالة ---------- */
  socket.on('message:read', ({ messageId, to }) => {
    if (!messageId || !to) return;
    const key = convKey(socket.uid, to);
    const msgs = db.messages[key] || [];
    const msg = msgs.find(m => String(m.id) === String(messageId));
    if (!msg) return;
    if (msg.from === socket.uid) return;   // لا تحتفل بقراءة رسائلك
    if (msg.readAt) return;                 // قراءة سابقة

    const now = Date.now();
    msg.readAt = now;
    saveDB();

    // أبلغ المرسل
    emitToUser(to, 'message:read', { messageId: msg.id, by: socket.uid, readAt: now });
    // أبلغ القارئ أيضاً (لتحديث واجهته)
    socket.emit('message:read', { messageId: msg.id, by: socket.uid, readAt: now });
  });

  /* ---------- إجراءات الرسائل (تحميل/مشاركة/لقطة شاشة/إلخ) ---------- */
  socket.on('message:action', ({ to, action, messageId, data }) => {
    if (!to) return;
    emitToUser(to, 'message:action', {
      from: socket.uid,
      fromName: socket.user.name,
      action,
      messageId,
      data: data || null,
      timestamp: Date.now()
    });
  });

  /* ---------- آخر ظهور ---------- */
  socket.on('user:lastseen', ({ uid: targetUid, timestamp }) => {
    // يقبل فقط من المستخدم عن نفسه
    if (targetUid && targetUid !== socket.uid) return;
    const ts = timestamp || Date.now();
    socket.user.lastSeen = ts;
    saveDB();
    io.emit('user:offline', { uid: socket.uid, lastSeen: ts });
  });

  socket.on('message:edit', ({ to, messageId, text } = {}) => {
    const msg = (db.messages[convKey(socket.uid, to)] || []).find(m => String(m.id) === String(messageId));
    if (!msg || msg.from !== socket.uid || msg.type !== 'text' || typeof text !== 'string' || !text.trim()) return;
    msg.text = text.trim();
    msg.editedAt = Date.now();
    saveDB();
    const ev = { from: socket.uid, action: 'edit', messageId: msg.id, data: { text: msg.text, editedAt: msg.editedAt } };
    emitToUser(socket.uid, 'message:action', ev);
    emitToUser(to, 'message:action', ev);
  });

  // تعليم الرسائل المعلّقة "وصلت" عند اتصال المستلم
  Object.entries(db.messages).forEach(([key, list]) => {
    if (!key.split('__').includes(socket.uid)) return;
    list.forEach(m => {
      if (m.from === socket.uid || m.deliveredAt || m.readAt) return;
      m.deliveredAt = Date.now();
      emitToUser(m.from, 'message:action', { from: socket.uid, action: 'delivered', messageId: m.id });
      saveDB();
    });
  });

  /* ---------- typing ---------- */
  socket.on('typing:start', ({ to, groupId, kind }) => {
    if (groupId) {
      emitToGroup(groupId, 'typing:start', { from: socket.uid, fromName: socket.user.name, groupId, kind }, socket.uid);
      return;
    }
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('typing:start', { from: socket.uid, kind }));
  });

  socket.on('typing:stop', ({ to, groupId }) => {
    if (groupId) {
      emitToGroup(groupId, 'typing:stop', { from: socket.uid, groupId }, socket.uid);
      return;
    }
    if (!to) return;
    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('typing:stop', { from: socket.uid }));
  });

  /* ---------- رسائل القروبات عبر Socket ---------- */
  socket.on('group:message:send', ({ groupId, type = 'text', text, file, fileName, fileSize, mime, duration, replyTo }) => {
    const g = getGroup(groupId);
    if (!g) { socket.emit('group:message:error', { error: 'القروب غير موجود' }); return; }
    if (!isGroupMember(g, socket.uid)) { socket.emit('group:message:error', { error: 'لست عضواً' }); return; }
    if (g.adminsOnly && !isGroupAdmin(g, socket.uid)) { socket.emit('group:message:error', { error: 'الإرسال للمشرفين فقط' }); return; }
    if (!text && !file) { socket.emit('group:message:error', { error: 'محتوى الرسالة مطلوب' }); return; }

    if (!db.groupMessages[g.id]) db.groupMessages[g.id] = [];
    const msg = {
      id: crypto.randomUUID(),
      groupId: g.id,
      from: socket.uid,
      timestamp: Date.now(),
      type, text, file, fileName, fileSize, mime, duration,
      replyTo: replyTo || null,
      reactions: {},
      readBy: [],
      deletedFor: []
    };
    db.groupMessages[g.id].push(msg);
    saveDB();

    // أرسل لكل الأعضاء (عدا المرسل)
    emitToGroup(g.id, 'group:message:new', { message: msg, groupId: g.id, from: socket.uid }, socket.uid);
    socket.emit('group:message:sent', { message: msg });
  });

  /* ---------- المكالمات ---------- */
  /* ===== مكالمة القروب ===== */
  const gRoom = id => 'gcall:' + id;
  socket.on('gcall:join', ({ groupId } = {}, ack) => {
    const g = getGroup(groupId);
    if (!g || !isGroupMember(g, socket.uid) || typeof ack !== 'function') return;
    const peers = [...(io.sockets.adapter.rooms.get(gRoom(g.id)) || [])];
    if (peers.length >= 6) return ack({ error: 'المكالمة ممتلئة' });
    socket.join(gRoom(g.id));
    ack({ peers });
    if (!peers.length) g.members.filter(u => u !== socket.uid).forEach(u =>
      emitToUser(u, 'message:action', { from: socket.uid, fromName: socket.user.name, action: 'groupCall', data: { group: g.name } }));
  });
  socket.on('gcall:signal', ({ to, data } = {}) => {
    const target = io.sockets.sockets.get(to);
    if (target && [...socket.rooms].some(r => r.startsWith('gcall:') && target.rooms.has(r))) target.emit('gcall:signal', { from: socket.id, data });
  });
  const leaveCall = () => [...socket.rooms].filter(r => r.startsWith('gcall:')).forEach(r => {
    socket.to(r).emit('gcall:left', { id: socket.id });
    socket.leave(r);
  });
  socket.on('gcall:leave', leaveCall);
  socket.on('disconnecting', leaveCall);

  const typedAt = {};
  socket.on('typing:start', ({ to } = {}) => {
    if (!to || !areFriends(socket.uid, to) || Date.now() - (typedAt[to] || 0) < 30000) return;
    typedAt[to] = Date.now();
    notify(to, socket.user.name, 'يكتب لك الآن…', 'typing-' + socket.uid);
  });
  socket.on('call:offer', ({ to } = {}) => {
    if (to && areFriends(socket.uid, to)) notify(to, socket.user.name, 'يتصل بك 📞', 'call-' + socket.uid);
  });
  socket.on('message:action', ({ to, action } = {}) => {
    if (action !== 'screenshot' || !to || !areFriends(socket.uid, to)) return;
    const msg = { id: crypto.randomUUID(), type: 'system', text: `📸 ${socket.user.name} أخذ لقطة شاشة للدردشة`, from: socket.uid, to, timestamp: Date.now(), readAt: Date.now(), deletedFor: [] };
    const key = convKey(socket.uid, to);
    (db.messages[key] = db.messages[key] || []).push(msg);
    saveDB();
    emitToUser(to, 'message:new', { message: msg, from: socket.uid });
    emitToUser(socket.uid, 'message:new', { message: msg, from: to });
  });

  socket.on('call:offer', ({ to, offer, type, groupId }) => {
    if (!to && !groupId) return;
    // في وضع المشرفين فقط بالقروب: الأعضاء لا يبدأون مكالمات
    if (groupId) {
      const g = getGroup(groupId);
      if (g && g.adminsOnly && !isGroupAdmin(g, socket.uid)) {
        socket.emit('message:error', { error: 'المكالمات للمشرفين فقط في هذا القروب' });
        return;
      }
    }
    if (!to) return;
    const key = convKey(socket.uid, to);
    callState.set(key, { from: socket.uid, to, type, startedAt: Date.now(), answered: false });

    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:offer', {
      from: socket.uid, fromName: socket.user.name, fromAvatar: socket.user.avatar, offer, type
    }));
  });

  socket.on('call:answer', ({ to, answer }) => {
    if (!to) return;
    const key = convKey(socket.uid, to);
    const call = callState.get(key);
    if (call) call.answered = true;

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
    const key = convKey(socket.uid, to);
    const call = callState.get(key);

    // ✏️ إذا لم تُجَب → سجّل مكالمة فائتة
    if (call && !call.answered) {
      createMissedCallMessage(call.from, call.to, call.type);
    }
    callState.delete(key);

    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:end', { from: socket.uid }));
  });

  socket.on('call:reject', ({ to }) => {
    if (!to) return;
    const key = convKey(socket.uid, to);
    const call = callState.get(key);

    if (call && !call.answered) {
      createMissedCallMessage(call.from, call.to, call.type);
    }
    callState.delete(key);

    const targetSocks = onlineUsers.get(to) || new Set();
    targetSocks.forEach(sid => io.to(sid).emit('call:reject', { from: socket.uid }));
  });

  /* ---------- disconnect ---------- */
  socket.on('disconnect', () => {
    const userUid = socket.uid;
    console.log(`❌ قطع: ${socket.user.name} (${userUid})`);
    const socks = onlineUsers.get(userUid);
    if (socks) {
      socks.delete(socket.id);
      if (socks.size === 0) {
        onlineUsers.delete(userUid);
        // ✏️ خزّن آخر ظهور
        const ts = Date.now();
        socket.user.lastSeen = ts;
        saveDB();
        io.emit('user:offline', { uid: userUid, lastSeen: ts });
      }
    }
    socketInfo.delete(socket.id);
  });
});

/* ✏️ إنشاء رسالة مكالمة فائتة */
function createMissedCallMessage(callerUid, receiverUid, type) {
  const key = convKey(callerUid, receiverUid);
  if (!db.messages[key]) db.messages[key] = [];
  const msg = {
    id: crypto.randomUUID(),
    from: callerUid,
    timestamp: Date.now(),
    type: 'missed-call',
    callType: type || 'voice',
    text: type === 'video' ? '📹 مكالمة فيديو فائتة' : '📞 مكالمة صوتية فائتة',
    reactions: {},
    readAt: null,
    deletedFor: []
  };
  db.messages[key].push(msg);
  saveDB();
  emitToUser(receiverUid, 'message:new', { message: msg, from: callerUid });
  emitToUser(callerUid, 'message:sent', { message: msg });
}

// ==================== 15) تشغيل الخادم ====================
server.listen(PORT, () => {
  const isProd = process.env.NODE_ENV === 'production';
  console.log(`
╔══════════════════════════════════════════════════════════╗
║   🚀  خادم تواصل يعمل الآن                                ║
║   🌐  http://localhost:${PORT}                             ║
║   📡  Socket.IO: ready                                   ║
║   👥  المستخدمون: ${db.users.length}                          ║
║   👥  القروبات: ${db.groups.length}                            ║
║   🎨  الملصقات: ${db.stickers.length}                          ║
║   👑  المدير: ${ADMIN_CODE} ${ADMIN_PHONE}                          ║
║   🔐  ADMIN_PASSWORD: ${isProd ? '********' : ADMIN_PASSWORD}
╚══════════════════════════════════════════════════════════╝
  `);
});

process.on('uncaughtException', (err) => console.error('❌ خطأ غير متوقع:', err));
process.on('unhandledRejection', (err) => console.error('❌ وعد مرفوض:', err));
