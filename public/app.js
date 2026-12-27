const $ = id => document.getElementById(id);
const root = '/api/matches/demo';
const backendOrigin = globalThis.KRIKBUZZ_BACKEND_ORIGIN || location.origin;
const snapshotKey = 'krikbuzz-scorecard-v1';
const teamNames = { IND: 'India', AUS: 'Australia' };
const make = (tag, value, className) => {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
};
const empty = message => make('p', message, 'empty');
const icon = name => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
};

let seq = 0;
let balls = [];
let scorecard = null;
let prediction = null;
let leaderboard = [];
let chat = [];
let summary = null;
let user = null;
let token = localStorage.getItem('krikbuzz-token');
let picks = new Map();
let socket;
let retry;
let retryDelay = 600;
let connected = false;
let loaded = false;
let rendering = false;
const pendingCommentary = new Map();
let predictionBusy = false;
let restoringSession = false;
let pickMessage = '';
let activeTarget = '';
let pendingPick = null;
let cachedSeq = -1;
let wicketAlerts = localStorage.getItem('krikbuzz-wickets') === 'yes';

async function api(path, { method = 'GET', data, auth = true } = {}) {
  const headers = {};
  if (data) headers['Content-Type'] = 'application/json';
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(new URL(path, backendOrigin), { method, headers, body: data ? JSON.stringify(data) : undefined });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || 'Something went wrong. Try again.');
    error.status = response.status;
    throw error;
  }
  return result;
}

const targetKey = target => target ? `${target.innings}/${target.over}` : '';
const inningsLabel = number => number % 2 ? '1st innings' : '2nd innings';
const markClass = mark => mark === 'W' ? 'wicket' : ['4', '6'].includes(mark) ? 'boundary' : /Wd|Nb/.test(mark) ? 'extra' : '';

function ballChip(mark) {
  const chip = make('span', mark, `ball-chip ${markClass(mark)}`);
  chip.setAttribute('aria-label', mark === '•' ? 'Dot ball' : mark === 'W' ? 'Wicket' : mark === 'Wd' ? 'Wide' : mark.startsWith('Nb') ? 'No-ball' : `${mark} runs`);
  return chip;
}

function connection(state) {
  connected = state === 'live';
  const labels = { live: 'Connected', catching: 'Catching up', offline: 'Reconnecting' };
  $('connection').lastElementChild.textContent = labels[state];
  $('connection').className = `connection ${state === 'live' ? 'is-live' : state === 'offline' ? 'is-offline' : ''}`;
  $('match-status').hidden = state !== 'offline';
  $('match-status').textContent = loaded
    ? 'Live connection lost. Showing the last available score while we reconnect.'
    : 'The match is temporarily unavailable. Reconnecting…';
  document.querySelector('.live-feed').replaceChildren(make('i'), document.createTextNode(state === 'live' ? ' Live feed' : state === 'catching' ? ' Catching up' : ' Last update'));
  const broadcast = document.querySelector('.on-air');
  broadcast.dataset.state = state;
  broadcast.replaceChildren(make('i'), document.createTextNode(state === 'live' ? 'Simulation live' : state === 'catching' ? 'Syncing demo' : 'Demo offline'));
  scheduleRender();
}

function renderHero() {
  const ball = balls.at(-1);
  const score = ball?.score ?? scorecard?.score;
  if (!score) return;
  $('innings-label').textContent = `${inningsLabel(score.innings)}${score.ended ? ' complete' : ''}`;
  for (const code of Object.keys(teamNames)) {
    const current = code === score.batting;
    const data = current ? score : score.firstInnings;
    const tile = $(`team-${code}`);
    tile.classList.toggle('active', current);
    $(`score-${code}`).classList.toggle('muted-score', !data);
    $(`score-${code}`).textContent = data ? `${data.runs}/${data.wickets}` : '—';
    $(`note-${code}`).textContent = data ? `${data.overs} / 20 overs` : 'Yet to bat';
  }
  $('pace').textContent = score.runRate.toFixed(2);
  $('chase').hidden = score.target === null;
  if (score.target !== null) {
    const needed = score.target - score.runs;
    $('chase').textContent = score.ended
      ? (needed <= 0 ? `${score.batting} won by ${10 - score.wickets} wickets` : needed === 1 ? 'Match tied' : `${score.bowling} won by ${needed - 1} runs`)
      : `${Math.max(0, needed)} needed off ${120 - score.legalBalls} balls`;
  }
  $('recent').replaceChildren(...(ball?.recent ?? []).map(item => ballChip(item.mark)));
}

