import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const base = new URL('https://itinerary.test/trip/');
const source = await readFile(new URL('sw.js', root), 'utf8');
const localHtml = await readFile(new URL('index.html', root), 'utf8');

function worker() {
  const handlers = new Map();
  const entries = new Map();
  const state = { down: '', incomingHtml: '', skipped: false };
  const absolute = input => new URL(input.url || input, base);
  async function fetchFile(input) {
    const url = absolute(input);
    if (state.down && url.href.includes(state.down)) throw new Error('Network unavailable');
    if (state.incomingHtml && (url.pathname.endsWith('/') || url.pathname.endsWith('index.html'))) {
      return new Response(state.incomingHtml);
    }
    const file = url.pathname.slice(base.pathname.length) || 'index.html';
    return new Response(await readFile(new URL(file, root)));
  }
  const cache = {
    async match(input) { return entries.get(absolute(input).href)?.clone(); },
    async put(input, response) { entries.set(absolute(input).href, response.clone()); },
    async add(input) { await this.put(input, await fetchFile(input)); },
    async addAll(inputs) {
      const responses = await Promise.all(inputs.map(fetchFile));
      await Promise.all(inputs.map((input, i) => this.put(input, responses[i])));
    },
  };
  const self = {
    location: new URL('sw.js', base),
    addEventListener: (name, handler) => handlers.set(name, handler),
    skipWaiting: () => { state.skipped = true; },
  };
  class ScopedRequest extends Request {
    constructor(input, init) { super(absolute(input), init); }
  }
  vm.runInNewContext(source, {
    self, caches: { open: async () => cache }, fetch: fetchFile,
    Request: ScopedRequest, Response, URL, setTimeout,
  });
  async function dispatch(name, request) {
    const pending = [];
    let result;
    handlers.get(name)({
      request,
      waitUntil: promise => pending.push(promise),
      respondWith: promise => { result = promise; },
    });
    const response = await result;
    await Promise.all(pending);
    return response;
  }
  return { state, install: () => dispatch('install'), get: (path, mode, destination) =>
    dispatch('fetch', { url: absolute(path).href, method: 'GET', mode, destination }) };
}

test('a missing application bundle blocks activation and a successful retry can take over', async () => {
  const app = worker();
  app.state.down = 'assets/features.js';
  await assert.rejects(app.install(), /Network unavailable/);
  assert.equal(app.state.skipped, false);
  app.state.down = '';
  await app.install();
  assert.equal(app.state.skipped, true);
});

test('an optional photo failure and a later interrupted update preserve the complete installed shell', async () => {
  const app = worker();
  app.state.down = 'taipei-photo.webp';
  await app.install();
  assert.equal(app.state.skipped, true);
  app.state.incomingHtml = '<title>new deployment</title>';
  const launch = './?tab=plan&day=day-13';
  const online = await app.get(launch, 'navigate');
  assert.equal(await online.text(), app.state.incomingHtml);
  app.state.down = base.origin;
  const offline = await app.get(launch, 'navigate');
  assert.equal(await offline.text(), localHtml);
  const links = [...localHtml.matchAll(/(?:href|src)="(\.\/assets\/[^"]+\?v=[^"]+)"/g)].map(match => match[1]);
  assert.equal(links.length, 8);
  for (const link of [...links, './manifest.webmanifest']) {
    const cached = await app.get(link, 'same-origin', link.includes('.js') ? 'script' : 'style');
    const expected = await readFile(new URL(link.split('?')[0], root));
    assert.deepEqual(Buffer.from(await cached.arrayBuffer()), expected);
  }
});
