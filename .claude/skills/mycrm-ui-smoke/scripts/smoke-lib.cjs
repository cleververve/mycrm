// Помощники смоука mycrm для сценариев cdp.cjs: const h = require(__dirname_скилла + '/scripts/smoke-lib.cjs')(b);
// Проверено 2026-12-14 (вкладки формы записи; drag — перетаскивание в редакторе формы), 2026-12-16 (json, ok, relogin, role, user, actions, holdKey).
const fs = require('fs');
const BASE = process.env.MYCRM_WEB || 'http://127.0.0.1:5174';

module.exports = (b) => {
  const js = JSON.stringify;
  return {
    base: BASE,
    async login(username, password) {
      await b.goto(BASE + '/');
      const status = await b.eval(`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:${js(username)},password:${js(password)}})}).then(r=>r.status)`);
      if (status !== 200) throw new Error('login failed: ' + status);
    },
    api: (method, path, body) =>
      b.eval(`fetch(${js('/api' + path)},{method:${js(method)},headers:{'content-type':'application/json'}${body === undefined ? '' : `,body:${js(js(body))}`}}).then(async r=>({status:r.status,body:await r.text()}))`),
    // Ответ с разобранным телом: {status, body} (body — JSON, текст, если не JSON, или null).
    async json(method, path, body) {
      const r = await this.api(method, path, body);
      let parsed = null;
      try { parsed = r.body ? JSON.parse(r.body) : null; } catch { parsed = r.body; }
      return { status: r.status, body: parsed };
    },
    // Подготовка данных: тело ответа, а отказ (статус >= 300) — исключение с телом.
    async ok(method, path, body) {
      const r = await this.json(method, path, body);
      if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    },
    // Другой пользователь в той же вкладке.
    async relogin(username, password) {
      await this.api('POST', '/auth/logout');
      await this.login(username, password);
    },
    // Под администратором: роль с правами на объекты ({account: {read, create, edit, delete}}) → id роли.
    // Новая роль не видит настраиваемых полей (MC-14): fields — {account: {phone: 'edit', fax: 'read'}}.
    async role(name, permissions, fields) {
      const role = await this.ok('POST', '/records/role', { name });
      await this.ok('PUT', `/roles/${role.id}/permissions`, fields ? { permissions, fields } : { permissions });
      return role.id;
    },
    // Под администратором: пользователь роли с паролем → id; extra — например {manager_id}.
    async user(name, username, roleId, password, extra = {}) {
      const user = await this.ok('POST', '/records/app_user', { name, username, role_id: roleId, ...extra });
      await this.ok('PUT', `/users/${user.id}/password`, { password });
      return user.id;
    },
    // Удержанная клавиша на сфокусированном элементе: нажатие, пауза до автоповтора, повторы, отпускание.
    // Ловит кнопки, на которые после действия переходит фокус (Add → Remove новой строки → …).
    async holdKey(key = 'Enter', { delayMs = 500, repeats = 30, everyMs = 33 } = {}) {
      const codes = { Enter: [13, '\r'], ' ': [32, ' '], Tab: [9, ''] };
      const [vk, text] = codes[key] ?? [0, ''];
      const ev = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text, unmodifiedText: text };
      await b.send('Input.dispatchKeyEvent', { type: 'keyDown', ...ev });
      await b.sleep(delayMs);
      for (let i = 0; i < repeats; i++) {
        await b.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...ev });
        await b.sleep(everyMs);
      }
      await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: ev.code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await b.sleep(900);
    },
    // Подписи кнопок и ссылок панели действий карточки записи.
    actions: () => b.eval(`[...document.querySelectorAll('.actions button, .actions a')].map(e=>e.textContent.trim()).join(' | ')`),
    btn: (text) => b.eval(`(()=>{const e=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${js(text)}); if(!e) throw new Error('no button '+${js(text)}); e.click();})()`),
    tab: (re) => b.eval(`(()=>{const e=[...document.querySelectorAll('.tab-strip button')].find(e=>${re}.test(e.textContent)); if(!e) throw new Error('no tab '+${js(String(re))}); e.click();})()`),
    tabs: () => b.eval(`[...document.querySelectorAll('.tab-strip button')].map(e=>e.textContent.trim()+'|'+e.getAttribute('aria-selected')).join(' ; ')`),
    // React-управляемое поле: сеттер прототипа самого элемента + событие input.
    setValue: (sel, v) => b.eval(`(()=>{const el=document.querySelector(${js(sel)}); if(!el) throw new Error('no element '+${js(sel)}); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${js(v)}); el.dispatchEvent(new Event('input',{bubbles:true}));})()`),
    selectValue: (sel, v) => b.eval(`(()=>{const el=document.querySelector(${js(sel)}); if(!el) throw new Error('no select '+${js(sel)}); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${js(v)}); el.dispatchEvent(new Event('change',{bubbles:true}));})()`),
    async shot(path) {
      const s = await b.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path, Buffer.from(s.data, 'base64'));
    },
    errors: () => b.consoleMsgs.filter((m) => !/\[vite\]|DevTools/.test(m)),
    // Центр и рамка элемента; expr — JS-выражение, возвращающее элемент (или null).
    pos: (expr) => b.eval(`(()=>{const e=${expr}; if(!e) return null; const r=e.getBoundingClientRect(); return {x:r.left+r.width/2, y:r.top+r.height/2, top:r.top, left:r.left, w:r.width, h:r.height}})()`),
    // Перетаскивание за ручку (редактор формы, dnd-kit; проверено 2026-12-14). from — JS-выражение элемента-ручки,
    // to() → {x, y} цели в координатах окна (зовётся заново после прокрутки). opts.escape — Escape перед отпусканием,
    // opts.shot — снимок в момент над целью. Возвращает {line, ghost}: была ли линия вставки и текст призрака.
    async drag(from, to, opts = {}) {
      const mouse = (type, x, y) =>
        b.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
      const a = await b.eval(`(()=>{const e=${from}; if(!e) return null; e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:r.left+r.width/2, y:r.top+r.height/2}})()`);
      if (!a) throw new Error('no drag source ' + from);
      const height = await b.eval('innerHeight');
      await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
      await mouse('mousePressed', a.x, a.y);
      await mouse('mouseMoved', a.x + 3, a.y + 3); await b.sleep(30);
      await mouse('mouseMoved', a.x + 8, a.y + 8); await b.sleep(80); // порог PointerSensor — 4 px
      let t = await to();
      let cur = { x: a.x + 8, y: a.y + 8 };
      // Цель у края или за ним: указатель в зону автопрокрутки, пока цель не окажется в середине окна.
      for (let n = 0; n < 60 && (t.y > height - 150 || t.y < 150); n++) {
        cur = { x: a.x + 8, y: t.y > height - 150 ? height - 5 : 3 };
        await mouse('mouseMoved', cur.x, cur.y); await b.sleep(100);
        t = await to();
      }
      for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', cur.x + ((t.x - cur.x) * i) / 8, cur.y + ((t.y - cur.y) * i) / 8); await b.sleep(30); }
      // Доводка: прокрутка может ещё идти — повторять, пока цель не перестанет сдвигаться.
      for (let n = 0; n < 5; n++) { await b.sleep(150); const t2 = await to(); if (Math.abs(t2.y - t.y) < 2) break; t = t2; await mouse('mouseMoved', t.x, t.y); }
      await b.sleep(150);
      if (opts.shot) await this.shot(opts.shot);
      const line = await b.eval(`!!document.querySelector('.drop-line')`);
      const ghost = await b.eval(`document.querySelector('.drag-ghost')?.textContent`);
      if (opts.escape) { await b.key('Escape'); await b.sleep(100); }
      await mouse('mouseReleased', t.x, t.y); await b.sleep(300);
      return { line, ghost };
    },
    // Черновик редактора формы одной строкой на область: [секция: поля] {вкладка: блоки | …} <связанный список>.
    layoutTree: () => b.eval(`[...document.querySelectorAll('.layout-region')].map(r=>r.getAttribute('data-drop-region')+': '+[...r.querySelectorAll(':scope > .layout-block')].map(function blk(bl){ if (bl.classList.contains('layout-block-tabs')) return '{'+[...bl.querySelectorAll(':scope .layout-tabs > .layout-tab')].map(t=>t.querySelector('input').value+': '+[...t.querySelectorAll(':scope > .layout-block')].map(blk).join(' ')).join(' | ')+'}'; if (bl.classList.contains('layout-block-section')) return '['+bl.querySelector('input').value+': '+[...bl.querySelectorAll('[data-drag-field]')].map(f=>f.dataset.dragField).join(',')+']'; return '<'+(bl.getAttribute('aria-label')||'').replace('related list ','')+'>'}).join(' ')).join('\\n')`),
  };
};
