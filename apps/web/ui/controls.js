/*
 * controls.js — iOS 26/27 interactive controls: pressable glare, segmented
 * sliding capsule thumb, and tactile lens toggle switch.
 */

import { Spring, rubberband, reducedMotion } from './spring.js';

export function bindPressable(el) {
  if (!el || typeof document === 'undefined' || !el.dataset || el.dataset.lgPress) return;
  el.dataset.lgPress = '1';
  const glare = document.createElement('span');
  glare.className = 'lg-glare';
  if (typeof el.insertBefore === 'function' && el.firstChild) el.insertBefore(glare, el.firstChild);
  else el.appendChild(glare);

  const scale = new Spring({ value: 1 }, { duration: 0.28, bounce: 0.22 });
  const sx = new Spring({ value: 0 }, { duration: 0.34, bounce: 0.2 });
  const sy = new Spring({ value: 0 }, { duration: 0.34, bounce: 0.2 });
  const opacity = new Spring({ value: 0 }, { duration: 0.28, bounce: 0 });

  function apply() {
    if (reducedMotion) return;
    if (Math.abs(scale.x - 1) < 0.001 && Math.abs(sx.x) < 0.02 && Math.abs(sy.x) < 0.02) {
      el.style.transform = '';
    } else {
      el.style.transform = 'translate(' + sx.x.toFixed(2) + 'px,' + sy.x.toFixed(2) + 'px) scale(' + scale.x.toFixed(4) + ')';
    }
    glare.style.opacity = Math.max(0, Math.min(1, opacity.x)).toFixed(3);
  }
  scale.on(apply);
  sx.on(apply);
  sy.on(apply);
  opacity.on(apply);

  let pointer = null;
  el.addEventListener('pointerdown', (e) => {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    pointer = e.pointerId;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      el.style.setProperty('--lg-px', (((e.clientX - r.left) / r.width) * 100) + '%');
      el.style.setProperty('--lg-py', (((e.clientY - r.top) / r.height) * 100) + '%');
    }
    scale.to(1.045, { duration: 0.26, bounce: 0.2 });
    opacity.to(1, { duration: 0.22, bounce: 0 });
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointer) return;
    const r = el.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2);
    const dy = e.clientY - (r.top + r.height / 2);
    const limit = Math.max(4, Math.min(r.width, r.height) * 0.10);
    sx.to(rubberband(dx * 0.10, limit, 0.9));
    sy.to(rubberband(dy * 0.10, limit, 0.9));
  });
  const release = (e) => {
    if (e.pointerId !== pointer) return;
    pointer = null;
    scale.to(1);
    sx.to(0);
    sy.to(0);
    opacity.to(0, { duration: 0.32, bounce: 0 });
  };
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
  el.addEventListener('pointerleave', (e) => { if (pointer != null) release(e); });
}

const segmentedState = new Map();

/**
 * Attaches an animated iOS 26/27 sliding capsule thumb to `.segmented`.
 * Separates initial mount, in-place selection changes, and container resizes
 * so ResizeObserver never clobbers cross-rerender spring transitions.
 */