function ballTitle(ball) {
  if (ball.wicket) return 'Wicket';
  if (ball.extra === 'wide') return 'Wide';
  if (ball.extra === 'no-ball') return 'No-ball';
  if (ball.batRuns === 4) return 'Four!';
  if (ball.batRuns === 6) return 'Six!';
  return ball.runs ? `${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'}` : 'Dot ball';
}

function renderFeed() {
  if (!balls.length) {
    $('feed').replaceChildren(empty(loaded ? 'Waiting for the first delivery.' : 'Loading deliveries…'));
    return;
  }
  const fragment = document.createDocumentFragment();
  const visible = balls.slice(-12).reverse();
  for (const [index, ball] of visible.entries()) {
    const row = make('article', undefined, 'feed-row');
    row.dataset.seq = ball.seq;
    row.dataset.moment = markClass(ball.mark);
    if (index === 0) row.classList.add('is-latest');
    else if (ball.innings !== visible[index - 1].innings || ball.over !== visible[index - 1].over) row.classList.add('over-break');
    const label = make('span', ball.label, 'ball-index');
    label.title = `Innings ${ball.innings}, delivery ${ball.seq}`;
    const detail = make('div');
    const titleClass = ball.wicket ? 'dismissal' : [4, 6].includes(ball.batRuns) ? 'emphasis' : '';
    detail.append(make('strong', ballTitle(ball), `ball-title ${titleClass}`), make('p', ball.commentary ?? `${ball.bowler} to ${ball.batter}.`, 'ball-copy'));
    row.append(label, ballChip(ball.mark), detail);
    fragment.append(row);
  }
  $('feed').replaceChildren(fragment);
}

function makeTable(caption, headers, rows) {
  const table = make('table');
  table.append(make('caption', caption));
  const heading = table.createTHead().insertRow();
  for (const text of headers) {
    const cell = make('th', text);
    cell.scope = 'col';
    heading.append(cell);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    row.forEach(value => tr.append(make('td', value)));
  }
  return table;
}

function renderScorecard() {
  if (!scorecard?.score) return;
  const { score, batters, bowlers } = scorecard;
  $('score-team').textContent = `${teamNames[score.batting]} · ${inningsLabel(score.innings)}`;
  const batting = makeTable('Batting', ['Batter', 'R', 'B', '4s', '6s'], batters.map(batter => [
    `${batter.name}${batter.out ? ' · out' : scorecard.crease?.map(index => batters[index]?.name).includes(batter.name) && !score.ended ? ' *' : ''}`,
    batter.runs, batter.balls, batter.fours, batter.sixes
  ]));
  const bowling = makeTable('Bowling', ['Bowler', 'O', 'R', 'W'], bowlers.map(bowler => [
    bowler.name, `${Math.floor(bowler.legalBalls / 6)}.${bowler.legalBalls % 6}`, bowler.runs, bowler.wickets
  ]));
  $('scorecard').replaceChildren(batting, bowling, make('p', `Extras ${score.extras}`));
}

function renderPrediction() {
  const key = targetKey(prediction);
  if (key !== activeTarget) {
    activeTarget = key;
    const chosen = $('prediction-form').querySelector('input:checked');
    if (chosen) chosen.checked = false;
  }
  const pick = picks.get(key);
  $('prediction-label').textContent = prediction ? `Over ${prediction.over} · ${inningsLabel(prediction.innings)}` : 'Waiting for the next over';
  const button = $('predict-button');
  button.disabled = !prediction || !connected || predictionBusy || Boolean(pick);
  button.replaceChildren(document.createTextNode(pick ? 'Prediction locked' : predictionBusy ? 'Saving…' : 'Lock prediction'), icon('i-arrow'));
  for (const radio of $('prediction-form').elements.bucket) {
    radio.disabled = Boolean(pick) || predictionBusy;
    if (pick) radio.checked = radio.value === pick.bucket;
  }
  $('prediction-status').textContent = pick ? `Your pick is ${pick.bucket} runs.` : pickMessage;
}

