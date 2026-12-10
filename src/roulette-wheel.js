const SLICE_PALETTE = [
  { bg: '#7c3aed', fg: '#ffffff' }, // Vivid violet
  { bg: '#06b6d4', fg: '#06202a' }, // Cyan
  { bg: '#f59e0b', fg: '#1f1300' }, // Amber
  { bg: '#ec4899', fg: '#ffffff' }, // Magenta
  { bg: '#10b981', fg: '#032219' }, // Emerald
  { bg: '#3b82f6', fg: '#ffffff' }, // Cobalt
  { bg: '#f97316', fg: '#230d00' }, // Orange
  { bg: '#8b5cf6', fg: '#ffffff' }, // Lavender
  { bg: '#14b8a6', fg: '#042220' }, // Teal
  { bg: '#e11d48', fg: '#ffffff' }, // Rose
];

const TAU = Math.PI * 2;
const POINTER_ANGLE = -Math.PI / 2; // 12 o'clock top pointer
const MAX_VISUAL_SLICES = 64;
export const DEFAULT_SPIN_DURATION_MS = 16800; // 3x slower (16.8s vs original 5.6s)

export function cryptoRandomFloat() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint32Array(2);
    crypto.getRandomValues(arr);
    // Construct a 53-bit uniform float in [0, 1)
    const high = arr[0] >>> 5; // 27 bits
    const low = arr[1] >>> 6; // 26 bits
    return (high * 67108864 + low) / 9007199254740992;
  }
  return Math.random();
}

export function normalizeAngle(angle) {
  const mod = angle % TAU;
  return mod < 0 ? mod + TAU : mod;
}

/**
 * Pick a winner fairly using exact mathematical weights (or uniform 1/N in equal mode).
 */
export function pickWeightedParticipant(entries, { weighted = true, rng = cryptoRandomFloat } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }

  const weights = entries.map((entry) => (weighted ? Math.max(1, Number(entry.amount) || 1) : 1));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (totalWeight <= 0) return null;

  const threshold = rng() * totalWeight;
  let cumulative = 0;
  let winnerIndex = entries.length - 1;

  for (let i = 0; i < entries.length; i += 1) {
    cumulative += weights[i];
    if (threshold < cumulative) {
      winnerIndex = i;
      break;
    }
  }

  const winner = entries[winnerIndex];
  const probability = weights[winnerIndex] / totalWeight;

  return {
    winner,
    winnerIndex,
    probability,
    totalWeight,
  };
}

/**
 * Build visually balanced wheel slices while keeping a pre-selected winner (or all entries)
 * accurately positioned on the wheel.
 */
export function computeWheelSlices(entries, { weighted = true, ensureLogin = null } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }

  let visible = entries;
  let othersCount = 0;
  let othersWeight = 0;

  if (entries.length > MAX_VISUAL_SLICES) {
    const cap = MAX_VISUAL_SLICES - 1;
    const head = entries.slice(0, cap - 1);
    const tail = entries.slice(cap - 1);

    let ensuredEntry = null;
    if (ensureLogin) {
      const inHead = head.some((e) => e.login === ensureLogin);
      if (!inHead) {
        ensuredEntry = tail.find((e) => e.login === ensureLogin) || null;
      }
    }

    if (ensuredEntry) {
      const remainingTail = tail.filter((e) => e.login !== ensureLogin);
      visible = [...head, ensuredEntry];
      othersCount = remainingTail.length;
      othersWeight = remainingTail.reduce((s, e) => s + (weighted ? Math.max(1, e.amount) : 1), 0);
    } else {
      const promoted = tail[0];
      const remainingTail = tail.slice(1);
      visible = [...head, promoted];
      othersCount = remainingTail.length;
      othersWeight = remainingTail.reduce((s, e) => s + (weighted ? Math.max(1, e.amount) : 1), 0);
    }
  }

  const rawItems = visible.map((entry) => ({
    entry,
    weight: weighted ? Math.max(1, Number(entry.amount) || 1) : 1,
    isOtherBucket: false,
  }));

  if (othersCount > 0) {
    rawItems.push({
      entry: {
        login: '__others__',
        displayName: `+${othersCount} others`,
        amount: othersWeight,
      },
      weight: Math.max(1, othersWeight),
      isOtherBucket: true,
    });
  }

  const totalRaw = rawItems.reduce((sum, item) => sum + item.weight, 0);
  const minVisualRatio = Math.min(0.015, 0.5 / rawItems.length);

  // Give ultra-tiny slivers a small minimum visual arc so every participant stays legible on canvas
  const adjustedWeights = rawItems.map((item) =>
    Math.max(item.weight / totalRaw, minVisualRatio),
  );
  const adjustedSum = adjustedWeights.reduce((sum, w) => sum + w, 0);

  let cursor = 0;
  return rawItems.map((item, idx) => {
    const span = (adjustedWeights[idx] / adjustedSum) * TAU;
    const startAngle = cursor;
    const endAngle = cursor + span;
    cursor = endAngle;

    const palette = item.isOtherBucket
      ? { bg: '#475569', fg: '#f8fafc' }
      : SLICE_PALETTE[idx % SLICE_PALETTE.length];

    // Avoid matching adjacent slice colors when wrap-around hits index 0
    const resolvedPalette =
      !item.isOtherBucket &&
      idx === rawItems.length - 1 &&
      rawItems.length > 2 &&
      idx % SLICE_PALETTE.length === 0
        ? SLICE_PALETTE[2]
        : palette;

    return {
      index: idx,
      entry: item.entry,
      isOtherBucket: item.isOtherBucket,
      startAngle,
      endAngle,
      midAngle: startAngle + span / 2,
      span,
      bg: resolvedPalette.bg,
      fg: resolvedPalette.fg,
    };
  });
}

