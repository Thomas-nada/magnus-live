import { Chess } from './vendor/chess.js';

/* ───────── config ───────── */
const HERO_ID = '1503014';               // Magnus Carlsen's FIDE id
const SEED_TOUR = 'wUgQa6Qd';            // any broadcast in the championship group
const LICHESS = 'https://lichess.org';
const SHARED = !!self.MAGNUS_SHARED;       // the published copy: reads data.json, no feed or engine
const HOSTED = !!self.MAGNUS_HOSTED;       // the live copy on GitHub Pages: no server of its own
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

const S = {
  tours: [], tour: null, round: null,
  games: new Map(), focus: null, follow: true,
  ply: 0, atLive: true, flip: false, preview: null,
  me: null, standings: [], photos: {}, nextGame: null, times: {},
  group: [], boards: [], nor: [],   // boards: this round's pairings in every section; nor: the other Norwegians
  alerts: false, feedError: null, engineError: null, lastFeed: 0,
};
const evals = new Map();   // fen -> {cp, mate, depth, best, lines?, wdl?}, white's point of view
const threats = new Map(); // fen -> san
const books = new Map();   // game id -> {ply, total, ...}

/* ───────── Lichess API: one request at a time ───────── */
let apiChain = Promise.resolve();
function api(path) {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(LICHESS + path, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      if (r.status === 429 && attempt < 2) { await sleep(61000); continue; }
      if (!r.ok) throw new Error(`Lichess answered ${r.status}`);
      return (r.headers.get('content-type') || '').includes('json') ? r.json() : r.text();
    }
  };
  const p = apiChain.then(run);
  apiChain = p.catch(() => {}).then(() => sleep(250));
  return p;
}

/* ───────── PGN ───────── */
const toSec = s => s.split(':').reduce((a, b) => a * 60 + Number(b), 0);
function parsePgn(text) {
  const h = {};
  const body = text.replace(/^\[(\w+) "(.*)"\]\s*$/gm, (_, k, v) => { h[k] = v; return ''; });
  if (!h.White) return null;
  const c = new Chess(h.FEN || undefined);
  const startFen = c.fen(), plies = [];
  let depth = 0; // finished games carry side variations in brackets: skip those
  for (const m of body.matchAll(/\{([^}]*)\}|([^\s{}()]+)|([()])/g)) {
    if (m[3]) { depth += m[3] === '(' ? 1 : -1; continue; }
    if (depth) continue;
    if (m[1] !== undefined) {
      const last = plies.at(-1); if (!last) continue;
      const clk = m[1].match(/%clk ([\d:.]+)/), ev = m[1].match(/%eval (#?)(-?[\d.]+)/);
      if (clk) last.clk = toSec(clk[1]);
      if (ev && !evals.has(last.fen)) evals.set(last.fen, ev[1] ? { mate: +ev[2], depth: 10 } : { cp: Math.round(ev[2] * 100), depth: 10 });
    } else {
      if (/^(\d+\.+|\*|1-0|0-1|1\/2-1\/2|\$\d+)$/.test(m[2])) continue;
      let mv; try { mv = c.move(m[2].replace(/[?!]+$/, '')); } catch { break; }
      plies.push({ san: mv.san, uci: mv.from + mv.to + (mv.promotion || ''), fen: c.fen(), color: mv.color });
    }
  }
  if (c.isCheckmate()) evals.set(c.fen(), { mate: c.turn() === 'w' ? -0.5 : 0.5, depth: 99 });
  else if (c.isStalemate() || c.isInsufficientMaterial()) evals.set(c.fen(), { cp: 0, depth: 99 });
  const tc = (h.TimeControl || '').match(/^(\d+)\+(\d+)/);
  const base = tc ? (+tc[1] < 60 ? tc[1] * 60 : +tc[1]) : null, inc = tc ? +tc[2] : 0;
  plies.forEach((p, i) => {
    const prev = i > 1 ? plies[i - 2].clk : base;
    if (p.clk != null && prev != null) p.spent = Math.max(0, prev + inc - p.clk);
  });
  return {
    id: (h.GameURL || '').split('/').pop() || `${h.White}-${h.Black}-${h.Round}`,
    white: { name: h.White, elo: +h.WhiteElo || null, title: h.WhiteTitle, fide: h.WhiteFideId },
    black: { name: h.Black, elo: +h.BlackElo || null, title: h.BlackTitle, fide: h.BlackFideId },
    result: h.Result || '*', opening: h.Opening, eco: h.ECO, roundLabel: h.Round, startFen, plies, base, inc, src: text,
  };
}
const isNor = p => S.nor.some(n => n.fide === p.fide);
// The side the numbers are told from: Magnus, else a Norwegian, else White.
const heroColor = g => g.black.fide === HERO_ID ? 'b' : g.white.fide === HERO_ID ? 'w' : isNor(g.black) && !isNor(g.white) ? 'b' : 'w';
const isBlitz = g => !!g?.base && g.base <= 300;
const lowTime = g => isBlitz(g) ? 20 : 60;       // seconds left that count as time trouble
const sureDepth = g => isBlitz(g) ? 11 : 14;     // depth needed before calling a move good or bad
const isMagnus = g => g && (g.white.fide === HERO_ID || g.black.fide === HERO_ID);
const side = (g, c) => c === 'w' ? g.white : g.black;
const short = n => (n || '').split(',')[0];
const nick = p => p.fide === HERO_ID ? 'Magnus' : short(p.name);
const fenAt = (g, ply) => ply > 0 ? g.plies[ply - 1].fen : g.startFen;
const focusGame = () => S.games.get(S.focus);

/* ───────── evaluation maths ───────── */
// Lichess win-chance curve, fitted on human games.
const winWhite = e => e.mate != null ? (e.mate > 0 ? 100 : 0) : 100 / (1 + Math.exp(-0.00368208 * Math.max(-1000, Math.min(1000, e.cp))));
const winFor = (e, c) => c === 'w' ? winWhite(e) : 100 - winWhite(e);
function fmtEval(e, c = 'w') {
  const s = c === 'w' ? 1 : -1;
  if (e.mate != null) { const m = e.mate * s; return Math.abs(m) < 1 ? 'Mate' : (m > 0 ? '' : '−') + 'M' + Math.abs(m); }
  const v = e.cp * s / 100; return (v > 0.004 ? '+' : v < -0.004 ? '−' : '') + Math.abs(v).toFixed(2);
}
function judge(g, i) { // quality of ply i (0-based)
  const p = g.plies[i], a = evals.get(fenAt(g, i)), b = evals.get(p.fen);
  if (!a || !b) return null;
  const best = a.best === p.uci, drop = best ? 0 : Math.max(0, winFor(a, p.color) - winFor(b, p.color));
  const kind = drop >= 15 ? 'b' : drop >= 10 ? 'm' : drop >= 5 ? 'i' : null;
  return { drop, best, kind, before: a, after: b, sure: Math.min(a.depth, b.depth) >= sureDepth(g) };
}
const GLYPH = { b: '??', m: '?', i: '?!' }, WORD = { b: 'a blunder', m: 'a mistake', i: 'an inaccuracy' };
const plyLabel = i => `${(i >> 1) + 1}${i % 2 ? '…' : '.'}`;
function sanLine(fen, uci, max = 14) {
  const c = new Chess(fen), out = [];
  for (const u of uci.slice(0, max)) {
    try { const m = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); out.push({ san: m.san, fen: c.fen(), uci: u }); } catch { break; }
  }
  return out;
}

/* ───────── Stockfish ───────── */
class Engine {
  constructor(threads, hash) {
    this.busy = null; this.next = null;
    this.w = new Worker(self.crossOriginIsolated ? './vendor/stockfish.js' : HOSTED ? './vendor/stockfish-single.js' : './vendor/stockfish.js');
    this.ready = new Promise((ok, fail) => {
      this.w.onerror = e => { S.engineError = 'The engine could not start'; fail(e); schedule(); };
      this.w.onmessage = ({ data }) => {
        if (data === 'uciok') {
          this.send(`setoption name Threads value ${threads}`); this.send(`setoption name Hash value ${hash}`);
          this.send('setoption name UCI_ShowWDL value true'); this.send('isready');
        } else if (data === 'readyok') ok();
        else this.onLine(String(data));
      };
    });
    this.ready.catch(() => {});
    this.send('uci');
  }
  send(s) { this.w.postMessage(s); }
  // Latest request wins: a running search is stopped first.
  search(job) {
    return new Promise(async done => {
      await this.ready;
      job.done = done;
      if (this.busy) { this.next?.done(false); this.next = job; this.send('stop'); } else this.start(job);
    });
  }
  start(job) {
    this.busy = job; job.lines = [];
    this.send(`setoption name MultiPV value ${job.multipv || 1}`);
    this.send(`position fen ${job.fen}`); this.send(`go ${job.go}`);
  }
  onLine(l) {
    const job = this.busy; if (!job) return;
    if (l.startsWith('bestmove')) {
      this.busy = null; job.done(true);
      if (this.next) { const n = this.next; this.next = null; this.start(n); }
      return;
    }
    const m = l.match(/^info depth (\d+) .*?multipv (\d+) score (cp|mate) (-?\d+)( lowerbound| upperbound)?.*? pv (.+)$/);
    if (!m || m[5]) return;
    const s = job.fen.split(' ')[1] === 'w' ? 1 : -1, wdl = l.match(/ wdl (\d+) (\d+) (\d+)/), nps = l.match(/ nps (\d+)/);
    const line = { depth: +m[1], pv: m[6].trim().split(' '), [m[3]]: m[4] * s };
    if (wdl) line.wdl = s === 1 ? [+wdl[1], +wdl[2], +wdl[3]] : [+wdl[3], +wdl[2], +wdl[1]];
    job.lines[m[2] - 1] = line;
    const top = job.lines[0];
    if (top && !job.threat) {
      const old = evals.get(job.fen);
      if (!old || top.depth >= old.depth || (job.multipv > 1 && !old.lines && top.depth >= 10)) {
        const { cp, mate } = top;
        evals.set(job.fen, { cp, mate, depth: top.depth, best: top.pv[0], wdl: top.wdl, nps: nps ? +nps[1] : 0, lines: job.multipv > 1 ? job.lines.filter(Boolean).slice() : old?.lines });
      }
    }
    schedule();
  }
}
const cores = navigator.hardwareConcurrency || 4, threaded = self.crossOriginIsolated;
const mainThreads = threaded ? Math.max(1, Math.min(6, Math.floor(cores / 2) - 1)) : 1;
let mainEngine, sideEngine, scoutEngine;
if (!SHARED) try { mainEngine = new Engine(mainThreads, 128); sideEngine = new Engine(1, 32); scoutEngine = new Engine(1, 16); }
catch { S.engineError = 'The engine could not start'; }

let mainFen = null;
function analyseView() { // deep search on whatever is on the board
  const g = focusGame(); if (!g || !mainEngine) return;
  const fen = fenAt(g, S.ply); if (fen === mainFen) return;
  mainFen = fen;
  if (new Chess(fen).isGameOver()) return;
  const live = g.result === '*' && S.ply === g.plies.length;
  mainEngine.search({ fen, multipv: 3, go: `movetime ${!live ? 20000 : isBlitz(g) ? 40000 : 180000}` });
}

const scouted = new Set();
async function backgroundLoop(engine, nextJob) {
  if (!engine) return;
  await engine.ready.catch(() => sleep(1e9));
  for (;;) {
    const job = nextJob();
    if (!job) { await sleep(400); continue; }
    await engine.search(job);
    if (job.threat) threats.set(job.key, job.lines[0] ? sanLine(job.fen, job.lines[0].pv, 1)[0]?.san ?? null : null);
    else if (!evals.has(job.fen)) evals.set(job.fen, { cp: 0, depth: 0 });
    scouted.add(job.fen); schedule();
  }
}
function nextReviewJob() { // threat in the current position, then the rest of the game, newest first
  const g = focusGame();
  if (g) {
    const fen = fenAt(g, S.ply);
    if (S.ply && !threats.has(fen)) {
      const c = new Chess(fen);
      if (c.inCheck() || c.isGameOver()) threats.set(fen, null);
      else { const f = fen.split(' '); f[1] = f[1] === 'w' ? 'b' : 'w'; f[3] = '-'; return { fen: f.join(' '), key: fen, threat: true, go: isBlitz(g) ? 'depth 11 movetime 250' : 'depth 13 movetime 900' }; }
    }
    for (let i = g.plies.length; i >= 0; i--) {
      const f = fenAt(g, i), e = evals.get(f);
      if (scouted.has(f) || (e && e.depth >= (isBlitz(g) ? 14 : 16)) || f === mainFen) continue;
      return { fen: f, go: isBlitz(g) && g.result === '*' ? 'depth 14 movetime 350' : 'depth 17 movetime 1500' };
    }
  }
  const m = S.games.get(S.magnusId);
  if (m && m !== g && m.result === '*') for (let i = m.plies.length; i >= Math.max(0, m.plies.length - 3); i--) {
    const f = fenAt(m, i); if (!scouted.has(f) && !(evals.get(f)?.depth >= 14)) return { fen: f, go: 'depth 15 movetime 500' };
  }
  return null;
}
function nextRivalJob() {
  for (const r of rivalGames()) {
    const f = fenAt(r, r.plies.length);
    if (r.plies.length && r.result === '*' && !scouted.has(f)) return { fen: f, go: isBlitz(r) ? 'depth 13 movetime 250' : 'depth 15 movetime 700' };
  }
  return null;
}

