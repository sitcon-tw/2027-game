import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { ApiError } from './protocol.ts';
import type { Store } from './store.ts';

const issuer = 'sitcon-game';
const audience = 'sitcon-player-api';
const lifetime = 86400;
const playerId = /^p-[a-f0-9]{32}$/;
// For 32 bytes, the last base64url character has four significant bits.
const secret = /^[a-zA-Z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const compactJwt = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+(?![\s\S])/;
const invalidLogin = new ApiError(401, 'invalid_login', 'invalidLogin');
const required = new ApiError(401, 'device_session_required', 'deviceSessionRequired');

export function canonicalSecret(value: string): boolean {
  return value.length === 43 && secret.test(value);
}

export function issuedLoginToken(value: string): boolean {
  return value.length === 32 && /^[a-zA-Z0-9_-]+$/.test(value);
}

export function credentialHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function bearer(authorization: readonly string[] | undefined, max: number): string {
  if (authorization?.length !== 1) return '';
  const value = authorization[0];
  if (value.length > max + 7 || value.slice(0, 7).toLowerCase() !== 'bearer ') return '';
  return value.slice(7);
}

// Only called within the serialized store transaction.
export class PlayerSessions {
  #store: Store;
  #clock: () => Date;
  #signingKey: Uint8Array;

  constructor(store: Store, clock: () => Date, signingKey: Uint8Array) {
    if (signingKey.byteLength !== 32) throw new Error('Invalid player JWT signing key');
    this.#store = store;
    this.#clock = clock;
    this.#signingKey = signingKey;
  }

  static reservedId(id: string): boolean {
    return id.toLowerCase().startsWith('p-');
  }

  isActive(id: string): boolean {
    return this.#store.sessionMap('accounts')[id]?.status === 'active';
  }

  async login(authorization: readonly string[] | undefined) {
    const token = bearer(authorization, 43);
    if (!issuedLoginToken(token) && !canonicalSecret(token)) throw invalidLogin;
    const id = this.#store.sessionMap('loginCredentials')[credentialHash(token)];
    const account = this.#store.sessionMap('accounts')[id];
    if (account?.status !== 'active') throw invalidLogin;
    const sessionId = randomBytes(32).toString('base64url');
    const iat = Math.floor(this.#clock().getTime() / 1000);
    const exp = iat + lifetime;
    const accessToken = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(issuer).setAudience(audience).setSubject(id).setJti(sessionId)
      .setIssuedAt(iat).setExpirationTime(exp).sign(this.#signingKey);
    this.#store.editSessionMap('accounts')[id] = { ...account, sessionId };
    return { playerId: id, accessToken, expiresAt: new Date(exp * 1000).toISOString() };
  }

  async #authenticatedPlayer(authorization: readonly string[] | undefined): Promise<string> {
    const token = bearer(authorization, 2048);
    if (!compactJwt.test(token)) throw required;
    try {
      const { payload: { sub, jti, iat, exp } } = await jwtVerify(token, this.#signingKey, {
        algorithms: ['HS256'], typ: 'JWT', issuer, audience, currentDate: this.#clock(),
        requiredClaims: ['sub', 'jti', 'iat', 'exp'],
      });
      if (typeof sub === 'string' && sub.length === 34 && playerId.test(sub) &&
          typeof jti === 'string' && canonicalSecret(jti) && Number.isInteger(iat) && Number.isInteger(exp)) {
        const account = this.#store.sessionMap('accounts')[sub];
        if (account?.status === 'active' && account.sessionId === jti) return sub;
      }
    } catch {
      // Never include JWT verification details in the response.
    }
    throw required;
  }

  async requirePlayer(id: string, authorization: readonly string[] | undefined): Promise<void> {
    if (await this.#authenticatedPlayer(authorization) !== id) throw required;
  }

  async logout(authorization: readonly string[] | undefined): Promise<void> {
    const id = await this.#authenticatedPlayer(authorization);
    const { credentialHash, status } = this.#store.sessionMap('accounts')[id];
    this.#store.editSessionMap('accounts')[id] = { credentialHash, status };
  }
}