export class RouletteSoundEffects {
  constructor() {
    this.enabled = true;
    this.ctx = null;
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
  }

  #ensureContext() {
    if (!this.enabled) return null;
    const AudioCtx = typeof AudioContext !== 'undefined' ? AudioContext : window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playTick(velocityRatio = 0.5) {
    const ctx = this.#ensureContext();
    if (!ctx) return;

    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520 + velocityRatio * 340, now);
      osc.frequency.exponentialRampToValueAtTime(180, now + 0.032);

      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.035);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.04);
    } catch {
      // Ignore audio failures
    }
  }

  playWinFanfare() {
    const ctx = this.#ensureContext();
    if (!ctx) return;

    try {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      const now = ctx.currentTime;
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const start = now + idx * 0.085;
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);

        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.11, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.36);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.38);
      });
    } catch {
      // Ignore audio failures
    }
  }
}

export class RouletteWheelController {
  constructor({ canvas, pointerEl, onTick, onSpinComplete }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.pointerEl = pointerEl || null;
    this.onTick = onTick ?? (() => {});
    this.onSpinComplete = onSpinComplete ?? (() => {});

    this.entries = [];
    this.weighted = true;
    this.slices = [];
    this.angle = 0;
    this.spinning = false;
    this.rafId = null;
    this.highlightLogin = null;
    this.lastSliceUnderPointer = -1;

    this.#bindResize();
  }

