// SPDX-License-Identifier: AGPL-3.0
// login.mjs STATE_DIR: find out who the owner is. They start the bot with a code.
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { identify, Intake, openApp } from './src/app.mjs';
import { createLogger, describe } from './src/bridge.mjs';
import { useProxy } from './src/proxy.mjs';

process.umask(0o077);

const print = line => process.stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);

export async function login({ state, env = process.env, host, logger, say = print, until = Date.now() + 600_000, wait }) {
  const stopped = new AbortController();
  let app;
  let release;
  let receiving;
  try {
    app = openApp({ state, env, host, wait });
    const me = await identify(app);
    const begun = Date.now();
    const code = randomBytes(18).toString('base64url');
    app.store.set('claim', { code, until });
    const paired = Promise.withResolvers();
    paired.promise.catch(() => {});
    release = app.lock();
    if (release) receiving = new Intake({ app, logger, paired: paired.resolve, wait }).run(stopped.signal).catch(paired.reject);
    if (!me.can_read_all_group_messages) {
      const open = await app.api.call('setMySettings', { can_read_all_group_messages: true }).then(() => true, error => { logger.warn('privacy_mode_stays', { error }); return false; });
      say(open ? '已关闭这个机器人的隐私模式，它能收到群里的全部消息。之前加过它的群，要移出再加回来才生效'
        : '这个机器人开着隐私模式，在群里只收到 @ 它和回复它的消息。要收到全部消息，在 @BotFather 里把 Group Privacy 关掉');
    }
    say(`用你自己的 Telegram 打开 @${me.username}，点“开始”`);
    say({ scan: `https://t.me/${me.username}?start=${code}`, where: 'Telegram' });
    while (Date.now() < until) {
      // A running instance receives the code itself.
      const owner = release ? null : app.directory.owner;
      if (owner?.at >= begun) paired.resolve({ name: app.directory.name(owner.id) });
      const found = await Promise.race([paired.promise, sleep(1000, null)]);
      if (!found) continue;
      say(found.problem ? `已配对 ${found.name}，但机器人发不出消息：${describe(found.problem)}` : `已配对 ${found.name}`);
      return 0;
    }
    say('没有等到你打开机器人，登录已取消');
  } catch (error) {
    logger.warn('not_paired', { error });
    say(`没有配对成功：${describe(error)}`);
  } finally {
    stopped.abort();
    await receiving;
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
