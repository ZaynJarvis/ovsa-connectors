// SPDX-License-Identifier: AGPL-3.0
// login.mjs STATE_DIR: find out who the owner is. They send the bot a code.
import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BOT } from './src/account.mjs';
import { Intake, openApp, openTransport } from './src/app.mjs';
import { createLogger, describe } from './src/bridge.mjs';
import { useProxy } from './src/proxy.mjs';

process.umask(0o077);

const print = line => process.stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);

export async function login({ state, env = process.env, hosts, logger, say = print, until = Date.now() + 600_000, patience = 20_000, times }) {
  let app;
  let transport;
  let release;
  try {
    app = openApp({ state, env, hosts });
    await app.account.token(BOT);
    const begun = Date.now();
    const code = String(randomInt(10_000_000, 100_000_000));
    app.store.set('claim', { code, until });
    const paired = Promise.withResolvers();
    paired.promise.catch(() => {});
    release = app.lock();
    if (release) {
      const intake = new Intake({ app, logger, paired: paired.resolve });
      transport = openTransport({ account: app.account, logger, deliver: intake.deliver, refused: text => paired.reject(new Error(text)), times });
      // A code sent before the sockets are open would be lost.
      await Promise.race([transport.start(), paired.promise, sleep(patience, undefined, { ref: false })]);
    }
    say(`先在 Teams 里装好这个应用，再私聊机器人，发送 ${code}`);
    say({ scan: `https://teams.microsoft.com/l/chat/0/0?users=${app.account.id}&message=${code}`, where: 'Teams' });
    while (Date.now() < until) {
      // A running instance has the sockets and hears the code itself.
      const owner = release ? null : app.store.setting('owner');
      if (owner?.at >= begun) paired.resolve({ name: app.directory.name(owner.id) });
      const found = await Promise.race([paired.promise, sleep(1000, null)]);
      if (!found) continue;
      say(found.problem ? `已配对 ${found.name}，但机器人发不出消息：${describe(found.problem)}` : `已配对 ${found.name}`);
      return 0;
    }
    say('没有收到配对码，登录已取消');
  } catch (error) {
    logger.warn('not_paired', { error });
    say(`没有配对成功：${error.constructor === Error ? error.message : describe(error)}`);
  } finally {
    transport?.stop();
    app?.store.set('claim', null);
    app?.store.close();
    release?.();
  }
  return 1;
}

if (import.meta.main ?? process.argv[1]?.endsWith('login.mjs')) {
  useProxy();
  process.exit(await login({ state: process.argv[2], logger: createLogger() }));
}
