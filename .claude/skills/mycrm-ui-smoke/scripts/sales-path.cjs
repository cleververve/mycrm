// Сквозной проход (MC-90): вход → Lead → конвертация → правка сделки → выход, на собранной странице и настоящем сервере.
// Запускает browser_test.py; отдельно ему нужны CHROME, CRM, USERNAME, PASSWORD и SHOT — куда положить снимок при сбое.
const { connect } = require('./cdp.cjs');

const { CHROME, CRM, USERNAME, PASSWORD, SHOT } = process.env;
const path = `location.pathname`;

// Оборвался где угодно — это сбой: 0 ставит только последняя проверка.
process.exitCode = 1;

(async () => {
  let step = 'connect to Chrome';
  let b;
  const does = async (name, action) => {
    step = name;
    const started = Date.now();
    await action();
    console.log(`${name}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
  };
  const shows = (text) => b.until(`document.body.innerText.includes(${JSON.stringify(text)})`, `the page does not show "${text}"`);
  try {
    b = await connect(CHROME);
    await does('sign in', async () => {
      await b.goto(CRM);
      await b.type('#login-username', USERNAME);
      await b.type('#login-password', 'not the password');
      await b.click('button', 'Sign in');
      await b.find('.error-banner');
      await b.type('#login-password', PASSWORD);
      await b.click('button', 'Sign in');
      await b.find('nav');
    });
    await does('create a lead', async () => {
      await b.goto(`${CRM}/o/lead`);
      await b.click('a, button', 'New');
      await b.type('#field-last_name', 'Pathfinder');
      await b.type('#field-company', 'Globex Smoke');
      await b.click('button', 'Save');
      await b.until(`/^\\/o\\/lead\\/\\w{18}$/.test(${path})`, 'the saved lead does not open');
      await b.find('h1', 'Pathfinder');
    });
    await does('convert it', async () => {
      await b.click('a, button', 'Convert');
      await b.type('#convert-opportunity-name', 'First deal');
      await b.click('button', 'Convert');
      await b.find('a', 'First deal');
    });
    await does('edit the opportunity', async () => {
      await b.click('a', 'First deal');
      await b.find('h1', 'First deal');
      await b.click('button', 'Edit');
      await b.type('#field-next_step', 'Call on Monday');
      await b.select('#field-stage', 'Negotiation/Review');
      await b.click('button', 'Save');
      await b.find('button', 'Edit');
      await shows('Call on Monday');
      // Не только на экране: то же после загрузки заново.
      await b.goto(await b.eval('location.href'));
      await shows('Call on Monday');
      await shows('Negotiation/Review');
    });
    await does('sign out', async () => {
      const card = await b.eval('location.href');
      await b.click('button', 'Sign out');
      await b.find('#login-username');
      await b.goto(card);
      await b.find('#login-username');
      if ((await b.eval(`fetch('/api/me').then((r) => r.status)`)) !== 401) throw new Error('the server still knows the session');
    });
    step = 'errors in the browser';
    if (b.consoleMsgs.length > 0) throw new Error(b.consoleMsgs.join('\n'));
    process.exitCode = 0;
    console.log('PASSED'); // последняя строка: её ждёт browser_test.py
  } catch (error) {
    console.log(`FAILED at "${step}": ${error.message}`);
    if (b) {
      const seen = await b.eval(`location.href + '\\n' + document.body.innerText.slice(0, 1500)`).catch((e) => `unknown: ${e.message}`);
      console.log(`On the page: ${seen}`);
      if (step !== 'errors in the browser' && b.consoleMsgs.length > 0) console.log(`In the browser console:\n${b.consoleMsgs.join('\n')}`);
      await b.shot(SHOT).catch((e) => console.log(`no screenshot: ${e.message}`));
    }
  }
  process.exit(); // кодом выше; открытое соединение не держит
})();
