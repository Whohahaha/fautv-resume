const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../fautv-resume.user.js'), 'utf8');
const startup = '  ensureLanguage();';
assert.equal(source.split(startup).length, 2, 'Expected one startup hook');

// Expose the actual closure only in memory. Skip startup and supply no network APIs.
function fixture() {
  const values = new Map();
  const localStorage = {
    get length() { return values.size; },
    key: i => [...values.keys()][i],
    getItem: k => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, String(v)),
    removeItem: k => values.delete(k)
  };
  const timers = [];
  const page = {
    location: { hostname: 'www.fau.tv', pathname: '/series/s/1', hash: '' },
    window: { addEventListener() {} },
    document: { addEventListener() {} },
    MutationObserver: class {},
    localStorage,
    setInterval: (run, ms) => timers.push({ run, ms })
  };
  vm.runInNewContext(source.replace(startup,
    '  globalThis.core = { epKey, snapshot, mergeIn, init, findVideos }; return;'), page);
  return { ...page.core, values, page, timers };
}

const record = (ts, t = 20) => ({ t, d: 100, ts, done: false });
const plain = value => JSON.parse(JSON.stringify(value));

test('episode paths preserve slugs and exclude feeds and nested routes', () => {
  const { epKey } = fixture();
  assert.equal(epKey('/series/a-b/2-intro/'), 'a-b/2-intro');
  for (const path of ['/series/a', '/series/a/feed/', '/series/a/b/c', '/series//b', '/other/a/b'])
    assert.equal(epKey(path), null);
});

test('snapshot skips malformed JSON, unknown duration, undated and unrelated data', () => {
  const { values, snapshot } = fixture();
  values.set('faututv2:s/1', JSON.stringify(record(1)));
  values.set('faututv2:s/2', '{');
  values.set('faututv2:s/3', JSON.stringify(record(0)));
  values.set('faututv2:s/4', JSON.stringify({ ...record(1), d: 0 }));
  values.set('other', JSON.stringify(record(2)));
  assert.deepEqual(plain(snapshot()), { v: 1, progress: { 's/1': record(1) }, rate: null });
});

test('merge preserves local-only data, accepts newer rewinds and converges', () => {
  const { mergeIn, snapshot } = fixture();
  mergeIn({ progress: { 's/1': record(1), 's/2': record(4), 's/3': record(2) } });
  const result = mergeIn({ progress: { 's/1': record(3, 10), 's/2': record(1), 's/4': record(5) } });
  assert.deepEqual(plain(result), { changed: true, ahead: true });
  assert.deepEqual(plain(snapshot().progress), {
    's/1': record(3, 10), 's/2': record(4), 's/3': record(2), 's/4': record(5)
  });
  assert.deepEqual(plain(mergeIn(snapshot())), { changed: false, ahead: false });
});

test('rate resolves independently and rejects out-of-range updates', () => {
  const { mergeIn, snapshot } = fixture();
  for (const [v, ts] of [[1, 1], [2, 3], [3, 2], [5, 4], [0, 5]])
    mergeIn({ rate: { v, ts } });
  assert.deepEqual(plain(snapshot().rate), { v: 2, ts: 3 });
});

test('restore requires an unfinished position strictly inside both margins', () => {
  const { values, init } = fixture();
  for (const [t, done, expected] of [[5,false,0], [6,false,6], [89,false,89], [90,false,0], [50,true,0]]) {
    values.set('faututv2:s/1', JSON.stringify({ ...record(1, t), done }));
    const video = { dataset: {}, readyState: 1, currentTime: 0, duration: 100, addEventListener() {} };
    init(video);
    assert.equal(video.currentTime, expected);
  }
});

test('videos inside open shadow roots are found and started by the player timer', () => {
  const { values, page, timers, findVideos } = fixture();
  values.set('faututv2:s/1', JSON.stringify(record(1, 40)));
  const video = () => ({ dataset: {}, readyState: 1, currentTime: 0, duration: 100, paused: true, addEventListener() {} });
  const root = (videos, elements = []) => ({ querySelectorAll: s => s === 'video' ? videos : elements });
  const light = video(), inner = video(), nested = video();
  const player = { shadowRoot: root([inner], [{ shadowRoot: root([nested]) }]) };
  Object.assign(page.document, root([light], [{ shadowRoot: null }, player]));
  assert.deepEqual([...findVideos(page.document)], [light, inner, nested]);

  const scan = timers.find(t => t.ms === 1000).run;
  scan();
  assert.deepEqual([light, inner, nested].map(v => v.currentTime), [40, 40, 40]);
  inner.currentTime = 70;
  scan();
  assert.equal(inner.currentTime, 70, 'a known video is not restored again');
});
