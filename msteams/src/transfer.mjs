// SPDX-License-Identifier: AGPL-3.0
// Files to and from OneDrive. Its addresses work only byte for byte as they were
// given, which fetch does not keep to.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Refused } from './api.mjs';
import { Refusal } from './bridge.mjs';

const split = url => /^(https?:)\/\/([^/?#]+)([^#]*)/i.exec(String(url)) ?? [];
export const hostOf = url => split(url)[2]?.toLowerCase() ?? '';

// Nothing travels in the clear, except in the tests.
async function ask(method, url, { headers = {}, file = null, clear = false }) {
  const [, scheme, host, rest] = split(url);
  if (scheme?.toLowerCase() !== 'https:' && !(clear && scheme)) throw new Refusal('The file is not at a safe address');
  const { hostname, port } = new URL(`${scheme}//${host}`);
  return new Promise((resolve, reject) => {
    const request = (scheme.toLowerCase() === 'https:' ? https : http)
      .request({ method, hostname, port, path: rest.startsWith('/') ? rest : `/${rest}`, headers, timeout: 60_000 }, resolve);
    request.on('error', () => reject(new Refusal(`${hostOf(url)} did not answer`)));
    request.on('timeout', () => request.destroy(new Error('timeout')));
    if (file) pipeline(fs.createReadStream(file), request).catch(() => {}); else request.end();
  });
}

const bearer = token => (token ? { authorization: `Bearer ${token}` } : {});
async function failed(response) {
  response.resume();
  throw new Refused(`The file store refused this (error ${response.statusCode})`, response.statusCode);
}

// Saves what is at an address, and tells its type.
export async function download(url, target, { token = null, limit, clear }) {
  let response;
  for (let hops = 0, next = url; ; hops += 1) {
    response = await ask('GET', next, { clear, headers: bearer(hostOf(next) === hostOf(url) ? token : null) });
    const onward = [301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location;
    if (!onward) break;
    response.resume();
    if (hops === 5) throw new Refusal('The file moves in circles');
    next = /^https?:/i.test(onward) ? onward : new URL(onward, next).href;
  }
  if (response.statusCode !== 200) await failed(response);
  let size = 0;
  const measure = new Transform({
    transform(chunk, _, done) { done((size += chunk.length) > limit ? new Refusal('The file is too large') : null, chunk); },
  });
  const part = `${target}.part`;
  try { await pipeline(response, measure, fs.createWriteStream(part, { mode: 0o600 })); } catch (error) {
    fs.rmSync(part, { force: true });
    throw error instanceof Refusal ? error : new Refusal('The file did not arrive in full');
  }
  fs.renameSync(part, target);
  return { size, type: String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() || null };
}

export async function upload(url, file, { token = null, clear }) {
  const { size } = fs.statSync(file);
  const response = await ask('PUT', url, {
    file, clear, headers: { ...bearer(token), 'content-type': 'application/octet-stream', 'content-length': size, 'content-range': `bytes 0-${size - 1}/${size}` },
  });
  if (![200, 201, 202].includes(response.statusCode)) await failed(response);
  response.resume();
}
