/**
 * Codificador AV1 — shell do app standalone
 *
 * Fornece o mínimo de window.Brodrigos para o tool.js rodar fora do hub:
 * register (chama init), el, $, $$, toast, fmtNumber e um modal falso.
 * Assim existe UM código de interface, usado nos dois modos.
 */
(function (global) {
  'use strict';

  const tools = new Map();
  let closeHandlers = [];

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined) continue;
      if (key === 'class') node.className = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'style' && typeof value === 'object') {
        Object.assign(node.style, value);
      } else if (value === true) node.setAttribute(key, '');
      else if (value !== false) node.setAttribute(key, value);
    }
    for (const child of [].concat(children)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function fmtNumber(value) {
    return new Intl.NumberFormat('pt-BR').format(value ?? 0);
  }

  function toast(message, type = 'info', options = {}) {
    const host = $('#toast-host');
    if (!host) return;
    const icons = { success: '✓', error: '✕', warning: '!', info: 'i' };
    const node = el('div', { class: `toast toast-${type}` }, [
      el('span', { class: 'toast-icon', text: icons[type] || icons.info }),
      el('span', { class: 'toast-msg', text: message }),
    ]);
    host.append(node);
    requestAnimationFrame(() => node.classList.add('is-visible'));
    const ttl = options.duration ?? (type === 'error' ? 7000 : 4000);
    setTimeout(() => {
      node.classList.remove('is-visible');
      setTimeout(() => node.remove(), 260);
    }, ttl);
  }

  function register(def) {
    if (!def || !def.id || typeof def.init !== 'function') {
      console.error('[AV1] registro inválido', def);
      return false;
    }
    tools.set(def.id, def);
    return true;
  }

  function mount(def) {
    const body = $('#tool-body');
    const footer = $('#app-footer');
    body.textContent = '';
    footer.hidden = true;

    const ctx = {
      el, $, $$, toast, fmtNumber,
      // Não há modal no standalone: fechar = recarregar o estado da página.
      close: () => {},
      onClose: (handler) => { if (typeof handler === 'function') closeHandlers.push(handler); },
      setFooter: (node) => {
        footer.textContent = '';
        if (node) footer.append(node);
        footer.hidden = !node;
      },
      setSubtitle: () => {},
    };

    try {
      def.init(body, ctx);
    } catch (err) {
      console.error('[AV1] falha ao iniciar:', err);
      body.append(el('div', { class: 'tool-error' }, [
        el('strong', { text: 'A interface falhou ao iniciar.' }),
        el('p', { text: err.message }),
      ]));
    }
  }

  global.Brodrigos = {
    register,
    open: () => {},
    close: () => {},
    toast,
    el, $, $$, fmtNumber,
    api: {},
    refreshHealth: () => {},
    loadTools: () => {},
    get tools() { return Array.from(tools.values()); },
  };

  document.addEventListener('DOMContentLoaded', () => {
    for (const def of tools.values()) mount(def);
    if (!tools.size) {
      document.getElementById('tool-body').append(el('p', { class: 'muted', text: 'Nenhuma ferramenta registrada.' }));
    }
  });
})(window);
