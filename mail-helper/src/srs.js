/**
 * SRS reversal for submissions. The submission services disable Postfix's
 * address mappings (see master.cf), which includes recipient_canonical_maps,
 * so replies addressed to an inbound message's SRS Return-Path
 * (SRS0=...@<mail hostname>) are reversed here instead, before suppression
 * checks and recipient binding. Uses PostSRSd's reverse table over the
 * Postfix tcp_table protocol: "get <key>\n" -> "200 <value>" / "500 ..." / "400 ...".
 */

'use strict';

const net = require('net');

const SRS_LOCAL_PART = /^srs[01][=+-]/i;

// tcp_table(5): whitespace, %, and non-printables are %XX-encoded.
const encode = (value) => value.replace(/[^\x21-\x24\x26-\x7e]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
const decode = (value) => value.replace(/%([0-9a-f]{2})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));

function tcpLookup({ host, port, timeoutMs = 2000 }, key) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buffer = '';
    socket.setTimeout(timeoutMs, () => socket.destroy(Object.assign(new Error('SRS lookup timed out'), { code: 'ETIMEDOUT' })));
    socket.on('connect', () => socket.write(`get ${encode(key)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      socket.end();
      resolve(buffer.slice(0, newline).replace(/\r$/, ''));
    });
    socket.on('error', reject);
    socket.on('close', () => reject(Object.assign(new Error('SRS lookup closed without a reply'), { code: 'ECONNRESET' })));
  });
}

/**
 * Returns an async (address) => address function. Only addresses with an SRS
 * local part at OUR SRS domain are looked up; anything else (including other
 * systems' SRS addresses) passes through untouched. A "not found" answer
 * leaves the address as is; lookup errors throw so the caller fails closed.
 */
function createSrsReverser(srs) {
  if (!srs || !srs.domain || !srs.port) return async (address) => address;
  const domain = String(srs.domain).toLowerCase();
  const endpoint = { host: srs.host || '127.0.0.1', port: srs.port, timeoutMs: srs.timeoutMs };
  return async (address) => {
    const at = address.lastIndexOf('@');
    if (at < 1 || address.slice(at + 1) !== domain || !SRS_LOCAL_PART.test(address.slice(0, at))) return address;
    const reply = await tcpLookup(endpoint, address);
    const [code, ...rest] = reply.split(' ');
    if (code === '200') return decode(rest.join(' ')).trim().toLowerCase();
    if (code === '500') return address;
    throw Object.assign(new Error(`SRS lookup failed: ${reply}`), { code: 'ESRS' });
  };
}

module.exports = { createSrsReverser };