/* ───────── opening book: where the game left master practice ───────── */
async function lookupBook(g) {
  if (SHARED) return;
  const known = books.get(g.id);
  if (known?.busy || (known && known.ply < known.checked) || g.plies.length < 6) return;
  if (known && (known.checked >= 40 || g.plies.length <= known.checked)) return;
  books.set(g.id, { ...(known || { ply: 0, checked: 0 }), busy: true });
  try {
    const checked = Math.min(40, g.plies.length);
    let lo = known?.ply || 0, hi = checked, info = known?.info;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const r = await fetch('https://explorer.lichess.ovh/masters?topGames=0&play=' + g.plies.slice(0, mid).map(p => p.uci).join(','));
      if (!r.ok) throw 0;
      const d = await r.json(), n = d.white + d.draws + d.black;
      if (n) { lo = mid; info = { n, w: d.white / n, d: d.draws / n, b: d.black / n }; } else hi = mid - 1;
      await sleep(300);
    }
    books.set(g.id, { ply: lo, checked, info });
  } catch { books.set(g.id, { ply: 0, checked: 99, failed: true }); }
  schedule();
}

/* ───────── live feed ───────── */
const feeds = new Map(); // slot -> {id, ctl}; 'main' is Magnus's round, 'side' another section being watched
const isFed = id => [...feeds.values()].some(x => x.id === id);
function stopFeed(slot) { const f = feeds.get(slot); feeds.delete(slot); f?.ctl?.abort(); }
async function streamRound(id, slot = 'main') {
  if (feeds.get(slot)?.id === id) return;
  if (slot === 'main' && feeds.get('side')?.id === id) stopFeed('side');
  stopFeed(slot);
  const feed = { id }; feeds.set(slot, feed); const on = () => feeds.get(slot) === feed;
  let quick = 0; // connections in a row that ended at once
  while (on()) {
    const ctl = feed.ctl = new AbortController();
    let wait = 3000; const began = Date.now();
    // Every ongoing round is chatty; a minute of silence means a dead connection.
    let dog = setTimeout(() => ctl.abort(), 60000);
    try {
      const r = await fetch(`${LICHESS}/api/stream/broadcast/round/${id}.pgn`, { signal: ctl.signal });
      if (r.status === 429) { wait = 61000 + Math.random() * 9000; throw new Error('Lichess asked us to slow down'); }
      if (!r.ok) throw new Error(`Lichess answered ${r.status}`);
      const rd = r.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await rd.read(); if (done) break;
        clearTimeout(dog); dog = setTimeout(() => ctl.abort(), 60000);
        S.feedError = null; S.lastFeed = Date.now();
        buf += value;
        let k; while ((k = buf.indexOf('\n\n\n')) >= 0) { const t = buf.slice(0, k).trim(); buf = buf.slice(k + 3); if (t) receive(t, id); }
      }
    } catch (e) { if (on() && !ctl.signal.aborted) S.feedError = e.message; }
    clearTimeout(dog); schedule();
    // Lichess closes the feed when a round is over: stop then, and never reconnect in a tight loop.
    if (allRounds().find(x => x.id === id)?.finished || S.boards.find(x => x.roundId === id)?.finished) { if (on()) feeds.delete(slot); return; }
    quick = Date.now() - began < 30000 ? quick + 1 : 0;
    const until = Date.now() + Math.max(wait, Math.min(60000, 3000 * 2 ** quick));
    // While the feed is refused, fetch the round every eight seconds instead, so the boards keep moving.
    while (on() && Date.now() < until) {
      if (slot === 'main' && wait > 60000 && await loadRound(id)) { S.feedError = null; S.lastFeed = Date.now(); schedule(); }
      await sleep(Math.min(8000, Math.max(0, until - Date.now())));
    }
  }
}
const thinkSeed = new Map(); // game id -> seconds already used on the current move
// Between two games of a match the boards can send the last game's moves again under the next one: ignore those.
function dropCopy(g, roundId) {
  const same = x => x.id !== g.id && x.roundId === roundId && x.result !== '*' && x.white.fide === g.black.fide && x.plies.length > 9 && x.plies.slice(0, 10).every((p, i) => p.san === g.plies[i].san && p.clk === g.plies[i].clk);
  if (g.plies.length > 9 && [...S.games.values()].some(same)) g.plies = [];
  return g;
}
// Lichess's list of a round can miss games that the feed already has.
function addFeedGames(d, roundId) {
  if (!d) return d;
  const known = new Map((d.games || []).flatMap(g => g.players || []).map(p => [String(p.fideId), p]));
  const who = p => known.get(p.fide) || { name: p.name, title: p.title, rating: p.elo, fideId: +p.fide || undefined };
  const extra = [...S.games.values()].filter(g => g.roundId === roundId && !d.games?.some(x => x.id === g.id))
    .map(g => ({ id: g.id, name: g.white.name + ' - ' + g.black.name, players: [who(g.white), who(g.black)], status: g.result.replaceAll('1/2', '½'), lastMove: g.plies.length ? 'feed' : undefined }));
  return { ...d, games: [...(d.games || []), ...extra] };
}
function receive(text, roundId) {
  const g = parsePgn(text); if (!g) return;
  dropCopy(g, roundId);
  const old = S.games.get(g.id);
  g.roundId = roundId;
  g.liveFrom = old ? old.liveFrom : g.plies.length;
  const moved = !old || g.plies.length !== old.plies.length;
  g.at = moved ? Date.now() - (old ? 0 : (thinkSeed.get(g.id) || 0) * 1000) : old.at;
  g.announced = old?.announced || new Set();
  S.games.set(g.id, g);
  if (g.id === S.focus) {
    if (S.atLive || S.ply > g.plies.length) S.ply = g.plies.length;
    analyseView();
  }
  if (g.id === S.magnusId && old) {
    if (!old.plies.length && g.plies.length) alertUser('Magnus is playing', `${nick(g.white)} – ${nick(g.black)} has started`);
    if (old.result === '*' && g.result !== '*') { alertUser('Game over', resultText(g)); setTimeout(refresh, 4000); }
  }
  schedule();
}
// The arbiters sometimes correct a result after the game has ended, and the feed does not send the game again.
const refetched = new Map(); // round id -> when its games were last fetched again
function fixResults(d) {
  for (const x of d?.games || []) {
    const g = S.games.get(x.id), res = (x.status || '*').replaceAll('½', '1/2');
    if (!g || !(res in PT) || g.result === res) continue;
    if (g.result === '*') { // over on Lichess, still running here: if the feed has stalled, fetch the round
      const id = g.roundId;
      if ((id === S.round?.id || isFed(id)) && Date.now() - (refetched.get(id) || 0) > 60000) {
        refetched.set(id, Date.now());
        setTimeout(() => { if (S.games.get(x.id)?.result === '*') loadRound(id); }, 8000);
      }
      continue;
    }
    g.src = g.src.replace(`[Result "${g.result}"]`, `[Result "${res}"]`).replace(/(1-0|0-1|1\/2-1\/2)\s*$/, res);
    g.result = res;
    if (g.id === S.magnusId) alertUser('Result corrected', resultText(g));
    schedule();
  }
}
function resultText(g) {
  if (g.result === '1/2-1/2') return `${nick(g.white)} – ${nick(g.black)}: draw`;
  const w = g.result === '1-0' ? g.white : g.black, l = g.result === '1-0' ? g.black : g.white;
  return `${nick(w)} beat ${nick(l)}`;
}

function focus(id, follow) {
  S.focus = id; S.follow = follow; S.flip = false; S.preview = null; S.atLive = true;
  S.ply = focusGame()?.plies.length || 0; mainFen = null; analyseView(); schedule();
}
// The feed only sends a game once a move is made, so fetch the starting boards separately.
async function loadRound(id) {
  const text = await api(`/api/broadcast/round/${id}.pgn`).catch(() => '');
  let got = 0;
  for (const t of text.split('\n\n\n')) {
    const g = t.trim() && parsePgn(t.trim()); if (g) got++;
    if (g && !(S.games.get(g.id)?.plies.length > g.plies.length)) receive(t.trim(), id);
  }
  return got;
}
async function loadGame(roundId, gameId) {
  const old = S.games.get(gameId);
  if (old && (SHARED || old.result !== '*' || isFed(roundId))) return old;
  const g = parsePgn(await api(`/api/study/${roundId}/${gameId}.pgn`));
  if (!g) throw new Error('no game');
  dropCopy(g, roundId);
  Object.assign(g, { id: gameId, roundId, at: Date.now() - (thinkSeed.get(gameId) || 0) * 1000, liveFrom: old?.liveFrom ?? 1e9, announced: old?.announced || new Set() });
  S.games.set(gameId, g); return g;
}
let wanted = null; // the last board asked for, so a slow earlier click cannot win
async function openPast(roundId, gameId) {
  wanted = gameId;
  try {
    const g = await loadGame(roundId, gameId);
    if (wanted !== gameId) return;
    focus(gameId, gameId === S.magnusId);
    if (SHARED) return;
    if (g.result === '*' && feeds.get('main')?.id !== roundId) streamRound(roundId, 'side'); else stopFeed('side');
  } catch { if (wanted === gameId) toast('Could not load that game', 'Lichess did not return it. Try again in a moment.'); }
}

