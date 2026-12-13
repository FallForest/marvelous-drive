import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bindScrollChrome, createMobileDock } from '../ui/chrome.js';
import { installFakeDom } from './fake-dom.js';

function fixture(t) {
  const globals = ['document', 'window', 'requestAnimationFrame', 'ResizeObserver'];
  const saved = globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const { body, document } = installFakeDom();
  const sizes = new Map();
  globalThis.ResizeObserver = class {
    constructor(onChange) { this.onChange = onChange; }
    observe(el) { this.el = el; sizes.set(el, this.onChange); }
    disconnect() { sizes.delete(this.el); }
  };
  const paths = [];
  const dock = createMobileDock({
    onNavigate: (path) => paths.push(path),
    onSearch: () => paths.push('/search'),
  });
  body.appendChild(dock.el);
  const bar = dock.el.querySelector('.mobile-tabbar');
  const tabs = bar.querySelectorAll('.mobile-tab');
  const lens = bar.querySelector('.lg-droplet');
  const resize = (width) => {
    tabs.forEach((tab, i) => {
      const left = 4 + width * i;
      tab.offsetLeft = left;
      tab.offsetWidth = width;
      tab.getBoundingClientRect = () => ({ left, right: left + width, top: 4, bottom: 58 });
    });
    sizes.get(bar)();
  };
  return { paths, dock, bar, tabs, lens, resize, sizes, body, document };
}

it('measures the active tab after a desktop breakpoint, rotation, and return from search', (t) => {
  const { dock, bar, tabs, lens, resize, sizes } = fixture(t);
  resize(0);
  dock.update({ name: 'shares' });
  assert.ok(!lens.style.width, 'desktop must not cache a guessed mobile width');
  resize(73);
  assert.equal(lens.style.width, '73px');
  assert.equal(lens.style.transform, 'translateX(146.00px) scaleX(1.0000)');
  resize(110);
  assert.equal(lens.style.width, '110px');
  assert.equal(lens.style.transform, 'translateX(220.00px) scaleX(1.0000)');
  dock.update({ name: 'search' });
  assert.equal(lens.hidden, true);
  assert.equal(tabs[2].getAttribute('aria-current'), 'false');
  assert.equal(dock.el.querySelector('.mobile-search-btn').getAttribute('aria-current'), 'page');
  resize(55);
  dock.update({ name: 'trash' });
  assert.equal(lens.hidden, false);
  assert.equal(lens.style.width, '55px');
  assert.equal(lens.style.transform, 'translateX(165.00px) scaleX(1.0000)');
  dock.el.remove();
  resize(0);
  assert.equal(sizes.has(bar), false);
});

it('coalesces rapid navigation without applying a stale route on the next frame', (t) => {
  const { dock, lens, resize } = fixture(t);
  resize(70);
  const frames = [];
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  for (const name of ['starred', 'shares', 'search', 'trash']) dock.update({ name });
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(lens.style.transform, 'translateX(210.00px) scaleX(1.0000)');
});

it('previews a horizontal scrub, commits once on release, and rolls back outside or on cancel', (t) => {
  const { dock, paths, bar, tabs, lens, resize } = fixture(t);
  resize(60);
  dock.update({ name: 'drive' });
  const captured = [];
  bar.setPointerCapture = (id) => captured.push(id);
  const send = (type, x, fields = {}) => bar.emit(type, {
    type, pointerId: 7, clientX: x, clientY: 20, button: 0, target: bar, ...fields,
  });
  for (const end of ['pointercancel', 'lostpointercapture', 'pointerup']) {
    send('pointerdown', 22);
    send('pointermove', 26);
    assert.equal(bar.hasAttribute('data-scrubbing'), false);
    send('pointermove', 152);
    assert.equal(lens.style.transform, 'translateX(120.00px) scaleX(1.0000)');
    send('lostpointercapture', 152, { target: tabs[0] });
    send('pointerup', 152, { pointerId: 3 });
    assert.equal(bar.getAttribute('data-scrubbing'), 'true');
    send(end, end === 'pointerup' ? 310 : 152);
    assert.equal(bar.hasAttribute('data-scrubbing'), false);
    assert.equal(lens.style.transform, 'translateX(0.00px) scaleX(1.0000)');
    assert.deepEqual(paths, []);
  }
  send('pointerdown', 22);
  send('pointermove', 152);
  assert.deepEqual(paths, []);
  send('pointerup', 152);
  send('lostpointercapture', 152);
  assert.deepEqual(paths, ['/shares']);
  assert.deepEqual(captured, [7, 7, 7, 7]);
  tabs[1].emit('click', {});
  assert.deepEqual(paths, ['/shares', '/starred'], 'native button activation still works');
});

it('uses the live toolbar height and cumulative scroll distance, even in 2px steps', (t) => {
  const { dock, sizes, body, document } = fixture(t);
  const main = document.createElement('main');
  const toolbar = document.createElement('div');
  toolbar.className = 'toolbar';
  const view = document.createElement('div');
  const edge = document.createElement('div');
  edge.className = 'lg-scroll-edge-top';
  body.appendChild(main);
  for (const el of [toolbar, edge, view]) main.appendChild(el);
  const vars = new Map();
  main.style.setProperty = (key, value) => vars.set(key, value);
  bindScrollChrome(view, main, dock);
  for (const height of [56, 104, 0]) {
    Object.defineProperty(toolbar, 'offsetHeight', { value: height, configurable: true });
    sizes.get(toolbar)();
    assert.equal(vars.get('--chrome-top-clearance'), 'calc(var(--topbar-h) + ' + height + 'px)');
  }
  const scrollTo = (y) => { view.scrollTop = y; view.emit('scroll', {}); };
  for (let y = 0; y <= 70; y += 2) scrollTo(y);
  assert.ok(dock.el.classList.contains('is-condensed'));
  assert.equal(edge.style.opacity, '1.000');
  for (let y = 70; y >= 54; y -= 2) scrollTo(y);
  assert.equal(dock.el.classList.contains('is-condensed'), false);
  scrollTo(0);
  assert.equal(edge.style.opacity, '0.000');
  assert.equal(main.classList.contains('is-scrolled'), false);
  main.remove();
  sizes.get(toolbar)();
  assert.equal(sizes.has(toolbar), false);
});
