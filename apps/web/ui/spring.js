/*
 * spring.js — Apple spring physics & gesture math (zero DOM coupling).
 */

export const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
  : false;

function springParams(duration, bounce) {
  const k = Math.pow((2 * Math.PI) / duration, 2);
  const c = bounce >= 0
    ? (4 * Math.PI * (1 - bounce)) / duration
    : (4 * Math.PI) / (duration * (1 + bounce));
  return { k, c };
}

export class Spring {
  constructor(state = {}, opts = {}) {
    this.x = state.value || 0;
    this.v = state.velocity || 0;
    this.target = this.x;
    this.duration = Math.max(0.08, opts.duration || 0.5);
    this.bounce = opts.bounce == null ? 0 : opts.bounce;
    this.listeners = [];
    this._raf = 0;
    this._last = 0;
    this._done = null;
  }

  isRunning() {
    return Boolean(this._raf);
  }

  snap(target) {
    if (this._raf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._raf);
    }
    this._raf = 0;
    this._last = 0;
    this.x = target;
    this.v = 0;
    this.target = target;
    this._emit();
    const cb = this._done;
    this._done = null;
    if (cb) cb();
    return this;
  }

  to(target, opts = {}) {
    this.target = target;
    if (opts.velocity != null) this.v = opts.velocity;
    this._done = typeof opts.onDone === 'function' ? opts.onDone : null;
    if (opts.duration != null && opts.duration < 0.08) {
      return this.snap(target);
    }
    if (opts.duration && opts.duration >= 0.08) this.duration = opts.duration;
    if (opts.bounce != null) this.bounce = opts.bounce;
    if (reducedMotion || typeof requestAnimationFrame !== 'function') {
      return this.snap(target);
    }
    this._last = 0;
    if (!this._raf) {
      let inTick = false;
      const tick = (now) => {
        if (inTick || now == null) {
          this.x = this.target;
          this.v = 0;
          this._emit();
          this._raf = 0;
          this._last = 0;
          const cb = this._done;
          this._done = null;
          if (cb) cb();
          return;
        }
        inTick = true;
        const dt = this._last ? Math.min(0.032, (now - this._last) / 1000) : 1 / 60;
        this._last = now;
        const p = springParams(this.duration, this.bounce);
        const steps = Math.max(1, Math.round(dt / (1 / 240)));
        const h = dt / steps;
        for (let i = 0; i < steps; i += 1) {
          this.v += (-p.k * (this.x - this.target) - p.c * this.v) * h;
          this.x += this.v * h;
        }
        this._emit();
        if (Math.abs(this.x - this.target) < 0.0005 && Math.abs(this.v) < 0.02) {
          this.x = this.target;
          this.v = 0;
          this._emit();
          this._raf = 0;
          this._last = 0;
          const cb = this._done;
          this._done = null;
          if (cb) cb();
        } else {
          this._raf = requestAnimationFrame(tick);
        }
        inTick = false;
      };
      this._raf = requestAnimationFrame(tick);
    }
    return this;
  }

  on(fn) {
    this.listeners.push(fn);
    return this;
  }

  _emit() {
    for (const fn of this.listeners) fn(this.x, this.v);
  }
}

export function createSpring(state, opts) {
  return new Spring(state, opts);
}

export function rubberband(x, d, c = 0.55) {
  const sign = x < 0 ? -1 : 1;
  const abs = Math.abs(x);
  return sign * (1 - 1 / ((abs * c) / d + 1)) * d;
}

export function project(position, velocityPerSec, rate = 0.998) {
  const v = velocityPerSec / 1000;
  return position + (v * rate) / (1 - rate);
}
