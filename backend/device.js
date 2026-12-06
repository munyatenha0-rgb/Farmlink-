// Anonymous device identity, for likes, follows and reports from people who have no account.
//
// A random token is kept in an HttpOnly cookie (scripts on the page can never read it). The database only ever sees a
// SHA-256 hash of it, so it holds no name, no phone number and no IP address. It is not a log-in: it proves nothing about who
// someone is and cannot be used to reach any account. If a visitor clears their cookies they simply start fresh.
import { getCookie, cookieHeader } from './http.js';
import { randomToken, sha256Hex } from './auth.js';

export const DEVICE_COOKIE = 'fl_device';
const MAX_AGE = 400 * 24 * 60 * 60;           // the longest a browser will keep a cookie
const SHAPE = /^[A-Za-z0-9_-]{43}$/;          // what randomToken(32) produces; anything else is ignored

/**
 * Who is this device?   { hash, headers }
 *   create: false -> hash is null when the visitor has no device cookie yet (headers is empty)
 *   create: true  -> a cookie is made if needed, and always renewed, so the Set-Cookie header must be sent with the reply
 */
export async function deviceFor(c, { create = false } = {}) {
  let token = getCookie(c.request, DEVICE_COOKIE);
  if (token && !SHAPE.test(token)) token = null;
  if (!token && !create) return { hash: null, headers: {} };
  if (!token) token = randomToken(32);
  return {
    hash: await sha256Hex(`device:${token}`),
    headers: create ? { 'set-cookie': cookieHeader(DEVICE_COOKIE, token, { secure: c.secure, maxAge: MAX_AGE }) } : {},
  };
}

/** A hash of the connection's address, kept only to tell "reports from several places" from "one person reporting many times". */
export const ipHash = (c) => sha256Hex(`ip:${c.ip}`);