function renderLeaderboard() {
  const target = $('leaderboard');
  if (!leaderboard.length) {
    target.replaceChildren(empty('Scores appear after the first predictions settle.'));
    return;
  }
  target.replaceChildren(...leaderboard.map(player => {
    const row = make('div', undefined, 'rank-row');
    row.append(make('span', `#${player.rank}`), make('strong', player.name), make('span', `${player.points} pts`));
    return row;
  }));
}

function renderChat(reset = false) {
  const log = $('chat-log');
  if (reset) log.replaceChildren();
  if (!chat.length) {
    if (!log.childElementCount) log.append(empty('No messages yet. Start the conversation.'));
    return;
  }
  log.querySelector('.empty')?.remove();
  const known = Number(log.lastElementChild?.dataset.id ?? 0);
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 45;
  for (const message of chat.filter(item => item.id > known)) {
    const line = make('div', undefined, 'chat-line');
    line.dataset.id = message.id;
    const timestamp = new Date(message.at);
    const time = make('time', timestamp.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    time.dateTime = timestamp.toISOString();
    line.append(make('strong', message.name), time, make('p', message.text));
    log.append(line);
  }
  while (log.childElementCount > 50) log.firstElementChild.remove();
  if (atBottom || reset) log.scrollTop = log.scrollHeight;
}

function renderSummary() {
  $('summary-card').hidden = !summary;
  if (!summary) return;
  $('summary-title').textContent = `Match ${Math.ceil(summary.innings / 2)} · ${inningsLabel(summary.innings)}`;
  $('summary').replaceChildren(...summary.highlights.map(line => make('li', line)));
}

function scheduleRender() {
  if (rendering) return;
  rendering = true;
  requestAnimationFrame(() => {
    rendering = false;
    renderHero();
    renderFeed();
    if (connected) cacheScorecard();
    renderPrediction();
    if (!$('score-panel').hidden) renderScorecard();
  });
}

function cacheScorecard() {
  if (!scorecard || !balls.length || scorecard.score.innings !== balls.at(-1).innings || cachedSeq === seq) return;
  cachedSeq = seq;
  const publicSnapshot = { seq, balls, scorecard, prediction, leaderboard, chat: [], summary };
  try { localStorage.setItem(snapshotKey, JSON.stringify(publicSnapshot)); } catch { /* Storage may be unavailable. */ }
  navigator.serviceWorker?.ready.then(registration => registration.active?.postMessage({
    type: 'save-scorecard', snapshot: publicSnapshot
  })).catch(() => {});
}

function snapshot(data) {
  loaded = true;
  seq = data.seq;
  balls = data.balls;
  scorecard = data.scorecard;
  prediction = data.prediction;
  leaderboard = data.leaderboard;
  chat = data.chat;
  summary = data.summary;
  renderLeaderboard();
  renderChat(true);
  renderSummary();
  scheduleRender();
}

function receiveBall(ball) {
  if (ball.seq <= seq) return;
  if (ball.seq !== seq + 1) {
    socket.close(4000, 'Sequence gap');
    return;
  }
  if (pendingCommentary.has(ball.seq)) {
    Object.assign(ball, pendingCommentary.get(ball.seq));
    pendingCommentary.delete(ball.seq);
  }
  seq = ball.seq;
  balls = [...balls.slice(-23), ball];
  if (prediction?.innings !== ball.nextPrediction.innings || prediction?.over !== ball.nextPrediction.over) pickMessage = '';
  prediction = ball.nextPrediction;
  if (scorecard?.score.innings === ball.innings && ball.battingLine) {
    scorecard.score = ball.score;
    scorecard.batters = scorecard.batters.map(item => item.name === ball.battingLine.name ? ball.battingLine : item);
    const figures = scorecard.bowlers.findIndex(item => item.name === ball.figures.name);
    if (figures < 0) scorecard.bowlers.push(ball.figures);
    else scorecard.bowlers[figures] = ball.figures;
    scorecard.crease = ball.crease.map(batter => scorecard.batters.findIndex(item => item.name === batter.name));
  } else if (connected) {
    refreshScorecard().catch(() => {});
  }
  if (connected && ball.overResult !== null && user) refreshPicks().catch(() => {});
  if (connected && ball.wicket && wicketAlerts && Notification.permission === 'granted') {
    navigator.serviceWorker?.ready.then(registration => registration.showNotification('Wicket · Krikbuzz Live', {
      body: `${ball.batter} is out. ${ball.score.batting} ${ball.score.runs}/${ball.score.wickets}.`,
      icon: '/icon.png', tag: `wicket-${ball.seq}`
    })).catch(() => {});
  }
  scheduleRender();
}

async function refreshScorecard() {
  const data = await api(root, { auth: false });
  if (data.seq === seq) {
    scorecard = data.scorecard;
    scheduleRender();
  }
}

function connect() {
  clearTimeout(retry);
  if (socket && socket.readyState < WebSocket.CLOSING) return;
  const websocketUrl = new URL('/ws', backendOrigin);
  websocketUrl.protocol = websocketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  websocketUrl.searchParams.set('matchId', 'demo');
  websocketUrl.searchParams.set('since', seq);
  const current = new WebSocket(websocketUrl);
  socket = current;
  let readyTimer = setTimeout(() => current.close(), 12_000);
  current.addEventListener('open', () => connection('catching'));
  current.addEventListener('message', async ({ data }) => {
    if (socket !== current) return;
    const event = JSON.parse(data);
    if (event.type === 'ball') receiveBall(event);
    else if (event.type === 'commentary') {
      const ball = balls.find(item => item.seq === event.seq);
      const update = { commentary: event.commentary, commentarySource: event.commentarySource };
      if (ball) Object.assign(ball, update);
      else if (event.seq > seq && pendingCommentary.size < 100) pendingCommentary.set(event.seq, update);
      scheduleRender();
    } else if (event.type === 'ready') {
      clearTimeout(readyTimer);
      if (event.seq !== seq) {
        try {
          const data = await api(root, { auth: false });
          if (socket === current) snapshot(data);
        } catch { /* The next reconnect fetches the current state. */ }
        current.close();
        return;
      }
      loaded = true;
      retryDelay = 600;
      scorecard = event.scorecard;
      for (const line of event.commentary ?? []) {
        const ball = balls.find(item => item.seq === line.seq);
        if (ball) Object.assign(ball, line);
      }
      prediction = event.prediction;
      leaderboard = event.leaderboard;
      chat = event.chat;
      summary = event.summary;
      renderLeaderboard();
      renderChat(true);
      renderSummary();
      connection('live');
      if (user) refreshPicks().catch(() => {});
      else restoreSession();
    } else if (event.type === 'chat') {
      if (!chat.some(message => message.id === event.message.id)) chat = [...chat.slice(-49), event.message];
      renderChat();
    } else if (event.type === 'leaderboard') {
      leaderboard = event.leaderboard;
      renderLeaderboard();
    } else if (event.type === 'summary') {
      summary = event.summary;
      renderSummary();
    }
  });
  current.addEventListener('close', () => {
    clearTimeout(readyTimer);
    if (socket !== current) return;
    connection('offline');
    retry = setTimeout(connect, retryDelay);
    retryDelay = Math.min(8000, retryDelay * 2);
  });
}

function applyUser(nextUser, nextToken) {
  user = nextUser;
  token = nextToken;
  if (token) localStorage.setItem('krikbuzz-token', token);
  else localStorage.removeItem('krikbuzz-token');
  const control = $('auth-open');
  control.textContent = user ? 'Sign out' : 'Sign in';
  control.title = user ? `Signed in as ${user.name}` : '';
  if (!user) picks.clear();
  renderPrediction();
}

async function refreshPicks() {
  const heldToken = token;
  const { predictions } = await api(`${root}/predictions`);
  if (heldToken !== token) return;
  picks = new Map(predictions.map(pick => [targetKey(pick), pick]));
  renderPrediction();
}

let signingUp = false;
function setAuthMode(signup) {
  signingUp = signup;
  $('auth-title').textContent = signup ? 'Create an account' : 'Sign in';
  $('auth-submit').textContent = signup ? 'Create account' : 'Sign in';
  $('auth-switch').textContent = signup ? 'Already a fan? Sign in' : 'Create an account';
  $('name-label').hidden = !signup;
  $('auth-form').elements.name.required = signup;
  $('auth-form').elements.password.autocomplete = signup ? 'new-password' : 'current-password';
  $('auth-status').textContent = '';
}
function openAuth() {
  setAuthMode(false);
  $('auth-dialog').showModal();
}
$('auth-open').addEventListener('click', async () => {
  if (!user) return openAuth();
  try {
    await api('/api/auth/logout', { method: 'POST' });
    applyUser(null, null);
  } catch {
    $('auth-open').title = 'Could not sign out. Try again.';
    $('chat-status').textContent = 'Could not sign out. Try again when connected.';
  }
});
$('auth-close').addEventListener('click', () => $('auth-dialog').close());
$('auth-dialog').addEventListener('close', () => { pendingPick = null; });
$('auth-switch').addEventListener('click', () => setAuthMode(!signingUp));
$('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('auth-submit').disabled = true;
  $('auth-status').textContent = signingUp ? 'Creating your account…' : 'Signing in…';
  try {
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const result = await api(`/api/auth/${signingUp ? 'signup' : 'login'}`, { method: 'POST', data, auth: false });
    const savedPick = pendingPick;
    applyUser(result.user, result.token);
    $('auth-dialog').close();
    $('auth-form').reset();
    if (savedPick) await submitPrediction(savedPick.target, savedPick.bucket);
    await refreshPicks();
  } catch (error) {
    $('auth-status').textContent = error.message;
  } finally {
    $('auth-submit').disabled = false;
  }
});

