// SPDX-License-Identifier: AGPL-3.0
// login.mjs STATE_DIR: link this instance to a WhatsApp account by QR code.
import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger, describe } from './src/bridge.mjs';

process.umask(0o077);
for (const name of ['log', 'info', 'debug', 'warn', 'error', 'trace']) console[name] = () => {};

const { currentVersion, ended, openDevice, OUTDATED, Sessions, statusOf } = await import('./src/account.mjs');
const { receive } = await import('./src/receive.mjs');
const { Store } = await import('./src/store.mjs');

const print = line => process.stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);

export async function login({ state, logger, say = print, open = openDevice, until = Date.now() + 600_000, settle = 10_000, again = 2000 }) {
  const sessions = new Sessions(state);
  const session = sessions.create();
  say('手机打开 WhatsApp：设置 > 已关联设备 > 关联设备，扫下面的码');
  for (let version, misses = 0; Date.now() < until;) {
    const device = await open({ file: sessions.session(session), logger, version });
    // The phone sends recent chats once, right after linking. They are kept for the connector.
    const received = [];
    receive(device.socket, (kind, value) => received.push([kind, value]), logger);
    let caughtUp;
    let shown = false;
    const pending = new Promise(resolve => { caughtUp = resolve; });
    device.socket.ev.on('connection.update', ({ qr, isNewLogin, passkeyRequired, receivedPendingNotifications }) => {
      if (qr) { shown = true; say({ scan: qr, where: 'WhatsApp' }); }
      if (isNewLogin) say('已扫码，正在登录');
      if (passkeyRequired) say('这个账号关联设备时要验证通行密钥，暂不支持');
      if (receivedPendingNotifications) caughtUp();
    });
    try { await device.socket.connect(); } catch (error) {
      await device.close();
      if (statusOf(error) === OUTDATED && !version && (version = await currentVersion())) continue;
      // Either the codes ran out, and there are new ones, or there is no connection.
      const unreachable = statusOf(error) === 408;
      misses = shown ? 0 : misses + 1;
      if (unreachable && misses < 3) { if (misses) await sleep(again); continue; }
      logger.warn('not_linked', { error });
      say(ended(error) ?? (unreachable ? '连不上 WhatsApp。请检查网络，需要代理时设置 HTTPS_PROXY' : `没有登录成功：${describe(error)}`));
      return 1;
    }
    const identity = device.identity();
    await Promise.race([pending, sleep(settle)]);
    await sleep(Math.min(settle, 3000));
    await device.close();
    const store = new Store(sessions.chats(identity.id));
    store.transaction(() => { for (const [kind, value] of received) store.stage(kind, value); });
    store.close();
    sessions.adopt({ session, ...identity });
    say(`已登录 ${identity.name}${identity.phone && identity.phone !== identity.name ? ` ${identity.phone}` : ''}`);
    return 0;
  }
  say('没有扫码，登录已取消');
  return 1;
}

if (import.meta.main ?? process.argv[1]?.endsWith('login.mjs')) process.exit(await login({ state: process.argv[2], logger: createLogger() }));