/* ───────── tournament discovery ───────── */
const allRounds = () => S.tours.flatMap(t => (t.rounds || []).map(r => ({ ...r, tour: t })));
// In the knockout only the first game of a match has a start time; the others follow the game before.
const isNext = r => {
  if (r.startsAt || r.finished) return false;
  const prev = r.tour.rounds[r.tour.rounds.findIndex(x => x.id === r.id) - 1], g = S.games.get(S.magnusId);
  return !!prev && (!!prev.finished || (prev.id === g?.roundId && g.result !== '*'));
};
const inOrder = t => { let at = 0; return t.rounds.map(r => ({ ...r, at: at = r.startsAt || at + 1 })).sort((a, b) => a.at - b.at); };
let toursAt = 0, refreshing = false;
async function refresh() {
  if (refreshing) return; refreshing = true;
  try {
    if (Date.now() - toursAt > 300000) {
      const seed = await api(`/api/broadcast/${SEED_TOUR}`);
      S.group = seed.group?.tours || [{ id: SEED_TOUR, name: seed.tour.name }];
      const list = S.group.filter(t => !/women/i.test(t.name));
      const tours = [];
      for (const t of list) {
        const d = t.id === SEED_TOUR ? seed : await api(`/api/broadcast/${t.id}`).catch(() => null);
        if (d) tours.push({ id: t.id, name: t.name, info: d.tour.info || {}, rounds: d.rounds });
      }
      S.tours = tours; toursAt = Date.now();
    } else {
      const soon = r => !r.finished && r.startsAt && r.startsAt - Date.now() < 20 * 60000 && Date.now() - r.startsAt < 3 * 3600000;
      for (const t of S.tours) if (t === S.tour || t.rounds.some(soon)) { const d = await api(`/api/broadcast/${t.id}`); t.rounds = d.rounds; }
    }
    const now = Date.now(), rounds = allRounds();
    const open = rounds.filter(r => !r.finished && (r.ongoing || isNext(r) || (r.startsAt && r.startsAt - now < 20 * 60000 && now - r.startsAt < 3 * 3600000)))
      .sort((a, b) => (b.startsAt || 0) - (a.startsAt || 0));
    let pick = null, upcoming = null;
    for (const r of open) {
      if ([pick, upcoming].some(x => x && x.r.tour !== r.tour && x.r.name === r.name && x.r.startsAt === r.startsAt)) continue; // already found on the other half of the boards
      const d = addFeedGames(await api(`/api/broadcast/-/-/${r.id}`).catch(() => null), r.id);
      const mine = (d?.games || []).filter(x => x.players?.some(p => String(p.fideId) === HERO_ID)); // a knockout round holds the whole match
      if (!mine.length) continue;
      Object.assign(S.photos, d.photos); fixResults(d);
      for (const x of d.games) if (x.thinkTime != null) thinkSeed.set(x.id, x.thinkTime);
      const over = gm => !!gm.status && gm.status !== '*', first = mine.find(gm => !gm.lastMove && !over(gm));
      const gm = mine.find(gm => gm.lastMove && !over(gm)) || mine.findLast(over);
      if (gm && (!pick || (!over(gm) && over(pick.gm)))) pick = { r, gm };
      if (first) upcoming = { r, gm: first, startsAt: mine.some(over) ? null : r.startsAt }; // only the first game of a match has a time
    }
    if (upcoming?.startsAt && !S.times[upcoming.r.id]) { // the organisers' own start time
      const d = await fetchPairings(upcoming.r.tour, roundNo(upcoming.r)).catch(() => null);
      if (d?.at && Math.abs(d.at - upcoming.r.startsAt) < 3 * 3600000) S.times[upcoming.r.id] = d.at;
    }
    S.nextGame = upcoming ? { id: upcoming.r.id, game: upcoming.gm.id, startsAt: upcoming.startsAt && (S.times[upcoming.r.id] || upcoming.startsAt), round: upcoming.r.name, white: String(upcoming.gm.players[0]?.fideId) === HERO_ID, opp: upcoming.gm.players.find(p => String(p.fideId) !== HERO_ID) }
      : pick?.gm.status === '*' ? null : await earlyPairing();
    tellPairing();
    // Connect just before the start so no opening moves are missed.
    if (upcoming && pick?.gm.status !== '*' && (upcoming.startsAt ? upcoming.r.ongoing || upcoming.startsAt - now < 90000 : now - (S.games.get(pick ? pick.gm.id : S.magnusId)?.at || 0) > 75000)) pick = upcoming;

    if (pick) {
      S.tour = pick.r.tour; S.round = pick.r;
      if (S.magnusId !== pick.gm.id) { S.magnusId = pick.gm.id; if (S.follow) focus(pick.gm.id, true); }
      if (!pick.r.finished) { streamRound(pick.r.id); if (!S.games.has(pick.gm.id)) await loadRound(pick.r.id); }
    } else if (!S.tour) {
      const done = rounds.filter(r => r.finished || r.ongoing).sort((a, b) => b.startsAt - a.startsAt)[0];
      S.tour = (done || rounds[0])?.tour || null; S.round = done || null;
    }
    if (S.tour) {
      if (HOSTED) await ownStandings();
      else {
        S.me = await api(`/broadcast/${S.tour.id}/players/${HERO_ID}`).catch(() => S.me);
        S.standings = await api(`/broadcast/${S.tour.id}/players`).catch(() => S.standings);
      }
      if (!S.focus) { const last = S.me?.games?.at(-1); if (last) { S.magnusId = last.id; await openPast(last.round, last.id); } }
    }
    S.apiError = null; schedule();
    await refreshBoards();
  } catch (e) { S.apiError = e.message; }
  refreshing = false; schedule();
}
/* Lichess lets only its own site and local pages read its player lists, so the hosted copy works out
   the standings from the results: finished rounds come from results.json or Lichess, the current one from S.boards. */
const results = new Map(), people = new Map(); // round id -> [[game id, white, black, result]]; player key -> details
const PT = { '1-0': 1, '1/2-1/2': .5, '0-1': 0 };
const stageOf = n => n.split(/ \| (?:Open|Women)/)[0].replace(/^.*Championships \d+ \| /, '');
function noteRound(d) {
  return (d.games || []).filter(g => g.players?.length === 2).map(g => [g.id, ...g.players.map(p => {
    const k = String(p.fideId || p.name); people.set(k, { name: p.name, title: p.title, rating: p.rating, fed: p.fed, fideId: p.fideId }); return k;
  }), (g.status || '*').replaceAll('½', '1/2')]);
}
let seeded = null;
async function tally(tours) { // null until every finished round is known
  await (seeded ||= fetch('results.json').then(r => r.json()).then(d => {
    for (const [k, v] of Object.entries(d.rounds)) results.set(k, v);
    for (const [k, v] of Object.entries(d.people)) if (!people.has(k)) people.set(k, v);
  }).catch(() => {}));
  const P = new Map(), of = k => { if (!P.has(k)) P.set(k, { key: k, score: 0, played: 0, opp: [], games: [] }); return P.get(k); };
  for (const t of tours) for (const r of inOrder(t)) {
    let list = results.get(r.id);
    if (!list && r.finished) {
      const d = await api(`/api/broadcast/-/-/${r.id}`).catch(() => null); if (!d) return null;
      list = noteRound(d); if (/knockout/i.test(t.info?.format || '') || list.every(g => g[3] !== '*')) results.set(r.id, list);
    }
    for (const [id, w, b, seen] of list || S.boards.find(x => x.roundId === r.id)?.raw || []) {
      const live = S.games.get(id)?.result, res = live && live !== '*' ? live : seen, a = of(w), c = of(b);
      a.games.push({ round: r.id, id, at: r.at, opp: b, color: 'white', points: res in PT ? PT[res] : null });
      c.games.push({ round: r.id, id, at: r.at, opp: w, color: 'black', points: res in PT ? 1 - PT[res] : null });
      if (!(res in PT)) continue;
      a.score += PT[res]; c.score += 1 - PT[res]; a.played++; c.played++; a.opp.push(c); c.opp.push(a);
    }
  }
  const cut = new Map([...P.values()].map(p => [p, p.opp.length ? p.opp.reduce((n, o) => n + o.score, 0) - Math.min(...p.opp.map(o => o.score)) : 0]));
  return [...P.values()].sort((a, b) => b.score - a.score || cut.get(b) - cut.get(a)).map((p, i) => ({ ...people.get(p.key), rank: i + 1, score: p.score, played: p.played, games: p.games }));
}
async function ownStandings() {
  const st = await tally(S.tours.filter(t => stageOf(t.name) === stageOf(S.tour.name))); if (!st) return;
  S.standings = st;
  const me = st.find(p => String(p.fideId) === HERO_ID);
  S.me = me ? { ...me, games: me.games.sort((a, b) => a.at - b.at).map(g => ({ round: g.round, id: g.id, color: g.color, opponent: people.get(g.opp) || { name: g.opp }, points: g.points == null ? undefined : g.points === .5 ? '1/2' : String(g.points), ongoing: g.points == null || undefined })) } : S.me;
}
// Pairings of the current round in all sections (top boards, lower boards, women), and the other Norwegians.
let boardsAt = 0, womenAt = 0, women = [], womenRounds = null;
async function refreshBoards() {
  if (!S.tour || Date.now() - boardsAt < 40000) return;
  boardsAt = Date.now();
  const out = [];
  const list = [S.tour, ...S.group.filter(t => t.id !== S.tour.id && stageOf(t.name) === stageOf(S.tour.name))];
  for (const t of list) {
    const isWomen = /women/i.test(t.name);
    let rounds = t.rounds, info = t.info;
    if (t !== S.tour) { const td = await api(`/api/broadcast/${t.id}`).catch(() => null); rounds = td?.rounds; info = td?.tour.info; }
    const r = (t === S.tour && S.round && rounds.find(x => x.id === S.round.id)) || rounds?.findLast(x => x.finished || x.ongoing || (x.startsAt && x.startsAt <= Date.now()));
    const d = r && addFeedGames(await api(`/api/broadcast/-/-/${r.id}`).catch(() => null), r.id);
    const label = isWomen ? 'Women' : /31\+/.test(t.name) ? 'Boards 31+' : 'Top boards';
    if (!d) { const old = S.boards.find(b => b.label === label); if (old) out.push(old); continue; }
    fixResults(d);
    const who = p => ({ name: p?.name || '?', fide: String(p?.fideId || ''), fed: p?.fed });
    out.push({ label, roundId: r.id, round: r.name, finished: !!r.finished, raw: HOSTED ? noteRound(d) : undefined, games: (d.games || []).map(g => ({ id: g.id, white: who(g.players?.[0]), black: who(g.players?.[1]), result: (g.status || '*').replaceAll('½', '1/2') })) });
    for (const g of d.games || []) if (g.thinkTime != null) thinkSeed.set(g.id, g.thinkTime);
    for (const g of d.games || []) if (g.players?.some(p => p.fed === 'NOR')) for (const p of g.players) if (d.photos?.[p.fideId]) S.photos[p.fideId] = d.photos[p.fideId];
    if (isWomen && Date.now() - womenAt > 120000) { if (!HOSTED) { women = await api(`/broadcast/${t.id}/players`).catch(() => women); womenAt = Date.now(); } }
    if (isWomen) womenRounds = { rounds };
    const b = out.at(-1), nor = b.games.filter(g => [g.white, g.black].some(p => p.fed === 'NOR' && p.fide !== HERO_ID));
    b.next = null;
    if (roundNo(r) && (!b.games.length || nor.length && nor.every(g => (S.games.get(g.id)?.result ?? g.result) !== '*'))) {
      const n = roundNo(r) + (b.games.length ? 1 : 0), pr = await fetchPairings({ info }, n).catch(() => null);
      if (pr?.games.length) b.next = { round: `Round ${n}`, at: pr.at, games: pr.games.filter(x => x.white.fed === 'NOR' || x.black.fed === 'NOR') };
    }
  }
  S.boards = out;
  if (HOSTED) { await ownStandings(); if (womenRounds) women = await tally([womenRounds]) || women; }
  const pickNor = (l, w) => l.filter(p => p.fed === 'NOR' && String(p.fideId) !== HERO_ID).map(p => ({ fide: String(p.fideId), name: p.name, score: p.score ?? 0, played: p.played, rank: p.rank, women: w }));
  S.nor = [...pickNor(S.standings, false), ...pickNor(women, true)];
}
const boardList = () => S.boards.flatMap(b => b.games.map(g => ({ ...g, roundId: b.roundId, result: S.games.get(g.id)?.result ?? g.result })));
function renderStrip() {
  const sel = $('boardsel');
  if (document.activeElement !== sel || !sel.options.length) {
    let h = '<option value="" hidden>Choose a board</option>';
    for (const b of S.boards) h += `<optgroup label="${esc(b.label)}, ${esc(b.round)}">${b.games.map((g, i) => { const res = S.games.get(g.id)?.result ?? g.result; return `<option value="${esc(g.id)}">${i + 1 + (b.label === 'Boards 31+' ? 30 : 0)}. ${esc(short(g.white.name))} – ${esc(short(g.black.name))}${res !== '*' ? ' ' + res.replaceAll('1/2', '½') : ''}</option>`; }).join('')}</optgroup>`;
    html('boardsel', h);
    sel.value = boardList().some(g => g.id === S.focus) ? S.focus : '';
  }
  const all = boardList();
  html('nor', S.nor.map(n => {
    const gs = all.filter(x => x.white.fide === n.fide || x.black.fide === n.fide), g = gs.find(x => x.result === '*') || gs.at(-1), w = g?.white.fide === n.fide, opp = g && short((w ? g.black : g.white).name);
    const res = !g ? 'no game this round' : g.result === '*' ? `playing ${esc(opp)}` : `${g.result === '1/2-1/2' ? 'drew with' : (g.result === '1-0') === w ? 'beat' : 'lost to'} ${esc(opp)}`;
    const nx = S.boards.filter(b => b.next && (b.label === 'Women') === !!n.women).map(b => b.next).find(b => b.games.some(x => sameName(x.white.name, n.name) || sameName(x.black.name, n.name)));
    const ng = g?.result !== '*' && nx?.games.find(x => sameName(x.white.name, n.name) || sameName(x.black.name, n.name));
    const nextLine = ng ? `<small class="nx">${nx.round.replace('Round ', 'R')}: ${esc(short((sameName(ng.white.name, n.name) ? ng.black : ng.white).name))} ${timeOf(nx.at)}</small>` : '';
    return `<button ${g ? `data-game="${esc(g.id)}" data-round="${esc(g.roundId)}"` : 'disabled'} class="${g && g.id === S.focus ? 'on' : ''}"><b>${esc(short(n.name))}</b> ${n.score}/${n.played}${n.women ? ' <i>Women</i>' : ''}<small>${res}</small>${nextLine}</button>`;
  }).join('') || '<span class="muted">Loading…</span>');
}
function stepBoard(d) {
  const l = boardList(); if (!l.length) return;
  const i = l.findIndex(g => g.id === (wanted ?? S.focus)), n = l[i < 0 ? 0 : (i + d + l.length) % l.length];
  openPast(n.roundId, n.id);
}
// Pairings are posted on chess-results.com well before Lichess has them.
async function fetchPairings(tour, rd) {
  if (HOSTED) return null; // needs the local server
  const m = /\/\/(s\d\.chess-results\.com)\/tnr(\d+)/.exec(tour?.info?.standings || ''); if (!m) return null;
  const res = await fetch(`/pairings?host=${m[1]}&tnr=${m[2]}&rd=${rd}`); if (!res.ok) return null;
  const d = await res.json(); if (!d.time) return d;
  const utc = Date.UTC(d.time[0], d.time[1] - 1, d.time[2], d.time[3], d.time[4]);
  const there = new Date(new Date(utc).toLocaleString('en-US', { timeZone: tour.info.timeZone || 'Europe/Istanbul' }) + ' UTC').getTime();
  d.at = utc - (there - utc); return d; // the page gives local time at the venue
}
const roundNo = r => +/Round (\d+)/.exec(r?.name || '')?.[1] || 0;
const sameName = (a, b) => { const k = n => n.toLowerCase().replace(/[^a-z ]/g, ' ').split(/ +/).filter(Boolean).sort().join(' '); return k(a) === k(b); };
async function earlyPairing() {
  const g = S.games.get(S.magnusId), mine = allRounds().find(r => r.id === (g?.roundId || S.me?.games?.at(-1)?.round));
  if (g?.result === '*' && g.plies.length) return null;
  const next = allRounds().filter(r => !r.finished && !r.ongoing && r.startsAt > (mine?.startsAt || 0) && r.startsAt > Date.now() - 45 * 60000 && !/31\+/.test(r.tour.name)).sort((a, b) => a.startsAt - b.startsAt)[0];
  if (!next || !roundNo(next)) return null;
  const keep = S.nextGame?.id === next.id ? S.nextGame : null;
  const d = await fetchPairings(next.tour, roundNo(next)).catch(() => null); if (!d) return keep;
  if (d.at && Math.abs(d.at - next.startsAt) < 3 * 3600000) S.times[next.id] = d.at;
  const me = S.standings.find(p => String(p.fideId) === HERO_ID)?.name || 'Carlsen, Magnus';
  const x = d.games.find(x => sameName(x.white.name, me) || sameName(x.black.name, me)); if (!x) return keep;
  const white = sameName(x.white.name, me);
  return { id: next.id, startsAt: S.times[next.id] || next.startsAt, round: next.name, white, opp: white ? x.black : x.white };
}
let told = null;
function tellPairing() {
  const n = S.nextGame, key = n?.id + (n?.startsAt ? '' : n?.game); if (!n?.opp || told === key) return;
  const first = told === null && Date.now() - loadedAt < 20000; told = key; // no alert for what was already out when the page opened
  if (!first) alertUser('Next opponent', `${n.round}: Magnus has ${n.white ? 'White' : 'Black'} against ${n.opp.name}`);
}
const loadedAt = Date.now();
const dueText = t => !t ? 'starts soon' : `${t < (SHARED ? S.madeAt : Date.now()) ? 'was due' : 'starts'} ${timeOf(t)}`;
function renderNext() {
  const n = S.nextGame, g = S.games.get(S.magnusId), el = $('next');
  let h = '';
  if (n?.opp && !(g?.result === '*' && g.plies.length)) {
    const p = S.standings.find(p => (n.opp.fideId && String(p.fideId) === String(n.opp.fideId)) || sameName(p.name, n.opp.name));
    h = `<b>Next opponent: ${esc([n.opp.title, n.opp.name].filter(Boolean).join(' '))}</b> <span>${esc([n.opp.fed, n.opp.rating].filter(Boolean).join(' '))}${p ? `, ${p.score}/${p.played}, rank ${p.rank}` : ''}</span> <span>Magnus has ${n.white ? 'White' : 'Black'}</span> <span>${esc(n.round)} ${dueText(n.startsAt)}</span>`;
  } else if (!SHARED && g && g.result !== '*') {
    const s = nextStart(); if (s) h = `<b>Next opponent: ${HOSTED ? 'not on Lichess yet' : 'not announced yet'}</b> <span>${esc(s.text)} ${dueText(s.at)}</span>`;
  }
  html('next', h); el.hidden = !h;
}
async function refreshLoop() {
  for (;;) {
    await refresh();
    const g = S.games.get(S.magnusId);
    await sleep(g && g.result === '*' ? 60000 : isBlitz(g) || /blitz/i.test(S.tour?.name) ? 12000 : 30000);
  }
}

