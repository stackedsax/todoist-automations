const { loadGas } = require('./helpers/gas');
const { createMocks } = require('./helpers/mocks');

const FILES = ['Config.js', 'Util.js', 'Http.js', 'Store.js', 'Slack.js', 'Later.js'];
const NOW = new Date('2026-12-05T18:00:00Z');
const NOW_S = NOW.getTime() / 1000;
const DAY = 86400;
const WORKSPACES = [
  { name: 'ISC', token: 'xoxp-isc', project: 'ISC' },
  { name: 'GR-OSS', token: 'xoxp-gr', project: 'GR' }
];
const PROPS = { TODOIST_API_TOKEN: 't', ANTHROPIC_API_KEY: 'k', CLAUDE_MODEL: 'claude-test', SLACK_WORKSPACES: JSON.stringify(WORKSPACES) };
const ME = { 'xoxp-isc': 'U0ALEXISC', 'xoxp-gr': 'U0ALEXGR' };

const tokenOf = req => String((req.headers && req.headers.Authorization) || '').replace('Bearer ', '');
const ts = (secondsAgo, frac) => (NOW_S - secondsAgo).toFixed(0) + '.' + (frac || '000100');

/** A saved message as stars.list returns it. */
const saved = (channel, t, text, savedAgo, over) => Object.assign({
  type: 'message', channel, date_create: Math.round(NOW_S - (savedAgo === undefined ? 600 : savedAgo)),
  message: { type: 'message', ts: t, user: 'U0MARCUS', text, permalink: 'https://x.slack.com/archives/' + channel + '/p' + t.replace('.', '') }
}, over || {});

// ------------------------------------------------------------------ fake Slack + Todoist

function makeSlack() {
  return {
    stars: { 'xoxp-isc': [], 'xoxp-gr': [] }, // flat lists; paged by PAGE below
    fail: {},                                  // token -> error code for stars.list
    removed: [],                               // [{token, channel, timestamp}]
    removeError: null,
    reactionsCalls: 0
  };
}
const PAGE = 2;

function installSlack(mocks, s) {
  const U = mocks.UrlFetchApp;
  U.__on('*', /^https:\/\/slack\.com\/api\/auth\.test/, req => ({ json: { ok: true, user_id: ME[tokenOf(req)], user: 'alex', team: 'T', url: 'https://x.slack.com/' } }));
  U.__on('GET', /^https:\/\/slack\.com\/api\/reactions\.list/, () => { s.reactionsCalls++; return { json: { ok: true, items: [], response_metadata: { next_cursor: '' } } }; });
  U.__on('GET', /^https:\/\/slack\.com\/api\/search\.messages/, req => ({ json: { ok: true, messages: { matches: [], pagination: { page: Number(req.query.page), page_count: 1, per_page: 100, total_count: 0 } } } }));
  U.__on('GET', /^https:\/\/slack\.com\/api\/stars\.list/, req => {
    const tok = tokenOf(req);
    if (s.fail[tok]) return { json: { ok: false, error: s.fail[tok] } };
    const all = s.stars[tok] || [];
    const start = req.query.cursor ? Number(req.query.cursor.replace('c', '')) : 0;
    const items = all.slice(start, start + PAGE);
    return { json: { ok: true, items, response_metadata: { next_cursor: start + PAGE < all.length ? 'c' + (start + PAGE) : '' } } };
  });
  U.__on('POST', /^https:\/\/slack\.com\/api\/stars\.remove/, req => {
    const tok = tokenOf(req);
    const q = req.query || {};
    s.removed.push({ token: tok, channel: q.channel, timestamp: q.timestamp });
    if (s.removeError) return { json: { ok: false, error: s.removeError } };
    s.stars[tok] = (s.stars[tok] || []).filter(it => !(it.channel === q.channel && it.message.ts === q.timestamp));
    return { json: { ok: true } };
  });
  U.__on('GET', /^https:\/\/slack\.com\/api\/chat\.getPermalink/, req => ({ json: { ok: true, permalink: 'https://x.slack.com/archives/' + req.query.channel + '/p' + req.query.message_ts.replace('.', '') } }));
  U.__on('GET', /^https:\/\/slack\.com\/api\/users\.info/, req => ({ json: { ok: true, user: { id: req.query.user, real_name: 'Marcus Rabe', profile: { real_name: 'Marcus Rabe' } } } }));
}