async function submitPrediction(target, bucket) {
  predictionBusy = true;
  pickMessage = '';
  renderPrediction();
  try {
    const { prediction: saved } = await api(`${root}/predictions`, { method: 'POST', data: { ...target, bucket } });
    picks.set(targetKey(saved), saved);
    if (targetKey(target) !== targetKey(prediction)) pickMessage = `Saved ${saved.bucket} runs for over ${saved.over}.`;
  } catch (error) {
    pickMessage = error.message;
    if (error.status === 401) {
      applyUser(null, null);
      openAuth();
    }
  } finally {
    predictionBusy = false;
    renderPrediction();
  }
}

$('prediction-form').addEventListener('submit', event => {
  event.preventDefault();
  const bucket = new FormData(event.currentTarget).get('bucket');
  if (!prediction || !bucket) return;
  if (!user) {
    pendingPick = { target: { ...prediction }, bucket };
    return openAuth();
  }
  submitPrediction(prediction, bucket);
});

$('chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!user) return openAuth();
  const form = event.currentTarget;
  const button = form.querySelector('button');
  button.disabled = true;
  $('chat-status').textContent = 'Sending…';
  try {
    const { message } = await api(`${root}/chat`, { method: 'POST', data: { text: $('chat-input').value } });
    if (!chat.some(entry => entry.id === message.id)) {
      chat = [...chat, message].sort((a, b) => a.id - b.id).slice(-50);
      renderChat(true);
    }
    form.reset();
    $('chat-status').textContent = '';
  } catch (error) {
    $('chat-status').textContent = error.message;
    if (error.status === 401) {
      applyUser(null, null);
      openAuth();
    }
  } finally { button.disabled = false; }
});