/* ───────── alerts ───────── */
let audio;
function beep() {
  try {
    audio ||= new AudioContext(); const o = audio.createOscillator(), v = audio.createGain();
    o.frequency.value = 660; v.gain.setValueAtTime(.12, audio.currentTime); v.gain.exponentialRampToValueAtTime(.001, audio.currentTime + .5);
    o.connect(v).connect(audio.destination); o.start(); o.stop(audio.currentTime + .5);
  } catch {}
}
function toast(title, body) {
  const d = document.createElement('div'); d.className = 'toast'; d.innerHTML = `<b>${esc(title)}</b><br>${esc(body)}`;
  $('toasts').append(d); setTimeout(() => d.remove(), 9000);
}
function alertUser(title, body, sound = beep) {
  toast(title, body); if (!S.alerts) return;
  sound();
  if (document.hidden && 'Notification' in self && Notification.permission === 'granted') new Notification(title, { body });
}
// One minute before each game.
const warned = new Set();
function nextStart() {
  if (S.nextGame?.startsAt) return { at: S.nextGame.startsAt, text: `${S.nextGame.round}: Magnus against ${short(S.nextGame.opp?.name)}` };
  // Pairings not published yet: go by the schedule. The knockout stage counts only once Magnus is paired in it.
  const now = Date.now(), r = allRounds().filter(r => r.startsAt > now && !/stage 2/i.test(r.tour.name)).sort((a, b) => a.startsAt - b.startsAt)[0];
  return r && { at: S.times[r.id] || r.startsAt, text: `${r.tour.name.split(' |')[0]}, ${r.name}` };
}
function checkStart() {
  const n = nextStart(); if (!n) return;
  const left = n.at - Date.now();
  if (left <= 0 || left > 60000 || warned.has(n.at)) return;
  warned.add(n.at);
  alertUser('One minute to go', n.text, alarm);
}
function alarm() { // three rising double beeps
  try {
    audio ||= new AudioContext(); audio.resume();
    for (let k = 0; k < 6; k++) {
      const t = audio.currentTime + (k >> 1) * .9 + (k % 2) * .22, o = audio.createOscillator(), v = audio.createGain();
      o.type = 'triangle'; o.frequency.value = k % 2 ? 1175 : 880;
      v.gain.setValueAtTime(.35, t); v.gain.exponentialRampToValueAtTime(.001, t + .2);
      o.connect(v).connect(audio.destination); o.start(t); o.stop(t + .21);
    }
  } catch {}
}
// Browsers slow down timers in background tabs, but not in workers.
if (!SHARED) new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 1000)'], { type: 'text/javascript' }))).onmessage = checkStart;
// After a reload the browser keeps sound off until the first click or key press.
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => { if (S.alerts) try { (audio ||= new AudioContext()).resume(); } catch {} });
function checkAlerts() {
  if (SHARED) return;
  const g = S.games.get(S.magnusId); if (!g || g.result !== '*') return;
  for (let i = g.liveFrom; i < g.plies.length; i++) {
    if (g.announced.has(i)) continue;
    const j = judge(g, i); if (!j?.sure) continue;
    g.announced.add(i);
    if (j.drop >= (isBlitz(g) ? 15 : 10)) alertUser(`${nick(side(g, g.plies[i].color))} plays ${WORD[j.kind]}`, `${plyLabel(i)} ${g.plies[i].san}: ${nick(side(g, heroColor(g)))} now ${fmtEval(j.after, heroColor(g))}`);
  }
  if (g.liveFrom === 1e9 || !g.plies.length) return;
  const h = heroColor(g);
  for (const [c, key] of [[h, 'low'], [h === 'w' ? 'b' : 'w', 'lowOpp']]) {
    const left = clockNow(g, c);
    if (left == null || left >= lowTime(g) || g.announced.has(key)) continue;
    g.announced.add(key);
    alertUser('Time trouble', `${nick(side(g, c))} is under ${lowTime(g)} seconds`);
  }
}

