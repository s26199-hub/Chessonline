/* app.js - 온라인 체스 (호스트 권위형 P2P)
 *
 * 구조
 *  - Host  : 방장 브라우저에서 실행. 규칙 검증, 시계, 기권/무승부/무르기/재대결 처리, 모든 참가자에게 상태 전송
 *  - 게스트: PeerJS(WebRTC)로 방장에 접속해 행동(move 등)만 보내고 상태를 받아 그린다
 *  - 로컬  : 한 기기에서 둘이 두기 (네트워크 없음, Host를 그대로 사용)
 */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const mk = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
  const other = c => (c === 'w' ? 'b' : 'w');
  const COLOR_KO = { w: '백', b: '흑' };
  const GLYPH = { K: '♚', Q: '♛', R: '♜', B: '♝', N: '♞', P: '♟' };
  const OUTLINE = { K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘', P: '♙' };
  const glyph = t => GLYPH[t] + '\uFE0E';
  // 기물 = 채움 글자 + 윤곽 글자를 겹쳐서 그린다 (그림자에 의존하지 않아 기기별로 색이 변하지 않음)
  function pieceEl(type, color, extra) {
    const e = mk('span', 'pc ' + color + (extra ? ' ' + extra : ''));
    e.appendChild(mk('span', 'fill', GLYPH[type] + '\uFE0E'));
    e.appendChild(mk('span', 'line', OUTLINE[type] + '\uFE0E'));
    return e;
  }
  const REASON = {
    checkmate: '체크메이트', stalemate: '스테일메이트', insufficient: '기물 부족', fivefold: '5회 동형 반복',
    '75move': '75수 규칙', resign: '기권', timeout: '시간 초과', timeout_draw: '시간 초과 (상대 기물 부족)',
    agreement: '합의', threefold: '3회 동형 반복 선언', '50move': '50수 규칙 선언',
  };
  const VALUE = { P: 1, N: 3, B: 3, R: 5, Q: 9 };
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const PEER_PREFIX = 'cvc-chess-';
  // 방화벽이 엄격한 환경용 TURN 서버가 있다면 여기에 추가: { urls:'turn:...', username:'..', credential:'..' }
  const PEER_OPTS = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:global.stun.twilio.com:3478' }] } };

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
    sget(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
    sset(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } },
    sdel(k) { try { sessionStorage.removeItem(k); } catch (e) { /* ignore */ } },
  };
  const rid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

  /* =====================================================================
   * Host : 게임 권위 로직 (네트워크와 무관)
   * ===================================================================== */
  class Host {
    constructor({ tc, hostRole, name, token, saved }) {
      this.tc = tc;
      const [min, inc] = tc.split('+').map(Number);
      this.base = min * 60000;
      this.inc = inc * 1000;
      this.hostRole = hostRole;       // 'w' | 'b' | 'both'
      this.hostToken = token;
      this.seats = { w: { name: null, token: null, online: false, entry: null }, b: { name: null, token: null, online: false, entry: null } };
      this.entries = new Set();
      this.chat = [];
      this.onChange = null;           // save hook
      this.reset();
      if (hostRole === 'both') {
        this.seats.w = { name: 'Player 1', token, online: true, entry: null };
        this.seats.b = { name: 'Player 2', token: token + '-b', online: true, entry: null };
      } else {
        this.seats[hostRole] = { name, token, online: false, entry: null };
      }
      if (saved) this.restore(saved);
      this.timer = setInterval(() => this.tick(), 250);
    }

    reset() {
      this.game = new Chess();
      this.moves = [];
      this.result = null;
      this.drawFrom = null;
      this.takebackFrom = null;
      this.rematch = new Set();
      this.rem = { w: this.base, b: this.base };
      this.turnStart = null;
    }

    restore(s) {
      for (const c of 'wb') if (s.seats[c]) { this.seats[c].name = s.seats[c].name; this.seats[c].token = s.seats[c].token; }
      for (const [f, t, p] of s.moves) { this.game.move({ from: f, to: t, promo: p }); this.moves.push([f, t, p]); }
      this.result = s.result;
      this.rem = s.rem;
      this.turnStart = Date.now();
      this.chat = s.chat || [];
    }

    exportState() {
      return {
        tc: this.tc, hostRole: this.hostRole, hostToken: this.hostToken,
        seats: { w: { name: this.seats.w.name, token: this.seats.w.token }, b: { name: this.seats.b.name, token: this.seats.b.token } },
        moves: this.moves, result: this.result, rem: { w: this.remaining('w'), b: this.remaining('b') }, chat: this.chat.slice(-50),
      };
    }

    destroy() { clearInterval(this.timer); }

    started() { return !!(this.seats.w.token && this.seats.b.token); }
    running() { return this.base > 0 && this.moves.length >= 1 && !this.result && this.started(); }
    remaining(c) {
      let r = this.rem[c];
      if (this.running() && this.game.turn === c && this.turnStart) r -= Date.now() - this.turnStart;
      return Math.max(0, r);
    }

    claims() {
      if (this.result || !this.started()) return [];
      return this.game.status().claim || [];
    }

    snapshot(you) {
      let spectators = 0;
      for (const e of this.entries) if (e.role === 's') spectators++;
      return {
        t: 'state', you, tc: this.tc, moves: this.moves, turn: this.game.turn, started: this.started(),
        players: { w: { name: this.seats.w.name, online: this.seats.w.online }, b: { name: this.seats.b.name, online: this.seats.b.online } },
        result: this.result, drawFrom: this.drawFrom, takebackFrom: this.takebackFrom,
        clock: { w: this.remaining('w'), b: this.remaining('b'), running: this.running() },
        claim: this.claims(), spectators, rematch: [...this.rematch],
      };
    }

    broadcast() {
      for (const e of this.entries) e.send(this.snapshot(e.role));
      if (this.onChange) this.onChange();
    }

    // ---- 접속 ----
    attach(entry) {
      this.entries.add(entry);
      if (this.hostRole === 'both') {
        entry.role = 'both';
        this.broadcast();
      }
    }

    join(entry, { name, token }) {
      name = clean(name, 16) || '손님';
      token = clean(token, 64);
      let role = null;
      for (const c of 'wb') if (token && this.seats[c].token === token) role = c;
      if (!role && this.hostRole !== 'both') for (const c of 'wb') if (!this.seats[c].token) { role = c; break; }
      if (role) {
        const prev = this.seats[role];
        if (prev.entry && prev.entry !== entry && prev.entry.close) { this.entries.delete(prev.entry); prev.entry.close(); }
        const keep = prev.token === token && prev.name;
        this.seats[role] = { name: keep ? prev.name : name, token, online: true, entry };
        entry.role = role;
      } else {
        entry.role = 's';
      }
      entry.name = name;
      this.entries.add(entry);
      entry.send({ t: 'chathist', chat: this.chat });
      this.sys(role ? `${name} 님이 ${COLOR_KO[role]}으로 접속했습니다.` : `${name} 님이 관전을 시작했습니다.`);
      this.broadcast();
    }

    leave(entry) {
      if (!this.entries.has(entry)) return;
      this.entries.delete(entry);
      if (entry.role === 'w' || entry.role === 'b') {
        const s = this.seats[entry.role];
        if (s.entry === entry) { s.online = false; s.entry = null; }
      }
      this.sys(`${entry.name || '손님'} 님의 연결이 끊어졌습니다.`);
      this.broadcast();
    }

    sys(text) { const m = { t: 'chat', sys: true, text }; this.chat.push(m); this.chat = this.chat.slice(-100); for (const e of this.entries) e.send(m); }

    // ---- 메시지 처리 ----
    colorOf(entry) {
      if (entry.role === 'both') return this.game.turn;
      return entry.role === 'w' || entry.role === 'b' ? entry.role : null;
    }

    handle(entry, msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'hello') return this.entries.has(entry) ? undefined : this.join(entry, msg);
      if (!this.entries.has(entry)) return;
      const me = this.colorOf(entry);
      switch (msg.t) {
        case 'move': return this.doMove(entry, msg);
        case 'resign': if (me && !this.result && this.started()) this.end(other(me), 'resign'); break;
        case 'draw': return this.offerDraw(entry, me);
        case 'drawReply': return this.replyDraw(entry, me, !!msg.ok);
        case 'takeback': return this.reqTakeback(entry, me);
        case 'takebackReply': return this.replyTakeback(entry, me, !!msg.ok);
        case 'claim': return this.claim(me, msg.kind);
        case 'rematch': return this.reqRematch(entry);
        case 'chat': {
          const text = clean(msg.text, 200);
          if (!text) return;
          const m = { t: 'chat', name: entry.name || '손님', role: entry.role, text };
          this.chat.push(m); this.chat = this.chat.slice(-100);
          for (const e of this.entries) e.send(m);
          break;
        }
        default:
      }
    }

    doMove(entry, msg) {
      if (this.result || !this.started()) return;
      const c = this.colorOf(entry);
      if (!c || c !== this.game.turn) return;
      const from = msg.from | 0, to = msg.to | 0;
      const promo = msg.promo && 'QRBN'.includes(msg.promo) ? msg.promo : null;
      // 시계: 이동 전에 시간 확인 (첫 수는 시계 미작동)
      if (this.running()) {
        this.rem[c] = this.remaining(c);
        if (this.rem[c] <= 0) return this.timeout(c);
      }
      const clockWasRunning = this.running();
      const r = this.game.move({ from, to, promo: promo || undefined });
      if (!r) { entry.send({ t: 'illegal' }); return; }
      this.moves.push([from, to, r.promo || null]);
      if (this.base > 0) {
        if (clockWasRunning) this.rem[c] += this.inc;
        this.turnStart = Date.now();
      }
      this.drawFrom = null; this.takebackFrom = null;
      const st = this.game.status();
      if (st.over) this.end(st.winner, st.reason); else this.broadcast();
    }

    timeout(c) {
      const w = other(c);
      if (!this.game.hasMatingMaterial(w)) this.end(null, 'timeout_draw');
      else this.end(w, 'timeout');
    }

    end(winner, reason) {
      if (this.result) return;
      if (this.running()) { this.rem.w = this.remaining('w'); this.rem.b = this.remaining('b'); }
      this.turnStart = null;
      this.result = { winner, reason };
      this.drawFrom = null; this.takebackFrom = null;
      this.broadcast();
    }

    tick() {
      if (this.running() && this.remaining(this.game.turn) <= 0) this.timeout(this.game.turn);
    }

    offerDraw(entry, me) {
      if (!me || this.result || !this.started()) return;
      if (entry.role === 'both') return this.end(null, 'agreement');
      if (this.drawFrom) return;
      this.drawFrom = me; this.broadcast();
    }
    replyDraw(entry, me, ok) {
      if (!me || !this.drawFrom || this.drawFrom === me || this.result) return;
      if (ok) this.end(null, 'agreement'); else { this.drawFrom = null; this.sys('무승부 제안이 거절되었습니다.'); this.broadcast(); }
    }

    takebackCount(requester) {
      const n = this.game.turn === requester ? 2 : 1;
      return this.moves.length >= n ? n : 0;
    }
    reqTakeback(entry, me) {
      if (!me || this.result || !this.started()) return;
      if (entry.role === 'both') {
        // 로컬: 마지막 수 한 번 무르기
        if (!this.moves.length) return;
        return this.undoMoves(1);
      }
      if (this.takebackFrom || !this.takebackCount(me)) return;
      this.takebackFrom = me; this.broadcast();
    }
    replyTakeback(entry, me, ok) {
      if (!me || !this.takebackFrom || this.takebackFrom === me || this.result) return;
      if (ok) {
        const n = this.takebackCount(this.takebackFrom);
        this.takebackFrom = null;
        if (n) this.undoMoves(n); else this.broadcast();
      } else { this.takebackFrom = null; this.sys('무르기 요청이 거절되었습니다.'); this.broadcast(); }
    }
    undoMoves(n) {
      if (this.running()) { this.rem.w = this.remaining('w'); this.rem.b = this.remaining('b'); }
      for (let i = 0; i < n; i++) { this.game.undo(); this.moves.pop(); }
      this.turnStart = Date.now();
      this.drawFrom = null; this.takebackFrom = null;
      this.broadcast();
    }

    claim(me, kind) {
      if (!me || this.result) return;
      if (!this.claims().includes(kind)) return;
      this.end(null, kind);
    }

    reqRematch(entry) {
      if (!this.result) return;
      if (entry.role === 'both') return this.newGame();
      if (entry.role !== 'w' && entry.role !== 'b') return;
      this.rematch.add(entry.role);
      if (this.rematch.size === 2) this.newGame(); else this.broadcast();
    }
    newGame() {
      if (this.hostRole !== 'both') {   // 색 교대 (로컬은 그대로)
        const w = this.seats.w, b = this.seats.b; this.seats.w = b; this.seats.b = w;
        this.hostRole = other(this.hostRole);
        for (const c of 'wb') if (this.seats[c].entry) this.seats[c].entry.role = c;
      }
      this.reset();
      this.sys(this.hostRole === 'both' ? '새 게임이 시작되었습니다.' : '새 게임이 시작되었습니다. 색이 바뀌었습니다.');
      this.broadcast();
    }
  }

  /* =====================================================================
   * 클라이언트 (UI)
   * ===================================================================== */
  const S = {
    mode: null,       // 'host' | 'guest' | 'local'
    host: null, selfEntry: null, peer: null, conn: null, code: null,
    st: null,         // 마지막 상태
    game: null, plies: [], fens: [],
    view: null,       // null = 현재 / 숫자 = 해당 수 보기
    sel: null, targets: new Map(), drag: null,
    flip: false, sound: store.get('chess-sound') !== 'off',
    clockBase: null, leaving: false, reconnectTimer: null, reconnectTries: 0,
  };

  const lobby = $('#lobby'), gameEl = $('#game');
  const boardEl = $('#board');

  function toast(msg, ms = 2600) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
  }
  function lobbyMsg(msg) { $('#lobbyMsg').textContent = msg || ''; }

  /* ---------- 소리 ---------- */
  let actx = null;
  function tone(freq, start, dur, type = 'sine', vol = 0.1) {
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, actx.currentTime + start);
    g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + start + dur);
    o.connect(g); g.connect(actx.destination);
    o.start(actx.currentTime + start); o.stop(actx.currentTime + start + dur + 0.02);
  }
  function sfx(kind) {
    if (!S.sound) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (kind === 'move') tone(420, 0, 0.07, 'triangle');
      else if (kind === 'capture') { tone(240, 0, 0.1, 'square', 0.06); tone(160, 0.04, 0.1, 'triangle'); }
      else if (kind === 'check') { tone(660, 0, 0.08, 'square', 0.05); tone(880, 0.09, 0.12, 'square', 0.05); }
      else if (kind === 'end') { tone(523, 0, 0.15); tone(392, 0.16, 0.15); tone(330, 0.32, 0.3); }
    } catch (e) { /* ignore */ }
  }

  /* ---------- 네트워크 ---------- */
  function send(msg) {
    if (S.mode === 'guest') { if (S.conn && S.conn.open) S.conn.send(msg); else toast('연결이 끊어져 있습니다.'); }
    else if (S.host && S.selfEntry) S.host.handle(S.selfEntry, msg);
  }

  function receive(m) {
    if (m.t === 'state') onState(m);
    else if (m.t === 'chat') addChat(m);
    else if (m.t === 'chathist') { $('#chatLog').innerHTML = ''; m.chat.forEach(addChat); }
    else if (m.t === 'illegal') toast('불가능한 수입니다.');
  }

  function newCode() { let s = ''; for (let i = 0; i < 5; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]; return s; }

  function startHostPeer(code, host, attempt = 0) {
    if (typeof Peer === 'undefined') { lobbyMsg('PeerJS 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하세요.'); return; }
    const peer = new Peer(PEER_PREFIX + code, PEER_OPTS);
    S.peer = peer;
    peer.on('open', () => {
      S.code = code;
      store.sset('chess-host', JSON.stringify({ code, ...host.exportState() }));
      enterGame();
    });
    peer.on('error', err => {
      if (err.type === 'unavailable-id') {
        peer.destroy();
        if (host.restoredCode) {                      // 복구 중: 같은 코드를 잠시 후 재시도
          if (attempt < 10) return void setTimeout(() => { if (!S.leaving) startHostPeer(code, host, attempt + 1); }, 1500);
          lobbyMsg('이전 방을 복구하지 못했습니다.'); store.sdel('chess-host'); return;
        }
        return startHostPeer(newCode(), host, attempt + 1);
      }
      if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') toast('시그널링 서버 연결 문제: ' + err.type);
      else toast('오류: ' + err.type);
    });
    peer.on('disconnected', () => { if (!S.leaving) { try { peer.reconnect(); } catch (e) { /* ignore */ } } });
    peer.on('connection', conn => {
      const entry = { role: 's', name: '', send: m => { if (conn.open) conn.send(m); }, close: () => conn.close() };
      conn.on('data', d => host.handle(entry, d));
      conn.on('close', () => host.leave(entry));
      conn.on('error', () => host.leave(entry));
    });
  }

  function createRoom() {
    const name = clean($('#name').value, 16) || '방장';
    store.set('chess-name', name);
    let hostRole = $('#optColor').value;
    if (hostRole === 'r') hostRole = Math.random() < 0.5 ? 'w' : 'b';
    const token = rid();
    const host = new Host({ tc: $('#optTime').value, hostRole, name, token });
    attachHostUI(host, name, token);
    startHostPeer(newCode(), host);
    lobbyMsg('방을 만드는 중…');
  }

  function attachHostUI(host, name, token) {
    S.mode = 'host'; S.host = host; S.leaving = false;
    S.selfEntry = { role: 's', name, token, send: m => receive(m) };
    host.onChange = () => { if (S.code) store.sset('chess-host', JSON.stringify({ code: S.code, ...host.exportState() })); };
    host.join(S.selfEntry, { name, token });
  }

  function restoreRoom() {
    const raw = store.sget('chess-host');
    if (!raw) return false;
    try {
      const saved = JSON.parse(raw);
      const name = saved.seats[saved.hostRole] ? saved.seats[saved.hostRole].name : '방장';
      const host = new Host({ tc: saved.tc, hostRole: saved.hostRole, name, token: saved.hostToken, saved });
      host.restoredCode = true;
      attachHostUI(host, name, saved.hostToken);
      startHostPeer(saved.code, host);
      lobbyMsg('이전 방을 복구하는 중…');
      return true;
    } catch (e) { store.sdel('chess-host'); return false; }
  }

  function joinRoom(code) {
    code = clean(code, 5).toUpperCase();
    if (code.length !== 5) return lobbyMsg('방 코드 5자리를 입력하세요.');
    if (typeof Peer === 'undefined') return lobbyMsg('PeerJS 라이브러리를 불러오지 못했습니다.');
    const name = clean($('#name').value, 16) || '손님';
    store.set('chess-name', name);
    S.mode = 'guest'; S.code = code; S.leaving = false; S.reconnectTries = 0;
    let token = store.sget('chess-token-' + code);
    if (!token) { token = rid(); store.sset('chess-token-' + code, token); }
    lobbyMsg('접속 중…');
    const peer = new Peer(PEER_OPTS);
    S.peer = peer;
    let firstOpen = false;
    const connect = () => {
      if (S.leaving) return;
      const conn = peer.connect(PEER_PREFIX + code, { reliable: true, serialization: 'json' });
      S.conn = conn;
      const to = setTimeout(() => { if (!conn.open) fail('방에 연결하지 못했습니다. (시간 초과)'); }, 15000);
      conn.on('open', () => {
        clearTimeout(to); S.reconnectTries = 0;
        conn.send({ t: 'hello', name, token });
        if (!firstOpen) { firstOpen = true; enterGame(); } else { toast('다시 연결되었습니다.'); setConn(true); }
      });
      conn.on('data', receive);
      conn.on('close', () => { clearTimeout(to); if (!S.leaving) scheduleReconnect(); });
      conn.on('error', () => { /* close 이벤트에서 처리 */ });
    };
    const fail = msg => {
      if (firstOpen) return scheduleReconnect();
      cleanupNet(); lobbyMsg(msg);
    };
    const scheduleReconnect = () => {
      if (S.leaving) return;
      setConn(false);
      if (S.reconnectTries++ > 40) { toast('재연결 실패. 방장이 나갔을 수 있습니다.'); return; }
      clearTimeout(S.reconnectTimer);
      S.reconnectTimer = setTimeout(() => {
        if (peer.destroyed) return;
        if (peer.disconnected) { try { peer.reconnect(); } catch (e) { /* ignore */ } }
        connect();
      }, 2000);
    };
    S.scheduleReconnect = scheduleReconnect;
    peer.on('open', connect);
    peer.on('error', err => {
      if (err.type === 'peer-unavailable') return fail(firstOpen ? '' : '방을 찾을 수 없습니다. 코드를 확인하세요.');
      if (!firstOpen) fail('연결 오류: ' + err.type);
    });
    peer.on('disconnected', () => { if (!S.leaving && !peer.destroyed) { try { peer.reconnect(); } catch (e) { /* ignore */ } } });
  }

  function setConn(ok) { $('#banner').hidden = ok || S.leaving ? true : false; if (!ok && !S.leaving) showBanner('연결이 끊어졌습니다', '재연결 중…'); }
  function showBanner(big, small) {
    const b = $('#banner'); b.innerHTML = '';
    b.appendChild(mk('div', 'big', big)); if (small) b.appendChild(mk('div', 'small', small));
    b.hidden = false;
  }

  function startLocal() {
    const host = new Host({ tc: $('#optTime').value, hostRole: 'both', name: '로컬', token: rid() });
    S.mode = 'local'; S.host = host; S.code = 'LOCAL'; S.leaving = false;
    S.selfEntry = { role: 'both', name: '로컬', send: m => receive(m) };
    host.attach(S.selfEntry);
    enterGame();
  }

  function cleanupNet() {
    S.leaving = true;
    clearTimeout(S.reconnectTimer);
    try { if (S.conn) S.conn.close(); } catch (e) { /* ignore */ }
    try { if (S.peer) S.peer.destroy(); } catch (e) { /* ignore */ }
    if (S.host) S.host.destroy();
    Object.assign(S, { mode: null, host: null, selfEntry: null, peer: null, conn: null, code: null, st: null, game: null,
      plies: [], fens: [], view: null, sel: null, targets: new Map(), drag: null, flip: false, clockBase: null });
  }

  function leave() {
    if (S.mode === 'host' && !confirm('방장이 나가면 방이 닫히고 게임이 끝납니다. 나갈까요?')) return;
    if (S.mode === 'guest') store.sdel('chess-token-' + S.code);
    store.sdel('chess-host');
    cleanupNet();
    history.replaceState(null, '', location.pathname);
    gameEl.hidden = true; lobby.hidden = false; lobbyMsg('');
    $('#chatLog').innerHTML = '';
  }

  function enterGame() {
    lobby.hidden = true; gameEl.hidden = false;
    $('#roomCode').textContent = S.code === 'LOCAL' ? '로컬' : S.code;
    $('#btnCopy').hidden = S.mode === 'local';
    $('#banner').hidden = true;
    lobbyMsg('');
    if (S.mode !== 'local') history.replaceState(null, '', location.pathname + '?room=' + S.code);
  }

  /* ---------- 상태 반영 ---------- */
  function onState(st) {
    const prevLen = S.st ? S.st.moves.length : 0;
    const prevOver = S.st ? !!S.st.result : false;
    S.st = st;
    const g = new Chess();
    const plies = [], fens = [g.fen()];
    for (const [f, t, p] of st.moves) {
      const r = g.move({ from: f, to: t, promo: p || undefined });
      if (!r) break;
      plies.push({ san: r.san, from: f, to: t });
      fens.push(g.fen());
    }
    S.game = g; S.plies = plies; S.fens = fens;
    S.clockBase = { w: st.clock.w, b: st.clock.b, running: st.clock.running, turn: st.turn, at: performance.now() };
    if (st.moves.length !== prevLen) {
      S.view = null; S.sel = null; S.targets = new Map();
      const last = plies[plies.length - 1];
      if (last && st.moves.length > prevLen) {
        sfx(last.san.includes('+') || last.san.includes('#') ? 'check' : last.san.includes('x') ? 'capture' : 'move');
      }
    }
    render();
    if (st.result && !prevOver) {
      sfx('end');
      const winTxt = st.result.winner ? `${COLOR_KO[st.result.winner]} 승리` : '무승부';
      let big = winTxt;
      if (st.you === 'w' || st.you === 'b') big = !st.result.winner ? '무승부' : (st.result.winner === st.you ? '승리!' : '패배');
      showBanner(big, REASON[st.result.reason] || '');
      setTimeout(() => { if (S.st && S.st.result && !(S.mode === 'guest' && S.conn && !S.conn.open)) $('#banner').hidden = true; }, 3500);
    } else if (!st.result && prevOver) { $('#banner').hidden = true; }
  }

  /* ---------- 렌더링 ---------- */
  function orientationBlackBottom() {
    const base = S.st && S.st.you === 'b';
    return base !== S.flip;
  }

  function canMove() {
    const st = S.st;
    if (!st || !st.started || st.result || S.view !== null) return false;
    return st.you === 'both' || st.you === st.turn;
  }
  function isOwn(p) { return Chess.colorOf(p) === S.st.turn; }

  function viewIndex() { return S.view === null ? S.plies.length : S.view; }

  function render() {
    if (!S.st) return;
    renderBoard(); renderBars(); renderStatus(); renderMoves(); renderPrompts(); renderActions();
  }

  function renderBoard() {
    const idx = viewIndex();
    const live = idx === S.plies.length;
    const pos = live ? S.game : new Chess(S.fens[idx]);
    const blackBottom = orientationBlackBottom();
    const lastPly = idx > 0 ? S.plies[idx - 1] : null;
    let checkSq = -1;
    if (pos.inCheck(pos.turn)) checkSq = pos.board.indexOf(pos.turn === 'w' ? 'K' : 'k');
    boardEl.innerHTML = '';
    for (let i = 0; i < 64; i++) {
      const file = blackBottom ? 7 - (i % 8) : i % 8;
      const rank = blackBottom ? Math.floor(i / 8) : 7 - Math.floor(i / 8);
      const s = rank * 8 + file;
      const d = mk('div', 'sq ' + ((file + rank) % 2 === 0 ? 'd' : 'l'));
      d.dataset.sq = s;
      if (lastPly && (lastPly.from === s || lastPly.to === s)) d.classList.add('last');
      if (S.sel === s && live) d.classList.add('sel');
      if (s === checkSq) d.classList.add('check');
      if (live && S.targets.has(s)) { d.classList.add('tgt'); if (pos.board[s] || S.targets.get(s) === 'ep') d.classList.add('cp'); }
      const p = pos.board[s];
      if (p) {
        const pc = pieceEl(p.toUpperCase(), Chess.colorOf(p));
        if (S.drag && S.drag.moved && S.drag.from === s) pc.classList.add('dragging');
        d.appendChild(pc);
      }
      if (i % 8 === 0) d.appendChild(mk('span', 'co r', String(rank + 1)));
      if (i >= 56) d.appendChild(mk('span', 'co f', 'abcdefgh'[file]));
      boardEl.appendChild(d);
    }
  }

  function material(pos) {
    const cnt = { w: {}, b: {} };
    for (const p of pos.board) if (p && p.toUpperCase() !== 'K') {
      const c = Chess.colorOf(p), t = p.toUpperCase(); cnt[c][t] = (cnt[c][t] || 0) + 1;
    }
    return cnt;
  }
  const START_CNT = { P: 8, N: 2, B: 2, R: 2, Q: 1 };

  function fmtClock(ms) {
    if (ms >= 20000) { const s = Math.ceil(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
    const s = ms / 1000; return Math.floor(s / 60) + ':' + (s % 60 < 10 ? '0' : '') + (s % 60).toFixed(1);
  }
  function clockMs(c) {
    const b = S.clockBase; if (!b) return 0;
    return Math.max(0, b[c] - (b.running && b.turn === c ? performance.now() - b.at : 0));
  }

  function renderBars() {
    const st = S.st, bb = orientationBlackBottom();
    const bot = bb ? 'b' : 'w', top = other(bot);
    const idx = viewIndex();
    const pos = idx === S.plies.length ? S.game : new Chess(S.fens[idx]);
    const mat = material(pos);
    for (const [elId, c] of [['#barTop', top], ['#barBot', bot]]) {
      const bar = $(elId); bar.innerHTML = '';
      const turnNow = st.started && !st.result && st.turn === c;
      bar.classList.toggle('turn', turnNow);
      const info = mk('div', 'pinfo');
      const nm = mk('div', 'pname');
      const dot = mk('span', 'dot' + ((st.players[c].online || st.you === 'both') ? ' on' : ''));
      nm.appendChild(dot);
      const nameTxt = st.players[c].name || '대기 중…';
      nm.appendChild(document.createTextNode(`${nameTxt} (${COLOR_KO[c]})${(st.you === c) ? ' — 나' : ''}`));
      info.appendChild(nm);
      // 잡은 기물 = 상대 쪽에서 사라진 기물
      const capBy = other(c);
      let capStr = '', diff = 0;
      for (const t of 'QRBNP') {
        const missing = START_CNT[t] - (mat[capBy][t] || 0);
        if (missing > 0) capStr += glyph(t).repeat(missing);
      }
      let mine = 0, theirs = 0;
      for (const t of 'QRBNP') { mine += (mat[c][t] || 0) * VALUE[t]; theirs += (mat[capBy][t] || 0) * VALUE[t]; }
      diff = mine - theirs;
      const cap = mk('div', 'cap', capStr);
      if (diff > 0) cap.appendChild(mk('span', 'adv', '+' + diff));
      info.appendChild(cap);
      bar.appendChild(info);
      const clk = mk('div', 'clock'); clk.dataset.c = c;
      bar.appendChild(clk);
    }
    updateClocks();
  }

  function updateClocks() {
    if (!S.st) return;
    const unlimited = S.st.tc === '0+0';
    document.querySelectorAll('.clock').forEach(e => {
      if (unlimited) { e.textContent = '∞'; e.classList.remove('low'); return; }
      const ms = clockMs(e.dataset.c);
      e.textContent = fmtClock(ms);
      e.classList.toggle('low', ms < 10000 && !S.st.result);
    });
  }
  setInterval(updateClocks, 100);

  function renderStatus() {
    const st = S.st, el = $('#status');
    el.classList.toggle('over', !!st.result);
    let txt;
    if (st.result) {
      txt = (st.result.winner ? `${COLOR_KO[st.result.winner]} 승리` : '무승부') + ` — ${REASON[st.result.reason] || st.result.reason}`;
    } else if (!st.started) {
      txt = S.mode === 'host' ? '친구를 기다리는 중… 초대 링크를 보내세요!' : '상대 접속을 기다리는 중…';
    } else {
      txt = `${COLOR_KO[st.turn]} 차례`;
      if (S.game.inCheck(st.turn)) txt += ' — 체크!';
      if (st.you === st.turn) txt += ' (내 차례)';
    }
    if (st.you === 's') txt += '  👀 관전 중';
    if (st.spectators) txt += `  · 관전자 ${st.spectators}명`;
    el.textContent = txt;

    document.title = (st.started && !st.result && st.you === st.turn ? '● ' : '') + '친구와 체스';
  }

  function renderMoves() {
    const box = $('#moves'); box.innerHTML = '';
    const idx = viewIndex();
    for (let i = 0; i < S.plies.length; i += 2) {
      box.appendChild(mk('div', 'n', (i / 2 + 1) + '.'));
      for (let k = 0; k < 2; k++) {
        const p = S.plies[i + k];
        if (!p) { box.appendChild(mk('div')); continue; }
        const m = mk('div', 'm' + (idx === i + k + 1 ? ' cur' : ''), p.san);
        m.onclick = () => { S.view = (i + k + 1 === S.plies.length) ? null : i + k + 1; S.sel = null; S.targets = new Map(); render(); };
        box.appendChild(m);
      }
    }
    const cur = box.querySelector('.cur'); if (cur) cur.scrollIntoView({ block: 'nearest' }); else box.scrollTop = box.scrollHeight;
  }

  function promptEl(text, btns) {
    const p = mk('div', 'prompt' + (btns ? '' : ' wait'));
    p.appendChild(mk('span', '', text));
    if (btns) { const w = mk('div', 'btns'); btns.forEach(([l, f, cls]) => { const b = mk('button', 'small ' + (cls || ''), l); b.onclick = f; w.appendChild(b); }); p.appendChild(w); }
    return p;
  }

  function renderPrompts() {
    const st = S.st, box = $('#prompts'); box.innerHTML = '';
    const me = st.you;
    if (st.result || (me !== 'w' && me !== 'b')) return;
    if (st.drawFrom) {
      if (st.drawFrom === me) box.appendChild(promptEl('무승부를 제안했습니다…'));
      else box.appendChild(promptEl('상대가 무승부를 제안했습니다', [['수락', () => send({ t: 'drawReply', ok: true }), 'primary'], ['거절', () => send({ t: 'drawReply', ok: false })]]));
    }
    if (st.takebackFrom) {
      if (st.takebackFrom === me) box.appendChild(promptEl('무르기를 요청했습니다…'));
      else box.appendChild(promptEl('상대가 무르기를 요청했습니다', [['수락', () => send({ t: 'takebackReply', ok: true }), 'primary'], ['거절', () => send({ t: 'takebackReply', ok: false })]]));
    }
  }

  function renderActions() {
    const st = S.st, me = st.you, player = me === 'w' || me === 'b' || me === 'both';
    const active = player && st.started && !st.result;
    $('#aDraw').disabled = !active || (!!st.drawFrom && me !== 'both');
    $('#aTake').disabled = !active || (me !== 'both' && (!!st.takebackFrom || !takebackPossible())) || (me === 'both' && !st.moves.length);
    $('#aResign').disabled = !active;
    $('#aClaim3').hidden = !(player && st.claim.includes('threefold'));
    $('#aClaim50').hidden = !(player && st.claim.includes('50move'));
    const rm = $('#aRematch');
    rm.hidden = !(st.result && player);
    const iVoted = me !== 'both' && st.rematch.includes(me);
    rm.textContent = iVoted ? '상대 수락 대기…' : (st.rematch.length ? '다시 하기 (상대가 원함)' : '다시 하기');
    rm.disabled = iVoted;
    $('#aSound').textContent = S.sound ? '소리 켬' : '소리 끔';
    $('#aResign').textContent = me === 'both' ? '현재 차례 기권' : '기권';
    $('#aTake').textContent = me === 'both' ? '한 수 무르기' : '무르기 요청';
    $('#aDraw').textContent = me === 'both' ? '무승부 (합의)' : '무승부 제안';
  }
  function takebackPossible() {
    const st = S.st, me = st.you;
    if (me !== 'w' && me !== 'b') return false;
    const n = st.turn === me ? 2 : 1;
    return st.moves.length >= n;
  }

  /* ---------- 입력 (클릭 / 드래그) ---------- */
  function computeTargets() {
    S.targets = new Map();
    if (S.sel == null) return;
    for (const m of S.game.legalMoves()) if (m.from === S.sel) S.targets.set(m.to, m.flag);
  }

  function attemptMove(from, to) {
    const ms = S.game.legalMoves().filter(m => m.from === from && m.to === to);
    S.sel = null; S.targets = new Map();
    if (!ms.length) { render(); return; }
    if (ms[0].promo) {
      render();
      showPromo(Chess.colorOf(ms[0].piece), pr => { send({ t: 'move', from, to, promo: pr }); });
      return;
    }
    send({ t: 'move', from, to });
    render();
  }

  function showPromo(color, cb) {
    const box = $('#promo'); box.innerHTML = '';
    const opts = mk('div', 'opts');
    for (const t of 'QRBN') {
      const b = mk('button'); b.appendChild(pieceEl(t, color));
      b.onclick = () => { box.hidden = true; cb(t); };
      opts.appendChild(b);
    }
    box.appendChild(opts);
    box.onclick = e => { if (e.target === box) box.hidden = true; };
    box.hidden = false;
  }

  boardEl.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const sqEl = e.target.closest('.sq'); if (!sqEl || !canMove()) return;
    const s = +sqEl.dataset.sq, p = S.game.board[s];
    if (S.sel != null && S.targets.has(s)) { attemptMove(S.sel, s); return; }
    if (p && isOwn(p)) {
      const was = S.sel === s;
      S.sel = s; computeTargets();
      S.drag = { from: s, x: e.clientX, y: e.clientY, moved: false, was, ghost: null };
      render();
      e.preventDefault();
    } else { S.sel = null; S.targets = new Map(); render(); }
  });

  window.addEventListener('pointermove', e => {
    const d = S.drag; if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) {
      d.moved = true;
      const p = S.game.board[d.from];
      d.ghost = pieceEl(p.toUpperCase(), Chess.colorOf(p), 'ghost');
      document.body.appendChild(d.ghost);
      const orig = boardEl.querySelector(`.sq[data-sq="${d.from}"] .pc`); if (orig) orig.classList.add('dragging');
    }
    if (d.moved) { d.ghost.style.left = e.clientX + 'px'; d.ghost.style.top = e.clientY + 'px'; }
  });

  window.addEventListener('pointerup', e => {
    const d = S.drag; if (!d) return;
    S.drag = null;
    if (d.ghost) d.ghost.remove();
    if (d.moved) {
      const t = document.elementFromPoint(e.clientX, e.clientY);
      const sqEl = t && t.closest ? t.closest('.sq') : null;
      if (sqEl && boardEl.contains(sqEl)) {
        const to = +sqEl.dataset.sq;
        if (to !== d.from) return attemptMove(d.from, to);
      }
      render();
    } else if (d.was) { S.sel = null; S.targets = new Map(); render(); }
  });
  window.addEventListener('pointercancel', () => { if (S.drag) { if (S.drag.ghost) S.drag.ghost.remove(); S.drag = null; render(); } });

  /* ---------- 채팅 ---------- */
  function addChat(m) {
    const log = $('#chatLog');
    const line = mk('div', m.sys ? 'sys' : '');
    if (m.sys) line.textContent = m.text;
    else { line.appendChild(mk('b', '', m.name + (m.role === 's' ? ' (관전)' : '') + ': ')); line.appendChild(document.createTextNode(m.text)); }
    log.appendChild(line); log.scrollTop = log.scrollHeight;
  }

  /* ---------- 버튼 ---------- */
  function navTo(i) {
    const n = S.plies.length; if (!n) return;
    i = Math.max(0, Math.min(n, i));
    S.view = i === n ? null : i; S.sel = null; S.targets = new Map(); render();
  }

  $('#btnCreate').onclick = createRoom;
  $('#btnLocal').onclick = startLocal;
  $('#btnJoin').onclick = () => joinRoom($('#joinCode').value);
  $('#joinCode').addEventListener('keydown', e => { if (e.key === 'Enter') joinRoom($('#joinCode').value); });
  $('#btnLeave').onclick = leave;
  $('#btnCopy').onclick = async () => {
    const url = location.origin + location.pathname + '?room=' + S.code;
    try { await navigator.clipboard.writeText(url); toast('초대 링크를 복사했습니다.'); }
    catch (e) { prompt('이 링크를 복사해 친구에게 보내세요', url); }
  };
  $('#aDraw').onclick = () => send({ t: 'draw' });
  $('#aTake').onclick = () => send({ t: 'takeback' });
  $('#aResign').onclick = () => { if (confirm('정말 기권할까요?')) send({ t: 'resign' }); };
  $('#aFlip').onclick = () => { S.flip = !S.flip; render(); };
  $('#aSound').onclick = () => { S.sound = !S.sound; store.set('chess-sound', S.sound ? 'on' : 'off'); renderActions(); };
  $('#aClaim3').onclick = () => send({ t: 'claim', kind: 'threefold' });
  $('#aClaim50').onclick = () => send({ t: 'claim', kind: '50move' });
  $('#aRematch').onclick = () => send({ t: 'rematch' });
  $('#nFirst').onclick = () => navTo(0);
  $('#nPrev').onclick = () => navTo(viewIndex() - 1);
  $('#nNext').onclick = () => navTo(viewIndex() + 1);
  $('#nLast').onclick = () => navTo(S.plies.length);
  $('#chatForm').onsubmit = e => {
    e.preventDefault();
    const i = $('#chatInput'), text = i.value.trim(); if (!text) return;
    if (S.mode === 'local') addChat({ name: '나', text });
    else send({ t: 'chat', text });
    i.value = '';
  };
  window.addEventListener('keydown', e => {
    if (gameEl.hidden || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    if (e.key === 'ArrowLeft') navTo(viewIndex() - 1);
    else if (e.key === 'ArrowRight') navTo(viewIndex() + 1);
    else if (e.key === 'Escape') { S.sel = null; S.targets = new Map(); render(); }
  });
  window.addEventListener('beforeunload', e => { if (S.mode === 'host' && S.st && S.st.started && !S.st.result) { e.preventDefault(); e.returnValue = ''; } });

  /* ---------- 시작 ---------- */
  $('#name').value = store.get('chess-name') || '';
  const params = new URLSearchParams(location.search);
  const roomParam = clean(params.get('room'), 5).toUpperCase();
  if (roomParam) {
    $('#joinCode').value = roomParam;
    const saved = store.sget('chess-host');
    let isMine = false;
    try { isMine = saved && JSON.parse(saved).code === roomParam; } catch (e) { /* ignore */ }
    if (isMine) restoreRoom();
    else if ($('#name').value) joinRoom(roomParam);
    else lobbyMsg('이름을 입력하고 "참가"를 누르세요.');
  } else if (store.sget('chess-host')) {
    restoreRoom();
  }

  window.__chess = S; // 디버깅용
})();