async function ask(question) {
  if ($('ask-send').disabled) return;
  $('ask-send').disabled = true;
  $('answer').hidden = false;
  $('answer').textContent = 'Checking the live scorecard…';
  try {
    const data = await api(`${root}/ask`, { method: 'POST', data: { question }, auth: false });
    $('answer').textContent = data.answer;
  } catch (error) {
    $('answer').textContent = error.message;
  } finally { $('ask-send').disabled = false; }
}
$('ask-form').addEventListener('submit', event => {
  event.preventDefault();
  ask($('ask-input').value);
});
for (const button of document.querySelectorAll('.suggestion')) button.addEventListener('click', () => {
  $('ask-input').value = button.textContent;
  ask(button.textContent);
});

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Recognition) {
  $('voice').hidden = false;
  $('voice').addEventListener('click', () => {
    const speech = new Recognition();
    speech.lang = 'en-IN';
    speech.onresult = event => {
      $('ask-input').value = event.results[0][0].transcript;
      ask($('ask-input').value);
    };
    speech.onerror = () => {
      $('answer').hidden = false;
      $('answer').textContent = 'Voice input is unavailable. You can type your question.';
    };
    speech.onend = () => { $('voice').disabled = false; };
    $('voice').disabled = true;
    try { speech.start(); }
    catch { speech.onerror(); speech.onend(); }
  });
}

