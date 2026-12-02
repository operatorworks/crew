import { z } from "zod";
export interface ConnectionOptions { readonly baseUrl: string; readonly token: string; readonly allowInsecureLoopback?: boolean }
export function requireNativeTransport(url: URL, allowInsecureLoopback = false) {
  const fixture = allowInsecureLoopback && url.protocol === "http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !fixture) throw new TypeError("Native API calls require HTTPS; loopback HTTP requires explicit fixture permission");
}
export function connection(options: ConnectionOptions) {
  const url = new URL(options.baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError("Expected an HTTP(S) base URL without credentials, query or fragment");
  const token = z.string().min(1).regex(/^[\x21-\x7e]+$/).parse(options.token);
  if (token.startsWith("crewd.")) requireNativeTransport(url,options.allowInsecureLoopback === true);
  return { baseUrl: url.href.replace(/\/$/, ""), headers: { Authorization: `Bearer ${token}` } };
}
