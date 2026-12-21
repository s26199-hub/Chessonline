/* app.js - 온라인 체스 (호스트 권위형 P2P)
 *
 * 구조
 *  - Host  : 방장 브라우저에서 실행. 규칙 검증, 시계, 기권/무승부/무르기/재대결 처리, 모든 참가자에게 상태 전송
 *  - 게스트: PeerJS(WebRTC)로 방장에 접속해 행동(move 등)만 보내고 상태를 받아 그린다
 *  - 로컬  : 한 기기에서 둘이 두기 (네트워크 없음, Host를 그대로 사용)
 */
(() => {
  'use strict';

  const VERSION = '1.5.0';
  window.__chessLoaded = VERSION;      // index.html 의 버전 검사용
  // 예상치 못한 오류는 화면에 보여준다 (콘솔을 못 여는 모바일에서도 원인 파악 가능)
  window.addEventListener('error', ev => {
    const m = document.getElementById('lobbyMsg'), t = '오류: ' + (ev.message || '알 수 없음');
    if (m) m.textContent = t; try { console.error(ev.error || ev.message); } catch (e) { /* ignore */ }
  });
  const $ = (s, r = document) => r.querySelector(s);
  const mk = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
  const other = c => (c === 'w' ? 'b' : 'w');
  const COLOR_KO = { w: '백', b: '흑' };
  const SVGNS = 'http://www.w3.org/2000/svg';
  const REDUCED = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  // 기물 = index.html 의 SVG 스프라이트(#p-K 등)를 <use> 로 불러와 그린다 (글꼴 의존 없음)
  function pieceEl(type, color, extra) {
    const e = mk('span', 'pc ' + color + (extra ? ' ' + extra : ''));
    const s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('viewBox', '0 0 100 100');
    const u = document.createElementNS(SVGNS, 'use');
    u.setAttribute('href', '#p-' + type);
    s.appendChild(u); e.appendChild(s);
    return e;
  }
  const REASON = {
    checkmate: '체크메이트', stalemate: '스테일메이트', insufficient: '기물 부족', fivefold: '5회 동형 반복',
    '75move': '75수 규칙', resign: '기권', timeout: '시간 초과', timeout_draw: '시간 초과 (상대 기물 부족)',
    agreement: '합의', koth: '중앙 점령 (킹 오브 더 힐)', threecheck: '3번째 체크', threefold: '3회 동형 반복 선언', '50move': '50수 규칙 선언',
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
    constructor({ tc, hostRole, name, token, saved, mode }) {
      this.tc = tc;
      this.mode = (saved && saved.mode) || mode || 'standard';
      if (!Chess.VARIANTS[this.mode]) this.mode = 'standard';
      this.startFen = (saved && saved.startFen) || Chess.startFen(this.mode);
      const [min, inc] = tc.split('+').map(Number);
      this.base = min * 60000;
      this.inc = inc * 1000;
      this.hostRole = hostRole;       // 'w' | 'b' | 'both'
      this.hostToken = token;
      this.seats = { w: { name: null, token: null, online: false, entry: null }, b: { name: null, token: null, online: false, entry: null } };
      this.entries = new Set();
      this.chat = [];
      this.theme = { ui: 'midnight', board: 'green' };   // 방 테마 (방장이 바꾸면 모두에게 적용)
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
      this.game = new Chess(this.startFen, this.mode);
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
      if (s.theme) this.theme = s.theme;
    }

    exportState() {
      return {
        tc: this.tc, hostRole: this.hostRole, hostToken: this.hostToken, mode: this.mode, startFen: this.startFen,
        seats: { w: { name: this.seats.w.name, token: this.seats.w.token }, b: { name: this.seats.b.name, token: this.seats.b.token } },
        theme: this.theme, moves: this.moves, result: this.result, rem: { w: this.remaining('w'), b: this.remaining('b') }, chat: this.chat.slice(-50),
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
        t: 'state', you, tc: this.tc, variant: this.mode, fen: this.startFen, moves: this.moves.slice(), turn: this.game.turn, started: this.started(),
        players: { w: { name: this.seats.w.name, online: this.seats.w.online }, b: { name: this.seats.b.name, online: this.seats.b.online } },
        theme: this.theme, result: this.result, drawFrom: this.drawFrom, takebackFrom: this.takebackFrom,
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
        case 'theme':
          if (entry.isHost || entry.role === 'both') {
            if (['midnight', 'light', 'wood', 'forest'].includes(msg.ui) && ['green', 'blue', 'wood', 'violet'].includes(msg.board)) {
              this.theme = { ui: msg.ui, board: msg.board }; this.broadcast();
            }
          }
          break;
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
      if (this.mode === 'random') this.startFen = Chess.startFen('random');   // 랜덤 배치는 판마다 새로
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
      store.sset('chess-host', JSON.stringify({ code, public: S.public, ...host.exportState() }));
      if (S.public) { Dir.need('host', true); Dir.setAnnounce(roomInfo()); }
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
    const host = new Host({ tc: $('#optTime').value, hostRole, name, token, mode: $('#optMode').value });
    S.public = $('#optPublic').checked;
    host.theme = { ui: document.documentElement.dataset.theme || 'midnight', board: document.documentElement.dataset.board || 'green' };
    attachHostUI(host, name, token);
    startHostPeer(newCode(), host);
    lobbyMsg('방을 만드는 중…');
  }

  function attachHostUI(host, name, token) {
    S.mode = 'host'; S.host = host; S.leaving = false;
    S.selfEntry = { role: 's', name, token, isHost: true, send: m => receive(m) };
    host.onChange = () => {
      if (S.code) store.sset('chess-host', JSON.stringify({ code: S.code, public: S.public, ...host.exportState() }));
      if (S.public) Dir.setAnnounce(roomInfo());
    };
    host.join(S.selfEntry, { name, token });
  }

  function restoreRoom() {
    const raw = store.sget('chess-host');
    if (!raw) return false;
    try {
      const saved = JSON.parse(raw);
      S.public = !!saved.public;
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
    const host = new Host({ tc: $('#optTimeLocal').value, hostRole: 'both', name: '로컬', token: rid(), mode: $('#optModeLocal').value });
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
    Dir.setAnnounce(null); Dir.need('host', false); S.public = false;
    cleanupNet(); restoreOwnTheme();
    history.replaceState(null, '', location.pathname);
    gameEl.hidden = true; lobby.hidden = false; lobbyMsg(''); replay(lobby); showTab(S.tab || 'create');
    $('#chatLog').innerHTML = '';
  }

  function enterGame() {
    lobby.hidden = true; gameEl.hidden = false;
    Dir.need('find', false); replay(gameEl);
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
    const hadState = !!S.st;
    S.st = st;
    const g = new Chess(st.fen, st.variant);
    const plies = [], fens = [g.fen()];
    for (const [f, t, p] of st.moves) {
      const r = g.move({ from: f, to: t, promo: p || undefined });
      if (!r) break;
      plies.push({ san: r.san, from: f, to: t, cap: r.captured || null, spawn: !!r.spawn });
      fens.push(g.fen());
    }
    S.game = g; S.plies = plies; S.fens = fens;
    if (st.theme) syncRoomTheme(st.theme);
    S.clockBase = { w: st.clock.w, b: st.clock.b, running: st.clock.running, turn: st.turn, at: performance.now() };
    if (st.moves.length !== prevLen) {
      S.view = null; S.sel = null; S.targets = new Map();
      const last = plies[plies.length - 1];
      if (last && st.moves.length > prevLen) {
        sfx(last.san.includes('+') || last.san.includes('#') ? 'check' : last.san.includes('x') ? 'capture' : 'move');
      }
    }
    const newMove = hadState && st.moves.length === prevLen + 1;
    render(newMove);
    if (newMove) animateLast();
    if (st.result && !prevOver) {
      sfx('end');
      const winTxt = st.result.winner ? `${COLOR_KO[st.result.winner]} 승리` : '무승부';
      let big = winTxt;
      if (st.you === 'w' || st.you === 'b') big = !st.result.winner ? '무승부' : (st.result.winner === st.you ? '승리!' : '패배');
      showBanner(big, REASON[st.result.reason] || '');
      if (st.result.winner && (st.you === st.result.winner || st.you === 'both')) confetti();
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

  function render(fresh) {
    if (!S.st) return;
    boardEl.classList.toggle('fresh', !!fresh);
    renderModeBadge(); renderBoard(); renderBars(); renderStatus(); renderMoves(); renderPrompts(); renderActions();
  }

  function renderModeBadge() {
    const v = Chess.VARIANTS[S.st.variant] || Chess.VARIANTS.standard, b = $('#modeBadge');
    b.hidden = S.st.variant === 'standard' || !S.st.variant;
    b.textContent = v.icon + ' ' + v.name; b.title = v.desc;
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
      if (S.st.variant === 'koth' && (s === 27 || s === 28 || s === 35 || s === 36)) d.classList.add('hill');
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
      const cap = mk('div', 'cap');
      const taken = [];
      for (let i = 0; i < idx; i++) if ((i % 2 === 0 ? 'w' : 'b') === c && S.plies[i].cap) taken.push(S.plies[i].cap.toUpperCase());
      for (const t of 'QRBNP') for (let k = 0; k < taken.filter(x => x === t).length; k++) cap.appendChild(pieceEl(t, capBy, 'mini'));
      if (st.variant === 'threecheck') {
        let n = 0; for (let i = 0; i < idx; i++) if ((i % 2 === 0 ? 'w' : 'b') === c && /[+#]/.test(S.plies[i].san)) n++;
        nm.appendChild(mk('span', 'chk3', `체크 ${Math.min(n, 3)}/3`));
      }
      let mine = 0, theirs = 0;
      for (const t of 'QRBNP') { mine += (mat[c][t] || 0) * VALUE[t]; theirs += (mat[capBy][t] || 0) * VALUE[t]; }
      if (mine - theirs > 0) cap.appendChild(mk('span', 'adv', '+' + (mine - theirs)));
      info.appendChild(cap);
      const ava = mk('div', 'ava'); ava.appendChild(pieceEl('K', c)); bar.appendChild(ava);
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
    if (S.lastStatus !== txt) { S.lastStatus = txt; el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }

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

  function attemptMove(from, to, viaDrag) {
    const ms = S.game.legalMoves().filter(m => m.from === from && m.to === to);
    S.sel = null; S.targets = new Map();
    if (!ms.length) { render(); return; }
    if (ms[0].promo) {
      render();
      showPromo(Chess.colorOf(ms[0].piece), pr => { skipNext(viaDrag); send({ t: 'move', from, to, promo: pr }); });
      return;
    }
    skipNext(viaDrag);
    send({ t: 'move', from, to });
    render();
  }

  // 프로모션 선택창. 터치에서는 기물을 놓은 그 탭의 click 이 선택창에 떨어져
  // 창이 닫히거나 엉뚱한 기물이 선택되므로, 열린 직후 0.35초 동안의 클릭은 무시한다.
  function showPromo(color, cb) {
    const box = $('#promo'); box.innerHTML = '';
    const openedAt = performance.now();
    const settled = () => performance.now() - openedAt > 350;
    const opts = mk('div', 'opts');
    for (const t of 'QRBN') {
      const b = mk('button'); b.appendChild(pieceEl(t, color)); b.title = { Q: '퀸', R: '룩', B: '비숍', N: '나이트' }[t];
      b.onclick = e => { e.stopPropagation(); if (!settled()) return; box.hidden = true; cb(t); };
      opts.appendChild(b);
    }
    box.appendChild(opts);
    box.onclick = e => { if (e.target === box && settled()) box.hidden = true; };   // 바깥을 누르면 취소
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
        if (to !== d.from) return attemptMove(d.from, to, true);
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
  $('#aTheme').onclick = () => { const i = (BOARDS.indexOf(document.documentElement.dataset.board) + 1) % BOARDS.length; applyBoard(BOARDS[i]); userPickedTheme(); toast('보드 색: ' + BOARD_KO[BOARDS[i]]); };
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

  /* =====================================================================
   * 애니메이션 효과
   * ===================================================================== */
  function replay(el) { el.classList.remove('enter'); void el.offsetWidth; el.classList.add('enter'); }

  function skipNext(on) { if (on) { S.skipAnim = true; setTimeout(() => { S.skipAnim = false; }, 1500); } }

  function slide(f, t) {
    const toEl = boardEl.querySelector(`.sq[data-sq="${t}"]`), fromEl = boardEl.querySelector(`.sq[data-sq="${f}"]`);
    const pc = toEl && toEl.querySelector('.pc');
    if (!pc || !fromEl) return null;
    const a = fromEl.getBoundingClientRect(), b = toEl.getBoundingClientRect();
    pc.style.zIndex = 8;
    const an = pc.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: 'translate(0, 0)' }],
      { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' });
    an.onfinish = () => { pc.style.zIndex = ''; };
    return pc;
  }

  function burst(sq) {
    const el = boardEl.querySelector(`.sq[data-sq="${sq}"]`); if (!el) return;
    const b = mk('span', 'burst'); el.appendChild(b); setTimeout(() => b.remove(), 650);
  }

  function animateLast() {
    if (REDUCED || !S.plies.length || document.hidden) return;
    const last = S.plies[S.plies.length - 1];
    const skip = S.skipAnim; S.skipAnim = false;
    const piece = S.game.board[last.to];
    if (!skip) {
      slide(last.from, last.to);
      if (piece && piece.toUpperCase() === 'K' && Math.abs((last.to & 7) - (last.from & 7)) === 2) {   // 캐슬링: 룩도 함께 이동
        if (last.to > last.from) slide(last.to + 1, last.to - 1); else slide(last.to - 2, last.to + 1);
      }
    }
    if (last.san.includes('x')) burst(last.to);
    if (last.spawn) {                                    // 폰 증식: 떠난 자리에서 새 폰이 톡 튀어나옴
      const el = boardEl.querySelector(`.sq[data-sq="${last.from}"] .pc`);
      if (el) { el.classList.add('spawn'); burst(last.from); }
    }
  }

  function confetti() {
    if (REDUCED) return;
    const fx = $('#fx'), colors = ['#2fd4b5', '#7c8cff', '#ffcf5c', '#ff6b6b', '#ffffff'];
    for (let i = 0; i < 70; i++) {
      const c = mk('i', 'confetti');
      c.style.left = Math.random() * 100 + 'vw';
      c.style.background = colors[i % colors.length];
      c.style.setProperty('--x', (Math.random() * 240 - 120) + 'px');
      c.style.setProperty('--r', (Math.random() * 900 - 450) + 'deg');
      c.style.setProperty('--d', (2.2 + Math.random() * 1.6) + 's');
      c.style.setProperty('--dl', (Math.random() * 0.5) + 's');
      fx.appendChild(c); setTimeout(() => c.remove(), 4600);
    }
  }

  /* =====================================================================
   * 보드 테마 / 배경 장식
   * ===================================================================== */
  const BOARDS = ['green', 'blue', 'wood', 'violet'];
  const BOARD_KO = { green: '그린', blue: '블루', wood: '우드', violet: '바이올렛' };
  function applyBoard(name, persist = true) {
    if (!BOARDS.includes(name)) name = 'green';
    document.documentElement.dataset.board = name; if (persist) store.set('chess-board', name);
  }
  applyBoard(store.get('chess-board'));

  /* ---------- UI 테마 + 오른쪽 아래 버전 표시 ---------- */
  const THEMES = { midnight: '미드나이트', light: '라이트', wood: '우드', forest: '포레스트' };
  const THEME_BAR = { midnight: '#0b0f15', light: '#e9eef5', wood: '#1b1109', forest: '#08130e' };
  function applyTheme(name, animate, persist = true) {
    if (!THEMES[name]) name = 'midnight';
    const root = document.documentElement;
    if (animate && !REDUCED) { root.classList.add('theming'); setTimeout(() => root.classList.remove('theming'), 500); }
    root.dataset.theme = name; if (persist) store.set('chess-ui-theme', name);
    const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = THEME_BAR[name];
    document.querySelectorAll('.swatch').forEach(b => b.classList.toggle('on', b.dataset.theme === name));
  }
  // 방 테마: 방장이 고른 UI 테마/보드 색을 참가자 화면에도 적용한다.
  // 참가자가 직접 바꾸면 그 사람 화면은 본인 선택이 우선하고, 방을 나가면 각자 저장된 설정으로 돌아간다.
  function userPickedTheme() {
    const ds = document.documentElement.dataset;
    if (S.mode === 'guest') S.themeOverride = true;
    else if (S.mode === 'host' || S.mode === 'local') send({ t: 'theme', ui: ds.theme, board: ds.board });
  }
  function syncRoomTheme(t) {
    if (S.mode !== 'guest' || S.themeOverride) return;
    const ds = document.documentElement.dataset, changed = ds.theme !== t.ui || ds.board !== t.board;
    applyTheme(t.ui, changed && S.themeSeen, false); applyBoard(t.board, false);
    if (changed && S.themeSeen) toast('방장이 테마를 바꿨어요: ' + (THEMES[t.ui] || t.ui));
    S.themeSeen = true;
  }
  function restoreOwnTheme() {
    S.themeOverride = false; S.themeSeen = false;
    applyTheme(store.get('chess-ui-theme'), true, false); applyBoard(store.get('chess-board'), false);
  }
  $('#ver').textContent = 'v' + VERSION;
  applyTheme(store.get('chess-ui-theme'));
  (function themeMenu() {
    const pop = $('#themePop'), btn = $('#btnTheme');
    const setOpen = on => { pop.hidden = !on; btn.setAttribute('aria-expanded', String(on)); };
    btn.onclick = e => { e.stopPropagation(); setOpen(pop.hidden); };
    document.querySelectorAll('.swatch').forEach(b => { b.onclick = e => { e.stopPropagation(); applyTheme(b.dataset.theme, true); userPickedTheme(); toast('테마: ' + THEMES[b.dataset.theme]); }; });
    document.addEventListener('click', e => { if (!pop.hidden && !$('#dock').contains(e.target)) setOpen(false); });
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) setOpen(false); });
  })();

  /* =====================================================================
   * 배경음악 : WebAudio 로 실시간 생성 (음원 파일 없음, 저작권 걱정 없음)
   *  - 트랙 4종(고요한 대국 / 로파이 / 전투 / 상쾌한 아침) + '자동'(모드·화면에 따라 선택)
   *  - 브라우저 정책상 첫 터치/클릭 뒤에 재생 시작, 탭이 가려지면 자동 정지
   * ===================================================================== */
  const Music = (() => {
    const mtof = m => 440 * Math.pow(2, (m - 69) / 12);
    let ctx = null, master = null, rev = null, noiseBuf = null, run = null, timer = null, unlocked = false;
    let seed = 7; const rng = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;

    function note(out, t, f, d, type, v, o = {}) {
      const os = ctx.createOscillator(), g = ctx.createGain(), a = o.a || 0.005, hold = o.hold || 0;
      os.type = type; os.frequency.value = f; if (o.det) os.detune.value = o.det;
      g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(v, t + a); g.gain.setTargetAtTime(0.0001, t + a + hold, d / 3);
      let n = os;
      if (o.lp) { const fl = ctx.createBiquadFilter(); fl.type = 'lowpass'; fl.frequency.value = o.lp; os.connect(fl); n = fl; }
      n.connect(g); g.connect(out);
      if (o.send) { const s = ctx.createGain(); s.gain.value = o.send; g.connect(s); s.connect(rev); }
      os.start(t); os.stop(t + a + hold + d + 0.15);
    }
    function nz(out, t, d, type, freq, v, q) {
      const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
      s.buffer = noiseBuf; f.type = type; f.frequency.value = freq; if (q) f.Q.value = q;
      g.gain.setValueAtTime(v, t); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      s.connect(f); f.connect(g); g.connect(out); s.start(t, Math.random() * 0.5); s.stop(t + d + 0.02);
    }
    function kick(out, t, v) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.setValueAtTime(150, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
      g.gain.setValueAtTime(v, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      o.connect(g); g.connect(out); o.start(t); o.stop(t + 0.3);
    }

    // 트랙 정의: chords = 4마디 진행 (c = 화음 구성음 MIDI, b = 베이스 근음), step = 16분음표 한 칸마다 호출
    const TRACKS = {
      calm: {
        name: '고요한 대국', icon: '🌙', desc: '느리고 잔잔한 패드', bpm: 66,
        chords: [{ c: [57, 60, 64], b: 45 }, { c: [57, 60, 65], b: 41 }, { c: [55, 60, 64], b: 48 }, { c: [55, 59, 62], b: 43 }],
        step(s, t, ch, o) {
          const { out, sd } = o;
          if (s === 0) {
            ch.c.forEach((m, i) => { note(out, t, mtof(m), 2.2, 'sine', 0.07, { a: 1.4, hold: sd * 16 - 2.4, send: 0.5, det: i * 3 }); note(out, t, mtof(m - 12), 2.2, 'triangle', 0.03, { a: 1.6, hold: sd * 16 - 2.4, lp: 600 }); });
            note(out, t, mtof(ch.b), sd * 10, 'sine', 0.16, { a: 0.05 });
          }
          if (s % 2 === 0 && o.rnd() < 0.4) note(out, t, mtof(ch.c[Math.floor(o.rnd() * ch.c.length)] + 12), 1.6, 'sine', 0.05, { send: 0.8 });
        },
      },
      lofi: {
        name: '로파이 카페', icon: '☕', desc: '느긋한 비트와 전자 피아노', bpm: 78, swing: 0.15,
        chords: [{ c: [62, 65, 69, 72], b: 38 }, { c: [59, 65, 67, 71], b: 43 }, { c: [60, 64, 67, 71], b: 36 }, { c: [57, 64, 67, 72], b: 45 }],
        step(s, t, ch, o) {
          const { out } = o;
          if (s === 0 || s === 6 || (s === 10 && o.rnd() < 0.5)) ch.c.forEach((m, i) => note(out, t, mtof(m), 0.7, 'triangle', 0.045, { lp: 1400, send: 0.3, det: i % 2 ? 6 : -6 }));
          if (s === 0 || s === 7 || s === 10) note(out, t, mtof(ch.b), 0.35, 'sine', 0.2);
          if (s === 0 || s === 10) kick(out, t, 0.5);
          if (s === 4 || s === 12) nz(out, t, 0.18, 'bandpass', 1800, 0.18, 0.8);
          if (s % 2 === 0) nz(out, t, 0.04, 'highpass', 7000, s % 4 === 0 ? 0.05 : 0.03);
        },
      },
      battle: {
        name: '전투', icon: '⚔️', desc: '빠르고 묵직한 비트', bpm: 124,
        chords: [{ c: [64, 67, 71], b: 40 }, { c: [64, 67, 72], b: 36 }, { c: [62, 67, 71], b: 43 }, { c: [62, 66, 69], b: 38 }],
        step(s, t, ch, o) {
          const { out, sd } = o;
          if (s === 0) ch.c.forEach(m => note(out, t, mtof(m - 12), sd * 16, 'sawtooth', 0.025, { a: 0.05, hold: sd * 14, lp: 700 }));
          if (s % 2 === 0) note(out, t, mtof(ch.b + (s % 8 === 6 ? 12 : 0)), sd * 1.8, 'sawtooth', 0.09, { lp: 500 });
          if (s % 4 === 0) kick(out, t, 0.6);
          if (s === 4 || s === 12) nz(out, t, 0.16, 'bandpass', 2200, 0.22, 0.7);
          if (s % 2 === 0) nz(out, t, s === 14 ? 0.12 : 0.04, 'highpass', 8000, 0.045);
          note(out, t, mtof(ch.c[[0, 1, 2, 1][s % 4]] + (s >= 8 ? 24 : 12)), sd * 1.5, 'square', 0.022, { lp: 2600, send: 0.2 });
        },
      },
      morning: {
        name: '상쾌한 아침', icon: '☀️', desc: '밝고 경쾌한 멜로디', bpm: 92,
        chords: [{ c: [60, 64, 67], b: 36 }, { c: [59, 62, 67], b: 43 }, { c: [57, 60, 64], b: 45 }, { c: [60, 65, 69], b: 41 }],
        step(s, t, ch, o) {
          const { out, sd } = o;
          if (s === 0) ch.c.forEach(m => note(out, t, mtof(m), 2, 'triangle', 0.05, { a: 0.3, hold: sd * 14, send: 0.3 }));
          if (s % 2 === 0) note(out, t, mtof(ch.c[[0, 1, 2, 1, 2, 1, 2, 1][(s / 2) % 8]] + 12), 0.5, 'triangle', 0.07, { send: 0.5 });
          if (s === 0 || s === 8) { note(out, t, mtof(ch.b), 0.5, 'sine', 0.16); kick(out, t, 0.35); }
          if (s === 4 || s === 12) nz(out, t, 0.04, 'highpass', 8000, 0.035);
        },
      },
    };
    const AUTO = { lobby: 'morning', standard: 'calm', allqueens: 'battle', pawnplague: 'lofi', koth: 'battle', threecheck: 'battle', random: 'morning' };

    const cfg = {
      on: store.get('chess-music') !== 'off',
      track: TRACKS[store.get('chess-track')] ? store.get('chess-track') : 'auto',
      vol: Math.min(100, Math.max(0, parseInt(store.get('chess-vol') || '40', 10) || 0)),
    };

    function ensure() {
      if (ctx) return true;
      try {
        actx = actx || new (window.AudioContext || window.webkitAudioContext)();
        ctx = actx;
        master = ctx.createGain(); master.gain.value = 0; master.connect(ctx.destination);
        const conv = ctx.createConvolver(), len = ctx.sampleRate * 2, imp = ctx.createBuffer(2, len, ctx.sampleRate);
        for (let c = 0; c < 2; c++) { const d = imp.getChannelData(c); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6); }
        conv.buffer = imp; rev = ctx.createGain(); rev.gain.value = 0.7; rev.connect(conv); conv.connect(master);
        noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
        const nd = noiseBuf.getChannelData(0); for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
        return true;
      } catch (e) { ctx = null; return false; }
    }

    function autoId() {
      const inGame = !$('#game').hidden && S.st;
      return AUTO[inGame ? (S.st.variant || 'standard') : 'lobby'] || 'calm';
    }
    const wanted = () => (cfg.track === 'auto' ? autoId() : cfg.track);

    function tick() {
      if (!run || !ctx) return;
      const T = run.T, sd = 60 / T.bpm / 4;
      while (run.next < ctx.currentTime + 0.25) {
        const s = run.step, ch = T.chords[run.bar % T.chords.length];
        let t = run.next; if (T.swing && s % 4 === 2) t += sd * T.swing * 2;
        T.step(s, t, ch, { out: run.bus, sd, rnd: rng });
        run.next += sd;
        if (++run.step === 16) { run.step = 0; run.bar++; }
      }
    }
    function stopRun() {
      if (!run) return;
      const r = run; run = null;
      try { r.bus.gain.cancelScheduledValues(ctx.currentTime); r.bus.gain.setTargetAtTime(0, ctx.currentTime, 0.12); } catch (e) { /* ignore */ }
      setTimeout(() => { try { r.bus.disconnect(); } catch (e) { /* ignore */ } }, 1200);
    }
    function startRun(id) {
      const bus = ctx.createGain(); bus.gain.value = 0; bus.connect(master);
      bus.gain.setTargetAtTime(1, ctx.currentTime, 0.35);
      run = { id, T: TRACKS[id], bus, step: 0, bar: 0, next: ctx.currentTime + 0.1 };
    }

    function apply() {
      const should = cfg.on && unlocked && !document.hidden;
      if (should && ensure()) {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        master.gain.setTargetAtTime((cfg.vol / 100) * 0.55, ctx.currentTime, 0.1);
        const id = wanted();
        if (!run || run.id !== id) { stopRun(); startRun(id); }
        if (!timer) timer = setInterval(tick, 60);
      } else {
        stopRun();
        if (timer) { clearInterval(timer); timer = null; }
      }
      renderUI();
    }

    function save() { store.set('chess-music', cfg.on ? 'on' : 'off'); store.set('chess-track', cfg.track); store.set('chess-vol', String(cfg.vol)); }
    function renderUI() {
      const playing = cfg.on && unlocked;
      $('#btnMusic').textContent = (playing ? '🎵' : '🔇') + ' 음악';
      $('#musicToggle').textContent = cfg.on ? '음악 끄기' : '음악 켜기';
      $('#musicToggle').classList.toggle('primary', !cfg.on);
      document.querySelectorAll('.trk').forEach(b => b.classList.toggle('on', b.dataset.track === cfg.track));
      $('#musicNow').textContent = !cfg.on ? '꺼짐' : (!unlocked ? '화면을 한 번 터치하면 시작돼요' : `재생 중 · ${TRACKS[wanted()].icon} ${TRACKS[wanted()].name}`);
      $('#musicVol').value = cfg.vol;
    }

    function init() {
      const pop = $('#musicPop'), btn = $('#btnMusic');
      const list = $('#trackList');
      const mkTrk = (id, icon, name, desc) => {
        const b = document.createElement('button'); b.className = 'trk'; b.dataset.track = id; b.setAttribute('role', 'menuitem');
        b.innerHTML = '<i></i><span><small></small></span>';
        b.querySelector('i').textContent = icon; b.querySelector('span').firstChild.textContent = name; b.querySelector('small').textContent = desc;
        b.onclick = e => { e.stopPropagation(); cfg.track = id; cfg.on = true; unlocked = true; save(); apply(); };
        list.appendChild(b);
      };
      mkTrk('auto', '✨', '자동', '모드와 화면에 맞춰 바꿔요');
      for (const [id, T] of Object.entries(TRACKS)) mkTrk(id, T.icon, T.name, T.desc);
      const setOpen = on => { pop.hidden = !on; btn.setAttribute('aria-expanded', String(on)); if (on) { $('#themePop').hidden = true; $('#btnTheme').setAttribute('aria-expanded', 'false'); } };
      btn.onclick = e => { e.stopPropagation(); setOpen(pop.hidden); };
      $('#btnTheme').addEventListener('click', () => setOpen(false));
      $('#musicToggle').onclick = e => { e.stopPropagation(); cfg.on = !cfg.on; unlocked = true; save(); apply(); };
      $('#musicVol').oninput = e => { cfg.vol = +e.target.value; save(); if (ctx && master) master.gain.setTargetAtTime((cfg.vol / 100) * 0.55, ctx.currentTime, 0.05); };
      pop.addEventListener('click', e => e.stopPropagation());
      document.addEventListener('click', e => { if (!pop.hidden && !$('#dock').contains(e.target)) setOpen(false); });
      window.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) setOpen(false); });
      // 첫 사용자 동작 이후에만 소리를 낼 수 있다 (브라우저 자동재생 정책)
      const unlock = () => { if (unlocked) return; unlocked = true; apply(); };
      for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, unlock, { once: true, passive: true });
      document.addEventListener('visibilitychange', apply);
      setInterval(() => { if (cfg.on && unlocked) apply(); }, 1000);   // 화면·모드가 바뀌면 자동 트랙 전환
      renderUI();
    }
    return { init, cfg, TRACKS, get run() { return run; }, apply };
  })();
  Music.init();
  S.Music = Music; // 디버깅용

  (function decorate() {
    $('#heroIcon').appendChild(pieceEl('N', 'w'));
    const bg = $('#bgpieces'), types = 'KQRBNP';
    for (let i = 0; i < 9; i++) {
      const d = mk('div', 'bgp');
      d.style.left = (4 + i * 11 + Math.random() * 6) + 'vw';
      const size = 46 + Math.random() * 50;
      d.style.width = d.style.height = size + 'px';
      d.style.animationDuration = (22 + Math.random() * 20) + 's';
      d.style.animationDelay = (-Math.random() * 30) + 's';
      d.style.setProperty('--rot', (Math.random() * 80 - 40) + 'deg');
      const pc = pieceEl(types[i % types.length], i % 2 ? 'w' : 'b'); pc.style.width = pc.style.height = '100%';
      d.appendChild(pc); bg.appendChild(d);
    }
  })();

  /* =====================================================================
   * 방 찾기 : 허브 피어 방식의 공개 방 목록
   *  - 고정 ID(HUB_ID)를 먼저 차지한 브라우저가 "허브"가 되어 방 목록을 모은다.
   *  - 나머지는 허브에 접속해 목록을 받고(구독), 공개 방 방장은 4초마다 방 정보를 등록한다.
   *  - 허브가 사라지면 접속자들이 무작위 지연 후 다시 허브 자리를 차지한다(자동 승계).
   * ===================================================================== */
  const HUB_ID = PEER_PREFIX + 'hub-v1';
  const TTL = 15000;

  function roomInfo() {
    const h = S.host;
    if (!h || !S.code || !S.public || h.hostRole === 'both') return null;
    let spectators = 0; for (const e of h.entries) if (e.role === 's') spectators++;
    return {
      code: S.code, name: h.seats[h.hostRole].name || '방장', tc: h.tc, hostRole: h.hostRole,
      players: (h.seats.w.token ? 1 : 0) + (h.seats.b.token ? 1 : 0), started: h.started(),
      spectators, moves: h.moves.length, over: !!h.result, mode: h.mode,
    };
  }

  const Dir = {
    peer: null, conn: null, hub: false, state: 'off', want: new Set(), ann: null, annCode: null,
    subs: new Set(), reg: new Map(), list: [], retry: null, tick: null, onChange: null,

    need(reason, on) {
      if (on) this.want.add(reason); else this.want.delete(reason);
      if (this.want.size && this.state === 'off') this.start();
      else if (!this.want.size && this.state !== 'off') this.stop();
    },
    start() { this.state = 'connecting'; this.emit(); this.tryHub(); this.tick = setInterval(() => this.beat(), 4000); },
    stop() { clearInterval(this.tick); clearTimeout(this.retry); this.teardown(); this.state = 'off'; this.list = []; this.emit(); },
    teardown() {
      try { if (this.conn) this.conn.close(); } catch (e) { /* ignore */ }
      try { if (this.peer) this.peer.destroy(); } catch (e) { /* ignore */ }
      this.peer = null; this.conn = null; this.hub = false; this.subs.clear(); this.reg.clear();
    },
    schedule(ms) {
      clearTimeout(this.retry);
      this.retry = setTimeout(() => { if (this.state === 'off') return; this.teardown(); this.state = 'connecting'; this.emit(); this.tryHub(); }, ms);
    },
    emit() { if (this.onChange) this.onChange(this); },

    tryHub() {
      if (typeof Peer === 'undefined') { this.state = 'error'; this.emit(); return; }
      const peer = new Peer(HUB_ID, PEER_OPTS); this.peer = peer; let opened = false;
      peer.on('open', () => { opened = true; this.hub = true; this.state = 'hub'; this.pushAnnounce(); this.broadcast(); });
      peer.on('connection', conn => {
        conn.on('data', d => this.hubHandle(conn, d));
        conn.on('close', () => this.hubDrop(conn));
        conn.on('error', () => this.hubDrop(conn));
      });
      peer.on('error', err => {
        if (opened) return;
        peer.destroy(); this.peer = null;
        if (err.type === 'unavailable-id') this.joinHub(); else this.schedule(3000);
      });
      peer.on('disconnected', () => { if (opened && this.state !== 'off') { try { peer.reconnect(); } catch (e) { /* ignore */ } } });
    },

    joinHub() {
      const peer = new Peer(PEER_OPTS); this.peer = peer; let connected = false;
      peer.on('open', () => {
        const conn = peer.connect(HUB_ID, { reliable: true, serialization: 'json' }); this.conn = conn;
        conn.on('open', () => { connected = true; this.seen = Date.now(); this.state = 'client'; conn.send({ t: 'sub' }); this.pushAnnounce(); this.emit(); });
        conn.on('data', d => { if (d && d.t === 'rooms') { this.seen = Date.now(); this.list = d.rooms || []; this.emit(); } });
        conn.on('close', () => { if (this.state !== 'off') this.schedule(500 + Math.random() * 2500); });   // 허브 이탈 → 승계 경쟁
        conn.on('error', () => { /* close 에서 처리 */ });
      });
      peer.on('error', err => { if (!connected && this.state !== 'off') { this.schedule(err.type === 'peer-unavailable' ? 2500 + Math.random() * 2000 : 3000); } });
    },

    // ---- 허브 쪽 ----
    hubHandle(conn, d) {
      if (!d || typeof d !== 'object') return;
      if (d.t === 'sub') { this.subs.add(conn); conn.send({ t: 'rooms', rooms: this.hubList() }); }
      else if (d.t === 'announce' && d.room && typeof d.room.code === 'string') {
        const r = d.room;
        this.reg.set(clean(r.code, 5), { conn, ts: Date.now(), room: {
          code: clean(r.code, 5), name: clean(r.name, 16) || '방장', tc: /^\d+\+\d+$/.test(r.tc) ? r.tc : '0+0',
          hostRole: r.hostRole === 'b' ? 'b' : 'w', players: Math.min(2, r.players | 0), started: !!r.started,
          spectators: r.spectators | 0, moves: r.moves | 0, over: !!r.over,
          mode: Chess.VARIANTS[r.mode] ? r.mode : 'standard' } });
        this.broadcast();
      } else if (d.t === 'unlist') { this.reg.delete(clean(d.code, 5)); this.broadcast(); }
    },
    hubDrop(conn) {
      this.subs.delete(conn);
      for (const [k, v] of this.reg) if (v.conn === conn) this.reg.delete(k);
      this.broadcast();
    },
    hubList() {
      const now = Date.now(), out = [];
      for (const [k, v] of this.reg) { if (now - v.ts > TTL) this.reg.delete(k); else out.push(v.room); }
      return out;
    },
    broadcast() {
      if (!this.hub) return;
      this.list = this.hubList();
      for (const c of this.subs) { try { if (c.open) c.send({ t: 'rooms', rooms: this.list }); } catch (e) { /* ignore */ } }
      this.emit();
    },

    // ---- 내 방 등록 ----
    setAnnounce(room) {
      const prev = this.ann; this.ann = room;
      if (!room) { if (prev) this.unlist(prev.code); return; }
      this.annCode = room.code; this.pushAnnounce();
    },
    pushAnnounce() {
      const r = this.ann; if (!r) return;
      if (this.hub) { this.reg.set(r.code, { conn: null, ts: Date.now(), room: r }); this.broadcast(); }
      else if (this.conn && this.conn.open) this.conn.send({ t: 'announce', room: r });
    },
    unlist(code) {
      if (this.hub) { this.reg.delete(code); this.broadcast(); }
      else if (this.conn && this.conn.open) this.conn.send({ t: 'unlist', code });
    },
    beat() {
      if (this.hub) return this.broadcast();
      if (this.state === 'client' && Date.now() - (this.seen || 0) > 12000) return this.schedule(200 + Math.random() * 1500);   // 허브 응답 없음 → 재선출
      this.pushAnnounce();
    },
  };

  const tcLabel = tc => (tc === '0+0' ? '무제한' : tc);

  function renderRooms() {
    const box = $('#roomList'), txt = $('#dirText'), stat = $('#dirStatus');
    const rooms = Dir.list.filter(r => !(S.code && r.code === S.code));
    const ok = Dir.state === 'hub' || Dir.state === 'client';
    stat.classList.toggle('ok', ok);
    txt.textContent = Dir.state === 'error' ? 'PeerJS를 불러오지 못했어요' : (ok ? `연결됨 · 공개 방 ${rooms.length}개` : '방 목록 서버에 연결 중…');
    const badge = $('#roomCount'); badge.hidden = !rooms.length; badge.textContent = rooms.length;
    if (renderRooms.sig === JSON.stringify([ok, rooms])) return;           // 변화 없으면 다시 그리지 않음(애니메이션 재생 방지)
    renderRooms.sig = JSON.stringify([ok, rooms]);
    box.innerHTML = '';
    if (!rooms.length) {
      const e = mk('div', 'empty'); e.appendChild(mk('b', '', ok ? '지금 열린 공개 방이 없어요' : '연결 중입니다…'));
      e.appendChild(document.createTextNode(ok ? '‘방 만들기’에서 공개 방을 열어 보세요!' : '잠시만 기다려 주세요.'));
      box.appendChild(e); return;
    }
    rooms.sort((a, b) => (a.players < 2 ? 0 : 1) - (b.players < 2 ? 0 : 1));
    rooms.forEach((r, i) => {
      const it = mk('div', 'room-item'); it.style.setProperty('--i', i);
      const ava = mk('div', 'room-ava'); ava.appendChild(pieceEl('K', r.hostRole)); it.appendChild(ava);
      const info = mk('div', 'room-info');
      info.appendChild(mk('div', 'room-title', `${r.name} 님의 방`));
      const chips = mk('div', 'chips');
      chips.appendChild(mk('span', 'chip', '⏱ ' + tcLabel(r.tc)));
      if (r.mode && r.mode !== 'standard' && Chess.VARIANTS[r.mode]) chips.appendChild(mk('span', 'chip mode', Chess.VARIANTS[r.mode].icon + ' ' + Chess.VARIANTS[r.mode].name));
      chips.appendChild(mk('span', 'chip', `방장 ${COLOR_KO[r.hostRole]}`));
      if (r.over) chips.appendChild(mk('span', 'chip over', '종료'));
      else if (r.players < 2) chips.appendChild(mk('span', 'chip wait', '대기 중 1/2'));
      else chips.appendChild(mk('span', 'chip live', `진행 중 · ${r.moves}수`));
      if (r.spectators) chips.appendChild(mk('span', 'chip', `👀 ${r.spectators}`));
      info.appendChild(chips); it.appendChild(info);
      const b = mk('button', 'small ' + (r.players < 2 ? 'primary' : ''), r.players < 2 ? '입장' : '관전');
      b.onclick = () => joinRoom(r.code);
      it.appendChild(b); box.appendChild(it);
    });
  }
  Dir.onChange = renderRooms;
  S.Dir = Dir; // 디버깅용

  /* ---------- 모드 선택 ---------- */
  function initModes() {
    for (const [selId, descId] of [['#optMode', '#modeDesc'], ['#optModeLocal', '#modeDescLocal']]) {
      const sel = $(selId), desc = $(descId);
      for (const [id, v] of Object.entries(Chess.VARIANTS)) { const o = document.createElement('option'); o.value = id; o.textContent = `${v.icon} ${v.name}`; sel.appendChild(o); }
      const saved = store.get('chess-mode'); if (saved && Chess.VARIANTS[saved]) sel.value = saved;
      const upd = () => { desc.textContent = Chess.VARIANTS[sel.value].desc; store.set('chess-mode', sel.value); };
      sel.addEventListener('change', upd); upd();
    }
  }
  initModes();

  /* ---------- 로비 탭 ---------- */
  const TAB_IDX = { create: 0, find: 1, local: 2 };
  function showTab(name) {
    if (!(name in TAB_IDX)) name = 'create';
    S.tab = name;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === name));
    for (const k in TAB_IDX) { const p = $('#tab-' + k); const show = k === name; if (show && p.hidden) { p.hidden = false; p.style.animation = 'none'; void p.offsetWidth; p.style.animation = ''; } else p.hidden = !show; }
    const t = document.querySelector(`.tab[data-tab="${name}"]`), ink = $('#tabInk');
    if (t && t.offsetWidth) { ink.style.width = t.offsetWidth + 'px'; ink.style.transform = `translateX(${t.offsetLeft - 4}px)`; }
    renderRooms.sig = null;
    Dir.need('find', name === 'find' && !lobby.hidden);
    if (name === 'find') renderRooms();
  }
  document.querySelectorAll('.tab').forEach(t => { t.onclick = () => showTab(t.dataset.tab); });
  window.addEventListener('resize', () => showTab(S.tab || 'create'));
  $('#btnRefresh').onclick = () => { renderRooms.sig = null; Dir.schedule(50); toast('방 목록을 새로고침합니다'); };
  setTimeout(() => showTab('create'), 0);
  replay(lobby);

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
