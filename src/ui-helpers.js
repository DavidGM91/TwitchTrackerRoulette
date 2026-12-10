/**
 * Shared accessible UI helpers following Modern Web Guidance:
 * - Native <dialog> progressive fallback for closedby="any"
 * - Invoker-command copy button with clipboard + legacyCopy fallback and live status bubble
 * - Theme management and safe URL / text formatting
 */

export function applyTheme(theme) {
  const normalized = theme === 'dark' || theme === 'light' ? theme : 'auto';
  document.documentElement.dataset.theme = normalized;
  if (normalized === 'dark') {
    document.documentElement.style.colorScheme = 'dark';
  } else if (normalized === 'light') {
    document.documentElement.style.colorScheme = 'light';
  } else {
    document.documentElement.style.colorScheme = 'light dark';
  }
}

/**
 * Progressive enhancement fallback for <dialog closedby="any"> when unsupported.
 */
export function setupDialogClosedByFallback() {
  if (typeof HTMLDialogElement === 'undefined') return;

  // Fallback for declarative command="show-modal" / "close" when Invoker Commands aren't supported
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const btn = event.target.closest?.('button[command][commandfor]');
      if (!btn) return;
      const cmd = btn.getAttribute('command');
      const target = document.getElementById(btn.getAttribute('commandfor'));
      if (!target || !(target instanceof HTMLDialogElement)) return;
      if (cmd === 'show-modal' && !target.open) {
        target.showModal();
      } else if (cmd === 'close' && target.open) {
        target.close('');
      }
    });
  }

  if ('closedBy' in HTMLDialogElement.prototype) return;

  const isOutside = (event, dialog) => {
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (event) => {
      pressedOutside = isOutside(event, dialog);
    });
    dialog.addEventListener('pointerup', (event) => {
      if (pressedOutside && isOutside(event, dialog)) {
        dialog.close('');
      }
      pressedOutside = false;
    });
  }
}

function legacyCopy(text) {
  const previousFocus = document.activeElement;
  const field = Object.assign(document.createElement('textarea'), { value: text });
  field.setAttribute('readonly', '');
  field.className = 'legacy-copy-field';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}

/**
 * Initialize all [command="--copy"] buttons on the page using native Invoker Commands
 * with a fallback click handler only when CommandEvent is unavailable.
 */
export function initCopyButtons() {
  const timers = new WeakMap();
  let lastAnnouncement = '';

  function report(button, ok, customEmpty = false) {
    const tip = button.nextElementSibling;
    clearTimeout(timers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');

    let message = customEmpty ? 'Nothing to copy' : ok ? 'Copied' : 'Copy failed';
    if (message === lastAnnouncement) {
      message += '\u00A0';
    }
    lastAnnouncement = message;

    if (tip) tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    if (tip) {
      requestAnimationFrame(() => {
        tip.textContent = message;
      });
    }

    timers.set(
      button,
      setTimeout(() => {
        button.removeAttribute('data-copied');
        button.removeAttribute('data-failed');
        if (tip) tip.textContent = '';
      }, 2200),
    );
  }

  async function handleCopy(button, target) {
    if (!button || !target) return;
    const raw = target.matches('input, textarea')
      ? target.value
      : target.tagName === 'PRE'
        ? target.textContent
        : target.innerText;
    const text = (raw || '').trim();

    if (!text) {
      report(button, false, true);
      return;
    }

    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        throw new Error('Clipboard unavailable');
      }
      report(button, true);
    } catch {
      if (legacyCopy(text)) {
        report(button, true);
      } else {
        report(button, false);
      }
    }
  }

  if ('CommandEvent' in window) {
    document.addEventListener(
      'command',
      (event) => {
        if (typeof event.command === 'string' && event.command.startsWith('--copy')) {
          handleCopy(event.source, event.target);
        }
      },
      true,
    );
  } else {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const button = event.target.closest?.('button[command^="--copy"]');
      if (!button) return;
      const targetId = button.getAttribute('commandfor');
      const target = targetId ? document.getElementById(targetId) : null;
      if (target) {
        handleCopy(button, target);
      }
    });
  }
}

export function formatInteger(value) {
  return Math.round(Number(value) || 0).toLocaleString('en-US');
}

export function announcePolite(el, message) {
  if (!el || !message) return;
  el.textContent = '';
  requestAnimationFrame(() => {
    el.textContent = message;
  });
}

export function parseUrlOptions(
  search = typeof location !== 'undefined' ? location.search : '',
  hash = typeof location !== 'undefined' ? location.hash : '',
) {
  const params = new URLSearchParams(search);
  const hashParams = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const overlay =
    params.get('overlay') === '1' ||
    params.get('overlay') === 'true' ||
    params.get('obs') === '1';

  const bgParam = params.get('bg') || (overlay ? 'transparent' : 'default');
  const validBg = ['default', 'transparent', 'chroma-green', 'chroma-blue', 'dark-glass'].includes(
    bgParam,
  )
    ? bgParam
    : overlay
      ? 'transparent'
      : 'default';

  const scaleRaw = Number.parseFloat(params.get('scale') || '1');
  const scale = Number.isFinite(scaleRaw) ? Math.min(2, Math.max(0.6, scaleRaw)) : 1;

  const maxItemsRaw = Number.parseInt(params.get('maxItems') || '8', 10);
  const maxItems = Number.isFinite(maxItemsRaw) ? Math.min(50, Math.max(1, maxItemsRaw)) : 8;

  const catsParam = params.get('categories');
  const categories = catsParam
    ? catsParam
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter((c) => ['subs', 'bits', 'chat', 'viewtime', 'command'].includes(c))
    : ['subs', 'bits', 'chat', 'viewtime', 'command'];

  const minWatchRaw = Number.parseInt(params.get('minWatch') || '0', 10);
  const minWatchMinutes = Number.isFinite(minWatchRaw) && minWatchRaw > 0 ? minWatchRaw : 0;

  return {
    overlay,
    bg: validBg,
    scale,
    maxItems,
    categories:
      categories.length > 0 ? categories : ['subs', 'bits', 'chat', 'viewtime', 'command'],
    channel: params.get('channel') || '',
    category: ['subs', 'bits', 'chat', 'viewtime', 'command'].includes(params.get('category'))
      ? params.get('category')
      : 'subs',
    weighted: params.has('weighted') ? params.get('weighted') !== '0' : null,
    sound: params.has('sound') ? params.get('sound') !== '0' : null,
    removeWinner: params.get('removeWinner') === '1',
    compact: params.get('compact') === '1',
    dataSnapshot: params.get('data') || '',
    chatMessagesParam: params.get('cm') || '',
    authHashParam: hashParams.get('ta') || '',
    cloudRoom: params.get('room') || '',
    cloudKey: params.get('k') || '',
    cloudWorkerUrl: params.get('w') || '',
    roomId: params.get('roomId') || '',
    commandTrigger: params.get('cmd') || '',
    minWatchMinutes,
  };
}

export function applyOverlayDocumentState({ overlay, bg, scale }) {
  const root = document.documentElement;
  if (overlay) {
    root.dataset.overlay = 'true';
  } else {
    delete root.dataset.overlay;
  }

  root.dataset.overlayBg = bg || 'default';
  if (scale && scale !== 1) {
    root.style.setProperty('--overlay-scale', String(scale));
  } else {
    root.style.removeProperty('--overlay-scale');
  }
}