  #bindResize() {
    if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(() => this.draw());
      this.resizeObserver.observe(this.canvas.parentElement);
    }
  }

  destroy() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
  }

  setData(entries, { weighted = true } = {}) {
    if (this.spinning) return;
    this.entries = Array.isArray(entries) ? entries : [];
    this.weighted = weighted;
    this.highlightLogin = null;
    this.slices = computeWheelSlices(this.entries, { weighted });
    this.draw();
  }

  getSliceIndexAtPointer(wheelAngle = this.angle) {
    if (this.slices.length === 0) return -1;
    // Pointer angle in wheel-local coordinates
    const localAngle = normalizeAngle(POINTER_ANGLE - wheelAngle);
    for (let i = 0; i < this.slices.length; i += 1) {
      const s = this.slices[i];
      if (localAngle >= s.startAngle && localAngle < s.endAngle) {
        return i;
      }
    }
    return this.slices.length - 1;
  }

  spin({ reducedMotion = false, durationMs = DEFAULT_SPIN_DURATION_MS } = {}) {
    if (this.spinning || this.entries.length === 0) {
      return null;
    }

    const pick = pickWeightedParticipant(this.entries, { weighted: this.weighted });
    if (!pick) return null;

    const { winner, probability } = pick;
    this.highlightLogin = null;
    this.slices = computeWheelSlices(this.entries, {
      weighted: this.weighted,
      ensureLogin: winner.login,
    });

    const winnerSlice = this.slices.find(
      (s) => !s.isOtherBucket && s.entry.login === winner.login,
    );
    if (!winnerSlice) return null;

    // Land comfortably inside the slice away from boundaries (18% - 82% of slice span)
    const landingOffset = winnerSlice.span * (0.18 + cryptoRandomFloat() * 0.64);
    const targetLocalAngle = winnerSlice.startAngle + landingOffset;
    const desiredFinalMod = normalizeAngle(POINTER_ANGLE - targetLocalAngle);

    if (reducedMotion) {
      this.angle = desiredFinalMod;
      this.highlightLogin = winner.login;
      this.draw();
      const result = { winner, probability };
      queueMicrotask(() => this.onSpinComplete(result));
      return result;
    }

    const currentMod = normalizeAngle(this.angle);
    const modDiff = normalizeAngle(desiredFinalMod - currentMod);
    const fullSpins = (6 + Math.floor(cryptoRandomFloat() * 3)) * TAU;
    const startAngle = this.angle;
    const totalDelta = fullSpins + modDiff;
    const spinDurationMs = Math.max(1000, Number(durationMs) || DEFAULT_SPIN_DURATION_MS);
    const startTime = performance.now();

    this.spinning = true;
    this.lastSliceUnderPointer = this.getSliceIndexAtPointer(this.angle);

    const frame = (now) => {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / spinDurationMs);
      // Quartic ease-out for satisfying fast start and dramatic suspenseful slow-down
      const eased = 1 - (1 - t) ** 4;
      this.angle = startAngle + totalDelta * eased;

      const currentIdx = this.getSliceIndexAtPointer(this.angle);
      if (currentIdx !== this.lastSliceUnderPointer && currentIdx !== -1) {
        this.lastSliceUnderPointer = currentIdx;
        const speedRatio = Math.max(0, 1 - t);
        this.#nudgePointer(speedRatio);
        this.onTick(speedRatio);
      }

      this.draw();

      if (t < 1) {
        this.rafId = requestAnimationFrame(frame);
      } else {
        this.rafId = null;
        this.spinning = false;
        this.angle = startAngle + totalDelta;
        this.highlightLogin = winner.login;
        this.#clearPointerNudge();
        this.draw();
        this.onSpinComplete({ winner, probability });
      }
    };

    this.rafId = requestAnimationFrame(frame);
    return { winner, probability };
  }

  #nudgePointer(intensity) {
    if (!this.pointerEl) return;
    const deg = -(10 + Math.round(intensity * 16));
    this.pointerEl.style.setProperty('--pointer-kick', `${deg}deg`);
  }

  #clearPointerNudge() {
    if (!this.pointerEl) return;
    this.pointerEl.style.setProperty('--pointer-kick', '0deg');
  }

  draw() {
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!canvas || !ctx) return;

    const rect = canvas.getBoundingClientRect();
    const cssSize = Math.max(240, Math.min(rect.width || 520, rect.height || 520));
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const targetPx = Math.round(cssSize * dpr);

    if (canvas.width !== targetPx || canvas.height !== targetPx) {
      canvas.width = targetPx;
      canvas.height = targetPx;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssSize, cssSize);

    const cx = cssSize / 2;
    const cy = cssSize / 2;
    const outerRadius = cssSize / 2 - 12;
    const rimWidth = 10;
    const wheelRadius = outerRadius - rimWidth;

    // Outer metallic ring
    ctx.beginPath();
    ctx.arc(cx, cy, outerRadius, 0, TAU);
    ctx.fillStyle = '#18181b';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.stroke();

    if (this.slices.length === 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, wheelRadius, 0, TAU);
      ctx.fillStyle = '#27272a';
      ctx.fill();

      ctx.fillStyle = '#e4e4e7';
      ctx.font = `600 ${Math.max(14, Math.round(cssSize * 0.038))}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Waiting for entries…', cx, cy - wheelRadius * 0.52);
      ctx.restore();
      return;
    }

    // Draw wheel slices
    for (const slice of this.slices) {
      const start = slice.startAngle + this.angle;
      const end = slice.endAngle + this.angle;
      const isWinner =
        this.highlightLogin !== null && !slice.isOtherBucket && slice.entry.login === this.highlightLogin;

      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, wheelRadius, start, end);
      ctx.closePath();
      ctx.fillStyle = slice.bg;
      ctx.fill();

      if (isWinner) {
        ctx.save();
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#fef08a';
        ctx.stroke();
        ctx.restore();
      } else if (this.slices.length > 1) {
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.45)';
        ctx.stroke();
      }

      // Draw slice label when arc is wide enough to read
      if (slice.span >= 0.07) {
        const mid = start + slice.span / 2;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(mid);

        const fontSize = Math.max(10, Math.min(16, Math.round(cssSize * 0.03 * Math.min(1, slice.span / 0.24))));
        ctx.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
        ctx.fillStyle = slice.fg;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';

        const maxLabelPx = wheelRadius * 0.62;
        const label = truncateCanvasText(ctx, slice.entry.displayName, maxLabelPx);
        ctx.fillText(label, wheelRadius - 14, 0);
        ctx.restore();
      }
    }

    // Peg dots along rim for crisp casino wheel look
    const pegCount = Math.min(36, Math.max(12, this.slices.length));
    for (let i = 0; i < pegCount; i += 1) {
      const theta = (i / pegCount) * TAU + this.angle;
      const px = cx + Math.cos(theta) * (outerRadius - rimWidth / 2);
      const py = cy + Math.sin(theta) * (outerRadius - rimWidth / 2);
      ctx.beginPath();
      ctx.arc(px, py, 2.4, 0, TAU);
      ctx.fillStyle = i % 2 === 0 ? '#fde68a' : '#f8fafc';
      ctx.fill();
    }

    // Subtle inner shadow ring behind center Roll button
    ctx.beginPath();
    ctx.arc(cx, cy, wheelRadius * 0.24, 0, TAU);
    ctx.fillStyle = 'rgba(9, 9, 11, 0.35)';
    ctx.fill();

    ctx.restore();
  }
}

function truncateCanvasText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) {
    return text;
  }
  let low = 1;
  let high = text.length;
  let best = '…';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = `${text.slice(0, mid)}…`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}