/* ───────── title race: simulate the rest of the event ───────── */
// Runs in a worker, so it must not use anything from this file.
function raceSim({ players, hero, pairs, pending, rounds, mode, drawK, n }) {
  const P = players.length, elo = players.map(p => p.elo), rated = [...elo], base = players.map(p => p.score);
  const odds = (a, b) => { const E = 1 / (1 + 10 ** ((b - a) / 400)), d = drawK * Math.min(E, 1 - E); return [E - d / 2, d, 1 - E - d / 2]; };
  const pick = p => { const x = Math.random(); return x < p[0] ? 0 : x < p[0] + p[1] ? 1 : 2; };
  const PTS = [1, .5, 0], title = new Float64Array(P), top4 = new Float64Array(P);
  const cond = [0, 1, 2].map(() => ({ p: 0, title: 0, top4: 0 })); let weightSum = 0;
  const match = (a, b) => { // four games, then sudden death
    let x = 0; const o = odds(elo[a], elo[b]); for (let i = 0; i < 4; i++) x += PTS[pick(o)];
    return x > 2 || (x === 2 && Math.random() < 1 / (1 + 10 ** ((elo[b] - elo[a]) / 400))) ? a : b;
  };
  const score = new Float64Array(P), key = new Float64Array(P);
  // Each third of the runs fixes Magnus's next result; weights turn that back into fair odds.
  for (let force = 0; force < 3; force++) for (let run = 0; run < n; run++) {
    for (let i = 0; i < P; i++) { score[i] = base[i]; elo[i] = rated[i] + 50 * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(6.283 * Math.random()); } // form on the day
    let w = 1, todo = true;
    const play = (a, b, p) => {
      let r;
      if (todo && (a === hero || b === hero) && Math.max(...p) < 1) { r = a === hero ? force : 2 - force; w = p[r]; todo = false; } else r = pick(p);
      score[a] += PTS[r]; score[b] += PTS[2 - r];
    };
    const pairUp = list => {
      for (const i of list) key[i] = score[i] + Math.random() * .01;
      list.sort((a, b) => key[b] - key[a]);
      for (let k = 0; k + 1 < list.length; k += 2) play(list[k], list[k + 1], odds(elo[list[k]], elo[list[k + 1]]));
    };
    for (const g of pairs) play(g.a, g.b, g.p);
    pairUp([...pending]);
    const all = Array.from({ length: P }, (_, i) => i);
    for (let r = 0; r < rounds; r++) pairUp(all);
    if (todo) w = force === 0 ? 1 : 0; // Magnus has no games left
    if (!w) continue;
    let win, four = null;
    if (mode === 'top4') {
      for (const i of all) key[i] = score[i] + Math.random() * .01;
      four = all.sort((a, b) => key[b] - key[a]).slice(0, 4);
      win = match(match(four[0], four[3]), match(four[1], four[2]));
      for (const i of four) top4[i] += w;
    } else {
      let m = -1; for (let i = 0; i < P; i++) if (score[i] > m) m = score[i];
      const tied = []; for (let i = 0; i < P; i++) if (score[i] === m) tied.push(i);
      const ws = tied.map(i => 10 ** ((elo[i] - 2700) / 600)); let x = Math.random() * ws.reduce((a, b) => a + b, 0);
      win = tied[ws.findIndex(v => (x -= v) <= 0)] ?? tied[0];
    }
    title[win] += w; weightSum += w;
    if (!todo) { const c = cond[force]; c.p += w; if (win === hero) c.title += w; if (four?.includes(hero)) c.top4 += w; }
  }
  const has = cond.some(c => c.p > 0);
  return {
    title: title[hero] / weightSum, top4: mode === 'top4' ? top4[hero] / weightSum : null, runs: n * (has ? 3 : 1),
    cond: has ? cond.map(c => ({ p: c.p / weightSum, title: c.p ? c.title / c.p : 0, top4: c.p ? c.top4 / c.p : 0 })) : null,
    field: players.map((p, i) => ({ name: p.name, hero: i === hero, title: title[i] / weightSum })).sort((a, b) => b.title - a.title).slice(0, 6),
  };
}
const drawRate = () => /blitz/i.test(S.tour?.name) ? .5 : .7; // share of draws; .7 means 35% between equals
function liveOdds(g) { // [white wins, draw, black wins] for a game in progress
  if (g.result !== '*') return g.result === '1-0' ? [1, 0, 0] : g.result === '0-1' ? [0, 0, 1] : [0, 1, 0];
  const e = evals.get(fenAt(g, g.plies.length)), n = g.plies.length;
  if (e?.mate != null) return e.mate > 0 ? [.985, .01, .005] : [.005, .01, .985];
  const x = Math.LN10 / 400 * ((g.white.elo || 2500) - (g.black.elo || 2500) + 25) * Math.max(.3, 1 - n / 120) + .0055 * Math.max(-1500, Math.min(1500, e?.cp || 0));
  const E = 1 / (1 + Math.exp(-x)), d = Math.min(1.6, drawRate() * (1 + n / 90)) * Math.min(E, 1 - E);
  return [E - d / 2, d, 1 - E - d / 2];
}
function raceInput() {
  const t = S.tour; if (!t || !S.standings.length || !S.me) return null;
  const id = p => String(p.fideId), rounds = t.rounds;
  let cur = rounds.findLastIndex(r => r.finished || r.ongoing);
  cur = Math.max(cur, rounds.findIndex(r => r.id === S.round?.id));
  const list = [...S.standings].sort((a, b) => b.score - a.score || (b.rating || 0) - (a.rating || 0)), top = list.slice(0, 80);
  if (!top.some(p => id(p) === HERO_ID)) { const me = list.find(p => id(p) === HERO_ID); if (!me) return null; top[79] = me; }
  const idx = new Map(top.map((p, i) => [id(p), i])), open = cur >= 0 && !rounds[cur].finished, pairs = [], used = new Set();
  if (open) for (const g of S.games.values()) {
    if (g.roundId !== rounds[cur].id) continue;
    const a = idx.get(g.white.fide), b = idx.get(g.black.fide), p = liveOdds(g);
    // The standings may already include a finished game, so check each player.
    const wait = i => i != null && top[i].played <= cur;
    for (const i of [a, b]) if (i != null) used.add(i);
    if (wait(a) && wait(b)) pairs.push({ a, b, p });
    else if (wait(a) || wait(b)) { // opponent outside the simulated field, or already counted
      const i = wait(a) ? a : b; top[i] = { ...top[i], score: top[i].score + (wait(a) ? p[0] : p[2]) + p[1] / 2 };
      if (top[i].score % .5) top[i].score = Math.round(top[i].score * 2) / 2;
    }
  }
  return {
    players: top.map(p => ({ name: p.name, elo: p.rating || 2400, score: p.score || 0 })), hero: idx.get(HERO_ID), pairs,
    pending: open ? top.map((_, i) => i).filter(i => !used.has(i) && top[i].played === cur) : [],
    rounds: rounds.length - cur - 1, mode: /stage 1/i.test(t.name) ? 'top4' : 'first', drawK: drawRate(),
  };
}
// Knockout stage: four-game matches, current score taken from Magnus's own games.
function raceKnockout() {
  const games = S.me?.games || [], last = games.find(x => !x.points) || games.at(-1); if (!last) return null; // later games may be listed already
  const pt = x => x === '1' ? 1 : x === '1/2' ? .5 : 0, opp = last.opponent, mine = S.me.rating || 2850;
  const cur = games.filter(x => x.opponent.fideId === opp.fideId), done = cur.filter(x => x.points);
  const nameOf = x => allRounds().find(r => r.id === x.round)?.name || '';
  const g = S.games.get(S.magnusId), final = /^final/i.test(nameOf(last));
  const E = b => 1 / (1 + 10 ** ((b - mine) / 400)), one = b => { const e = E(b), d = drawRate() * Math.min(e, 1 - e); return [e - d / 2, d, 1 - e - d / 2]; };
  const win = (me, them, first) => { // chance to win the match from this score
    if (me > 2 || them > 2) return me > them ? 1 : 0;
    if (me + them >= 4) return first ? first[0] + first[1] / 2 : E(opp.rating);
    const p = first || one(opp.rating); return p[0] * win(me + 1, them) + p[1] * win(me + .5, them + .5) + p[2] * win(me, them + 1);
  };
  const a = done.reduce((s, x) => s + pt(x.points), 0), b = done.length - a;
  const others = S.standings.filter(p => ![HERO_ID, String(opp.fideId)].includes(String(p.fideId))), avg = others.length ? others.reduce((s, p) => s + (p.rating || 2750), 0) / others.length : 2750;
  const after = final ? 1 : .5 + (E(avg) - .5) * 1.5;
  let first = null;
  if (!last.points && g?.id === last.id) { const p = liveOdds(g); first = heroColor(g) === 'w' ? p : [...p].reverse(); }
  const sudden = done.length > 4 ? pt(done.at(-1).points) : null; // a drawn sudden death goes to Black
  const pass = sudden != null ? (sudden === 1 || (sudden === .5 && last.color === 'black') ? 1 : 0) : win(a, b, first);
  const branch = (x, y) => a + b < 4 && pass > 0 && pass < 1 ? win(a + x, b + y) * after : null;
  const c = [branch(1, 0), branch(.5, .5), branch(0, 1)], pr = first || one(opp.rating);
  return { title: pass * after, match: { opp: opp.name, a, b, pass, stage: final ? 'final' : 'semifinal' }, cond: c[0] == null ? null : c.map((t, i) => ({ p: pr[i], title: t })) };
}
let raceWorker, raceSig = '', raceAt = 0, raceBusy = false;
function updateRace() {
  if (SHARED || raceBusy || Date.now() - raceAt < (isBlitz(S.games.get(S.magnusId)) ? 6000 : 12000)) return;
  if (/knockout/i.test(S.tour?.info.format || '')) { raceAt = Date.now(); S.race = raceKnockout(); return; }
  const input = raceInput(); if (!input) return;
  const sig = JSON.stringify([input.players.map(p => p.score), input.rounds, input.pairs.map(g => [g.a, g.b, ...g.p.map(x => Math.round(x * 25))])]);
  if (sig === raceSig) return;
  raceSig = sig; raceAt = Date.now(); raceBusy = true;
  input.n = Math.round(Math.max(1500, Math.min(4000, 28000 / (input.rounds + 1))));
  raceWorker ||= new Worker(URL.createObjectURL(new Blob([`onmessage = e => postMessage((${raceSim})(e.data))`], { type: 'text/javascript' })));
  raceWorker.onmessage = e => { raceBusy = false; S.race = { ...e.data, mode: input.mode, live: input.pairs.some(g => (g.a === input.hero || g.b === input.hero) && Math.max(...g.p) < 1) }; schedule(); };
  raceWorker.onerror = e => { raceBusy = false; console.error('title race', e.message); };
  raceWorker.postMessage(input);
}
const pct = x => x <= 0 ? '0%' : x < .01 ? '<1%' : x > .99 && x < 1 ? '>99%' : Math.round(x * 100) + '%';
function renderRace() {
  updateRace();
  const r = S.race; if (!r) { html('race', '<p class="muted">Simulating the rest of the event…</p>'); return; }
  const event = /blitz/i.test(S.tour.name) ? 'World Blitz Champion' : 'World Rapid Champion';
  const bar = (label, v, cls, extra = '') => `<li><span>${label}</span><div class="track"><i class="${cls}" style="width:${Math.max(.5, v * 100)}%"></i></div><b>${pct(v)}</b>${extra}</li>`;
  let h = `<div class="race-top"><strong>${pct(r.title)}</strong><span>chance that Magnus becomes ${event}</span></div>`;
  if (r.match) h += `<p>${esc(r.match.stage[0].toUpperCase() + r.match.stage.slice(1))} against ${esc(r.match.opp)}: ${r.match.a}–${r.match.b}. Chance to win the match: <b>${pct(r.match.pass)}</b></p>`;
  if (r.top4 != null) h += `<p>Reaches the top-four knockout: <b>${pct(r.top4)}</b></p>`;
  if (r.cond) h += `<h4>${r.live || r.match ? 'If this game ends in…' : 'If the next game ends in…'}</h4><ul class="bars">${['Win', 'Draw', 'Loss'].map((n, i) => bar(n, r.cond[i].title, 'hero-bg')).join('')}</ul>`;
  if (r.field) h += `<h4>Title favourites</h4><ul class="bars">${r.field.filter(p => p.title >= .005).map(p => bar(esc(short(p.name)), p.title, p.hero ? 'hero-bg' : 'rest')).join('')}</ul>`;
  h += `<p class="muted">An estimate${r.runs ? ` from ${r.runs.toLocaleString()} simulated finishes` : ''}, based on ratings, scores and live positions.${r.field ? ' Later pairings are guessed.' : ''}</p>`;
  html('race', h);
}

