// @ts-check
// Which addresses a readable copy may fetch from. On the Pi, a saved link could otherwise make the
// server read pages from the home network or the tailnet, so anything that isn't a public internet
// address is refused: loopback, private, link-local, CGNAT (100.64/10, which Tailscale uses),
// unspecified, multicast, reserved, and the IPv6 forms of these. A host name is refused when ANY of
// its addresses is refused, so a name can't hide a private address behind a public one.
// copies.js checks the host before each request, and the same check runs again inside the
// connection's own lookup (see `guardedLookup`), so a name that resolves differently the second
// time (DNS rebinding) is still refused.

import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';

/** @typedef {(hostname: string, options: import('node:dns').LookupAllOptions, callback: (err: NodeJS.ErrnoException | null, addresses: import('node:dns').LookupAddress[]) => void) => void} LookupAll */
/** @typedef {(address: string) => boolean} IsBlocked */

const blocked = new BlockList();
/** @type {[string, number][]} */
const V4 = [
  ['0.0.0.0', 8], // "this network", includes 0.0.0.0
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT, Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
];
/** @type {[string, number][]} */
const V6 = [
  ['::', 96], // unspecified, loopback (::1) and the old IPv4-compatible form
  ['64:ff9b::', 96], // NAT64, which would reach an IPv4 address
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4, which embeds an IPv4 address
  ['fc00::', 7], // unique local, includes Tailscale's fd7a:115c:a1e0::/48
  ['fe80::', 10], // link-local
  ['fec0::', 10],
  ['ff00::', 8], // multicast
];
for (const [net, prefix] of V4) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of V6) blocked.addSubnet(net, prefix, 'ipv6');

/**
 * True when an IP address is not a public internet address. Anything that isn't an IP is blocked too.
 * IPv4-mapped IPv6 (::ffff:a.b.c.d) is checked as the IPv4 address it stands for.
 * @type {IsBlocked}
 */
export function isPrivateAddress(address) {
  let a = address.trim().replace(/^\[|\]$/g, '');
  const zone = a.indexOf('%');
  if (zone !== -1) a = a.slice(0, zone);
  const family = isIP(a);
  if (family === 4) return blocked.check(a, 'ipv4');
  if (family !== 6) return true;
  // The URL parser writes every IPv6 form the same way, so a mapped address always ends up as ::ffff:x:y.
  let norm;
  try {
    norm = new URL(`http://[${a}]/`).hostname.slice(1, -1);
  } catch {
    return true;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(norm);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
  }
  return blocked.check(norm, 'ipv6');
}

/** A refused address, with the code copies.js looks for. */
export class PrivateAddressError extends Error {
  /** @param {string} host @param {string} address */
  constructor(host, address) {
    super(host === address ? `${host} is a private address` : `${host} is a private address (${address})`);
    this.code = 'EPRIVATE';
  }
}

/**
 * Resolves a host name (or takes an IP literal as is) and throws PrivateAddressError when any of its
 * addresses is blocked.
 * @param {string} hostname  as in URL.hostname; IPv6 literals may keep their brackets
 * @param {{ isBlocked?: IsBlocked, lookup?: LookupAll }} [opts]  for tests
 * @returns {Promise<import('node:dns').LookupAddress[]>}
 */
export async function checkHost(hostname, { isBlocked = isPrivateAddress, lookup = dnsLookup } = {}) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (family) {
    if (isBlocked(host)) throw new PrivateAddressError(host, host);
    return [{ address: host, family }];
  }
  /** @type {import('node:dns').LookupAddress[]} */
  const addresses = await new Promise((resolve, reject) =>
    lookup(host, { all: true }, (err, list) => (err ? reject(err) : resolve(list))),
  );
  if (!addresses.length) throw Object.assign(new Error(`no address for ${host}`), { code: 'ENOTFOUND' });
  for (const { address } of addresses) {
    if (isBlocked(address)) throw new PrivateAddressError(host, address);
  }
  return addresses;
}

/**
 * A `lookup` for http.request that applies the same check to the addresses the socket really
 * connects to. Node skips `lookup` for IP literals, which is why copies.js calls checkHost first too.
 * @param {{ isBlocked?: IsBlocked, lookup?: LookupAll }} [opts]
 * @returns {import('node:net').LookupFunction}
 */
export function guardedLookup(opts = {}) {
  return (hostname, options, callback) => {
    const cb = /** @type {(err: NodeJS.ErrnoException | null, address: string | import('node:dns').LookupAddress[], family?: number) => void} */ (
      /** @type {unknown} */ (callback)
    );
    checkHost(hostname, opts).then(
      (list) => {
        const f = /** @type {unknown} */ (options?.family);
        const family = f === 4 || f === 'IPv4' ? 4 : f === 6 || f === 'IPv6' ? 6 : 0;
        const fit = family ? list.filter((a) => a.family === family) : list;
        if (!fit.length) {
          cb(Object.assign(new Error(`no IPv${family} address for ${hostname}`), { code: 'ENOTFOUND' }), [], undefined);
        } else if (options?.all) cb(null, fit);
        else cb(null, fit[0].address, fit[0].family);
      },
      (err) => cb(err, [], undefined),
    );
  };
}