function makeState() {
  return { tasks: [], completed: [], closed: [], closeError: null, failCreate: null };
}

function makeFakes(state) {
  const machine = d => { const m = /<!-- ta:(.*) -->/.exec(d || ''); return m ? JSON.parse(m[1]) : null; };
  const Todoist = {
    createTask: jest.fn(t => {
      if (state.failCreate && state.failCreate(t)) throw new Error('Todoist 500');
      const task = Object.assign({ id: String(7000 + state.tasks.length) }, t);
      state.tasks.push(task);
      return task;
    }),
    openTasks: jest.fn(() => state.tasks.slice()),
    findByMachineKey: jest.fn(key => state.tasks.find(t => { const m = machine(t.description); return m && m.key === key; }) || null),
    withMachineLine: jest.fn((d, obj) => (d ? d + '\n' : '') + '<!-- ta:' + JSON.stringify(obj) + ' -->'),
    parseMachineLine: jest.fn(d => machine(d)),
    completedTasks: jest.fn(() => state.completed.slice()),
    closeTask: jest.fn(id => {
      if (state.closeError) throw state.closeError;
      state.closed.push(String(id));
      return true;
    })
  };
  const Extract = { slack: jest.fn(() => []), dismissalFeedback: jest.fn(() => []) };
  const Route = { sectionCatalogue: jest.fn(() => ({ ISC: ['Reach Out'], GR: ['Tech Projects'], Me: [], SG: [] })), finalize: jest.fn(() => ({ project: null, section: null, routeConfidence: 'low' })) };
  const Dedupe = { matchTask: jest.fn(() => null), notDuplicateFeedback: jest.fn(() => []) };
  return { Todoist, Extract, Route, Dedupe };
}

function setup(opts) {
  const o = opts || {};
  const state = o.state || makeState();
  const slack = o.slack || makeSlack();
  let mocks = o.mocks;
  if (!mocks) {
    mocks = createMocks({ props: Object.assign({}, PROPS, o.props || {}) });
    installSlack(mocks, slack);
  }
  const fakes = makeFakes(state);
  const ctx = loadGas(FILES, { mocks, globals: fakes });
  let clock = (o.now || NOW).getTime();
  ctx.Util.now = () => new Date(clock);
  ctx.Http.jitter_ = () => 0;
  ctx.advance = ms => { clock += ms; };
  ctx.state = state;
  ctx.slack = slack;
  ctx.fakes = fakes;
  // Reactions and mentions have run before, so they add nothing here.
  WORKSPACES.forEach(w => {
    ctx.Store.kvSet('slack.' + w.name + '.reactionsSince', '2026-11-01T00:00:00Z');
    ctx.Store.kvSet('slack.' + w.name + '.oldest', ts(60).toString());
  });
  return ctx;
}
const next = (prev, opts) => setup(Object.assign({ state: prev.state, slack: prev.slack, mocks: prev.__mocks }, opts || {}));
const runWs = (ctx, name) => {
  const ws = ctx.Slack.workspaces().find(w => w.name === name);
  const stats = { seen: 0, created: 0, queued: 0, skipped: 0, errors: 0, stoppedEarly: false, notes: [] };
  const r = ctx.Later.run(ws, ctx.Slack.me(ws), { deadline: ctx.Util.deadline(), stats, cache: {} });
  return { r, stats };
};
const machineKey = t => JSON.parse(/<!-- ta:(.*) -->/.exec(t.description)[1]).key;
const starsCalls = ctx => ctx.__mocks.UrlFetchApp.__calls.filter(c => c.url.indexOf('/api/stars.list') >= 0).length;