export function bindSegmented(el) {
  if (!el || typeof document === 'undefined' || !el.dataset || el.dataset.lgSeg || !el.isConnected) return;
  const buttons = Array.from(el.querySelectorAll('button'));
  if (buttons.length < 2) return;
  el.dataset.lgSeg = '1';
  el.classList.add('has-thumb');

  const thumb = document.createElement('span');
  thumb.className = 'seg-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  if (typeof el.insertBefore === 'function' && el.firstChild) el.insertBefore(thumb, el.firstChild);
  else el.appendChild(thumb);

  const key = el.getAttribute('aria-label') || '';
  const readActiveIndex = () => Math.max(0, buttons.findIndex((b) => b.getAttribute('aria-pressed') === 'true'));
  const measure = (idx) => {
    const btn = buttons[Math.min(Math.max(0, idx), buttons.length - 1)];
    if (!btn) return null;
    const x = btn.offsetLeft || 3;
    const w = btn.offsetWidth || 32;
    return w > 0 ? { x, w } : null;
  };

  let mounted = false;
  let localIdx = readActiveIndex();
  let lastWidth = 0;
  const prevIdx = key && segmentedState.has(key) ? segmentedState.get(key) : localIdx;
  if (key) segmentedState.set(key, localIdx);

  const xSpring = new Spring({ value: 0 }, { duration: 0.36, bounce: 0.22 });
  const wSpring = new Spring({ value: 32 }, { duration: 0.36, bounce: 0.18 });
  const syncThumb = () => {
    if (!Number.isFinite(xSpring.x) || !Number.isFinite(wSpring.x)) return;
    thumb.style.transform = 'translateX(' + (xSpring.x - 3).toFixed(2) + 'px)';
    thumb.style.width = Math.max(24, wSpring.x).toFixed(2) + 'px';
  };
  xSpring.on(syncThumb);
  wSpring.on(syncThumb);

  let mo = null;
  let ro = null;
  const disconnect = () => {
    try { mo?.disconnect(); } catch { /* noop */ }
    try { ro?.disconnect(); } catch { /* noop */ }
  };

  // Lifecycle 1: Initial mount (handles cross-rerender spring from prevIdx -> localIdx)
  const mount = () => {
    if (!el.isConnected) { disconnect(); return; }
    const to = measure(localIdx);
    const from = measure(prevIdx);
    lastWidth = el.offsetWidth || 0;
    mounted = true;
    if (!to) return;
    if (prevIdx !== localIdx && !reducedMotion && from) {
      xSpring.snap(from.x);
      wSpring.snap(from.w);
      xSpring.to(to.x);
      wSpring.to(to.w);
    } else {
      xSpring.snap(to.x);
      wSpring.snap(to.w);
    }
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(mount);
  else mount();

  // Lifecycle 2: In-place selection change (aria-pressed mutation or click)
  const syncSelection = () => {
    if (!el.isConnected) { disconnect(); return; }
    const nextIdx = readActiveIndex();
    if (nextIdx === localIdx) return;
    localIdx = nextIdx;
    if (key) segmentedState.set(key, nextIdx);
    const to = measure(nextIdx);
    if (!to) return;
    xSpring.to(to.x);
    wSpring.to(to.w);
  };
  if (typeof MutationObserver === 'function') {
    mo = new MutationObserver(syncSelection);
    for (const btn of buttons) {
      mo.observe(btn, { attributes: true, attributeFilter: ['aria-pressed'] });
    }
  }
  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncSelection);
      else syncSelection();
    });
  }

  // Lifecycle 3: Container resize (ignores initial mount & no-op callbacks)
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => {
      if (!el.isConnected) { disconnect(); return; }
      if (!mounted) return;
      const w = el.offsetWidth || 0;
      if (!w || w === lastWidth) return;
      lastWidth = w;
      const to = measure(localIdx);
      if (!to) return;
      if (xSpring.isRunning() || wSpring.isRunning()) {
        xSpring.to(to.x);
        wSpring.to(to.w);
      } else {
        xSpring.snap(to.x);
        wSpring.snap(to.w);
      }
    });
    ro.observe(el);
  }

  el.addEventListener('pointerdown', () => el.classList.add('is-pressing'));
  const clearPress = () => el.classList.remove('is-pressing');
  el.addEventListener('pointerup', clearPress);
  el.addEventListener('pointercancel', clearPress);
  el.addEventListener('pointerleave', clearPress);
}

export function bindSwitch(el) {
  if (!el || typeof document === 'undefined' || !el.dataset || el.dataset.lgSw) return;
  el.dataset.lgSw = '1';
  let knob = el.querySelector('.lg-switch-knob');
  if (!knob) {
    knob = document.createElement('span');
    knob.className = 'lg-switch-knob';
    knob.setAttribute('aria-hidden', 'true');
    el.appendChild(knob);
  }
  let lens = knob.querySelector('.lg-switch-lens');
  if (!lens) {
    lens = document.createElement('span');
    lens.className = 'lg-switch-lens';
    lens.setAttribute('aria-hidden', 'true');
    knob.appendChild(lens);
  }

  const THUMB_W = 38;
  const THUMB_Y = 2;
  const PAD = 2;
  const TRAVEL = 22;

  const progress = new Spring({ value: el.getAttribute('aria-checked') === 'true' ? 1 : 0 }, { duration: 0.35, bounce: 0.2 });
  const press = new Spring({ value: 0 }, { duration: 0.25, bounce: 0.2 });
  const pulse = new Spring({ value: 0 }, { duration: 0.22, bounce: 0.15 });

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const sync = () => {
    const p = progress.x;
    const end = clamp01(p);
    const scale = 1 + press.x * 0.35 + pulse.x * 0.07;
    const thumbX = PAD + p * TRAVEL;
    knob.style.transformOrigin = (end * 100).toFixed(1) + '% 50%';
    knob.style.transform = 'translate3d(' + (p * TRAVEL).toFixed(2) + 'px,0,0) scale(' + scale.toFixed(4) + ')';
    lens.style.left = (-thumbX + (THUMB_W / 2 - end * THUMB_W) * (1 - scale)).toFixed(2) + 'px';
    lens.style.top = (-THUMB_Y) + 'px';
  };
  progress.on(sync);
  press.on(sync);
  pulse.on(sync);
  sync();

  const mo = typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
      progress.to(el.getAttribute('aria-checked') === 'true' ? 1 : 0);
      el.classList.add('is-pulsing');
      pulse.to(1, {
        onDone: () => {
          pulse.to(0, { onDone: () => el.classList.remove('is-pulsing') });
        },
      });
    })
    : null;
  if (mo) mo.observe(el, { attributes: true, attributeFilter: ['aria-checked'] });

  el.addEventListener('pointerdown', () => {
    el.classList.add('is-pressing');
    press.to(1);
  });
  const release = () => {
    el.classList.remove('is-pressing');
    press.to(0);
  };
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
  el.addEventListener('pointerleave', release);
}
