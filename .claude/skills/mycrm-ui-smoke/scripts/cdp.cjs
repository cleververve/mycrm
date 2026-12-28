// Маленький драйвер Chrome по DevTools Protocol, без зависимостей: `const b = await connect(адрес)`, где адрес — из файла DevToolsActivePort
// профиля. Запускает и закрывает браузер тот, кто им пользуется (browser_test.py). Node 20 — с --experimental-websocket.
// `goto`, `eval`, `send`, `sleep`, `consoleMsgs` — те же, что у драйвера ручного смоука: `smoke-lib.cjs` работает и с этим.
const fs = require('node:fs');

/** Сколько ждать ответа на одну команду: зависшая страница не отвечает вовсе. Меньше — только в тесте. */
const ANSWER_MS = Number(process.env.CDP_ANSWER_MS ?? 15000);
/** Chrome или его вкладки больше нет: ждать и повторять нечего. */
class Gone extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const js = JSON.stringify;
/** Видимый элемент по селектору и, если дан, по тексту — своему или своей подписи. */
const FIND = `(selector, text) => [...document.querySelectorAll(selector)].find((e) => e.checkVisibility()
  && (text === null || (e.labels?.[0] ?? e).textContent.replace(/\\s+/g, ' ').trim() === text)) ?? null`;

async function connect(address) {
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => {
    const refuse = () => reject(new Gone(`Chrome does not answer at ${address}`));
    const timer = setTimeout(refuse, ANSWER_MS);
    socket.onopen = () => (clearTimeout(timer), resolve());
    socket.onerror = socket.onclose = () => (clearTimeout(timer), refuse());
  });
  let last = 0;
  /** Почему спрашивать больше некого. */
  let gone = null;
  const waiting = new Map();
  const consoleMsgs = [];
  const lost = (why) => {
    gone ??= new Gone(why);
    for (const { reject } of waiting.values()) reject(gone);
    waiting.clear();
  };
  socket.onerror = null;
  socket.onclose = () => lost('Chrome has closed');
  socket.onmessage = ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(data);
    if (id) {
      const { resolve, reject, asked } = waiting.get(id) ?? {};
      waiting.delete(id);
      if (error) reject?.(new Error(`${asked}: ${error.message}`));
      else resolve?.(result);
    } else if (method === 'Inspector.targetCrashed' || method === 'Target.detachedFromTarget') {
      lost('the page has crashed');
    } else if (method === 'Runtime.exceptionThrown') {
      consoleMsgs.push(`exception: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
    } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) {
      consoleMsgs.push(`console: ${params.args.map((a) => a.value ?? a.description).join(' ')}`);
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error' && params.entry.source !== 'network') {
      consoleMsgs.push(`${params.entry.source}: ${params.entry.text}`);
    }
  };
  const ask = (method, params, sessionId) => {
    // В закрытое соединение `send` молча ничего не шлёт: ответа не было бы никогда.
    if (!gone && socket.readyState !== WebSocket.OPEN) lost('Chrome has closed');
    if (gone) return Promise.reject(gone);
    last += 1;
    const id = last;
    let timer;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject, asked: method });
      timer = setTimeout(() => reject(new Error(`${method}: no answer in ${ANSWER_MS / 1000} s`)), ANSWER_MS);
      socket.send(js({ id, method, params, sessionId }));
    }).finally(() => {
      clearTimeout(timer);
      waiting.delete(id);
    });
  };

  const { targetId } = await ask('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await ask('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params = {}) => ask(method, params, sessionId);
  for (const domain of ['Runtime', 'Page', 'Log', 'Inspector']) await send(`${domain}.enable`);

  const b = {
    send,
    sleep,
    consoleMsgs,
    close: () => socket.close(),
    /** Открывает адрес и ждёт новый документ: прежний, даже с тем же адресом, за него не сойдёт. */
    async goto(url) {
      await b.eval('window.isLeft = true');
      const { errorText } = await send('Page.navigate', { url });
      if (errorText) throw new Error(`${url}: ${errorText}`);
      await b.until(`!window.isLeft && document.readyState !== 'loading'`, `${url} does not open`);
    },
    async eval(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    /** Ждёт, пока выражение не станет верным, и отдаёт его; `what` — чего не дождались. */
    async until(expression, what, ms = 10000) {
      const deadline = Date.now() + ms;
      let failure;
      do {
        // Во время перехода страницы спросить некого.
        const value = await b.eval(expression).catch((error) => {
          if (error instanceof Gone) throw error;
          failure = error;
        });
        if (value) return value;
        await sleep(50);
      } while (Date.now() < deadline);
      throw new Error(`${what}: not in ${ms / 1000} s${failure ? ` (${failure.message})` : ''}`);
    },
    find: (selector, text = null) => b.until(`!!(${FIND})(${js(selector)}, ${js(text)})`, `no ${selector}${text === null ? '' : ` "${text}"`} on the page`),
    /** Щелчок мышью по середине элемента — если её не закрывает другой и элемент не заблокирован. */
    async click(selector, text = null) {
      const name = `${selector}${text === null ? '' : ` "${text}"`}`;
      const at = await b.until(
        `(() => {
          const e = (${FIND})(${js(selector)}, ${js(text)});
          if (!e || e.disabled) return null;
          e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, top = document.elementFromPoint(x, y);
          return top && (e.contains(top) || top.contains(e)) ? { x, y } : null;
        })()`,
        `cannot click ${name}`,
      );
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, ...at, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
      }
    },
    /** Набирает текст вместо прежнего. */
    async type(selector, text) {
      await b.click(selector);
      await b.eval(`document.querySelector(${js(selector)}).select()`);
      await send('Input.insertText', { text });
    },
    /** Выбор в списке: меню браузера рисует система, поэтому — событием. */
    async select(selector, value) {
      await b.find(selector);
      await b.eval(`(() => {
        const e = document.querySelector(${js(selector)});
        e.value = ${js(value)};
        if (e.value !== ${js(value)}) throw new Error('no option ' + ${js(value)});
        e.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
    },
    async shot(path) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path, Buffer.from(data, 'base64'));
    },
  };
  return b;
}

module.exports = { connect };