/* ───────── render ───────── */
let pending = false, lastRender = 0;
function schedule() {
  if (pending) return; pending = true;
  setTimeout(() => { pending = false; lastRender = Date.now(); render(); }, Math.max(0, (isBlitz(focusGame()) ? 120 : 200) - (Date.now() - lastRender)));
}
const html = (id, h) => { const el = $(id); if (el._h !== h) { el._h = h; el.innerHTML = h; return true; } };
function clockNow(g, c) {
  const last = g.plies.findLast(p => p.color === c && p.clk != null);
  let t = last ? last.clk : g.base; if (t == null) return null;
  const turn = fenAt(g, g.plies.length).split(' ')[1];
  if (!SHARED && g.result === '*' && turn === c && g.plies.length > 1) t -= (Date.now() - g.at) / 1000;
  return Math.max(0, t);
}
const fmtClock = t => t == null ? '–' : `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const bottomColor = g => { const h = heroColor(g); return S.flip ? (h === 'w' ? 'b' : 'w') : h; };

function render() {
  try {
    const g = focusGame();
    renderHeader(g);
    if (g) { analyseView(); renderBoard(g); renderAnalysis(g); renderCharts(g); renderMoves(g); lookupBook(g); checkAlerts(); }
    renderEvent();
  } catch (e) { console.error(e); }
}
function renderHeader(g) {
  const st = $('status'), mg = S.games.get(S.magnusId);
  const err = S.apiError || S.feedError;
  st.className = 'status' + (mg?.result === '*' && mg.plies.length && !err ? ' live' : '');
  st.textContent = err ? `Connection problem, retrying (${err})` : mg?.result === '*' && mg.plies.length ? 'Live' : S.nextGame ? (S.nextGame.startsAt > Date.now() ? `Next game ${timeOf(S.nextGame.startsAt)}` : 'Starting soon') : mg ? 'Between games' : 'Looking for the game…';
  if (SHARED) { st.className = 'status'; st.textContent = (mg?.result === '*' ? 'Not live: position at ' : 'Updated ') + timeOf(S.madeAt); }
  if (S.tour) $('event').textContent = `${S.tour.name.replace(/ \| Boards.*/, '').replace(/ \| /g, ', ')} · ${S.round?.name || ''} · ${S.tour.info.tc || ''} · ${S.tour.info.location || ''}`;
  $('follow').hidden = S.follow || !S.magnusId;
  if (g && !SHARED) {
    const e = evals.get(fenAt(g, g.plies.length)), h = heroColor(g);
    document.title = `${g.result === '*' ? (e ? fmtEval(e, h) : '') : g.result.replaceAll('1/2', '½')} ${nick(g.white)} – ${nick(g.black)}`.trim();
  }
}
function renderBoard(g) {
  const bottom = bottomColor(g), fen = S.preview?.fen || fenAt(g, S.ply);
  const last = S.preview ? S.preview.uci : S.ply ? g.plies[S.ply - 1].uci : '';
  const rows = fen.split(' ')[0].split('/').map(r => r.replace(/\d/g, n => ' '.repeat(n)));
  let h = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const r = bottom === 'w' ? y : 7 - y, f = bottom === 'w' ? x : 7 - x, p = rows[r][f], name = 'abcdefgh'[f] + (8 - r);
    const pc = p !== ' ' ? `<div class="pc" style="background-image:url(&quot;${pieceUrl((p === p.toUpperCase() ? 'w' : 'b') + p.toUpperCase())}&quot;)"></div>` : '';
    h += `<div class="sq${(r + f) % 2 ? ' d' : ''}${last && (last.slice(0, 2) === name || last.slice(2, 4) === name) ? ' hl' : ''}">${pc}${y === 7 ? `<small class="f">${name[0]}</small>` : ''}${x === 0 ? `<small class="r">${name[1]}</small>` : ''}</div>`;
  }
  const e = evals.get(fen), turn = fen.split(' ')[1], hero = heroColor(g);
  if (!S.preview && e?.best) h += arrows([e.best], bottom, turn === hero ? 'var(--hero)' : 'var(--opp)');
  html('board', h);
  $('board').setAttribute('role', 'img');
  $('board').setAttribute('aria-label', `Position after ${S.ply ? plyLabel(S.ply - 1) + ' ' + g.plies[S.ply - 1].san : 'the start'}: ${fen}`);
  $('board').classList.toggle('preview', !!S.preview);
  const cur = evals.get(fenAt(g, S.ply)), bar = $('evalbar');
  bar.classList.toggle('flip', S.flip);
  if (cur) { bar.firstChild.style.height = winFor(cur, hero) + '%'; bar.title = `${nick(side(g, hero))} ${fmtEval(cur, hero)}`; }
  for (const [el, c] of [['ptop', bottom === 'w' ? 'b' : 'w'], ['pbot', bottom]]) renderPlayer(el, g, c);
  $('golive').classList.toggle('on', S.atLive);
  $('golive').textContent = g.result === '*' ? 'Latest move' : 'Final position';
  const b = books.get(g.id); let o = [g.eco, g.opening].filter(Boolean).join(' ');
  if (b && !b.busy && !b.failed && b.ply && b.info && g.plies.length) {
    const k = Math.min(b.ply, g.plies.length) - 1, p = g.plies[k];
    o += `${o ? '. ' : ''}${b.ply >= g.plies.length ? 'Still in' : 'Followed'} master games ${b.ply >= g.plies.length ? 'at' : 'until'} ${plyLabel(k)} ${p.san} (${b.info.n.toLocaleString()} game${b.info.n === 1 ? '' : 's'}${b.info.n >= 10 ? `: White won ${Math.round(b.info.w * 100)}%, drew ${Math.round(b.info.d * 100)}%` : ''}).`;
  }
  $('opening').textContent = o;
}
const pieceUrl = n => SHARED ? self.PIECES[n] : `https://lichess1.org/assets/piece/cburnett/${n}.svg`;
function arrows(list, bottom, color) {
  const xy = s => { let f = s.charCodeAt(0) - 97, r = 8 - s[1]; if (bottom === 'b') { f = 7 - f; r = 7 - r; } return [f + .5, r + .5]; };
  return `<svg viewBox="0 0 8 8"><defs><marker id="ah" viewBox="0 0 4 4" refX="2" refY="2" markerWidth="3" markerHeight="3" orient="auto"><path d="M0 0L4 2L0 4z" fill="${color}"/></marker></defs>` + list.map(u => {
    const [a, b] = xy(u.slice(0, 2)), [c, d] = xy(u.slice(2, 4)), L = Math.hypot(c - a, d - b), k = (L - .3) / L;
    return `<line x1="${a}" y1="${b}" x2="${a + (c - a) * k}" y2="${b + (d - b) * k}" stroke="${color}" stroke-width=".15" stroke-linecap="round" opacity=".85" marker-end="url(#ah)"/>`;
  }).join('') + '</svg>';
}
function renderPlayer(el, g, c) {
  const p = side(g, c), hero = c === heroColor(g), ph = S.photos[p.fide]?.small, st = S.standings.find(x => String(x.fideId) === p.fide);
  const won = g.result === (c === 'w' ? '1-0' : '0-1') ? '1' : g.result === '1/2-1/2' ? '½' : g.result === '*' ? '' : '0';
  html(el, `${ph ? `<img src="${esc(ph)}" alt="">` : ''}<div class="n"><b><i class="key ${hero ? 'hero' : 'opp'}"></i>${esc(p.title || '')} ${esc(p.name)}</b><span class="muted">${p.elo || ''} · ${c === 'w' ? 'White' : 'Black'}${st && g.roundId === S.round?.id ? ` · ${st.score}/${st.played}, rank ${st.rank}` : ''}</span></div>${won ? `<strong>${won}</strong>` : ''}<div class="clock" data-c="${c}"></div>`);
  tickClock($(el).querySelector('.clock'), g);
}
function tickClock(el, g) {
  const c = el.dataset.c;
  let t;
  if (S.ply === g.plies.length) t = clockNow(g, c);
  else t = g.plies.slice(0, S.ply).findLast(p => p.color === c)?.clk ?? g.base;
  el.textContent = fmtClock(t);
  el.classList.toggle('low', t != null && t < lowTime(g));
  el.classList.toggle('on', g.result === '*' && fenAt(g, S.ply).split(' ')[1] === c);
}
setInterval(() => { const g = focusGame(); if (g) document.querySelectorAll('.clock').forEach(e => tickClock(e, g)); }, 250);

function material(fen, c) {
  const v = { p: 1, n: 3, b: 3, r: 5, q: 9 }; let s = 0;
  for (const ch of fen.split(' ')[0]) { const x = v[ch.toLowerCase()]; if (x) s += (ch === ch.toUpperCase() ? 1 : -1) * x; }
  return c === 'w' ? s : -s;
}
function renderAnalysis(g) {
  const hero = heroColor(g), H = nick(side(g, hero)), O = nick(side(g, hero === 'w' ? 'b' : 'w'));
  const fen = fenAt(g, S.ply), e = evals.get(fen), turn = fen.split(' ')[1], over = g.result !== '*' && S.ply === g.plies.length;
  $('score').textContent = e ? fmtEval(e, hero) : '…';
  $('score-note').textContent = `Plus means ${H} is better.${hero === 'b' ? ' TV graphics usually show the opposite sign when Magnus is Black.'.replace('Magnus', H) : ''}`;
  let v = S.engineError || (SHARED ? 'No engine analysis of this move' : 'Analysing…');
  if (e) {
    const x = e.mate != null ? 99 : Math.abs(e.cp) / 100, lead = winFor(e, hero) >= 50 ? H : O;
    v = x < 0.35 ? 'The position is balanced' : x < 0.8 ? `${lead} is slightly better` : x < 1.5 ? `${lead} is clearly better` : x < 4 ? `${lead} is winning` : `${lead} is completely winning`;
  }
  if (over) v = resultText(g);
  $('verdict').textContent = v;

  const wdl = e?.wdl || e?.lines?.[0]?.wdl; $('wdl').hidden = !wdl || over;
  if (wdl) {
    const [a, d, b] = (hero === 'w' ? wdl : [...wdl].reverse()).map(x => x / 10);
    html('wdl', `<i class="hero-bg" style="flex:${a}"></i><i class="d" style="flex:${d}"></i><i class="opp-bg" style="flex:${b}"></i>`);
    $('wdl').title = `Stockfish's own forecast with near-perfect play`;
    $('wdl').setAttribute('aria-label', `${H} wins ${Math.round(a)}%, draw ${Math.round(d)}%, ${O} wins ${Math.round(b)}%`);
    $('wdl')._t = `If both played like engines from here: ${H} wins ${Math.round(a)}%, draw ${Math.round(d)}%, ${O} wins ${Math.round(b)}%`;
  }
  const c = [];
  if (wdl && !over) c.push(esc($('wdl')._t) + '.');
  if (S.ply) {
    const i = S.ply - 1, p = g.plies[i], j = judge(g, i), who = nick(side(g, p.color));
    let t = `<b>${plyLabel(i)} ${esc(p.san)}</b> by ${esc(who)}`;
    if (j?.kind) {
      const best = j.before.best && sanLine(fenAt(g, i), [j.before.best])[0]?.san;
      t += ` was ${WORD[j.kind]}${best ? `; ${esc(best)} was stronger` : ''}. ${esc(H)} went from ${fmtEval(j.before, hero)} to ${fmtEval(j.after, hero)}`;
    } else if (j) t += j.best ? ` was the engine's first choice` : ' was fine';
    if (p.spent >= 45) t += `. It took ${fmtClock(p.spent)}`;
    c.push(t + '.');
  }
  if (e?.lines?.length > 1 && !over) {
    const gap = winFor(e.lines[0], turn) - winFor(e.lines[1], turn), m = sanLine(fen, e.lines[0].pv, 1)[0]?.san;
    if (gap >= 10 && m) c.push(`Critical moment: <b>${esc(m)}</b> is the only good move for ${esc(turn === hero ? H : O)}.`);
  }
  const th = threats.get(fen);
  if (th && !over) c.push(`If ${esc(turn === hero ? O : H)} could move again, the idea would be <b>${esc(th)}</b>.`);
  const mat = material(fen, hero);
  c.push(mat === 0 ? 'Material is level.' : `${esc(mat > 0 ? H : O)} is ahead by ${Math.abs(mat)} point${Math.abs(mat) === 1 ? '' : 's'} of material.`);
  if (S.ply === g.plies.length && g.result === '*' && g.plies.length > 3) {
    const a = g.plies.findLast(p => p.color === hero)?.clk, b = g.plies.findLast(p => p.color !== hero)?.clk;
    if (a != null && b != null) { const d = a - b; if (Math.abs(d) >= (g.base > 300 ? 60 : 20)) c.push(`${esc(d > 0 ? H : O)} was ${fmtClock(Math.abs(d))} up on the clock after the last moves.`); }
  }
  html('comment', c.map(x => `<li>${x}</li>`).join(''));

  $('engine-info').textContent = e?.depth ? `depth ${e.depth}${e.nps ? `, ${(e.nps / 1e6).toFixed(1)}M positions/s` : ''}` : '';
  const L = over && !e?.lines ? [] : e?.lines || [];
  S.pv = L.map(l => sanLine(fen, l.pv));
  html('lines', L.length ? L.map((l, k) => `<li><b>${fmtEval(l, hero)}</b><div class="pv">${S.pv[k].map((m, n) => `<span data-l="${k}" data-n="${n}">${numbered(fen, n)}${esc(m.san)}</span>`).join(' ')}</div></li>`).join('') : `<li><span></span><span class="muted">${over ? 'Game finished' : SHARED ? 'Full engine lines are kept for Magnus\'s games' : 'Calculating…'}</span></li>`);
}
function numbered(fen, n) {
  const f = fen.split(' '), k = (f[1] === 'b' ? 1 : 0) + n, no = +f[5] + (k >> 1);
  return k % 2 === 0 ? `${no}. ` : n === 0 ? `${no}… ` : '';
}

