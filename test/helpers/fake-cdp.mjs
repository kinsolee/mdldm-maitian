import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { parseHTML } from 'linkedom';

const fixture = new URL('../fixtures/ytsync/upload-dialog.html', import.meta.url);

function hasLayout(el) {
  for (let node = el; node; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.style.display === 'none') return false;
  }
  return el.isConnected;
}

export function makeFakeCdp(mode = 'ok', { html = fixture, url = fixture } = {}) {
  const { document, HTMLElement, HTMLInputElement, Event } = parseHTML(readFileSync(html, 'utf8'));
  Object.defineProperties(HTMLElement.prototype, {
    innerText: { configurable: true, get() { return this.textContent; } },
    getClientRects: { configurable: true, value() { return hasLayout(this) ? [{}] : []; } },
    offsetParent: { configurable: true, get() { return hasLayout(this) ? this.parentElement : null; } },
  });
  const location = new URL(url);
  location.searchParams.set('mode', mode);
  const getComputedStyle = (el) => ({ visibility: el.style.visibility || 'visible' });
  const context = createContext({ document, location, URL, URLSearchParams, getComputedStyle, HTMLInputElement, Event });
  context.window = context;
  const run = (expression) => runInContext(expression, context);
  for (const script of document.querySelectorAll('script')) run(script.textContent);

  return {
    async evaluate(_tab, expression) { return structuredClone(run(expression)); },
    async click(_tab, expression) {
      const el = run(expression);
      if (!el) return false;
      if (!el.disabled && !el.hasAttribute('disabled')) el.dispatchEvent(new Event('click', { bubbles: true }));
      return true;
    },
    async setFiles(_tab, expression, files) {
      const input = run(expression);
      if (input?.localName !== 'input' || input.type !== 'file') throw new Error('找不到文件输入框');
      Object.defineProperty(input, 'files', {
        configurable: true, value: files.map((path) => ({ path, name: basename(path) })),
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    },
    async sleep() {},
    async screenshot() { return Buffer.alloc(0); },
  };
}
