// Живая проверка MC-18 на временной базе (сервер 8081, Vite 5174).
const fs = require('fs');
const DIR = process.env.SMOKE_DIR;
module.exports = async (b) => {
  const h = require('/home/serhii/Projects/mycrm/.claude/skills/mycrm-ui-smoke/scripts/smoke-lib.cjs')(b);
  const J = JSON.stringify;
  const out = (k, v) => console.log(k + ': ' + (typeof v === 'string' ? v : J(v)));
  const adminPw = fs.readFileSync(DIR + '/pw', 'utf8').trim();
  const userPw = adminPw + 'U';
  const text = (sel) => b.eval(`[...document.querySelectorAll(${J(sel)})].map(e=>e.innerText.trim().replace(/[\\n\\t]+/g,' | ')).join(' || ')`);
  const options = () => b.eval(`[...document.querySelectorAll('.lookup-list li')].map(e=>e.textContent.trim()).join(' | ')`);
  const focus = () => b.eval(`(()=>{const e=document.activeElement; return e.tagName+':'+(e.getAttribute('aria-label')||e.textContent.trim().slice(0,30))})()`);
  const full = { read: true, create: true, edit: true, delete: true };
  const rows = () => text('.record-sharing tbody tr');
  const pick = async (label, typed) => {
    await b.click(`input[aria-label=${J(label)}]`); await b.type(typed); await b.sleep(1100);
    const seen = await options();
    await b.key('Enter'); await b.sleep(200);
    return seen;
  };
  const shares = async (object, id) => (await h.ok('GET', `/records/${object}/${id}/shares`)).shares;

  // ---------- Данные ----------
  await h.login('smoke', adminPw);
  const me = await h.ok('GET', '/me');
  out('0 me.system_user_id', typeof me.system_user_id + ' ' + (me.system_user_id !== me.id));
  await h.ok('PUT', '/objects/account/sharing', { sharing: 'private' });
  await h.ok('PUT', '/objects/contact/sharing', { sharing: 'read' });
  const sales = await h.role('Sales', { account: full, contact: full });
  const support = await h.role('Support', { account: { read: true, edit: true }, contact: { read: true, edit: true } });
  const sales2 = await h.role('Sales', { account: { read: true } }); // одноимённая роль — метки строк
  const dana = await h.user('Dana Owner', 'dana_o', sales, userPw);
  const mona = await h.user('Mona Manager', 'mona_m', sales, userPw);
  const eve = await h.user('Eve Support', 'eve_s', support, userPw, { manager_id: mona });
  const finn = await h.user('Finn Extra', 'finn_e', sales, userPw);
  const gus = await h.user('Gus Gone', 'gus_g', sales, userPw);
  const salesUser = await h.user('Sales', 'sales_u', sales, userPw); // пользователь с названием роли
  await h.ok('PUT', `/users/${finn}/roles/${support}`);

  await h.relogin('dana_o', userPw);
  const acme = (await h.ok('POST', '/records/account', { name: 'Acme' })).id;
  const many = [];
  for (let i = 1; i <= 58; i++) many.push((await h.ok('POST', '/records/account', { name: 'Bulk ' + String(i).padStart(2, '0') })).id);
  const kate = (await h.ok('POST', '/records/contact', { last_name: 'Kate' })).id;

  // ---------- 1. Панель Sharing: поиск, роль-получатель ----------
  await b.goto(h.base + '/o/account/' + acme); await b.sleep(1500);
  await h.btn('Sharing'); await b.sleep(800);
  out('1a kinds', await b.eval(`[...document.querySelector('select[aria-label="Share with"]').options].map(o=>o.value+'='+o.textContent).join(',')`));
  out('1a hint on private', await text('.record-sharing > p.hint'));
  out('1a default level', await b.eval(`document.querySelector('select[aria-label="Access for the new user"]').value`));
  await b.click('input[aria-label="User to share with"]'); await b.sleep(1100);
  out('1b user suggestions (no owner, no system user)', await options());
  out('1b eve picked from', await pick('User to share with', 'Eve'));
  await h.btn('Share'); await b.sleep(900);
  out('1b rows', await rows());
  out('1b focus after add', await focus());
  await b.click('input[aria-label="User to share with"]'); await b.type('Eve'); await b.sleep(1100);
  out('1c Eve offered again', await options());
  await b.key('Escape');
  // Смена вида сразу после поиска пользователей: подсказок прежнего вида быть не должно.
  await b.click('input[aria-label="User to share with"]'); await b.sleep(1100);
  // Как в жизни: фокус уходит из поиска на выбор вида, вид меняется, фокус возвращается в поиск.
  await b.eval(`document.querySelector('select[aria-label="Share with"]').focus()`);
  await h.selectValue('select[aria-label="Share with"]', 'role');
  await b.eval(`document.querySelector('input[aria-label="Role to share with"]').focus()`);
  out('1d right after switch', await options());
  await b.sleep(1100);
  out('1d role suggestions', await options());
  await b.type('Supp'); await b.sleep(1100); await b.key('Enter'); await b.sleep(200);
  await h.selectValue('select[aria-label="Access for the new role"]', 'edit');
  await h.btn('Share'); await b.sleep(900);
  out('1e rows', await rows());
  out('1e focus after add', await focus());
  out('1e role link', await b.eval(`[...document.querySelectorAll('.record-sharing tbody a')].map(a=>a.getAttribute('href')).join(' ')`));
  await b.click('input[aria-label="Role to share with"]'); await b.sleep(1100);
  out('1f roles offered now', await options());
  await b.key('Escape');
  out('1g API', (await shares('account', acme)).map((s) => [s.user_name, s.role_name, s.access, s.deleted, Object.keys(s).sort().join(',')]));
  await h.shot(DIR + '/mc18-sharing.png');

  // Смена уровня: фокус возвращается на выбор.
  await b.eval(`document.querySelector('select[aria-label="Access for Eve Support"]').focus()`);
  await h.selectValue('select[aria-label="Access for Eve Support"]', 'edit'); await b.sleep(900);
  out('1h focus after level change', await focus());
  out('1h level', (await shares('account', acme)).find((s) => s.user_id === eve).access);
  await h.selectValue('select[aria-label="Access for Eve Support"]', 'read'); await b.sleep(900);

  // Одноимённые роль и пользователь: метки строк различаются.
  await h.selectValue('select[aria-label="Share with"]', 'role'); await b.sleep(100);
  await pick('Role to share with', 'Sales');
  await h.btn('Share'); await b.sleep(900);
  await h.selectValue('select[aria-label="Share with"]', 'user'); await b.sleep(100);
  out('1i user named Sales picked from', await pick('User to share with', 'Sales'));
  await h.btn('Share'); await b.sleep(900);
  out('1i labels', await b.eval(`[...document.querySelectorAll('.record-sharing tbody button')].map(e=>e.getAttribute('aria-label')).join(' | ')`));

  // Удержанный Enter на Share: одна строка добавлена, ничего не снято.
  const before = (await shares('account', acme)).length;
  await pick('User to share with', 'Gus');
  await b.eval(`[...document.querySelectorAll('.record-sharing button')].find(e=>e.textContent.trim()==='Share').focus()`);
  await h.holdKey('Enter');
  out('1j held Enter on Share', before + ' -> ' + (await shares('account', acme)).length);
  // Удержанный Enter на последнем Remove: снята одна строка.
  await b.eval(`(()=>{const r=[...document.querySelectorAll('.record-sharing tbody button')]; r[r.length-1].focus();})()`);
  const lastLabel = await focus();
  await h.holdKey('Enter');
  out('1k held Enter on last Remove (' + lastLabel + ')', (await shares('account', acme)).map((s) => s.user_name ?? s.role_name + ' (role)'));
  out('1k focus', await focus());
  // Роль Support возвращается в перечень Acme с правкой: у Eve — чтение лично и правка через роль.
  await h.ok('PUT', `/records/account/${acme}/shares/${support}`, { access: 'edit' });

  // ---------- 2. Объект read: подсказка и уровень по умолчанию ----------
  await b.goto(h.base + '/o/contact/' + kate); await b.sleep(1500);
  await h.btn('Sharing'); await b.sleep(800);
  out('2 hint', await text('.record-sharing > p.hint'));
  out('2 default level', await b.eval(`document.querySelector('select[aria-label="Access for the new user"]').value`));
  await pick('User to share with', 'Eve'); await h.btn('Share'); await b.sleep(900);
  out('2 level kept after add', await b.eval(`document.querySelector('select[aria-label="Access for the new user"]').value`));
  out('2 shared as', (await shares('contact', kate)).map((s) => s.user_name + ':' + s.access));

  // Много записей — роли Support (для страниц обзора).
  for (const id of many) await h.ok('PUT', `/records/account/${id}/shares/${support}`, { access: 'read' });
  // Gus получает доступ и уходит в корзину.
  await h.ok('PUT', `/records/account/${many[0]}/shares/${gus}`, { access: 'read' });

  // ---------- 3. Доступ получателей ----------
  await h.relogin('eve_s', userPw);
  let r = await h.ok('GET', '/records/account/' + acme);
  out('3 eve _access (user read + role edit)', r._access);
  out('3 eve list', (await h.ok('GET', '/records/account?limit=100')).records.length);
  out('3 eve patch', (await h.json('PATCH', '/records/account/' + acme, { name: 'Acme!' })).status);
  out('3 eve delete', (await h.json('DELETE', '/records/account/' + acme)).status);
  out('3 eve owner change', (await h.json('PATCH', '/records/account/' + acme, { owner_id: eve })).body?.error?.code);
  out('3 eve shares list', (await h.json('GET', `/records/account/${acme}/shares`)).status);
  out('3 eve overview of herself', (await h.json('GET', `/users/${eve}/shares`)).status);
  await h.relogin('mona_m', userPw);
  out('3 mona (manager of eve) list', (await h.ok('GET', '/records/account?limit=100')).records.length);
  await h.relogin('finn_e', userPw);
  out('3 finn (additional role) list', (await h.ok('GET', '/records/account?limit=100')).records.length);
  out('3 finn _access', (await h.ok('GET', '/records/account/' + acme))._access);

  // ---------- 4. Обзор для администратора ----------
  await h.relogin('smoke', adminPw);
  await h.ok('DELETE', '/records/app_user/' + gus);
  await b.goto(h.base + '/o/account/' + many[0]); await b.sleep(1500);
  await h.btn('Sharing'); await b.sleep(800);
  out('4a recipient in recycle bin', await rows());
  out('4a links', await b.eval(`[...document.querySelectorAll('.record-sharing tbody a')].map(a=>a.textContent).join(' | ')`));

  await b.goto(h.base + '/o/app_user/' + eve); await b.sleep(2000);
  out('4b heading', await text('.user-shares h2'));
  out('4b head', await text('.user-shares thead tr'));
  out('4b first rows', (await text('.user-shares tbody tr')).split(' || ').slice(0, 3));
  out('4b row count', await b.eval(`document.querySelectorAll('.user-shares tbody tr').length`));
  out('4b hints', await text('.user-shares p.hint'));
  await h.shot(DIR + '/mc18-user-shares.png');
  await b.eval(`[...document.querySelectorAll('.user-shares button')].find(e=>e.textContent.trim()==='Show more').focus()`);
  await h.holdKey('Enter');
  out('4c rows after held Show more', await b.eval(`document.querySelectorAll('.user-shares tbody tr').length`));
  out('4c focus', await focus());
  out('4c location after held Enter', await b.eval(`location.pathname`));
  out('4c show more left', await b.eval(`!![...document.querySelectorAll('.user-shares button')].find(e=>e.textContent.trim()==='Show more')`));
  out('4c hints', await text('.user-shares p.hint'));
  out('4c API total', (await h.ok('GET', `/users/${eve}/shares?limit=5`)).total);
  out('4c position of panel', await b.eval(`[...document.querySelectorAll('section.card')].map(s=>s.className.replace('card ','')).join(' > ')`));

  await b.goto(h.base + '/setup/account'); await b.sleep(2500);
  out('4d heading', await text('.object-shares h2'));
  out('4d head', await text('.object-shares thead tr'));
  out('4d first rows', (await text('.object-shares tbody tr')).split(' || ').slice(0, 4));
  out('4d hints', await text('.object-shares p.hint'));
  await b.eval(`document.querySelector('.object-shares').scrollIntoView()`); await b.sleep(300);
  await h.shot(DIR + '/mc18-object-shares.png');
  // Перечень изменился, пока его листали: строка снята второй сессией — после «Show more» подсказка.
  out('4d2 remove a share meanwhile', (await h.api('DELETE', `/records/account/${acme}/shares/${eve}`)).status);
  await b.eval(`[...document.querySelectorAll('.object-shares button')].find(e=>e.textContent.trim()==='Show more').click()`); await b.sleep(1200);
  out('4d2 rows', await b.eval(`document.querySelectorAll('.object-shares tbody tr').length`));
  out('4d2 focus', await focus());
  out('4d2 hints', await text('.object-shares p.hint'));
  await h.ok('PUT', '/objects/account/sharing', { sharing: 'read_write' });
  await b.goto(h.base + '/setup/account'); await b.sleep(2500);
  out('4e hints on read_write', await text('.object-shares p.hint'));
  await h.ok('PUT', '/objects/account/sharing', { sharing: 'private' });
  await b.goto(h.base + '/setup/app_user'); await b.sleep(2000);
  out('4f section on app_user', await b.eval(`!!document.querySelector('.object-shares')`));
  await b.goto(h.base + '/setup/opportunity_line_item'); await b.sleep(2000);
  out('4f section on a detail object', await b.eval(`!!document.querySelector('.object-shares')`));

  // Не администратор панели не видит.
  await h.relogin('dana_o', userPw);
  await b.goto(h.base + '/o/app_user/' + eve); await b.sleep(1800);
  out('4g panel for a user', await b.eval(`!!document.querySelector('.user-shares')`));
  out('4g overview API', [(await h.json('GET', `/users/${eve}/shares`)).status, (await h.json('GET', '/objects/account/shares')).status]);

  // ---------- 5. Запись, отданная этим же сохранением (она открыта роли самого владельца) ----------
  const gift2 = (await h.ok('POST', '/records/account', { name: 'Gift API' })).id;
  await h.ok('PUT', `/records/account/${gift2}/shares/${sales}`, { access: 'edit' });
  const given = await h.json('PATCH', `/records/account/${gift2}`, { owner_id: eve });
  out('5a PATCH owner away', [given.status, given.body._access]);
  out('5a next GET', (await h.json('GET', `/records/account/${gift2}`)).status);
  const gift = (await h.ok('POST', '/records/account', { name: 'Gift UI' })).id;
  await h.ok('PUT', `/records/account/${gift}/shares/${sales}`, { access: 'edit' });
  await b.goto(h.base + '/o/account/' + gift); await b.sleep(1500);
  await h.btn('Edit'); await b.sleep(600);
  await b.eval(`document.querySelector('#field-owner_id-label').parentElement.querySelector('button[aria-label=Clear]').click()`); await b.sleep(300);
  await b.click('#field-owner_id'); await b.type('Eve'); await b.sleep(1100); await b.key('Enter'); await b.sleep(300);
  await h.btn('Save'); await b.sleep(1500);
  out('5b location after save', await b.eval(`location.pathname`));
  out('5b notice', await b.eval(`(document.body.innerText.split('\\n').find(l=>l.includes('no longer visible'))||'-')`));
  await h.shot(DIR + '/mc18-given-away.png');

  out('console errors', h.errors());
};
