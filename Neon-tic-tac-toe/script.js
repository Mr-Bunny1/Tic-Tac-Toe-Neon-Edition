'use strict';
/*
 * Neon Tic Tac Toe for Free4Talk.
 * Protocol: https://github.com/daoquangphuong/app-store (Integration-Protocol.md)
 *
 * The OWNER is the only one who changes the game. Guests send actions to the
 * owner; the owner validates them and sends the new state to everyone.
 * Without Free4Talk (opened directly) it runs as a two-players-one-device preview.
 */
(() => {
  const F4T = 'https://www.free4talk.com';
  const APP = 'NEON_TTT_2';
  const embedded = window.parent !== window;
  const EMOJI = ['👏', '😂', '😮', '🔥', '😭', '👋'];
  const RULES = {
    classic: 'Three in a row wins.',
    vanish: 'Only 3 marks each. Your 4th removes your oldest.',
    big: 'Bigger board: four in a row wins.'
  };
  const MODES = { classic: { n: 3, k: 3 }, vanish: { n: 3, k: 3 }, big: { n: 5, k: 4 } };
  const $ = id => document.getElementById(id);
  const $$ = sel => [...document.querySelectorAll(sel)];
  const other = m => (m === 'X' ? 'O' : 'X');

  const net = { me: null, peers: [], ready: false };
  let S = null;            // shared game state
  let deadline = 0;        // local clock: when the current turn ends
  let nextTimer = 0;       // owner only: auto advance between rounds / challengers
  let hostGone = false;
  let muted = false;
  let minimized = false;
  try { muted = localStorage.getItem('neonttt.muted') === '1'; } catch {}

  const isHost = () => !embedded || net.me?.role === 'OWNER';
  const myId = () => net.me?.id || '';
  const seatOf = id => (S.seats.X === id ? 'X' : S.seats.O === id ? 'O' : null);
  // In the one-device preview, "my" seat is whoever's turn it is.
  const myMark = () => (embedded ? seatOf(myId()) : S.turn);

  /* ───────────── game rules (owner) ───────────── */

  function freshState() {
    return {
      epoch: Math.random().toString(36).slice(2), rev: 0,
      phase: 'lobby', mode: 'classic', target: 2, timer: 30,
      seats: { X: null, O: null }, ready: { X: false, O: false }, queue: [],
      board: Array(9).fill(''), order: { X: [], O: [] }, turn: 'X', starter: 'X',
      score: { X: 0, O: 0 }, round: 1, moves: 0, last: -1, winner: null, line: [], note: ''
    };
  }

  function findLine(board, mode) {
    const { n, k } = MODES[mode];
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      for (const [dr, dc] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
        const cells = [];
        for (let i = 0; i < k; i++) {
          const y = r + dr * i, x = c + dc * i;
          if (y < 0 || y >= n || x < 0 || x >= n) break;
          cells.push(y * n + x);
        }
        if (cells.length === k && board[cells[0]] && cells.every(i => board[i] === board[cells[0]])) return cells;
      }
    }
    return null;
  }

  function newRound() {
    const { n } = MODES[S.mode];
    Object.assign(S, {
      phase: 'playing', board: Array(n * n).fill(''), order: { X: [], O: [] },
      turn: S.starter, moves: 0, last: -1, winner: null, line: [], note: ''
    });
    startClock();
  }
  function newMatch() {
    S.score = { X: 0, O: 0 };
    S.round = 1;
    S.ready = { X: false, O: false };
    newRound();
  }
  function startClock() { deadline = S.timer ? Date.now() + S.timer * 1000 : 0; }

  function place(mark, i, timedOut) {
    const order = S.order[mark];
    S.board[i] = mark;
    order.push(i);
    if (S.mode === 'vanish' && order.length > 3) S.board[order.shift()] = '';
    S.moves++;
    S.last = i;
    S.note = timedOut ? 'Time ran out, so a random square was played.' : '';
    const line = findLine(S.board, S.mode);
    // Vanish mode can loop forever between careful players, so cap it.
    const draw = !line && (S.board.every(Boolean) || S.moves >= 60);
    if (!line && !draw) { S.turn = other(mark); startClock(); return; }

    deadline = 0;
    S.winner = line ? mark : 'draw';
    S.line = line || [];
    if (line) S.score[mark]++;
    if (S.score[mark] >= S.target || (draw && S.target === 1)) {
      S.phase = 'matchOver';
      S.ready = { X: false, O: false };
      if (S.queue.length && S.winner !== 'draw') schedule(rotate, 5000);
    } else {
      S.phase = 'roundOver';
      schedule(() => { S.round++; S.starter = other(S.starter); newRound(); publish(); }, 2800);
    }
  }
  function schedule(fn, ms) { clearTimeout(nextTimer); nextTimer = setTimeout(fn, ms); }

  const challengerWaiting = () => S.queue.length > 0 && S.winner !== 'draw';

  // Winner stays: the loser goes to the back of the line.
  function rotate() {
    if (S.phase !== 'matchOver' || !S.queue.length || S.winner === 'draw') return;
    const loser = other(S.winner), out = S.seats[loser];
    S.seats[loser] = S.queue.shift();
    if (out) S.queue.push(out);
    toLobby('Next challenger is up. Tap Ready!');
    publish();
  }
  function toLobby(note) {
    clearTimeout(nextTimer);
    deadline = 0;
    Object.assign(S, { phase: 'lobby', ready: { X: false, O: false }, winner: null, line: [], note: note || '' });
  }
  function freeSeat(mark, note) {
    S.seats[mark] = S.queue.shift() || null;
    toLobby(note);
  }

  // Every change from any player goes through here, on the owner's side.
  function apply(from, a) {
    if (!a || typeof a !== 'object') return;
    const mark = seatOf(from);
    const valid = m => m === 'X' || m === 'O';
    switch (a.type) {
      case 'sit':
        if (S.phase !== 'lobby' || !valid(a.mark) || S.seats[a.mark]) return;
        if (mark) { S.seats[mark] = null; S.ready[mark] = false; }
        S.seats[a.mark] = from;
        S.queue = S.queue.filter(id => id !== from);
        S.note = '';
        break;
      case 'stand':
        if (!mark) return;
        freeSeat(mark, S.phase === 'lobby' ? '' : 'A player left the match.');
        break;
      case 'ready':
        if (!mark || (S.phase !== 'lobby' && S.phase !== 'matchOver')) return;
        if (S.phase === 'matchOver' && challengerWaiting()) return;
        S.ready[mark] = !!a.value;
        if (S.ready.X && S.ready.O) {
          clearTimeout(nextTimer);
          S.starter = S.phase === 'matchOver' ? other(S.starter) : 'X';
          newMatch();
        }
        break;
      case 'queue': {
        if (mark) return;
        S.queue = S.queue.filter(id => id !== from);
        if (a.value) S.queue.push(from);
        // Someone joining the line after a finished match gets the next turn too.
        if (a.value && S.phase === 'matchOver' && S.winner !== 'draw') schedule(rotate, 5000);
        break;
      }
      case 'set': {
        const ok = { mode: ['classic', 'vanish', 'big'], target: [1, 2, 3], timer: [0, 15, 30] };
        if (from !== myId() || S.phase !== 'lobby' || !ok[a.key]?.includes(a.value)) return;
        S[a.key] = a.value;
        S.ready = { X: false, O: false };
        S.board = Array(MODES[S.mode].n ** 2).fill('');
        break;
      }
      case 'move': {
        const turn = embedded ? mark : S.turn;
        if (S.phase !== 'playing' || turn !== S.turn || a.moves !== S.moves || a.round !== S.round) return;
        if (!Number.isInteger(a.i) || S.board[a.i] !== '') return;
        place(turn, a.i, false);
        break;
      }
      case 'lobby':
        if (from !== myId() && !(mark && S.phase === 'matchOver')) return;
        toLobby('');
        break;
      default: return;
    }
    publish();
  }

  function tick() {
    if (!S) return;
    if (isHost() && S.phase === 'playing' && deadline && Date.now() >= deadline) {
      const empty = S.board.map((v, i) => (v ? -1 : i)).filter(i => i >= 0);
      place(S.turn, empty[Math.floor(Math.random() * empty.length)], true);
      publish();
    }
    const bar = $('timer');
    bar.hidden = !(S.phase === 'playing' && S.timer && deadline);
    if (!bar.hidden) {
      const left = Math.max(0, deadline - Date.now());
      bar.style.setProperty('--p', `${(left / (S.timer * 1000)) * 100}%`);
      bar.querySelector('span').textContent = `${Math.ceil(left / 1000)}s`;
      bar.classList.toggle('low', left < 5000);
    }
  }

  /* ───────────── network ───────────── */

  function post(msg) { if (embedded) window.parent.postMessage(msg, F4T); }
  function send(to, data) {
    if (to.length) post({ cmd: 'MESSAGE', protocol: 'TCP', to: [].concat(to).join('|'), data: { app: APP, ...data } });
  }
  const others = () => net.peers.map(p => p.id).filter(id => id !== myId());
  const ownerId = () => net.peers.find(p => p.role === 'OWNER')?.id || '';
  const snapshot = () => ({ type: 'STATE', state: S, left: deadline ? Math.max(0, deadline - Date.now()) : 0 });

  function publish() {
    S.rev++;
    if (embedded) send(others(), snapshot());
    render();
  }
  function act(a) {
    if (!S) return;
    if (isHost()) apply(myId(), a);
    else send([ownerId()].filter(Boolean), { type: 'ACT', action: a });
  }
  // Guests ask until the owner answers (the owner may still be loading).
  function askForState() {
    if (!net.ready || isHost() || S || !ownerId()) return;
    send([ownerId()], { type: 'HELLO' });
  }

  function onPeers() {
    if (!net.ready) return;
    if (!isHost()) {
      hostGone = !ownerId();
      if (hostGone) S = null; else askForState();
      render();
      return;
    }
    const here = new Set(net.peers.map(p => p.id).concat(myId()));
    S.queue = S.queue.filter(id => here.has(id));
    for (const mark of ['X', 'O']) {
      if (S.seats[mark] && !here.has(S.seats[mark])) freeSeat(mark, 'A player disconnected.');
    }
    publish();
  }

  function onMessage(from, d) {
    if (!d || d.app !== APP) return;
    if (d.type === 'REACT') { float(d.i); return; }
    if (isHost()) {
      if (d.type === 'HELLO') send([from], snapshot());
      else if (d.type === 'ACT' && d.action?.type !== 'set') apply(from, d.action);
    } else if (from === ownerId() && d.type === 'STATE' && d.state?.seats) {
      if (S && S.epoch === d.state.epoch && d.state.rev < S.rev) return;
      S = d.state;
      deadline = d.left ? Date.now() + d.left : 0;
      render();
    }
  }

  window.addEventListener('message', e => {
    if (!embedded || e.source !== window.parent || e.origin !== F4T) return;
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.cmd === 'ME') net.me = m.data;
    else if (m.cmd === 'PARTICIPANT_LIST') { net.peers = Array.isArray(m.data) ? m.data : []; onPeers(); }
    else if (m.cmd === 'DISPLAY_MODE') { minimized = m.data === 'MINIMIZED'; fit(); }
    else if (m.cmd === 'MESSAGE') onMessage(String(m.from || ''), m.data);
    else if (m.cmd === 'READY' && !net.ready && net.me) {
      // ME and PARTICIPANT_LIST arrive before READY, so it is safe to start now.
      net.ready = true;
      if (isHost()) { S = freshState(); S.seats.X = myId(); publish(); }
      else { onPeers(); setInterval(askForState, 2000); }
    }
  });

  /* ───────────── view ───────────── */

  // Free4Talk shows names and avatars only through its own profile frames.
  function profile(el, type, id) {
    const key = id || '';
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.textContent = '';
    if (!id) return;
    if (!embedded) { el.textContent = type === 'name' ? (id === 'p-x' ? 'Player 1' : 'Player 2') : ''; return; }
    const q = new URLSearchParams({ type, id });
    if (type === 'name') Object.entries({ color: '#f4f2ff', fontSize: '14px', fontWeight: '800', textAlign: el.closest('.seat') ? 'center' : 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }).forEach(([k, v]) => q.set(k, v));
    const f = document.createElement('iframe');
    f.src = `${F4T}/external-app-client.html?${q}`;
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    f.title = `Player ${type}`;
    el.appendChild(f);
  }

  let seen = '';
  function render() {
    $('connection').hidden = !!S;
    $('connectionText').textContent = hostGone
      ? 'The host closed the game. Close it and open it again to start a new one.'
      : 'Connecting to the host…';
    $('lobby').hidden = !S || S.phase !== 'lobby';
    $('game').hidden = !S || S.phase === 'lobby';
    $('reactions').hidden = !S || !embedded;
    if (!S) return;
    const mine = embedded ? seatOf(myId()) : null;
    const watching = embedded ? net.peers.filter(p => !seatOf(p.id)).length : 0;
    $('watchers').hidden = !watching;
    $('watchers').textContent = `👀 ${watching}`;
    if (S.phase === 'lobby') renderLobby(mine); else renderGame(mine);
    renderSounds(mine);
    tick();
  }

  function renderLobby(mine) {
    for (const el of $$('.seat')) {
      const mark = el.dataset.mark, id = S.seats[mark], isMe = !embedded || id === myId();
      const btn = el.querySelector('.act');
      profile(el.querySelector('.who'), 'name', id);
      el.classList.toggle('ready', S.ready[mark]);
      el.querySelector('.state').textContent = !id ? 'Open seat' : S.ready[mark] ? '✓ Ready' : embedded && isMe ? 'This is you' : 'Not ready';
      btn.textContent = !id ? 'Sit here' : S.ready[mark] ? (isMe ? 'Cancel' : 'Ready') : isMe ? "I'm ready" : 'Waiting';
      btn.disabled = !!id && !isMe;
      btn.onclick = () => {
        if (!id) return act({ type: 'sit', mark });
        if (!embedded) { S.ready[mark] = !S.ready[mark]; if (S.ready.X && S.ready.O) { S.starter = 'X'; newMatch(); } return publish(); }
        act({ type: 'ready', value: !S.ready[mark] });
      };
      const leave = el.querySelector('.leave');
      leave.style.visibility = embedded && id === myId() ? 'visible' : 'hidden';
      leave.onclick = () => act({ type: 'stand' });
    }
    for (const fs of $$('fieldset')) {
      for (const b of fs.querySelectorAll('button')) {
        const key = fs.dataset.key, value = key === 'mode' ? b.dataset.v : Number(b.dataset.v);
        b.classList.toggle('on', S[key] === value);
        b.setAttribute('aria-pressed', S[key] === value);
        b.disabled = !isHost();
        b.onclick = () => act({ type: 'set', key, value });
      }
    }
    $('rule').textContent = RULES[S.mode] + (isHost() ? '' : ' The host picks the settings.');
    const empty = !S.seats.X || !S.seats.O;
    $('lobbyStatus').textContent = S.note || (empty ? 'Waiting for a second player. Ask someone to open the game.'
      : mine && !S.ready[mine] ? 'Tap "I\'m ready" to play.' : 'The match starts when both players are ready.');
    queueButton($('queueBtn'), mine, !empty);
    $('queue').hidden = !S.queue.length;
    const key = S.queue.join();
    if ($('queue').dataset.key !== key) {
      $('queue').dataset.key = key;
      $('queue').textContent = '';
      S.queue.forEach((id, i) => {
        const chip = document.createElement('div'), who = document.createElement('div');
        chip.className = 'q'; who.className = 'who';
        chip.append(`${i + 1}.`, who);
        $('queue').appendChild(chip);
        profile(who, 'name', id);
      });
    }
  }

  function queueButton(btn, mine, show) {
    const pos = S.queue.indexOf(myId());
    btn.hidden = !embedded || !!mine || !show;
    btn.textContent = pos < 0 ? 'Get in line to play' : `You are #${pos + 1} in line · Leave`;
    btn.onclick = () => act({ type: 'queue', value: pos < 0 });
  }

  const SVG = {
    X: '<svg class="X" viewBox="0 0 100 100"><path d="M8 8 92 92"/><path d="M92 8 8 92"/></svg>',
    O: '<svg class="O" viewBox="0 0 100 100"><circle cx="50" cy="50" r="44"/></svg>'
  };
  function renderGame(mine) {
    for (const card of $$('.card')) {
      const mark = card.dataset.mark, id = S.seats[mark];
      profile(card.querySelector('.who'), 'name', id);
      profile(card.querySelector('.avatar'), 'avatar', id);
      card.querySelector('.avatar').hidden = !embedded;
      card.classList.toggle('active', S.phase === 'playing' ? S.turn === mark : S.winner === mark);
      card.querySelector('.pips').innerHTML = Array.from({ length: S.target }, (_, i) => `<i class="${i < S.score[mark] ? 'won' : ''}"></i>`).join('') + (mine === mark ? '<span>you</span>' : '');
    }

    const board = $('board'), { n } = MODES[S.mode];
    if (board.children.length !== n * n) {
      board.textContent = '';
      board.style.setProperty('--n', n);
      for (let i = 0; i < n * n; i++) {
        const b = document.createElement('button');
        b.className = 'cell';
        b.type = 'button';
        b.onclick = () => act({ type: 'move', i, moves: S.moves, round: S.round });
        board.appendChild(b);
      }
    }
    const canPlay = S.phase === 'playing' && myMark() === S.turn;
    const fading = S.mode === 'vanish' && S.phase === 'playing' && S.order[S.turn].length === 3 ? S.order[S.turn][0] : -1;
    [...board.children].forEach((cell, i) => {
      const v = S.board[i] || '';
      if ((cell.dataset.v || '') !== v) { cell.dataset.v = v; cell.innerHTML = SVG[v] || ''; }
      cell.disabled = !canPlay || !!v;
      cell.classList.toggle('win', S.line.includes(i));
      cell.classList.toggle('last', S.last === i && !S.line.length);
      cell.classList.toggle('fading', fading === i);
      cell.setAttribute('aria-label', `Row ${Math.floor(i / n) + 1}, column ${(i % n) + 1}: ${v || 'empty'}`);
    });

    const symbol = m => (m === 'X' ? '✕' : '◯');
    let text;
    if (S.phase === 'playing') {
      text = !embedded ? `${symbol(S.turn)} to play` : canPlay ? `Your turn ${symbol(S.turn)}` : mine ? "Opponent's turn" : `${symbol(S.turn)} is thinking`;
    } else {
      const match = S.phase === 'matchOver';
      const what = match ? 'the match' : 'the round';
      text = S.winner === 'draw' ? (match ? 'Draw!' : 'Draw. Next round…')
        : mine ? (mine === S.winner ? `You win ${what}! 🎉` : `You lost ${what}`) : `${symbol(S.winner)} wins ${what}!`;
      if (match && S.queue.length && S.winner !== 'draw') text += ' Next challenger soon…';
    }
    $('status').textContent = text;
    $('status').classList.toggle('mine', canPlay && embedded);
    toast(S.note);

    const again = $('again'), over = S.phase === 'matchOver';
    again.hidden = !over || (embedded && (!mine || challengerWaiting()));
    if (!again.hidden) {
      const agreed = mine && S.ready[mine];
      again.textContent = agreed ? 'Waiting for opponent…' : mine && S.ready[other(mine)] ? 'Accept rematch' : 'Rematch';
      again.onclick = () => {
        if (!embedded) { S.starter = other(S.starter); newMatch(); return publish(); }
        act({ type: 'ready', value: !agreed });
      };
    }
    queueButton($('gameQueue'), mine, true);
    const back = $('toLobby');
    const leaving = mine && S.phase !== 'matchOver';
    back.hidden = !(leaving || isHost() || (mine && over));
    if (back.dataset.armed !== '1') back.textContent = leaving ? 'Leave match' : 'Back to lobby';
    back.onclick = () => {
      // Ending a running match needs a second tap.
      if (S.phase !== 'matchOver' && back.dataset.armed !== '1') {
        back.dataset.armed = '1';
        back.textContent = 'Tap again to end';
        setTimeout(() => { back.dataset.armed = ''; if (S) render(); }, 2500);
        return;
      }
      back.dataset.armed = '';
      act({ type: leaving ? 'stand' : 'lobby' });
    };
  }

  let toastText = '', toastTimer = 0;
  function toast(text) {
    if (text === toastText) return;
    toastText = text;
    clearTimeout(toastTimer);
    $('toast').textContent = text;
    $('toast').hidden = !text;
    if (text) toastTimer = setTimeout(() => ($('toast').hidden = true), 2500);
  }

  function float(i) {
    if (!EMOJI[i] || minimized || $('floaters').childElementCount > 20) return;
    const s = document.createElement('span');
    s.textContent = EMOJI[i];
    s.style.left = `${10 + Math.random() * 75}%`;
    $('floaters').appendChild(s);
    setTimeout(() => s.remove(), 2000);
  }
  let lastReact = 0;
  EMOJI.forEach((e, i) => {
    const b = document.createElement('button');
    b.textContent = e;
    b.setAttribute('aria-label', `React ${e}`);
    b.onclick = () => {
      if (Date.now() - lastReact < 800) return;
      lastReact = Date.now();
      float(i);
      send(others(), { type: 'REACT', i });
    };
    $('reactions').appendChild(b);
  });

  /* ───────────── sound (synthesised, no files) ───────────── */

  let audio = null;
  window.addEventListener('pointerdown', () => {
    try { audio = audio || new AudioContext(); audio.resume(); } catch {}
  });
  function beep(freqs, len = 0.09) {
    if (!audio || muted || minimized) return;
    freqs.forEach((f, i) => {
      const t = audio.currentTime + i * len, o = audio.createOscillator(), g = audio.createGain();
      o.type = 'triangle';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.09, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + len * 1.6);
      o.connect(g).connect(audio.destination);
      o.start(t);
      o.stop(t + len * 1.6);
    });
  }
  function renderSounds(mine) {
    const key = `${S.epoch}|${S.phase}|${S.round}|${S.moves}`;
    if (key === seen) return;
    seen = key;
    if (S.phase === 'roundOver' || S.phase === 'matchOver') {
      beep(S.winner === 'draw' ? [330, 330] : mine && mine !== S.winner ? [392, 294, 220] : [523, 659, 784, 1047]);
    } else if (S.phase === 'playing' && S.moves) beep([S.turn === 'O' ? 660 : 440]);
  }
  function soundButton() { $('sound').setAttribute('aria-pressed', String(!muted)); }
  $('sound').onclick = () => {
    muted = !muted;
    try { localStorage.setItem('neonttt.muted', muted ? '1' : '0'); } catch {}
    soundButton();
  };
  $('help').onclick = () => ($('helpBox').hidden = false);
  $('helpClose').onclick = () => ($('helpBox').hidden = true);
  $('helpBox').onclick = e => { if (e.target === $('helpBox')) $('helpBox').hidden = true; };

  function fit() { document.body.classList.toggle('mini', minimized || Math.min(innerWidth, innerHeight) < 240); }
  window.addEventListener('resize', fit);

  soundButton();
  fit();
  setInterval(tick, 250);
  if (embedded) post({ cmd: 'READY' });
  else {
    S = freshState();
    S.seats = { X: 'p-x', O: 'p-o' };
    render();
    toast('Preview: two players on one device.');
  }
})();