// ------------------------------------------------------------------ tests

describe('Later mirror: Slack -> Todoist', () => {
  test('first run: saved messages become tasks (oldest save first, machine key, label, permalink); old saves are left alone', () => {
    const ctx = setup();
    ctx.slack.stars['xoxp-isc'] = [
      saved('C1', ts(500), 'Can you send the Q3 partner report?', 300),
      saved('C2', ts(900), 'Review the clipboard doc', 800),
      saved('C3', ts(40 * DAY), 'Ancient bookmark', 40 * DAY)
    ];
    const { r, stats } = runWs(ctx, 'ISC');
    expect(r).toMatchObject({ created: 2, closed: 0, unsaved: 0, ignored: 1 });
    expect(stats.created).toBe(2);
    const tasks = ctx.state.tasks;
    expect(tasks.map(t => t.content)).toEqual(['Review the clipboard doc', 'Can you send the Q3 partner report?']);
    expect(tasks[0]).toMatchObject({ projectName: 'ISC', labels: ['from-slack'] });
    expect(machineKey(tasks[0])).toBe('slack-later:ISC:C2:' + ts(900));
    expect(tasks[0].description).toContain('https://x.slack.com/archives/C2/p');
    expect(tasks[0].description).toContain('> Review the clipboard doc');
    const map = ctx.Store.kvGet('later.ISC.items');
    expect(map['C2:' + ts(900)]).toMatchObject({ taskId: '7000' });
    expect(map['C1:' + ts(500)]).toMatchObject({ taskId: '7001' });
    expect(map['C3:' + ts(40 * DAY)]).toEqual({ ignored: true, savedAt: expect.any(Number) });
    expect(ctx.Store.ledgerGet('slack-later:ISC:C2:' + ts(900))).toMatchObject({ outcome: 'tasks', note: 'saved to Later' });
  });

  test('LATER_BASELINE_DAYS widens the first-run window; later runs create everything new', () => {
    const a = setup({ props: { LATER_BASELINE_DAYS: '60' } });
    a.slack.stars['xoxp-isc'] = [saved('C3', ts(40 * DAY), 'Ancient bookmark', 40 * DAY)];
    expect(runWs(a, 'ISC').r).toMatchObject({ created: 1, ignored: 0 });

    const b = setup();
    b.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300)];
    runWs(b, 'ISC');
    b.slack.stars['xoxp-isc'].push(saved('C9', ts(50 * DAY), 'old message, saved just now', 10));
    const c = next(b);
    expect(runWs(c, 'ISC').r).toMatchObject({ created: 1, ignored: 0 });
    expect(c.state.tasks.map(t => t.content)).toContain('old message, saved just now');
  });

  test('second run creates nothing for already-mapped messages; an existing task with the key is reused', () => {
    const a = setup();
    a.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300)];
    runWs(a, 'ISC');
    const b = next(a);
    expect(runWs(b, 'ISC').r).toMatchObject({ created: 0 });
    expect(b.state.tasks.length).toBe(1);

    const c = setup();
    c.state.tasks.push({ id: '9', content: 'first', description: '<!-- ta:{"key":"slack-later:ISC:C1:' + ts(500) + '"} -->' });
    c.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300)];
    expect(runWs(c, 'ISC').r.created).toBe(0);
    expect(c.Store.kvGet('later.ISC.items')['C1:' + ts(500)].taskId).toBe('9');
  });

  test('caps creations per run and finishes next time', () => {
    const ctx = setup();
    ctx.Later.MAX_CREATE = 2;
    ctx.slack.stars['xoxp-isc'] = [1, 2, 3].map(i => saved('C' + i, ts(100 * i), 'msg ' + i, 50 * i));
    expect(runWs(ctx, 'ISC').r.created).toBe(2);
    const b = next(ctx);
    b.Later.MAX_CREATE = 2;
    expect(runWs(b, 'ISC').r.created).toBe(1);
    expect(b.state.tasks.length).toBe(3);
  });

  test('a failing create is recorded and does not stop the others', () => {
    const ctx = setup();
    ctx.state.failCreate = t => /boom/.test(t.content);
    ctx.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'boom', 300), saved('C2', ts(400), 'fine', 200)];
    const { r, stats } = runWs(ctx, 'ISC');
    expect(r.created).toBe(1);
    expect(stats.errors).toBe(1);
    expect(ctx.Store.ledgerGet('slack-later:ISC:C1:' + ts(500)).outcome).toBe('error');
    expect(ctx.Store.kvGet('later.ISC.items')['C1:' + ts(500)]).toBeUndefined(); // retried next run
  });
});

