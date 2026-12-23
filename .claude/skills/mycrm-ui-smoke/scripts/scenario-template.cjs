// Заготовка сценария смоука mycrm на стенде с временной базой (SKILL.md, «Стенд на временной базе»).
// Запуск из web/: SMOKE_DIR=<scratchpad>/smoke MYCRM_WEB=http://127.0.0.1:5174 CDP_PORT=<свой> CDP_PROFILE=$SMOKE_DIR/cdp-profile \
//   node --experimental-websocket ~/.claude/skills/claude-in-chrome-local-smoke/scripts/cdp.cjs <сценарий.cjs>
// В $SMOKE_DIR/pw — пароль администратора smoke (create-admin). База свежая: сценарий сам создаёт данные,
// повторный запуск на той же базе упадёт на занятых username — базу пересоздать.
const fs = require('fs');
const DIR = process.env.SMOKE_DIR;
module.exports = async (b) => {
  const h = require(__dirname + '/smoke-lib.cjs')(b); // при копировании сценария в scratchpad — полный путь к smoke-lib.cjs
  const out = (k, v) => console.log(k + ': ' + (typeof v === 'string' ? v : JSON.stringify(v)));
  const adminPw = fs.readFileSync(DIR + '/pw', 'utf8').trim();
  const userPw = adminPw + 'U';

  // Данные — под администратором.
  await h.login('smoke', adminPw);
  const role = await h.role('Sales Rep', { account: { read: true, create: true, edit: true, delete: true } }, { account: { phone: 'edit' } });
  await h.ok('PUT', '/objects/account/sharing', { sharing: 'private' }); // private | read | read_write
  const dana = await h.user('Dana Smoke', 'dana_smoke', role, userPw);

  // Пользователь роли.
  await h.relogin('dana_smoke', userPw);
  const acc = await h.ok('POST', '/records/account', { name: 'Smoke Co', phone: '555' });
  out('_access', acc._access);
  await b.goto(h.base + '/o/account/' + acc.id); await b.sleep(1200);
  out('actions', await h.actions());
  out('list', (await h.ok('GET', '/records/account?limit=50')).records.map((r) => r.name));
  const denied = await h.json('DELETE', '/records/role/' + role); // отказ — через json, не ok
  out('delete role as user', denied.status + ' ' + (denied.body?.error?.code ?? ''));
  await h.shot(DIR + '/card.png');
  out('user id', dana);
  out('console errors', h.errors());
};
