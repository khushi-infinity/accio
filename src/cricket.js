export const teams = [
  { code: 'IND', name: 'India', emblem: '🇮🇳', batters: ['Rohit Sharma', 'Shubman Gill', 'Virat Kohli', 'Suryakumar Yadav', 'Rishabh Pant', 'Hardik Pandya', 'Ravindra Jadeja', 'Axar Patel', 'Kuldeep Yadav', 'Jasprit Bumrah', 'Arshdeep Singh'], bowlers: ['Jasprit Bumrah', 'Arshdeep Singh', 'Hardik Pandya', 'Kuldeep Yadav', 'Axar Patel'] },
  { code: 'AUS', name: 'Australia', emblem: '🇦🇺', batters: ['Travis Head', 'David Warner', 'Mitchell Marsh', 'Glenn Maxwell', 'Marcus Stoinis', 'Tim David', 'Matthew Wade', 'Pat Cummins', 'Mitchell Starc', 'Adam Zampa', 'Josh Hazlewood'], bowlers: ['Mitchell Starc', 'Josh Hazlewood', 'Pat Cummins', 'Adam Zampa', 'Marcus Stoinis'] }
];

export const match = { id: 'demo', name: 'India vs Australia', format: 'T20', venue: 'Wankhede Stadium, Mumbai', teams: teams.map(({ code, name, emblem }) => ({ code, name, emblem })), status: 'live' };
export const buckets = ['0-5', '6-10', '11+'];
export const bucketFor = runs => runs <= 5 ? buckets[0] : runs <= 10 ? buckets[1] : buckets[2];
export function predictionPoints(pick, runs) {
  const distance = Math.abs(buckets.indexOf(pick) - buckets.indexOf(bucketFor(runs)));
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}
export const oversText = balls => `${Math.floor(balls / 6)}.${balls % 6}`;
export const rate = (runs, balls) => balls ? Number((runs * 6 / balls).toFixed(2)) : 0;

export function newInnings(previous) {
  const innings = previous ? previous.innings + 1 : 1;
  const batting = (innings - 1) % 2;
  return {
    innings, batting, runs: 0, wickets: 0, legalBalls: 0, extras: 0,
    striker: 0, partner: 1, overRuns: 0, ended: false, recent: [],
    target: batting ? previous.runs + 1 : null,
    firstInnings: batting ? previous.score : null,
    firstBatters: batting ? previous.batters : [],
    firstBowlers: batting ? previous.bowlers : [],
    batters: teams[batting].batters.map(name => ({ name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false })),
    bowlers: []
  };
}

export function nextPrediction(state) {
  if (!state) return { innings: 1, over: 1 };
  if (state.ended) return { innings: state.innings + 1, over: 1 };
  const over = Math.floor(state.legalBalls / 6) + (state.overStarted ? 2 : 1);
  return over <= 20 ? { innings: state.innings, over } : { innings: state.innings + 1, over: 1 };
}

export function simulatedDelivery(random = Math.random) {
  const sample = random();
  if (sample < 0.038) return { batRuns: 0, extra: 'wide' };
  if (sample < 0.057) return { batRuns: random() < 0.25 ? 4 : 0, extra: 'no-ball' };
  if (sample < 0.092) return { batRuns: 0, wicket: true };
  if (sample < 0.36) return { batRuns: 0 };
  if (sample < 0.72) return { batRuns: 1 };
  if (sample < 0.82) return { batRuns: 2 };
  if (sample < 0.84) return { batRuns: 3 };
  return { batRuns: sample < 0.95 ? 4 : 6 };
}