describe('Later mirror: Todoist -> Slack and back', () => {
  test('a task completed in Todoist removes the message from Later and drops the mapping', () => {
    const a = setup();
    a.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300), saved('C2', ts(400), 'second', 200)];
    runWs(a, 'ISC');
    const b = next(a);
    const done = b.state.tasks[0];
    b.state.completed = [{ id: done.id, content: done.content, description: done.description, completed: true, completed_at: NOW.toISOString() }];
    const { r } = runWs(b, 'ISC');
    expect(r).toMatchObject({ created: 0, unsaved: 1, closed: 0 });
    expect(b.fakes.Todoist.completedTasks).toHaveBeenCalledWith(14);
    expect(b.slack.removed).toEqual([{ token: 'xoxp-isc', channel: 'C1', timestamp: ts(500) }]);
    const map = b.Store.kvGet('later.ISC.items');
    expect(map['C1:' + ts(500)]).toBeUndefined();
    expect(map['C2:' + ts(400)]).toBeDefined();
    expect(b.Store.ledgerGet('slack-later:ISC:C1:' + ts(500)).note).toMatch(/completed in Todoist; removed from Later/);
    // Third run: nothing to do, no close attempted for the unsaved message.
    const c = next(b);
    c.state.completed = b.state.completed;
    expect(runWs(c, 'ISC').r).toMatchObject({ created: 0, unsaved: 0, closed: 0 });
    expect(c.state.closed).toEqual([]);
  });

  test('a message removed from Later closes its task; ignored and already-gone entries are dropped quietly', () => {
    const a = setup();
    a.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300), saved('C3', ts(40 * DAY), 'old', 40 * DAY)];
    runWs(a, 'ISC');
    a.slack.stars['xoxp-isc'] = []; // Alex cleared the list in Slack
    const b = next(a);
    const { r } = runWs(b, 'ISC');
    expect(r).toMatchObject({ closed: 1, unsaved: 0 });
    expect(b.state.closed).toEqual(['7000']);
    expect(b.Store.kvGet('later.ISC.items')).toEqual({});
    expect(b.Store.ledgerGet('slack-later:ISC:C1:' + ts(500)).note).toMatch(/removed from Later; task closed/);
  });

  test('a task deleted by hand (404 on close) is forgotten; other close errors keep the mapping for a retry', () => {
    const a = setup();
    a.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300)];
    runWs(a, 'ISC');
    a.slack.stars['xoxp-isc'] = [];
    const b = next(a);
    b.state.closeError = Object.assign(new Error('gone'), { status: 404 });
    expect(runWs(b, 'ISC').r.closed).toBe(0);
    expect(b.Store.kvGet('later.ISC.items')).toEqual({});

    const c = setup();
    c.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300)];
    runWs(c, 'ISC');
    c.slack.stars['xoxp-isc'] = [];
    const d = next(c);
    d.state.closeError = Object.assign(new Error('Todoist 500'), { status: 500 });
    expect(runWs(d, 'ISC').r.closed).toBe(0);
    expect(d.Store.kvGet('later.ISC.items')['C1:' + ts(500)]).toBeDefined();
  });

  test('a truncated listing never closes tasks', () => {
    const a = setup();
    a.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300)];
    runWs(a, 'ISC');
    const b = next(a);
    b.Later.MAX_PAGES = 1;
    b.slack.stars['xoxp-isc'] = [1, 2, 3].map(i => saved('D' + i, ts(10 * i), 'other ' + i, 5 * i)); // C1 gone, but only one page read
    const { r } = runWs(b, 'ISC');
    expect(r.closed).toBe(0);
    expect(b.Store.kvGet('later.ISC.items')['C1:' + ts(500)]).toBeDefined();
  });

  test('stars.remove on an item already gone counts as removed', () => {
    const a = setup();
    a.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'first', 300)];
    runWs(a, 'ISC');
    const b = next(a);
    b.slack.removeError = 'not_starred';
    const done = b.state.tasks[0];
    b.state.completed = [{ id: done.id, description: done.description, completed: true }];
    expect(runWs(b, 'ISC').r.unsaved).toBe(1);
    expect(b.Store.kvGet('later.ISC.items')).toEqual({});
  });
});

