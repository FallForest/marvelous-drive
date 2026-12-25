/*
 * controls.js — iOS 26/27 interactive controls: pressable glare, segmented
 * sliding capsule thumb, and tactile lens toggle switch.
 */

import { Spring, project, rubberband, reducedMotion } from './spring.js';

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

  const xSpring = new Spring({ value: 0 }, { duration: 0.45, bounce: 0.25 });
  const wSpring = new Spring({ value: 32 }, { duration: 0.45, bounce: 0.25 });
  const lensSpring = new Spring({ value: 0 }, { duration: 0.22, bounce: 0.1 });
  const popSpring = new Spring({ value: 0 }, { duration: 0.22, bounce: 0.25 });
  const syncThumb = () => {
    if (!Number.isFinite(xSpring.x) || !Number.isFinite(wSpring.x)) return;
    const popScale = 1 + 0.06 * popSpring.x;
    thumb.style.transform = popSpring.x > 0.001
      ? 'translateX(' + (xSpring.x - 3).toFixed(2) + 'px) scale(' + popScale.toFixed(4) + ')'
      : 'translateX(' + (xSpring.x - 3).toFixed(2) + 'px)';
    thumb.style.width = Math.max(24, wSpring.x).toFixed(2) + 'px';
    thumb.style.setProperty('--lg-lens', Math.max(0, Math.min(1, lensSpring.x)).toFixed(3));
  };
  xSpring.on(syncThumb);
  wSpring.on(syncThumb);
  lensSpring.on(syncThumb);
  popSpring.on(syncThumb);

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
      lensSpring.to(1);
      xSpring.to(to.x, { onDone: () => lensSpring.to(0, { duration: 0.26, bounce: 0 }) });
      wSpring.to(to.w);
    } else {
      xSpring.snap(to.x);
      wSpring.snap(to.w);
    }
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(mount);
  else mount();

  const animateToIndex = (nextIdx, velocity) => {
    const to = measure(nextIdx);
    if (!to) return;
    lensSpring.to(1);
    popSpring.to(1, { onDone: () => popSpring.to(0, { duration: 0.28, bounce: 0.2 }) });
    xSpring.to(to.x, {
      velocity,
      onDone: () => lensSpring.to(0, { duration: 0.26, bounce: 0 }),
    });
    wSpring.to(to.w);
  };

  // Lifecycle 2: In-place selection change (aria-pressed mutation or click)
  const syncSelection = () => {
    if (!el.isConnected) { disconnect(); return; }
    const nextIdx = readActiveIndex();
    if (nextIdx === localIdx) return;
    localIdx = nextIdx;
    if (key) segmentedState.set(key, nextIdx);
    animateToIndex(nextIdx);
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

  let drag = null;
  let suppressClick = false;
  const samples = [];
  const addSample = (x) => {
    const t = typeof performance !== 'undefined' ? performance.now() : Date.now();
    samples.push({ t, x });
    while (samples.length > 6 || (samples.length > 2 && t - samples[0].t > 100)) samples.shift();
  };
  const readVelocity = () => {
    if (samples.length < 2) return 0;
    const dt = (samples[samples.length - 1].t - samples[0].t) / 1000;
    return dt > 0.004 ? (samples[samples.length - 1].x - samples[0].x) / dt : 0;
  };
  el.addEventListener('pointerdown', (e) => {
    el.classList.add('is-pressing');
    const activeBtn = buttons[localIdx];
    if (e.button === 0 && activeBtn && (e.target === activeBtn || activeBtn.contains(e.target))) {
      drag = { id: e.pointerId, startX: e.clientX, originX: xSpring.x, active: false };
      samples.length = 0;
      addSample(e.clientX);
    }
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    addSample(e.clientX);
    if (!drag.active && Math.abs(e.clientX - drag.startX) < 5) return;
    if (!drag.active) {
      drag.active = true;
      suppressClick = true;
      try { el.setPointerCapture?.(e.pointerId); } catch { /* noop */ }
      lensSpring.to(1);
    }
    const first = measure(0);
    const last = measure(buttons.length - 1);
    if (!first || !last) return;
    const minX = first.x;
    const maxX = Math.max(minX, last.x + last.w - wSpring.x);
    const raw = drag.originX + (e.clientX - drag.startX);
    const span = Math.max(24, el.clientWidth || 120);
    const clamped = raw < minX
      ? minX + rubberband(raw - minX, span, 0.35)
      : (raw > maxX ? maxX + rubberband(raw - maxX, span, 0.35) : raw);
    xSpring.snap(clamped);
  });
  const clearPress = (e) => {
    el.classList.remove('is-pressing');
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const wasActive = drag.active;
    drag = null;
    if (!wasActive) return;
    const vel = readVelocity();
    const projectedCenter = project(xSpring.x, vel, 0.992) + wSpring.x * 0.5;
    let bestIdx = localIdx;
    let bestDist = Infinity;
    for (let i = 0; i < buttons.length; i += 1) {
      const box = measure(i);
      if (!box) continue;
      const d = Math.abs(projectedCenter - (box.x + box.w * 0.5));
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx !== localIdx && buttons[bestIdx]) {
      buttons[bestIdx].click();
      animateToIndex(bestIdx, vel);
    } else {
      animateToIndex(localIdx, vel);
    }
    setTimeout(() => { suppressClick = false; }, 0);
  };
  el.addEventListener('click', (e) => {
    if (suppressClick) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  el.addEventListener('pointerup', clearPress);
  el.addEventListener('pointercancel', clearPress);
  el.addEventListener('pointerleave', (e) => {
    el.classList.remove('is-pressing');
    if (drag && !drag.active) drag = null;
    else if (drag && drag.active) clearPress(e);
  });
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

/**
 * Attaches an iOS 27 1:1 track-lens capsule thumb + rubberband stretch to
 * `.lg-slider` wrapping `input.lg-slider-range`.
 */
export function bindSlider(wrap) {
  if (!wrap || typeof document === 'undefined' || !wrap.dataset || wrap.dataset.lgSlider) return;
  const input = wrap.querySelector('input.lg-slider-range');
  if (!input) return;
  wrap.dataset.lgSlider = '1';
  wrap.classList.add('has-lens');

  const track = document.createElement('span');
  track.className = 'lg-slider-track';
  track.setAttribute('aria-hidden', 'true');
  const thumb = document.createElement('span');
  thumb.className = 'lg-slider-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  const lens = document.createElement('span');
  lens.className = 'lg-slider-lens';
  lens.setAttribute('aria-hidden', 'true');
  thumb.appendChild(lens);

  if (typeof wrap.insertBefore === 'function') {
    wrap.insertBefore(track, input);
    wrap.insertBefore(thumb, input);
  } else {
    wrap.appendChild(track);
    wrap.appendChild(thumb);
  }

  const THUMB_W = 38;
  const readRatio = () => {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const val = Number(input.value || 0);
    return max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;
  };

  const posSpring = new Spring({ value: readRatio() }, { duration: 0.24, bounce: 0 });
  const pressSpring = new Spring({ value: 0 }, { duration: 0.25, bounce: 0.2 });
  const stretchSpring = new Spring({ value: 0 }, { duration: 0.35, bounce: 0.22 });

  const sync = () => {
    const fieldW = Math.max(THUMB_W + 4, wrap.offsetWidth || 200);
    const r = Math.max(0, Math.min(1, posSpring.x));
    const stretch = stretchSpring.x;
    const travel = Math.max(1, fieldW - THUMB_W);
    const thumbX = r * travel + stretch;
    const centrePx = thumbX + THUMB_W / 2;
    const pct = Math.min(100, Math.max(0, (centrePx / fieldW) * 100));
    const fillBg = 'linear-gradient(to right,var(--accent) 0%,var(--accent) ' + pct.toFixed(2)
      + '%,var(--surface-3) ' + pct.toFixed(2) + '%,var(--surface-3) 100%)';

    track.style.background = fillBg;
    if (Math.abs(stretch) > 0.1) {
      track.style.transformOrigin = stretch < 0 ? '100% 50%' : '0% 50%';
      track.style.transform = 'scaleX(' + (1 + Math.abs(stretch) / fieldW).toFixed(4) + ')';
    } else {
      track.style.transform = '';
    }

    const scale = 1 + pressSpring.x * 0.30;
    thumb.style.transformOrigin = (r * 100).toFixed(1) + '% 50%';
    thumb.style.transform = 'translate3d(' + thumbX.toFixed(2) + 'px,-50%,0) scale(' + scale.toFixed(4) + ')';
    lens.style.width = fieldW.toFixed(0) + 'px';
    lens.style.background = fillBg;
    lens.style.left = (-thumbX + (THUMB_W / 2 - r * THUMB_W) * (1 - scale)).toFixed(2) + 'px';
  };

  posSpring.on(sync);
  pressSpring.on(sync);
  stretchSpring.on(sync);
  sync();

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (!wrap.isConnected) { ro.disconnect(); return; }
      sync();
    });
    ro.observe(wrap);
  }

  let pointer = null;
  input.addEventListener('input', () => {
    const next = readRatio();
    if (pointer != null) posSpring.snap(next);
    else posSpring.to(next);
  });
  input.addEventListener('pointerdown', (e) => {
    pointer = e.pointerId;
    wrap.classList.add('is-pressing');
    pressSpring.to(1);
  });
  input.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointer || !wrap.getBoundingClientRect) return;
    const rect = wrap.getBoundingClientRect();
    if (!rect.width) return;
    const overLeft = rect.left - e.clientX;
    const overRight = e.clientX - rect.right;
    if (overLeft > 0) stretchSpring.snap(-rubberband(overLeft, 10, 0.55));
    else if (overRight > 0) stretchSpring.snap(rubberband(overRight, 10, 0.55));
    else if (stretchSpring.x !== 0) stretchSpring.snap(0);
  });
  const release = (e) => {
    if (pointer == null || (e && e.pointerId != null && e.pointerId !== pointer)) return;
    pointer = null;
    wrap.classList.remove('is-pressing');
    pressSpring.to(0);
    stretchSpring.to(0);
  };
  input.addEventListener('pointerup', release);
  input.addEventListener('pointercancel', release);
}
