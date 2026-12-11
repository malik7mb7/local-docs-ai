// Local by rule: every model server address is checked before a request and again when the
// connection is made, so documents and questions only go to this machine (or the local network
// when allowed). Requests use node:http directly: no proxy from the environment, no redirects.

import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";

const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

// Private and link-local ranges: an office NAS or a server on the same network.
const PRIVATE = new net.BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

export class LocalOnlyError extends Error {
  constructor(message) {
    super(message);
    this.name = "LocalOnlyError";
    this.code = "ELOCALONLY";
  }
}

/** "loopback", "lan", "unspecified" or "remote" for an IP address. */
export function classifyAddress(address) {
  let ip = String(address).replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  // IPv4-mapped IPv6, in dotted form (::ffff:127.0.0.1) or hex form (::ffff:7f00:1, which
  // is how the URL parser writes it), is judged as the IPv4 address it carries.
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  const hex = ip.match(/^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mapped) ip = mapped[1];
  else if (hex) {
    const a = parseInt(hex[1], 16);
    const b = parseInt(hex[2], 16);
    ip = `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  const family = net.isIP(ip);
  if (!family) throw new TypeError(`Not an IP address: ${address}`);
  const type = family === 4 ? "ipv4" : "ipv6";
  if (ip === "0.0.0.0" || ip === "::") return "unspecified";
  if (LOOPBACK.check(ip, type)) return "loopback";
  if (PRIVATE.check(ip, type)) return "lan";
  return "remote";
}

/** Normalize the locality policy: { allowLan, allowRemote }. */
export function policyOf(options = {}) {
  return { allowLan: Boolean(options.allowLan || options.allowRemote), allowRemote: Boolean(options.allowRemote) };
}

function allowed(kind, policy) {
  if (kind === "loopback") return true;
  if (kind === "lan") return policy.allowLan;
  if (kind === "remote") return policy.allowRemote;
  return false;
}

function refusal(where, kind, policy) {
  if (kind === "unspecified") return new LocalOnlyError(`${where} is 0.0.0.0 or ::, which is not an address to connect to. Use 127.0.0.1 instead.`);
  if (kind === "lan") return new LocalOnlyError(`${where} is on your local network, not on this machine. Add --allow-lan if this is your own server (for example the office NAS).`);
  const hint = policy.allowLan ? "" : " (or --allow-lan for a server on your local network)";
  return new LocalOnlyError(`${where} is not on this machine, so your documents would leave it. local-docs-ai refuses this. Use a local model server${hint}, or add --allow-remote only if you accept that.`);
}

/**
 * Check a model server URL. Returns { url, kind } where kind is the worst case known so far
 * ("loopback", "lan", "remote", or "name" for a host name that is checked on every connection).
 * Throws LocalOnlyError when the policy forbids it, TypeError when the URL is not usable.
 */
export function checkUrl(value, policyInput = {}) {
  const policy = policyOf(policyInput);
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new TypeError(`Not a valid URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError(`Only http and https URLs are supported: ${value}`);
  if (url.username || url.password) throw new TypeError("Do not put a user name or password in the URL. Use --api-key-env to pass a key.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    const kind = classifyAddress(host);
    if (!allowed(kind, policy)) throw refusal(`The address ${url.host}`, kind, policy);
    return { url, kind };
  }
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return { url, kind: "loopback" };
  if (policy.allowRemote) return { url, kind: "remote" };
  // Any other name is resolved when connecting, and each address it resolves to is checked.
  return { url, kind: "name" };
}

/** A dns lookup for http.request that refuses addresses the policy does not allow. */
export function guardedLookup(policyInput, resolver = dns.lookup) {
  const policy = policyOf(policyInput);
  return (hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    resolver(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
      for (const a of list) {
        const kind = classifyAddress(a.address);
        if (!allowed(kind, policy)) return callback(refusal(`The name ${hostname} (${a.address})`, kind, policy));
      }
      if (list.length === 0) return callback(new Error(`No address found for ${hostname}`));
      if (options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

/** Check a URL against the policy, resolving its host name now. Used by `check` for a clear early error. */
export async function verifyUrl(value, policyInput = {}, resolver = dns.lookup) {
  const { url, kind } = checkUrl(value, policyInput);
  if (kind !== "name") return { url, kind };
  const host = url.hostname;
  const addresses = await new Promise((resolve, reject) => {
    guardedLookup(policyInput, resolver)(host, { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
  });
  const kinds = addresses.map((a) => classifyAddress(a.address));
  return { url, kind: kinds.includes("remote") ? "remote" : kinds.includes("lan") ? "lan" : "loopback" };
}

function joinUrl(base, path) {
  const u = new URL(base);
  u.pathname = u.pathname.replace(/\/+$/, "") + path;
  return u;
}

export class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * Send a JSON request to a model server and return the parsed JSON answer.
 * `base` is the server URL, `path` is added to it. Checks the policy first and on connect.
 */
export async function requestJson(base, path, { method = "POST", body, apiKey, timeoutMs = 120_000, policy = {}, maxBytes = 256 * 1024 * 1024, resolver } = {}) {
  const { url } = checkUrl(base, policy);
  const target = joinUrl(url, path);
  const transport = target.protocol === "https:" ? https : http;
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  const headers = { accept: "application/json", "user-agent": "local-docs-ai" };
  if (payload) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(payload.length);
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const where = `${target.origin}${target.pathname}`;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      target,
      { method, headers, lookup: guardedLookup(policy, resolver), agent: false, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > maxBytes) {
            req.destroy(new Error(`${where} sent more than ${maxBytes} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) return reject(new HttpError(`${where} answered with a redirect (${status}). Redirects are not followed; use the final URL.`, status));
          if (status < 200 || status >= 300) {
            let detail = text.slice(0, 300);
            try {
              const j = JSON.parse(text);
              detail = String(j.error?.message ?? j.error ?? detail).slice(0, 300);
            } catch {
              /* not JSON */
            }
            return reject(new HttpError(`${where} answered ${status}${detail ? `: ${detail}` : ""}`, status));
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`${where} did not answer with JSON`));
          }
        });
      },
    );
    req.on("error", (e) => {
      if (e instanceof LocalOnlyError || e.code === "ELOCALONLY") return reject(e);
      if (e.name === "TimeoutError" || e.name === "AbortError") return reject(new Error(`No answer from ${where} within ${timeoutMs} ms`));
      const code = e.code ?? e.message;
      reject(new Error(`Cannot reach ${where} (${code}). Is the model server running?`));
    });
    if (payload) req.end(payload);
    else req.end();
  });
}