describe('Later mirror: scopes and runSlack wiring', () => {
  test('missing_scope turns the mirror off for six hours with one note; the rest of the run is unaffected', () => {
    const ctx = setup();
    ctx.slack.fail['xoxp-isc'] = 'missing_scope';
    ctx.slack.stars['xoxp-gr'] = [saved('G1', ts(500), 'GR message', 300)];
    const stats = ctx.Slack.run();
    expect(stats.note).toMatch(/Later mirror off for ISC \(missing_scope\): add the stars:read and stars:write user scopes/);
    expect(stats.note).toMatch(/GR-OSS Later: 1 task\(s\) created/);
    expect(stats.errors).toBe(0);
    expect(stats.workspaces['GR-OSS'].later).toMatchObject({ created: 1 });
    expect(Number(ctx.Store.kvGet('later.ISC.offUntil'))).toBe(NOW.getTime() + 6 * 3600 * 1000);

    const n = starsCalls(ctx);
    const b = next(ctx);
    b.advance(3600 * 1000);
    const again = b.Slack.run();
    expect(starsCalls(b) - n).toBe(1); // GR-OSS only
    expect(again.note || '').not.toMatch(/ISC/);

    const c = next(b);
    c.advance(7 * 3600 * 1000);
    c.slack.fail = {};
    c.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'ISC message', 300)];
    expect(c.Slack.run().note).toMatch(/ISC Later: 1 task\(s\) created/);
  });

  test('runSlack runs the mirror for every workspace after reactions and mentions, and logs a summary', () => {
    const ctx = setup();
    ctx.slack.stars['xoxp-isc'] = [saved('C1', ts(500), 'ISC message', 300), saved('C0', ts(40 * DAY), 'old', 40 * DAY)];
    const stats = ctx.Slack.run();
    expect(ctx.slack.reactionsCalls).toBe(2);
    expect(stats.created).toBe(1);
    expect(stats.note).toBe('ISC Later: 1 task(s) created, 1 older save(s) left alone');
    expect(stats.workspaces.ISC.later).toEqual({ created: 1, closed: 0, unsaved: 0, ignored: 1 });
    expect(stats.workspaces['GR-OSS'].later).toEqual({ created: 0, closed: 0, unsaved: 0, ignored: 0 });
  });

  test('other Slack errors from stars.list count as workspace errors but do not throw out of runSlack', () => {
    const ctx = setup();
    ctx.slack.fail['xoxp-isc'] = 'internal_error';
    const stats = ctx.Slack.run();
    expect(stats.errors).toBe(1);
    expect(stats.note).toMatch(/ISC: .*stars.list failed for ISC: internal_error/);
  });
});