export function applyDelivery(previous, delivery, seq, at = Date.now()) {
  const state = !previous || previous.ended ? newInnings(previous) : structuredClone(previous);
  const { batRuns, extra = null } = delivery;
  const legal = !extra;
  const wicket = legal && !state.freeHit && Boolean(delivery.wicket);
  if (legal || extra === 'no-ball') state.freeHit = extra === 'no-ball';
  const runs = batRuns + Number(!legal);
  const over = Math.floor(state.legalBalls / 6) + 1;
  const ballInOver = state.legalBalls % 6 + 1;
  const batter = state.batters[state.striker];
  const bowler = teams[1 - state.batting].bowlers[(over - 1) % 5];
  const figures = state.bowlers.find(item => item.name === bowler) ?? { name: bowler, legalBalls: 0, runs: 0, wickets: 0 };
  if (!state.bowlers.includes(figures)) state.bowlers.push(figures);
  figures.runs += runs;
  figures.legalBalls += Number(legal);
  figures.wickets += Number(wicket);
  state.runs += runs;
  state.overRuns += runs;
  state.extras += Number(!legal);
  state.legalBalls += Number(legal);
  state.overStarted = true;
  batter.runs += batRuns;
  batter.balls += Number(extra !== 'wide');
  if (batRuns === 4) batter.fours++;
  if (batRuns === 6) batter.sixes++;
  if (wicket) {
    batter.out = true;
    state.wickets++;
    state.striker = state.wickets + 1;
  } else if (batRuns % 2) {
    [state.striker, state.partner] = [state.partner, state.striker];
  }
  state.ended = state.legalBalls === 120 || state.wickets === 10 || (state.target !== null && state.runs >= state.target);
  const overComplete = legal && state.legalBalls % 6 === 0;
  const overResult = overComplete || state.ended ? state.overRuns : null;
  if (overComplete) {
    state.overRuns = 0;
    state.overStarted = false;
    [state.striker, state.partner] = [state.partner, state.striker];
  }
  const mark = wicket ? 'W' : extra === 'wide' ? 'Wd' : extra === 'no-ball' ? (batRuns ? `Nb+${batRuns}` : 'Nb') : batRuns ? String(batRuns) : '•';
  state.recent.push({ seq, mark });
  state.recent = state.recent.slice(-6);
  const score = {
    innings: state.innings, inningsNumber: (state.innings - 1) % 2 + 1, game: Math.ceil(state.innings / 2),
    batting: teams[state.batting].code, bowling: teams[1 - state.batting].code,
    runs: state.runs, wickets: state.wickets, overs: oversText(state.legalBalls), legalBalls: state.legalBalls, runRate: rate(state.runs, state.legalBalls),
    extras: state.extras, target: state.target, firstInnings: state.firstInnings, ended: state.ended
  };
  state.score = score;
  const ball = {
    type: 'ball', matchId: 'demo', seq, innings: state.innings, over, ballInOver, label: `${over - 1}.${ballInOver}`,
    legal, extra, batter: batter.name, bowler, batRuns, runs, wicket, mark, at,
    score, nextPrediction: nextPrediction(state), recent: state.recent,
    crease: state.ended ? [] : [state.striker, state.partner].map(index => state.batters[index]),
    figures, battingLine: { ...batter }, overResult
  };
  return { state, ball };
}

export function scorecard(state) {
  if (!state) return null;
  return { score: state.score, batters: state.batters, firstBatters: state.firstBatters ?? [], firstBowlers: state.firstBowlers ?? [], bowlers: state.bowlers, crease: [state.striker, state.partner] };
}

export function inningsHighlights(state) {
  const top = [...state.batters].sort((a, b) => b.runs - a.runs)[0];
  const score = state.score;
  const result = !state.target ? `${score.bowling} need ${score.runs + 1} to win.`
    : score.runs >= state.target ? `${score.batting} won by ${10 - score.wickets} wickets.`
    : score.runs === state.target - 1 ? 'The match finished tied.'
    : `${score.bowling} won by ${state.target - 1 - score.runs} runs.`;
  return [
    `${score.batting} finished on ${score.runs}/${score.wickets} after ${score.overs} overs.`,
    top.runs ? `${top.name} led the batting with ${top.runs} from ${top.balls} balls.` : 'No batter scored a run.',
    result
  ];
}
