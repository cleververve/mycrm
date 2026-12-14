// Помощники смоука mycrm для сценариев cdp.cjs: const h = require(__dirname_скилла + '/scripts/smoke-lib.cjs')(b);
// Проверено 2026-12-14 (вкладки формы записи).
const fs = require('fs');
const BASE = process.env.MYCRM_WEB || 'http://127.0.0.1:5173';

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
  };
};