/* charts */
const charts = {};
function renderCharts(g) {
  const hero = heroColor(g), H = nick(side(g, hero)), O = nick(side(g, hero === 'w' ? 'b' : 'w'));
  $('evalchart-title').textContent = `${H}'s practical chances, move by move`;
  const N = Math.max(20, g.plies.length), box = $('evalchart'), W = box.clientWidth, Ht = 150, l = 34, r = 8, t = 8, b = 18;
  if (!W) return;
  const X = i => l + (W - l - r) * i / N, Y = v => t + (Ht - t - b) * (1 - v / 100);
  const pts = []; for (let i = 0; i <= g.plies.length; i++) { const e = evals.get(fenAt(g, i)); if (e) pts.push([i, winFor(e, hero)]); }
  const path = pts.map(([i, v], k) => `${k ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join('');
  const area = pts.length ? `${path}L${X(pts.at(-1)[0])} ${Y(50)}L${X(pts[0][0])} ${Y(50)}Z` : '';
  const xt = xTicks(N, X, Ht);
  const dots = g.plies.map((p, i) => { const j = judge(g, i), e = evals.get(p.fen); return j && (j.kind === 'b' || j.kind === 'm') ? `<circle cx="${X(i + 1)}" cy="${Y(winFor(e, hero))}" r="4.5" fill="${p.color === hero ? 'var(--hero)' : 'var(--opp)'}" stroke="var(--card)" stroke-width="2"/>` : ''; }).join('');
  html('evalchart', `<svg role="img" aria-label="Winning chances over the game"><defs><clipPath id="up"><rect x="0" y="0" width="${W}" height="${Y(50)}"/></clipPath><clipPath id="dn"><rect x="0" y="${Y(50)}" width="${W}" height="${Ht}"/></clipPath></defs>
    ${[0, 50, 100].map(v => `<line x1="${l}" x2="${W - r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)"/><text x="${l - 6}" y="${Y(v) + 4}" text-anchor="end">${v}%</text>`).join('')}${xt}
    <path d="${area}" fill="var(--hero)" opacity=".25" clip-path="url(#up)"/><path d="${area}" fill="var(--opp)" opacity=".25" clip-path="url(#dn)"/>
    <path d="${path}" fill="none" stroke="var(--hero)" stroke-width="2" clip-path="url(#up)"/><path d="${path}" fill="none" stroke="var(--opp)" stroke-width="2" clip-path="url(#dn)"/>
    ${dots}<line x1="${X(S.ply)}" x2="${X(S.ply)}" y1="${t}" y2="${Ht - b}" stroke="var(--ink)" stroke-dasharray="2 3"/>
    <text x="${l + 4}" y="${t + 11}">${esc(H)} better</text><text x="${l + 4}" y="${Ht - b - 5}">${esc(O)} better</text></svg>`);
  charts.evalchart = { l, r, N };

  const h2 = 120, ser = c => [[0, g.base], ...g.plies.map((p, i) => [i + 1, p.color === c ? p.clk : null])].filter(p => p[1] != null);
  const A = ser(hero), B = ser(hero === 'w' ? 'b' : 'w');
  const top = Math.max(60, ...A.map(p => p[1]), ...B.map(p => p[1])), r2 = 78, X2 = i => l + (W - l - r2) * i / N, Y2 = v => 8 + (h2 - 26) * (1 - v / top);
  const step = top > 600 ? 300 : top > 240 ? 120 : 60, ticks = []; for (let v = 0; v <= top; v += step) ticks.push(v);
  const line = (s, col) => `<path d="${s.map(([i, v], k) => `${k ? 'L' : 'M'}${X2(i).toFixed(1)} ${Y2(v).toFixed(1)}`).join('')}" fill="none" stroke="${col}" stroke-width="2"/>`;
  let ya = A.length ? Y2(A.at(-1)[1]) : 0, yb = B.length ? Y2(B.at(-1)[1]) : 0;
  if (Math.abs(ya - yb) < 13) { const m = (ya + yb) / 2, s = ya <= yb ? -1 : 1; ya = m + s * 6.5; yb = m - s * 6.5; }
  const lab = (s, y, n) => s.length ? `<text x="${X2(s.at(-1)[0]) + 7}" y="${y + 4}">${esc(n.slice(0, 11))}</text>` : '';
  html('clockchart', A.length + B.length ? `<svg role="img" aria-label="Clock time remaining">${ticks.map(v => `<line x1="${l}" x2="${W - r2}" y1="${Y2(v)}" y2="${Y2(v)}" stroke="var(--line)"/><text x="${l - 6}" y="${Y2(v) + 4}" text-anchor="end">${v / 60}m</text>`).join('')}${xTicks(N, X2, h2)}${line(B, 'var(--opp)')}${line(A, 'var(--hero)')}${lab(A, ya, H)}${lab(B, yb, O)}</svg>` : '<p class="muted">No clock data for this game</p>');
  charts.clockchart = { l, r: r2, N };
}
function xTicks(N, X, h) {
  const every = N > 160 ? 40 : N > 80 ? 20 : 10; let s = '';
  for (let i = every; i <= N; i += every) s += `<text x="${X(i)}" y="${h - 4}" text-anchor="middle">${i / 2}</text>`;
  return s;
}
for (const id of ['evalchart', 'clockchart']) {
  const at = ev => { const m = charts[id], g = focusGame(); if (!m || !g) return null; const b = $(id).getBoundingClientRect(); return Math.max(0, Math.min(g.plies.length, Math.round((ev.clientX - b.left - m.l) / (b.width - m.l - m.r) * m.N))); };
  $(id).addEventListener('pointermove', ev => {
    const i = at(ev), g = focusGame(); if (i == null) return;
    const hero = heroColor(g), p = g.plies[i - 1], e = evals.get(fenAt(g, i)), tip = $('tip');
    tip.textContent = [p ? `${plyLabel(i - 1)} ${p.san}` : 'Start', e && `${nick(side(g, hero))} ${fmtEval(e, hero)} (${Math.round(winFor(e, hero))}% practical chances)`, p?.clk != null && `${nick(side(g, p.color))}: ${fmtClock(p.clk)} left${p.spent != null ? `, spent ${fmtClock(p.spent)}` : ''}`].filter(Boolean).join('\n');
    tip.hidden = false; tip.style.left = Math.max(4, Math.min(innerWidth - tip.offsetWidth - 8, ev.clientX + 14)) + 'px'; tip.style.top = ev.clientY + 16 + 'px';
  });
  $(id).addEventListener('pointerleave', () => { $('tip').hidden = true; });
  $(id).addEventListener('click', ev => { const i = at(ev); if (i != null) goto(i); });
}

function renderMoves(g) {
  const hero = heroColor(g); let h = '';
  const moments = [];
  g.plies.forEach((p, i) => {
    if (i % 2 === 0) h += `<span class="muted">${(i >> 1) + 1}</span>`;
    const j = judge(g, i), e = evals.get(p.fen), gl = j?.kind ? `<span class="g ${j.kind}">${GLYPH[j.kind]}</span>` : '';
    h += `<button data-ply="${i + 1}" class="${S.ply === i + 1 ? 'cur' : ''}"><span>${esc(p.san)} ${gl}</span><em>${e ? fmtEval(e, hero) : ''}</em></button>`;
    if (j?.kind) moments.push([i, `${gl} <b>${plyLabel(i)} ${esc(p.san)}</b> ${esc(nick(side(g, p.color)))}, ${fmtEval(j.before, hero)} → ${fmtEval(j.after, hero)}`]);
    else if (p.spent >= (g.base > 300 ? 120 : 25)) moments.push([i, `<b>${plyLabel(i)} ${esc(p.san)}</b> ${esc(nick(side(g, p.color)))} thought for ${fmtClock(p.spent)}`]);
  });
  const el = $('moves');
  if (html('moves', h)) { const cur = el.querySelector('.cur'); if (cur) el.scrollTop = cur.offsetTop - el.offsetTop - el.clientHeight / 2; }
  html('moments', moments.length ? moments.reverse().map(([i, t]) => `<li><button data-ply="${i + 1}">${t}</button></li>`).join('') : '<li class="muted">No mistakes or long thinks so far</li>');

  const q = c => {
    const js = g.plies.map((p, i) => p.color === c ? judge(g, i) : null).filter(Boolean); if (!js.length) return null;
    const acc = js.reduce((s, j) => s + Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * j.drop) - 3.1669)), 0) / js.length;
    const n = k => js.filter(j => j.kind === k).length, sp = g.plies.filter(p => p.color === c && p.spent != null).map(p => p.spent);
    return { acc: acc.toFixed(1) + '%', best: Math.round(js.filter(j => j.best).length / js.length * 100) + '%', i: n('i'), m: n('m'), b: n('b'), avg: sp.length ? Math.round(sp.reduce((a, x) => a + x, 0) / sp.length) + 's' : '–', done: js.length };
  };
  const o = hero === 'w' ? 'b' : 'w', A = q(hero), B = q(o);
  html('quality', A && B ? `<table><tr><th></th><th class="num"><i class="key hero"></i>${esc(nick(side(g, hero)))}</th><th class="num"><i class="key opp"></i>${esc(nick(side(g, o)))}</th></tr>${[['Average move accuracy', 'acc'], ["Engine's first choice", 'best'], ['Inaccuracies', 'i'], ['Mistakes', 'm'], ['Blunders', 'b'], ['Average time per move', 'avg']].map(([n, k]) => `<tr><td>${n}</td><td class="num">${A[k]}</td><td class="num">${B[k]}</td></tr>`).join('')}</table>${A.done + B.done < g.plies.length ? `<p class="muted">Reviewed ${A.done + B.done} of ${g.plies.length} moves</p>` : ''}` : '<p class="muted">Appears once a few moves are reviewed</p>');
}

/* tournament column */
const timeOf = t => t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
const scoreOf = p => { const x = S.standings.find(s => String(s.fideId) === p.fide); return x?.score ?? 0; };
function rivalGames() {
  if (!S.round) return [];
  return [...S.games.values()].filter(g => g.roundId === S.round.id && !isMagnus(g)).sort((a, b) => scoreOf(b.white) + scoreOf(b.black) - scoreOf(a.white) - scoreOf(a.black)).slice(0, 8);
}
function renderEvent() {
  renderNext();
  renderStrip();
  renderRace();
  const me = S.me, rs = allRounds(), g = S.games.get(S.magnusId);
  if (me) {
    const lead = S.standings[0], perf = Object.values(me.performances || {})[0], diff = Object.values(me.ratingDiffs || {})[0];
    const total = S.tour?.rounds.length || 0;
    let h = `<div class="stats"><div><b>${me.score}/${me.played}</b>score</div><div><b>${me.rank}</b>rank</div><div><b>${lead ? (lead.score - me.score || 'Level') : '–'}</b>behind leader</div>${perf ? `<div><b>${perf.rating}</b>performance</div>` : ''}${diff != null ? `<div><b>${diff > 0 ? '+' : ''}${diff}</b>rating</div>` : ''}</div>`;
    if (g?.result === '*' && isMagnus(g)) {
      const c = heroColor(g), a = side(g, c).elo, b = side(g, c === 'w' ? 'b' : 'w').elo;
      if (a && b) h += `<p class="muted">On rating alone, Magnus was expected to score ${Math.round(100 / (1 + 10 ** ((b - a) / 400)))}% in this game.</p>`;
    }
    h += `<table><tr><th>Round</th><th>Opponent</th><th></th><th class="num">Result</th></tr>${(me.games || []).map(x => { const r = rs.find(r => r.id === x.round); return `<tr data-game="${esc(x.id)}" data-round="${esc(x.round)}" tabindex="0"><td>${esc(r?.name.replace('Round ', '') || '')}</td><td>${esc(short(x.opponent.name))} <span class="muted">${x.opponent.rating || ''}</span></td><td class="muted">${x.color === 'white' ? 'White' : 'Black'}</td><td class="num">${x.points ? x.points.replace('1/2', '½') : 'Playing'}</td></tr>`; }).join('')}</table>`;
    if (total > me.played) h += `<p class="muted">${total - me.played} of ${total} rounds left to score in. Click a game to replay it.</p>`;
    html('run', h);
  } else html('run', '<p class="muted">Loading…</p>');

  if (S.standings.length) {
    const top = S.standings.slice(0, 10), mine = S.standings.find(p => String(p.fideId) === HERO_ID);
    if (mine && !top.includes(mine)) top.push(mine);
    html('standings', `<table><tr><th></th><th>Player</th><th class="num">Points</th><th class="num">Played</th></tr>${top.map(p => `<tr class="${p === mine ? 'me' : ''}"><td>${p.rank}</td><td>${esc(p.name)} <span class="muted">${p.fed || ''} ${p.rating || ''}</span></td><td class="num">${p.score}</td><td class="num">${p.played}</td></tr>`).join('')}</table>`);
  } else html('standings', '<p class="muted">Loading…</p>');

  const rv = rivalGames();
  html('rivals', rv.length ? `<table><tr><th>White – Black</th><th>Move</th><th class="num">Eval</th><th></th></tr>${rv.map(r => { const e = evals.get(fenAt(r, r.plies.length)), live = r.result === '*'; return `<tr data-game="${esc(r.id)}" data-round="${esc(r.roundId)}" tabindex="0"><td>${esc(short(r.white.name))} <span class="muted">${scoreOf(r.white)}</span> – ${esc(short(r.black.name))} <span class="muted">${scoreOf(r.black)}</span></td><td>${Math.ceil(r.plies.length / 2)}</td><td class="num">${live ? (e ? fmtEval(e) : '…') : r.result.replaceAll('1/2', '½')}</td><td>${live && e ? `<div class="mini"><i style="width:${winWhite(e)}%"></i><u></u></div>` : ''}</td></tr>`; }).join('')}</table><p class="muted">Highest-scoring pairings this round. Here plus means White is better.</p>` : '<p class="muted">Shows when a round is on</p>');

  const seen = new Set(), sch = rs.filter(r => r.startsAt && !/31\+/.test(r.tour.name)).filter(r => !seen.has(r.id) && seen.add(r.id)).sort((a, b) => a.startsAt - b.startsAt);
  const i = Math.max(0, sch.findIndex(r => !r.finished) - 1);
  html('schedule', sch.slice(i, i + 9).map(r => `<li class="${r.finished ? 'done' : r.ongoing ? 'now' : ''}"><span>${esc(r.tour.name.split(' |')[0])}, ${esc(r.name)}${r.ongoing ? (SHARED ? ' (under way)' : ' (playing now)') : ''}</span><span>${new Date(r.startsAt).toLocaleDateString([], { weekday: 'short' })} ${timeOf(S.times[r.id] || r.startsAt)}</span></li>`).join('') || '<li class="muted">Loading…</li>');
}

/* ───────── input ───────── */
function goto(p) {
  const g = focusGame(); if (!g) return;
  S.ply = Math.max(0, Math.min(g.plies.length, p)); S.atLive = S.ply === g.plies.length; S.preview = null; analyseView(); render();
}
document.addEventListener('click', e => {
  const n = e.target.closest('[data-nav]')?.dataset.nav, p = e.target.closest('[data-ply]'), r = e.target.closest('[data-game]'), b = e.target.closest('[data-step]');
  if (b) stepBoard(+b.dataset.step); else if (n) nav(n); else if (p) goto(+p.dataset.ply); else if (r) openPast(r.dataset.round, r.dataset.game);
});
function nav(n) {
  if (n === 'first') goto(0); if (n === 'prev') goto(S.ply - 1); if (n === 'next') goto(S.ply + 1); if (n === 'live') goto(1e9);
  if (n === 'flip') { S.flip = !S.flip; render(); }
}
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.matches?.('select')) return;
  const n = { ArrowLeft: 'prev', ArrowRight: 'next', Home: 'first', End: 'live', f: 'flip' }[e.key];
  if (n) { e.preventDefault(); nav(n); }
  if (e.key === 'Enter' && e.target.matches?.('tr[data-game]')) openPast(e.target.dataset.round, e.target.dataset.game);
});
$('lines').addEventListener('pointerover', e => { const s = e.target.closest('span[data-l]'); if (s) { S.preview = S.pv?.[s.dataset.l]?.[s.dataset.n] || null; const g = focusGame(); if (g) renderBoard(g); } });
$('lines').addEventListener('pointerleave', () => { S.preview = null; const g = focusGame(); if (g) renderBoard(g); });
$('boardsel').onchange = e => { const g = boardList().find(x => x.id === e.target.value); e.target.blur(); if (g) openPast(g.roundId, g.id); };
$('follow').onclick = () => { wanted = null; if (!SHARED) stopFeed('side'); focus(S.magnusId, true); };
function paintAlerts() { $('alerts').textContent = S.alerts ? 'Alerts on' : 'Turn on alerts'; $('alerts').setAttribute('aria-pressed', S.alerts); }
$('alerts').onclick = async () => {
  S.alerts = !S.alerts; store.set('alerts', S.alerts ? '1' : ''); paintAlerts();
  if (S.alerts) { beep(); if ('Notification' in self && Notification.permission === 'default') await Notification.requestPermission(); }
};
S.alerts = store.get('alerts') === '1'; paintAlerts();
addEventListener('resize', schedule);

/* ───────── shared copy: export here, load there ───────── */
// Analyses every position of every Magnus game, then hands data.json to share/receive.mjs.
async function exportShare(sig = '', progress = {}) {
  const mine = [];
  for (const x of S.me?.games || []) { const g = await loadGame(x.round, x.id).catch(() => null); if (g) mine.push(g); }
  const mg = S.games.get(S.magnusId); if (mg && !mine.includes(mg)) mine.push(mg);
  const top = S.boards.find(b => b.roundId === S.round?.id);
  if (top?.games.some(x => !S.games.has(x.id))) { // not streamed since the page opened: fetch the round in one go
    await loadRound(top.roundId);
  }
  // Other boards: everything in Magnus's round, and the Norwegians wherever they play.
  const others = new Map([...S.games.values()].filter(g => g.roundId === S.round?.id && !isMagnus(g)).map(g => [g.id, g]));
  for (const x of boardList()) if ((isNor(x.white) || isNor(x.black)) && !others.has(x.id)) { const g = await loadGame(x.roundId, x.id).catch(() => null); if (g) others.set(x.id, g); }
  const fens = g => [g.startFen, ...g.plies.map(p => p.fen)];
  const last = [...others.values()].filter(g => g.plies.length).map(g => fens(g).at(-1));
  const todo = [...new Set([...last, ...mine.flatMap(fens)])].filter(f => !(evals.get(f)?.lines && evals.get(f).depth >= 14) && !new Chess(f).isGameOver());
  progress.total = todo.length; progress.done = 0;
  const crew = Array.from({ length: mg?.result === '*' ? 2 : Math.max(1, Math.min(6, cores >> 1)) }, () => new Engine(1, 16));
  await Promise.all(crew.map(async e => {
    for (let f; (f = todo.pop());) { await e.search({ fen: f, multipv: 3, go: 'depth 18 movetime 1500' }); progress.done++; }
    e.w.terminate();
  }));
  for (const g of mine) await lookupBook(g);
  const pack = f => { const e = evals.get(f); return e && { cp: e.cp, mate: e.mate, depth: e.depth, best: e.best, wdl: e.wdl, lines: e.lines?.map(l => ({ cp: l.cp, mate: l.mate, pv: l.pv.slice(0, 10) })) }; };
  const strip = ({ busy, ...b }) => b;
  const rec = (g, all) => ({ type: 'game', id: g.id, roundId: g.roundId, pgn: g.src, evals: (all ? fens(g) : fens(g).slice(-1)).map(f => pack(f) || null), threats: all ? fens(g).map(f => threats.get(f) || null) : undefined, book: all && books.has(g.id) ? strip(books.get(g.id)) : undefined });
  const rows = [
    { type: 'event', sig, madeAt: Date.now(), magnusId: S.magnusId, roundId: S.round?.id, tourId: S.tour.id, nextGame: S.nextGame, times: S.times, race: S.race, tours: S.tours.map(t => ({ id: t.id, name: t.name, info: t.info, rounds: t.rounds.map(({ id, name, startsAt, finished, ongoing }) => ({ id, name, startsAt, finished, ongoing })) })), me: S.me },
    { type: 'standings', rows: S.standings.map(({ rank, name, fed, rating, score, played, fideId }) => ({ rank, name, fed, rating, score, played, fideId })) },
    ...mine.map(g => rec(g, true)), ...[...others.values()].map(g => rec(g, false)),
    { type: 'boards', nor: S.nor, lists: S.boards.map(b => ({ ...b, games: b.games.filter(g => others.has(g.id) || mine.some(m => m.id === g.id)) })).filter(b => b.games.length || b.next) },
  ];
  const r = await fetch('/share', { method: 'POST', body: '[\n' + rows.map(x => JSON.stringify(x)).join(',\n') + '\n]\n' });
  progress.saved = r.ok; return progress;
}
// Refreshes data.json when Magnus's next opponent is known, when his game ends, when the round is complete, and every ten minutes during a rapid game.
let shareSeen = '', shareBusy = false;
async function autoShare() {
  const g = S.games.get(S.magnusId); if (shareBusy || !g || !S.tour || !S.boards.length || S.apiError) return;
  const done = S.tour.rounds.find(r => r.id === g.roundId)?.finished;
  const fresh = g.result === '*' && !g.plies.length, nx = 'next ' + S.nextGame?.id + (S.nextGame?.startsAt ? '' : S.nextGame?.game); // paired, not started
  if (fresh ? !S.nextGame?.opp : g.result === '*' && isBlitz(g)) return;
  const sig = g.id + (fresh ? ':' + nx : g.result === '*' ? ':live' + Math.floor(Date.now() / 600000) : ':' + g.result + (done ? ':round' : '') + (S.nextGame?.opp ? ':' + nx : ''));
  if (fresh && sig !== shareSeen && shareSeen.includes(nx)) return; // this pairing has been shared already
  if (sig !== shareSeen) { shareSeen = sig; return; } // wait one more turn, so the standings catch up
  shareBusy = true;
  try { if (await (await fetch('/share-claim', { method: 'POST', body: sig })).text() === 'yes') await exportShare(sig); }
  catch (e) { console.warn('share', e); }
  shareBusy = false;
}
// The last export doubles as a cache, so finished games open fully analysed.
async function loadSeed() {
  const res = await fetch('data.json'); if (!res.ok) return;
  for (const x of await res.json()) if (x.type === 'game') {
    const g = parsePgn(x.pgn), fens = [g.startFen, ...g.plies.map(p => p.fen)], at = fens.length - x.evals.length;
    x.evals.forEach((e, i) => { if (e?.lines && !(evals.get(fens[at + i])?.lines)) evals.set(fens[at + i], e); });
    if (g.result === '*') continue;
    x.threats?.forEach((t, i) => threats.set(fens[i], t));
    if (x.book) books.set(x.id, x.book);
    if (isMagnus(g) && !S.games.has(x.id)) S.games.set(x.id, Object.assign(g, { id: x.id, roundId: x.roundId, at: Date.now(), liveFrom: 1e9, announced: new Set() }));
  }
}
// Reload by itself when the dashboard's own files change, staying on the same board.
let codeSeen = null;
async function checkCode() {
  try {
    const now = (await Promise.all(['./', 'app.js', 'style.css'].map(async u => { const r = await fetch(u, { cache: 'no-cache' }); if (!r.ok) throw 0; return r.text(); }))).join('');
    if (codeSeen !== null && now !== codeSeen) {
      const g = focusGame();
      if (g && !S.follow) sessionStorage.setItem('view', JSON.stringify([g.roundId, g.id]));
      location.reload();
    }
    codeSeen = now;
  } catch {} // server restarting: try again next time
}
async function loadShared() {
  const rows = await (await fetch('data.json')).json();
  for (const x of rows) {
    if (x.type === 'event') {
      Object.assign(S, { madeAt: x.madeAt, magnusId: x.magnusId, tours: x.tours, nextGame: x.nextGame, times: x.times || {}, me: x.me, race: x.race });
      S.tour = x.tours.find(t => t.id === x.tourId); S.round = S.tour.rounds.find(r => r.id === x.roundId) || null;
    } else if (x.type === 'standings') S.standings = x.rows;
    else if (x.type === 'boards') { S.nor = x.nor; S.boards = x.lists; }
    else {
      const g = parsePgn(x.pgn), fens = [g.startFen, ...g.plies.map(p => p.fen)], at = fens.length - x.evals.length;
      Object.assign(g, { id: x.id, roundId: x.roundId, at: x.madeAt, liveFrom: 1e9, announced: new Set() });
      x.evals.forEach((e, i) => { if (e) evals.set(fens[at + i], e); });
      x.threats?.forEach((t, i) => threats.set(fens[i], t));
      if (x.book) books.set(x.id, x.book);
      S.games.set(x.id, g);
    }
  }
  focus(S.magnusId, true);
  // A new version reloads the page for everyone: put people back on the board they were watching.
  const hot = self.claude?.hot;
  hot?.snapshot?.(() => ({ game: S.follow ? null : S.focus, ply: S.atLive ? null : S.ply }));
  hot?.ready?.(d => { if (d?.game && S.games.has(d.game)) focus(d.game, false); if (d?.ply != null) goto(d.ply); });
}

self.__magnus = { S, evals, books, threats, parsePgn, judge, refresh, exportShare, autoShare, raceInput, raceKnockout, raceSim }; // handy in the console
if (SHARED) loadShared().catch(e => { $('event').textContent = 'The game data did not load. Reload the page to try again.'; console.error(e); });
else {
  await loadSeed().catch(() => {});
  try { const v = JSON.parse(sessionStorage.getItem('view')); sessionStorage.removeItem('view'); if (v) { S.follow = false; openPast(...v); } } catch {}
  setInterval(checkCode, HOSTED ? 300000 : 20000); checkCode(); if (!HOSTED) setInterval(autoShare, 30000);
  refreshLoop(); backgroundLoop(sideEngine, nextReviewJob); backgroundLoop(scoutEngine, nextRivalJob);
}
// A photo that will not load leaves no broken-image icon.
document.addEventListener('error', e => { if (e.target.matches?.('.player img')) e.target.style.visibility = 'hidden'; }, true);
