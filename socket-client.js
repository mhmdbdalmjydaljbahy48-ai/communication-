/* ============================================================
   تواصل — مكتبة العميل (Tawasul Client)
   ============================================================ */
(function (window) {
  'use strict';

  const API_BASE   = window.TAWASUL_API_BASE || '';
  const TOKEN_KEY  = 'tawasul_token';
  const USER_KEY   = 'tawasul_user';

  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' }
  ];

  // ============================================================
  // 2) نظام الأحداث
  // ============================================================
  const listeners = new Map();

  function on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(handler);
    return () => off(event, handler);
  }
  function off(event, handler) {
    if (!listeners.has(event)) return;
    listeners.get(event).delete(handler);
  }
  function emit(event, ...args) {
    if (!listeners.has(event)) return;
    listeners.get(event).forEach(fn => {
      try { fn(...args); } catch (err) { console.error(`[event:${event}]`, err); }
    });
  }

  // ============================================================
  // 3) أدوات التخزين
  // ============================================================
  function safeGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
  function safeSet(key, val) { try { localStorage.setItem(key, val); } catch {} }
  function safeRemove(key) { try { localStorage.removeItem(key); } catch {} }
  function safeJSON(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } }

  // ============================================================
  // 4) المصادقة
  // ============================================================
  const auth = {
    token:    () => safeGet(TOKEN_KEY),
    setToken: (t) => safeSet(TOKEN_KEY, t),
    clear:    () => { safeRemove(TOKEN_KEY); safeRemove(USER_KEY); },
    user:     () => safeJSON(USER_KEY),
    setUser:  (u) => safeSet(USER_KEY, JSON.stringify(u)),
    isLoggedIn: () => !!safeGet(TOKEN_KEY) && !!safeJSON(USER_KEY),

    async checkPhone(countryCode, phone) {
      const data = await post('/api/auth/check-phone', { countryCode, phone });
      return data.exists === true;
    },

    async login(countryCode, phone) {
      const data = await post('/api/auth/login', { countryCode, phone });
      auth.setToken(data.token);
      auth.setUser(data.user);
      return data;
    },

    async register({ countryCode, phone, country, countryFlag, name, username }) {
      const data = await post('/api/auth/register', {
        countryCode, phone, country, countryFlag, name, username
      });
      auth.setToken(data.token);
      auth.setUser(data.user);
      return data;
    },

    async me() {
      const data = await get('/api/auth/me');
      auth.setUser(data.user);
      return data.user;
    },

    logout() {
      socketHelper.disconnect();
      call.cleanup();
      auth.clear();
    },

    requireAuth() {
      if (!auth.isLoggedIn()) {
        window.location.href = 'login-v2.html';
        return false;
      }
      return true;
    }
  };

  // ============================================================
  // 5) عميل REST API
  // ============================================================
  async function api(path, options = {}) {
    const headers = {
      ...(options.headers || {}),
      ...(auth.token() ? { 'Authorization': 'Bearer ' + auth.token() } : {})
    };

    if (options.body && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      if (typeof options.body !== 'string') options.body = JSON.stringify(options.body);
    }

    let res;
    try { res = await fetch(API_BASE + path, { ...options, headers }); }
    catch (err) { throw new Error('تعذّر الاتصال بالخادم. تحقق من الشبكة.'); }

    if (res.status === 401) {
      auth.clear();
      socketHelper.disconnect();
      emit('auth:expired');
      setTimeout(() => { window.location.href = 'login-v2.html'; }, 500);
      throw new Error('انتهت الجلسة. الرجاء تسجيل الدخول مجدداً.');
    }

    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error(data.error || `خطأ ${res.status}`);
    return data;
  }

  const get    = (path)       => api(path, { method: 'GET' });
  const post   = (path, body) => api(path, { method: 'POST',   body });
  const put    = (path, body) => api(path, { method: 'PUT',    body });
  const del    = (path)       => api(path, { method: 'DELETE' });

  async function uploadFile(file) {
    const fd = new FormData();
    fd.append('file', file);
    return api('/api/upload', { method: 'POST', body: fd });
  }

  // ============================================================
  // 6) Socket.IO
  // ============================================================
  let socket = null;
  let socketConnected = false;

  const socketHelper = {
    connect() {
      if (!window.io) {
        console.error('[Tawasul] socket.io client غير محمّل');
        return;
      }
      const token = auth.token();
      if (!token) { console.warn('[Tawasul] لا يوجد توكن'); return; }
      if (socket) socket.disconnect();

      socket = window.io({
        auth: { token },
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        transports: ['websocket', 'polling']
      });

      socket.on('connect', () => { socketConnected = true; emit('socket:connected', { id: socket.id }); });
      socket.on('disconnect', (reason) => { socketConnected = false; emit('socket:disconnected', { reason }); });
      socket.on('connect_error', (err) => {
        socketConnected = false;
        emit('socket:error', { message: err.message });
        if (err.message === 'invalid token' || err.message === 'user not found') {
          auth.clear();
          window.location.href = 'login-v2.html';
        }
      });
      socket.onAny((event, ...args) => {
        emit(event, ...args);
        handleInternalSocketEvent(event, args[0]);
      });

      return socket;
    },

    disconnect() {
      if (socket) { socket.disconnect(); socket = null; }
      socketConnected = false;
    },

    emit(event, data) {
      if (!socket || !socketConnected) {
        console.warn(`[Tawasul] socket غير متصل — تجاهل ${event}`);
        return false;
      }
      socket.emit(event, data);
      return true;
    },

    isConnected: () => socketConnected,
    get raw() { return socket; }
  };

  function handleInternalSocketEvent(event, payload) {
    switch (event) {
      case 'call:offer':   call._onOffer(payload);   break;
      case 'call:answer':  call._onAnswer(payload);  break;
      case 'call:ice':     call._onIce(payload);     break;
      case 'call:end':     call._onRemoteEnd(payload); break;
      case 'call:reject':  call._onRemoteReject(payload); break;
    }
  }

  // ============================================================
  // 8) المكالمات (WebRTC)
  // ============================================================
  const call = {
    current: null, peer: null, localStream: null, remoteStream: null, ringTimeout: null,

    async start(toUid, type = 'voice') {
      if (this.current) throw new Error('هناك مكالمة نشطة بالفعل');
      if (!socketHelper.isConnected()) throw new Error('غير متصل بالخادم');
      if (!this._supportsWebRTC()) throw new Error('المتصفح لا يدعم المكالمات');

      this.current = { to: toUid, type, direction: 'outgoing', state: 'calling', startedAt: Date.now() };
      emit('call:outgoing', { to: toUid, type });

      try {
        await this._acquireLocalMedia(type);
        this._createPeer();
        this._addLocalTracks();

        const offer = await this.peer.createOffer({
          offerToReceiveAudio: true, offerToReceiveVideo: type === 'video'
        });
        await this.peer.setLocalDescription(offer);
        socketHelper.emit('call:offer', { to: toUid, offer, type });

        this.ringTimeout = setTimeout(() => {
          if (this.current && this.current.state === 'calling') {
            emit('call:no-answer');
            this.end('no-answer');
          }
        }, 30000);
      } catch (err) {
        emit('call:failed', { error: err.message });
        this.cleanup();
        throw err;
      }
    },

    async accept() {
      if (!this.current || this.current.direction !== 'incoming' || this.current.state !== 'ringing') return;
      try {
        await this._acquireLocalMedia(this.current.type);
        if (!this.peer) this._createPeer();
        this._addLocalTracks();
        await this.peer.setRemoteDescription(new RTCSessionDescription(this.current.remoteOffer));
        const answer = await this.peer.createAnswer();
        await this.peer.setLocalDescription(answer);
        socketHelper.emit('call:answer', { to: this.current.from, answer });
        this.current.state = 'connecting';
        emit('call:connecting');
      } catch (err) {
        emit('call:failed', { error: err.message });
        this.reject();
      }
    },

    reject() {
      if (!this.current || this.current.direction !== 'incoming') return;
      socketHelper.emit('call:reject', { to: this.current.from });
      emit('call:rejected');
      this.cleanup();
    },

    end(reason = 'ended') {
      if (!this.current) return;
      socketHelper.emit('call:end', { to: this.current.to || this.current.from });
      emit('call:ended', { reason });
      this.cleanup();
    },

    mute(enable) {
      if (!this.localStream) return;
      this.localStream.getAudioTracks().forEach(t => { t.enabled = !enable; });
    },

    video(enable) {
      if (!this.localStream) return;
      this.localStream.getVideoTracks().forEach(t => { t.enabled = enable; });
    },

    async switchCamera() {
      if (!this.localStream || this.current?.type !== 'video') return;
      const videoTrack = this.localStream.getVideoTracks()[0];
      if (!videoTrack) return;
      const currentFacing = videoTrack.getSettings().facingMode || 'user';
      const newFacing = currentFacing === 'user' ? 'environment' : 'user';
      try {
        const newStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: newFacing }, audio: false });
        const newTrack = newStream.getVideoTracks()[0];
        if (this.peer) {
          const sender = this.peer.getSenders().find(s => s.track?.kind === 'video');
          if (sender) await sender.replaceTrack(newTrack);
        }
        this.localStream.removeTrack(videoTrack);
        this.localStream.addTrack(newTrack);
        videoTrack.stop();
        emit('call:local-stream', { stream: this.localStream });
      } catch (err) { console.error('[switchCamera]', err); }
    },

    cleanup() {
      if (this.ringTimeout) { clearTimeout(this.ringTimeout); this.ringTimeout = null; }
      if (this.peer) { try { this.peer.close(); } catch {} this.peer = null; }
      if (this.localStream) {
        this.localStream.getTracks().forEach(t => t.stop());
        this.localStream = null;
      }
      this.remoteStream = null;
      this.current = null;
    },

    _supportsWebRTC() {
      return !!(window.RTCPeerConnection && navigator.mediaDevices?.getUserMedia);
    },

    async _acquireLocalMedia(type) {
      const constraints = {
        audio: { echoCancellation: true, noiseSuppression: true },
        video: type === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false
      };
      try {
        this.localStream = await navigator.mediaDevices.getUserMedia(constraints);
        emit('call:local-stream', { stream: this.localStream });
      } catch (err) {
        let msg = 'تعذّر الوصول إلى الميكروفون/الكاميرا';
        if (err.name === 'NotAllowedError') msg = 'تم رفض الإذن';
        else if (err.name === 'NotFoundError') msg = 'لم يتم العثور على الجهاز';
        throw new Error(msg);
      }
    },

    _createPeer() {
      this.peer = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      this.peer.ontrack = (event) => {
        if (!this.remoteStream) this.remoteStream = new MediaStream();
        event.streams[0].getTracks().forEach(track => { this.remoteStream.addTrack(track); });
        emit('call:remote-stream', { stream: this.remoteStream });
      };
      this.peer.onicecandidate = (event) => {
        if (event.candidate) {
          socketHelper.emit('call:ice', { to: this.current.to || this.current.from, candidate: event.candidate });
        }
      };
      this.peer.onconnectionstatechange = () => {
        if (!this.peer) return;
        const state = this.peer.connectionState;
        if (state === 'connected' && this.current) {
          this.current.state = 'connected';
          if (this.ringTimeout) { clearTimeout(this.ringTimeout); this.ringTimeout = null; }
          emit('call:connected', { to: this.current.to || this.current.from, type: this.current.type });
        } else if (state === 'failed' || state === 'closed') {
          emit('call:ended', { reason: 'connection-lost' });
          this.cleanup();
        } else if (state === 'disconnected') {
          setTimeout(() => {
            if (this.peer && this.peer.connectionState === 'disconnected') {
              emit('call:ended', { reason: 'disconnected' });
              this.cleanup();
            }
          }, 3000);
        }
      };
      this.peer.oniceconnectionstatechange = () => {
        if (!this.peer) return;
        if (this.peer.iceConnectionState === 'failed') {
          emit('call:ended', { reason: 'ice-failed' });
          this.cleanup();
        }
      };
    },

    _addLocalTracks() {
      if (!this.localStream || !this.peer) return;
      this.localStream.getTracks().forEach(track => { this.peer.addTrack(track, this.localStream); });
    },

    _onOffer({ from, fromName, fromAvatar, offer, type }) {
      if (this.current) { socketHelper.emit('call:reject', { to: from }); return; }
      this.current = {
        from, fromName, fromAvatar, type,
        direction: 'incoming', state: 'ringing', remoteOffer: offer, startedAt: Date.now()
      };
      this._createPeer();
      emit('call:incoming', { from, fromName, fromAvatar, type });
      this._playRingtone();
    },

    async _onAnswer({ from, answer }) {
      if (!this.current || this.current.direction !== 'outgoing') return;
      try {
        await this.peer.setRemoteDescription(new RTCSessionDescription(answer));
        this.current.state = 'connecting';
        emit('call:connecting');
      } catch (err) {
        emit('call:failed', { error: 'فشل في استقبال الرد' });
        this.cleanup();
      }
    },

    async _onIce({ from, candidate }) {
      if (!this.peer || !candidate) return;
      try { await this.peer.addIceCandidate(new RTCIceCandidate(candidate)); }
      catch (err) { console.warn('[_onIce]', err.message); }
    },

    _onRemoteEnd({ from }) {
      if (!this.current) return;
      emit('call:ended', { reason: 'remote-ended' });
      this.cleanup();
    },

    _onRemoteReject({ from }) {
      if (!this.current) return;
      emit('call:rejected');
      this.cleanup();
    },

    _playRingtone() {
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        let count = 0;
        const playBeep = () => {
          if (!this.current || count > 10) { ctx.close(); return; }
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.frequency.value = 800;
          gain.gain.value = 0.1;
          osc.connect(gain).connect(ctx.destination);
          osc.start();
          osc.stop(ctx.currentTime + 0.2);
          count++;
          setTimeout(playBeep, 1200);
        };
        playBeep();
      } catch {}
    }
  };

  // ============================================================
  // 9) أدوات UI
  // ============================================================
  const ui = {
    toast(message, type = 'info', duration = 3500) {
      const colors = {
        info:    { bg: '#3B82F6', icon: 'ℹ️' },
        success: { bg: '#22C55E', icon: '✅' },
        error:   { bg: '#EF4444', icon: '❌' },
        warning: { bg: '#F59E0B', icon: '⚠️' }
      };
      const cfg = colors[type] || colors.info;
      const el = document.createElement('div');
      el.style.cssText = `
        position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%) translateY(100px);
        background: ${cfg.bg}; color: #fff; padding: 14px 22px; border-radius: 50px;
        font-family: 'Cairo', sans-serif; font-size: 14px; font-weight: 700;
        box-shadow: 0 10px 30px rgba(0,0,0,0.3); z-index: 9999; max-width: 90vw;
        transition: transform 0.35s cubic-bezier(0.34, 1.56, 0.64, 1);
        display: flex; align-items: center; gap: 10px; direction: rtl;
      `;
      el.innerHTML = `<span style="font-size:16px;">${cfg.icon}</span><span>${escapeHtml(message)}</span>`;
      document.body.appendChild(el);
      requestAnimationFrame(() => { el.style.transform = 'translateX(-50%) translateY(0)'; });
      setTimeout(() => {
        el.style.transform = 'translateX(-50%) translateY(100px)';
        setTimeout(() => el.remove(), 400);
      }, duration);
    },

    avatar(user, sizeClass = 'avatar-md') {
      if (user && user.avatar) {
        return `<img src="${escapeHtml(user.avatar)}" alt="" class="avatar ${sizeClass}" style="object-fit:cover;">`;
      }
      const initials = (user?.name || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
      return `<div class="avatar ${sizeClass}">${escapeHtml(initials || '?')}</div>`;
    },

    formatTime(ts) {
      return new Date(ts).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    },

    formatRelative(ts) {
      const diff = Date.now() - ts;
      const m = Math.floor(diff / 60000);
      if (m < 1) return 'الآن';
      if (m < 60) return `${m} د`;
      const h = Math.floor(m / 60);
      if (h < 24) return `${h} س`;
      const d = Math.floor(h / 24);
      if (d < 30) return `${d} ي`;
      return `${Math.floor(d / 30)} ش`;
    },

    formatDate(ts) {
      return new Date(ts).toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' });
    },

    formatSize(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    },

    formatDuration(seconds) {
      const m = String(Math.floor(seconds / 60)).padStart(2, '0');
      const s = String(seconds % 60).padStart(2, '0');
      return `${m}:${s}`;
    }
  };

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  window.addEventListener('beforeunload', () => {
    if (call.current) call.end('page-unload');
    socketHelper.disconnect();
  });

  // ============================================================
  // 11) التصدير (بدون ADMIN_PASSWORD)
  // ============================================================
  window.Tawasul = {
    auth,
    get, post, put, del, uploadFile,
    socket: socketHelper,
    call,
    ui,
    on, off, emit,
    get _socket() { return socket; }
  };

})(window);