function renderAlerts() {
  $('alerts').setAttribute('aria-pressed', String(wicketAlerts));
  $('alerts').setAttribute('aria-label', wicketAlerts ? 'Disable wicket alerts' : 'Enable wicket alerts');
}
if ('Notification' in window && 'serviceWorker' in navigator) {
  $('alerts').hidden = false;
  renderAlerts();
  $('alerts').addEventListener('click', async () => {
    if (wicketAlerts) wicketAlerts = false;
    else {
      const permission = await Notification.requestPermission();
      wicketAlerts = permission === 'granted';
      if (!wicketAlerts) $('alerts').title = 'Notifications are unavailable. Check your browser permissions.';
    }
    localStorage.setItem('krikbuzz-wickets', wicketAlerts ? 'yes' : 'no');
    renderAlerts();
  });
}

let openDrawerName = null;
let lastDrawerTrigger = null;
const drawerTriggers = () => [...document.querySelectorAll('[data-drawer-open]')];

function setDrawerState(name, trigger) {
  for (const button of drawerTriggers()) {
    button.setAttribute('aria-expanded', String(button.dataset.drawerOpen === name));
  }
  for (const drawer of document.querySelectorAll('.drawer')) {
    drawer.hidden = drawer.id !== `drawer-${name}`;
  }
  $('drawer-backdrop').hidden = !name;
  openDrawerName = name;
  if (name) {
    lastDrawerTrigger = trigger ?? document.activeElement;
    document.body.style.overflow = 'hidden';
    const target = $(`drawer-${name}`);
    (target.querySelector('input:not([type="radio"]), button[data-drawer-close]') ?? target).focus();
  } else {
    document.body.style.overflow = '';
    if (lastDrawerTrigger?.focus) lastDrawerTrigger.focus();
    lastDrawerTrigger = null;
  }
}

for (const button of drawerTriggers()) {
  button.addEventListener('click', () => {
    const next = button.dataset.drawerOpen;
    setDrawerState(openDrawerName === next ? null : next, button);
  });
}
for (const button of document.querySelectorAll('[data-drawer-close]')) {
  button.addEventListener('click', () => setDrawerState(null));
}
$('drawer-backdrop').addEventListener('click', () => setDrawerState(null));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && openDrawerName && !$('auth-dialog').open) setDrawerState(null);
});

const tabs = [$('tab-feed'), $('tab-score')];
function selectTab(tab) {
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    $(item.getAttribute('aria-controls')).hidden = !selected;
  }
  if (tab === $('tab-score')) renderScorecard();
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[1 - index];
    selectTab(next);
    next.focus();
  });
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
window.addEventListener('online', connect);
window.addEventListener('pagehide', event => {
  if (event.persisted) socket?.close();
});
async function restoreSession() {
  if (!token || restoringSession || user) return;
  const heldToken = token;
  restoringSession = true;
  try {
    const { user: viewer } = await api('/api/auth/me');
    if (token !== heldToken) return;
    applyUser(viewer, heldToken);
    await refreshPicks();
  } catch (error) {
    if (error.status === 401 && token === heldToken) applyUser(null, null);
  } finally { restoringSession = false; }
}
restoreSession();
try {
  const saved = JSON.parse(localStorage.getItem(snapshotKey));
  if (saved?.scorecard && Array.isArray(saved.balls)) snapshot(saved);
} catch { /* The live snapshot replaces any unreadable cache. */ }
try {
  const fresh = await api(root, { auth: false });
  if (!loaded || fresh.seq >= seq || navigator.onLine) snapshot(fresh);
} catch {
  connection('offline');
}
connect();
