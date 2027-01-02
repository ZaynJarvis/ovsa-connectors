// SPDX-License-Identifier: AGPL-3.0
import http from 'node:http';

// Requests and sockets alike go through HTTPS_PROXY where it is set.
export function useProxy(proxy = process.env.HTTPS_PROXY) {
  if (!proxy) return;
  if (!http.setGlobalProxyFromEnv) throw new Error(`HTTPS_PROXY needs Node.js 24.14 or later, and this is ${process.version}`);
  http.setGlobalProxyFromEnv({ HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1' });
}
