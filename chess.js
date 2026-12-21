/* chess.js - 체스 규칙 엔진 (의존성 없음, 브라우저/Node 공용)
 *
 * 구현한 규칙:
 *  - 모든 기물 이동, 체크/체크메이트/스테일메이트
 *  - 캐슬링(킹사이드/퀸사이드, 통과 칸 공격 검사 포함)
 *  - 앙파상, 폰 프로모션(퀸/룩/비숍/나이트)
 *  - 3회 동형 반복(선언 가능) / 5회 동형 반복(자동 무승부)
 *  - 50수 규칙(선언 가능) / 75수 규칙(자동 무승부)
 *  - 기물 부족 무승부, 대수 표기법(SAN) 생성, FEN 입출력, 무르기(undo)
 */
(function (root) {
  'use strict';

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const FILES = 'abcdefgh';
  const KN = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const KG = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const ORTH = [[1, 0], [-1, 0], [0, 1], [0, -1]];

  // 칸 번호: 0 = a1, 7 = h1, 56 = a8, 63 = h8
  const sq = (f, r) => r * 8 + f;
  const nameOf = s => FILES[s & 7] + ((s >> 3) + 1);
  const parseSq = n => (n.charCodeAt(1) - 49) * 8 + (n.charCodeAt(0) - 97);
  const colorOf = p => (p === p.toUpperCase() ? 'w' : 'b');
  const other = c => (c === 'w' ? 'b' : 'w');
  const inB = (f, r) => f >= 0 && f < 8 && r >= 0 && r < 8;

  class Chess {
    constructor(fen, variant) { this.variant = variant || 'standard'; this.load(fen || START_FEN); }

    load(fen) {
      const parts = fen.trim().split(/\s+/);
      this.board = new Array(64).fill(null);
      const rows = parts[0].split('/');
      for (let i = 0; i < 8; i++) {
        let f = 0;
        const r = 7 - i;
        for (const ch of rows[i]) {
          if (/\d/.test(ch)) f += +ch;
          else this.board[sq(f++, r)] = ch;
        }
      }
      this.turn = parts[1] || 'w';
      const c = parts[2] || '-';
      this.castling = { K: c.includes('K'), Q: c.includes('Q'), k: c.includes('k'), q: c.includes('q') };
      this.ep = parts[3] && parts[3] !== '-' ? parseSq(parts[3]) : -1;
      this.half = +(parts[4] || 0);
      this.full = +(parts[5] || 1);
      this.hist = [];
      this.checks = { w: 0, b: 0 };      // 3체크 모드용
      this.keys = [this.positionKey()];
    }

    fen() {
      let s = '';
      for (let r = 7; r >= 0; r--) {
        let e = 0;
        for (let f = 0; f < 8; f++) {
          const p = this.board[sq(f, r)];
          if (!p) e++;
          else { if (e) { s += e; e = 0; } s += p; }
        }
        if (e) s += e;
        if (r) s += '/';
      }
      const c = (this.castling.K ? 'K' : '') + (this.castling.Q ? 'Q' : '') +
                (this.castling.k ? 'k' : '') + (this.castling.q ? 'q' : '') || '-';
      return `${s} ${this.turn} ${c} ${this.ep >= 0 ? nameOf(this.ep) : '-'} ${this.half} ${this.full}`;
    }

    // 반복 판정용 키 (앙파상은 실제로 잡을 수 있을 때만 포함)
    positionKey() {
      let ep = '-';
      if (this.ep >= 0 && this.legalMoves().some(m => m.flag === 'ep')) ep = nameOf(this.ep);
      const c = this.castling;
      return this.board.map(p => p || '1').join('') + this.turn +
        (c.K ? 'K' : '') + (c.Q ? 'Q' : '') + (c.k ? 'k' : '') + (c.q ? 'q' : '') + ep;
    }

    // s 칸이 by 색의 기물에게 공격받는가
    attacked(s, by) {
      const b = this.board, f = s & 7, r = s >> 3;
      const pr = by === 'w' ? r - 1 : r + 1;
      if (pr >= 0 && pr < 8) {
        for (const df of [-1, 1]) {
          const pf = f + df;
          if (pf >= 0 && pf < 8 && b[sq(pf, pr)] === (by === 'w' ? 'P' : 'p')) return true;
        }
      }
      const N = by === 'w' ? 'N' : 'n', K = by === 'w' ? 'K' : 'k';
      const B = by === 'w' ? 'B' : 'b', R = by === 'w' ? 'R' : 'r', Q = by === 'w' ? 'Q' : 'q';
      for (const [df, dr] of KN) { const nf = f + df, nr = r + dr; if (inB(nf, nr) && b[sq(nf, nr)] === N) return true; }
      for (const [df, dr] of KG) { const nf = f + df, nr = r + dr; if (inB(nf, nr) && b[sq(nf, nr)] === K) return true; }
      for (const [df, dr] of DIAG) {
        let nf = f + df, nr = r + dr;
        while (inB(nf, nr)) {
          const p = b[sq(nf, nr)];
          if (p) { if (p === B || p === Q) return true; break; }
          nf += df; nr += dr;
        }
      }
      for (const [df, dr] of ORTH) {
        let nf = f + df, nr = r + dr;
        while (inB(nf, nr)) {
          const p = b[sq(nf, nr)];
          if (p) { if (p === R || p === Q) return true; break; }
          nf += df; nr += dr;
        }
      }
      return false;
    }

    inCheck(color) {
      const k = this.board.indexOf(color === 'w' ? 'K' : 'k');
      return k >= 0 && this.attacked(k, other(color));
    }

    pseudoMoves() {
      const out = [], b = this.board, t = this.turn, w = t === 'w';
      const push = (from, to, flag, promo) => out.push({
        from, to, piece: b[from],
        captured: flag === 'ep' ? (w ? 'p' : 'P') : b[to],
        flag: flag || '', promo: promo || null,
      });
      for (let s = 0; s < 64; s++) {
        const p = b[s];
        if (!p || colorOf(p) !== t) continue;
        const f = s & 7, r = s >> 3, type = p.toUpperCase();

        if (type === 'P') {
          const dir = w ? 1 : -1, startR = w ? 1 : 6, lastR = w ? 7 : 0, nr = r + dir;
          if (nr < 0 || nr > 7) continue;
          const addP = (to, flag) => {
            if (nr === lastR) for (const pr of 'QRBN') push(s, to, flag, pr);
            else push(s, to, flag);
          };
          if (!b[sq(f, nr)]) {
            addP(sq(f, nr), '');
            if (r === startR && !b[sq(f, r + 2 * dir)]) push(s, sq(f, r + 2 * dir), 'double');
          }
          for (const df of [-1, 1]) {
            const nf = f + df;
            if (nf < 0 || nf > 7) continue;
            const to = sq(nf, nr), tp = b[to];
            if (tp && colorOf(tp) !== t) addP(to, '');
            else if (!tp && to === this.ep) push(s, to, 'ep');
          }
        } else if (type === 'N' || type === 'K') {
          for (const [df, dr] of (type === 'N' ? KN : KG)) {
            const nf = f + df, nr = r + dr;
            if (!inB(nf, nr)) continue;
            const to = sq(nf, nr), tp = b[to];
            if (!tp || colorOf(tp) !== t) push(s, to);
          }
          if (type === 'K' && s === (w ? 4 : 60)) {
            const opp = other(t), base = w ? 0 : 56, R = w ? 'R' : 'r';
            if (this.castling[w ? 'K' : 'k'] && b[base + 7] === R && !b[base + 5] && !b[base + 6] &&
                !this.attacked(s, opp) && !this.attacked(base + 5, opp) && !this.attacked(base + 6, opp)) {
              push(s, base + 6, 'K');
            }
            if (this.castling[w ? 'Q' : 'q'] && b[base] === R && !b[base + 1] && !b[base + 2] && !b[base + 3] &&
                !this.attacked(s, opp) && !this.attacked(base + 3, opp) && !this.attacked(base + 2, opp)) {
              push(s, base + 2, 'Q');
            }
          }
        } else {
          const dirs = type === 'B' ? DIAG : type === 'R' ? ORTH : DIAG.concat(ORTH);
          for (const [df, dr] of dirs) {
            let nf = f + df, nr = r + dr;
            while (inB(nf, nr)) {
              const to = sq(nf, nr), tp = b[to];
              if (!tp) push(s, to);
              else { if (colorOf(tp) !== t) push(s, to); break; }
              nf += df; nr += dr;
            }
          }
        }
      }
      return out;
    }

    // 말을 실제로 움직이고 되돌릴 수 있는 스냅샷을 반환
    _do(m) {
      const u = { board: this.board.slice(), turn: this.turn, castling: { ...this.castling }, ep: this.ep, half: this.half, full: this.full, checks: { ...this.checks } };
      const b = this.board, w = this.turn === 'w', p = b[m.from];
      b[m.to] = m.promo ? (w ? m.promo.toUpperCase() : m.promo.toLowerCase()) : p;
      // 폰 증식: 폰이 (잡지 않고) 전진하면 떠난 자리에 같은 색 폰이 새로 태어난다
      b[m.from] = (this.variant === 'pawnplague' && p.toUpperCase() === 'P' && !m.captured) ? p : null;
      if (m.flag === 'ep') b[m.to + (w ? -8 : 8)] = null;
      if (m.flag === 'K') { b[m.to - 1] = b[m.to + 1]; b[m.to + 1] = null; }
      if (m.flag === 'Q') { b[m.to + 1] = b[m.to - 2]; b[m.to - 2] = null; }
      const c = this.castling;
      if (p === 'K') { c.K = false; c.Q = false; } else if (p === 'k') { c.k = false; c.q = false; }
      for (const s of [m.from, m.to]) {
        if (s === 0) c.Q = false; else if (s === 7) c.K = false;
        else if (s === 56) c.q = false; else if (s === 63) c.k = false;
      }
      this.ep = m.flag === 'double' ? (m.from + m.to) / 2 : -1;
      this.half = (p.toUpperCase() === 'P' || m.captured) ? 0 : this.half + 1;
      if (!w) this.full++;
      this.turn = other(this.turn);
      return u;
    }

    _undo(u) {
      this.board = u.board; this.turn = u.turn; this.castling = u.castling;
      this.ep = u.ep; this.half = u.half; this.full = u.full; this.checks = u.checks;
    }

    legalMoves() {
      const res = [], me = this.turn;
      for (const m of this.pseudoMoves()) {
        const u = this._do(m);
        if (!this.inCheck(me)) res.push(m);
        this._undo(u);
      }
      return res;
    }

    // 대수 표기법 (체크 표시 제외)
    _san(m, legal) {
      if (m.flag === 'K') return 'O-O';
      if (m.flag === 'Q') return 'O-O-O';
      const type = m.piece.toUpperCase(), cap = m.captured ? 'x' : '';
      let s = '';
      if (type === 'P') {
        if (cap) s = FILES[m.from & 7] + 'x';
        s += nameOf(m.to);
        if (m.promo) s += '=' + m.promo;
      } else {
        s = type;
        const others = legal.filter(o => o !== m && o.to === m.to && o.piece === m.piece);
        if (others.length) {
          const sameFile = others.some(o => (o.from & 7) === (m.from & 7));
          const sameRank = others.some(o => (o.from >> 3) === (m.from >> 3));
          if (!sameFile) s += FILES[m.from & 7];
          else if (!sameRank) s += String((m.from >> 3) + 1);
          else s += nameOf(m.from);
        }
        s += cap + nameOf(m.to);
      }
      return s;
    }

    // { from, to, promo } (칸 번호). 불법 수면 null
    move({ from, to, promo }) {
      const legal = this.legalMoves();
      const want = (promo || 'Q').toUpperCase();
      const m = legal.find(x => x.from === from && x.to === to && (x.promo ? x.promo === want : true));
      if (!m) return null;
      let san = this._san(m, legal);
      const mover = this.turn;
      const spawn = this.variant === 'pawnplague' && m.piece.toUpperCase() === 'P' && !m.captured;
      const u = this._do(m);
      const chk = this.inCheck(this.turn);
      if (chk && this.variant === 'threecheck') this.checks[mover]++;
      const hasMoves = this.legalMoves().length > 0;
      if (chk) san += hasMoves ? '+' : '#';
      this.keys.push(this.positionKey());
      this.hist.push({ m, san, u });
      return { ...m, san, spawn };
    }

    undo() {
      const h = this.hist.pop();
      if (!h) return null;
      this._undo(h.u);
      this.keys.pop();
      return h;
    }

    repetitionCount() {
      const last = this.keys[this.keys.length - 1];
      let n = 0;
      for (const k of this.keys) if (k === last) n++;
      return n;
    }

    insufficientMaterial() {
      const pcs = [];
      for (let s = 0; s < 64; s++) {
        const p = this.board[s];
        if (p && p.toUpperCase() !== 'K') pcs.push({ t: p.toUpperCase(), s });
      }
      if (!pcs.length) return true;
      if (pcs.length === 1 && (pcs[0].t === 'B' || pcs[0].t === 'N')) return true;
      if (pcs.every(x => x.t === 'B')) {
        const c = pcs.map(x => ((x.s & 7) + (x.s >> 3)) & 1);
        return c.every(v => v === c[0]);
      }
      return false;
    }

    // 시간 초과 시 상대가 체크메이트할 수 있는 기물이 있는가
    hasMatingMaterial(color) {
      let minors = 0;
      for (const p of this.board) {
        if (!p || colorOf(p) !== color) continue;
        const t = p.toUpperCase();
        if (t === 'P' || t === 'R' || t === 'Q') return true;
        if (t === 'B' || t === 'N') minors++;
      }
      return minors >= 2;
    }

    /* 결과:
     *  { over:true, winner:'w'|'b'|null, reason }  게임 종료
     *  { over:false, check:bool, claim:['threefold','50move'...] }  진행 중 (claim = 선언 가능한 무승부)
     */
    status() {
      if (this.variant === 'koth') {                       // 킹이 중앙 4칸(d4 e4 d5 e5)에 오르면 승리
        for (const col of 'wb') if ([27, 28, 35, 36].includes(this.board.indexOf(col === 'w' ? 'K' : 'k'))) return { over: true, winner: col, reason: 'koth' };
      }
      if (this.variant === 'threecheck') {                 // 체크 3번이면 승리
        for (const col of 'wb') if (this.checks[col] >= 3) return { over: true, winner: col, reason: 'threecheck' };
      }
      const legal = this.legalMoves(), chk = this.inCheck(this.turn);
      if (!legal.length) {
        return chk ? { over: true, winner: other(this.turn), reason: 'checkmate' }
                   : { over: true, winner: null, reason: 'stalemate' };
      }
      if (this.insufficientMaterial()) return { over: true, winner: null, reason: 'insufficient' };
      const rep = this.repetitionCount();
      if (rep >= 5) return { over: true, winner: null, reason: 'fivefold' };
      if (this.half >= 150) return { over: true, winner: null, reason: '75move' };
      const claim = [];
      if (rep >= 3) claim.push('threefold');
      if (this.half >= 100) claim.push('50move');
      return { over: false, check: chk, claim };
    }

    perft(d) {
      if (d === 0) return 1;
      let n = 0;
      for (const m of this.legalMoves()) {
        const u = this._do(m);
        n += this.perft(d - 1);
        this._undo(u);
      }
      return n;
    }
  }

  // ---- 모드(변형) 정의 ----
  function randomBackRankFen(rnd) {
    rnd = rnd || Math.random;
    const r = new Array(8).fill(null);
    r[[1, 3, 5, 7][Math.floor(rnd() * 4)]] = 'b';          // 비숍은 서로 다른 색 칸
    r[[0, 2, 4, 6][Math.floor(rnd() * 4)]] = 'b';
    const free = () => r.map((v, i) => (v ? -1 : i)).filter(i => i >= 0);
    let f = free(); r[f[Math.floor(rnd() * f.length)]] = 'q';
    for (let k = 0; k < 2; k++) { f = free(); r[f[Math.floor(rnd() * f.length)]] = 'n'; }
    f = free(); r[f[0]] = 'r'; r[f[1]] = 'k'; r[f[2]] = 'r';  // 남은 3칸: 룩 킹 룩
    const black = r.join('');
    return `${black}/pppppppp/8/8/8/8/PPPPPPPP/${black.toUpperCase()} w - - 0 1`;
  }
  Chess.VARIANTS = {
    standard:   { name: '표준', icon: '♟', desc: '기본 체스 규칙입니다.', fen: () => START_FEN },
    allqueens:  { name: '모두가 퀸', icon: '♛', desc: '킹을 뺀 모든 기물이 퀸! 첫 수부터 난전이에요. (캐슬링 없음)', fen: () => 'qqqqkqqq/qqqqqqqq/8/8/8/8/QQQQQQQQ/QQQQKQQQ w - - 0 1' },
    pawnplague: { name: '폰 증식', icon: '🧬', desc: '폰이 잡지 않고 전진하면 떠난 자리에 새 폰이 태어나요. 폰이 끝없이 늘어납니다!', fen: () => START_FEN },
    koth:       { name: '킹 오브 더 힐', icon: '⛰', desc: '킹을 중앙 4칸(d4·e4·d5·e5)에 먼저 올리면 승리! 체크메이트도 승리예요.', fen: () => START_FEN },
    threecheck: { name: '3체크', icon: '✓', desc: '상대 킹에 먼저 체크를 3번 걸면 승리! 체크메이트도 승리예요.', fen: () => START_FEN },
    random:     { name: '랜덤 배치', icon: '🎲', desc: '뒷줄 기물 배치가 무작위예요 (양쪽 대칭). 캐슬링은 없어요.', fen: () => randomBackRankFen() },
  };
  Chess.startFen = id => (Chess.VARIANTS[id] || Chess.VARIANTS.standard).fen();
  Chess.randomBackRankFen = randomBackRankFen;
  Chess.START_FEN = START_FEN;
  Chess.nameOf = nameOf;
  Chess.parseSq = parseSq;
  Chess.colorOf = colorOf;

  root.Chess = Chess;
  if (typeof module !== 'undefined' && module.exports) module.exports = Chess;
})(typeof window !== 'undefined' ? window : globalThis);
