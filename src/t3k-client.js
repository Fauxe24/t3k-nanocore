// TONE3000 OAuth 2.0 PKCE + REST API client (zero dependencies).
// Ported from tone-3000/api (web/src/tone3000-client.ts).

export const T3K_API = 'https://www.tone3000.com';
export const DEFAULT_PUBLISHABLE_KEY = 't3k_pub_XSWaNKBhry9Qx1C2w85A22_QFEBXOfoQ';
const TOKENS_KEY = 't3k_nanocore_tokens';
const PUBKEY_KEY = 't3k_nanocore_publishable_key';

export class ApiError extends Error {
  constructor(message, status) {
    super(`${message} (HTTP ${status})`);
    this.name = 'ApiError';
    this.status = status;
  }
  get isRateLimit() { return this.status === 429; }
  get isForbidden() { return this.status === 403; }
  get isNotFound() { return this.status === 404; }
}

export function getSavedPublishableKey() {
  const custom = (localStorage.getItem(PUBKEY_KEY) || '').trim();
  return custom || DEFAULT_PUBLISHABLE_KEY;
}

export function savePublishableKey(key) {
  const clean = (key || '').trim();
  if (clean && clean !== DEFAULT_PUBLISHABLE_KEY) {
    localStorage.setItem(PUBKEY_KEY, clean);
  } else {
    localStorage.removeItem(PUBKEY_KEY);
  }
}

export function getRedirectUri() {
  // Normalize origin + pathname (strip query/hash and /index.html)
  // so both localhost and GitHub Pages subpaths match consistently.
  const u = new URL(window.location.href);
  let path = u.pathname.replace(/\/index\.html$/i, '/');
  if (path === '/') return u.origin;
  if (!path.endsWith('/')) path += '/';
  return `${u.origin}${path}`;
}

// ─── PKCE helpers ─────────────────────────────────────────────────────────────

function base64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function sha256Base64url(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return base64url(new Uint8Array(digest));
}

async function buildPkceParams() {
  const codeVerifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const codeChallenge = await sha256Base64url(codeVerifier);
  sessionStorage.setItem('t3k_code_verifier', codeVerifier);
  sessionStorage.setItem('t3k_state', state);
  return { codeChallenge, state };
}

function buildAuthorizeUrl(publishableKey, redirectUri, extra, pkce) {
  const url = new URL(`${T3K_API}/api/v1/oauth/authorize`);
  url.searchParams.set('client_id', publishableKey);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('code_challenge', pkce.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', pkce.state);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

/**
 * Standard OAuth PKCE sign-in (for browsing feeds, library, and search).
 */
export async function startAuthFlow(publishableKey, redirectUri = getRedirectUri()) {
  const pkce = await buildPkceParams();
  window.location.href = buildAuthorizeUrl(publishableKey, redirectUri, {}, pkce);
}

/**
 * TONE3000 Select Flow (opens TONE3000 catalog, returns with selected tone_id).
 * Works on the Free TONE3000 API tier.
 */
export async function startSelectFlow(publishableKey, options = {}, redirectUri = getRedirectUri()) {
  const pkce = await buildPkceParams();
  const extra = {
    prompt: 'select_tone',
    preview: options.preview !== false ? 'true' : undefined,
    gears: options.gears,
    format: options.format,
    architecture: options.architecture,
  };
  if (options.targetKind) {
    sessionStorage.setItem('t3k_select_target_kind', options.targetKind);
  }
  window.location.href = buildAuthorizeUrl(publishableKey, redirectUri, extra, pkce);
}

async function tokensFromResponse(res) {
  const data = await res.json();
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
}

/**
 * Handle OAuth redirect callback if `code` or `error` is present in URL query.
 */
export async function handleOAuthCallback(publishableKey, redirectUri = getRedirectUri()) {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const error = params.get('error');
  const canceled = params.get('canceled') === 'true';
  const state = params.get('state');
  const toneId = params.get('tone_id') || undefined;

  if (!code && !error && !canceled) return null;

  // Clean URL query params immediately
  const cleanUrl = `${window.location.origin}${window.location.pathname}`;
  window.history.replaceState({}, document.title, cleanUrl);

  if (error) {
    return { ok: false, error: params.get('error_description') || error };
  }

  const savedState = sessionStorage.getItem('t3k_state');
  const codeVerifier = sessionStorage.getItem('t3k_code_verifier');
  const targetKind = sessionStorage.getItem('t3k_select_target_kind') || undefined;
  sessionStorage.removeItem('t3k_state');
  sessionStorage.removeItem('t3k_code_verifier');
  sessionStorage.removeItem('t3k_select_target_kind');

  if (!code) {
    return { ok: true, tokens: null, canceled: true };
  }
  if (!savedState || state !== savedState || !codeVerifier) {
    return { ok: false, error: 'OAuth state mismatch. Please try signing in again.' };
  }

  const res = await fetch(`${T3K_API}/api/v1/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: publishableKey,
      code_verifier: codeVerifier,
    }),
  });
  if (!res.ok) {
    return { ok: false, error: `Token exchange failed (HTTP ${res.status}).` };
  }
  const tokens = await tokensFromResponse(res);
  return { ok: true, tokens, toneId, canceled, targetKind };
}

async function refreshTokens(refreshToken, publishableKey) {
  const res = await fetch(`${T3K_API}/api/v1/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: publishableKey,
    }),
  });
  if (!res.ok) throw new ApiError('Token refresh failed', res.status);
  return tokensFromResponse(res);
}

// ─── Authenticated Client ─────────────────────────────────────────────────────

export class T3KClient {
  constructor(getPublishableKey, onAuthExpired = () => {}) {
    this.getPublishableKey = getPublishableKey;
    this.onAuthExpired = onAuthExpired;
    this.refreshPromise = null;
  }

  setTokens(tokens) {
    localStorage.setItem(TOKENS_KEY, JSON.stringify(tokens));
  }

  getTokens() {
    const raw = localStorage.getItem(TOKENS_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  clearTokens() {
    localStorage.removeItem(TOKENS_KEY);
  }

  isConnected() {
    return this.getTokens() !== null;
  }

  async getAccessToken() {
    const tokens = this.getTokens();
    if (!tokens) {
      this.onAuthExpired();
      throw new Error('Not signed in to TONE3000.');
    }

    if (Date.now() > tokens.expires_at - 60_000) {
      if (!this.refreshPromise) {
        this.refreshPromise = refreshTokens(tokens.refresh_token, this.getPublishableKey())
          .then((t) => {
            this.setTokens(t);
            return t;
          })
          .catch((err) => {
            if (err instanceof ApiError && (err.status === 400 || err.status === 401)) {
              this.clearTokens();
              this.onAuthExpired();
            }
            throw err;
          })
          .finally(() => {
            this.refreshPromise = null;
          });
      }
      return (await this.refreshPromise).access_token;
    }

    return tokens.access_token;
  }

  async fetch(path, init = {}) {
    const token = await this.getAccessToken();
    let res = await globalThis.fetch(`${T3K_API}${path}`, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
    });

    if (res.status === 401) {
      const stored = this.getTokens();
      if (stored) {
        this.setTokens({ ...stored, expires_at: 0 });
        const retryToken = await this.getAccessToken();
        res = await globalThis.fetch(`${T3K_API}${path}`, {
          ...init,
          headers: { ...(init.headers || {}), Authorization: `Bearer ${retryToken}` },
        });
      }
    }
    return res;
  }

  async getJson(path, label) {
    const res = await this.fetch(path);
    if (!res.ok) throw new ApiError(`${label} failed`, res.status);
    return res.json();
  }

  getUser() {
    return this.getJson('/api/v1/user', 'getUser');
  }

  getTone(id, architecture) {
    const qs = new URLSearchParams();
    if (architecture != null) qs.set('architecture', String(architecture));
    const q = qs.toString();
    return this.getJson(`/api/v1/tones/${id}${q ? `?${q}` : ''}`, 'getTone');
  }

  /**
   * Search TONE3000 catalog.
   * @param {{ query?: string, gear?: string, format?: string, architecture?: number|string, page?: number, page_size?: number, sort?: string }} params
   */
  searchTones(params = {}) {
    const qs = new URLSearchParams();
    if (params.query) qs.set('query', params.query);
    if (params.gear) qs.set('gear', params.gear);
    if (params.format) qs.set('format', params.format);
    if (params.architecture != null && params.architecture !== '') {
      qs.set('architecture', String(params.architecture));
    }
    if (params.sort) qs.set('sort', params.sort);
    qs.set('page', String(params.page || 1));
    qs.set('page_size', String(params.page_size || 12));
    return this.getJson(`/api/v1/tones/search?${qs.toString()}`, 'searchTones');
  }

  listFeed(feed, params = {}) {
    const qs = new URLSearchParams();
    if (params.gear) qs.set('gear', params.gear);
    if (params.query) qs.set('query', params.query);
    if (params.page) qs.set('page', String(params.page));
    if (params.page_size) qs.set('page_size', String(params.page_size));
    const q = qs.toString();
    return this.getJson(`/api/v1/tones/${feed}${q ? `?${q}` : ''}`, `list ${feed}`);
  }

  listModels(toneId, architecture) {
    const qs = new URLSearchParams({ tone_id: String(toneId), page_size: '50' });
    if (architecture != null && architecture !== '') {
      qs.set('architecture', String(architecture));
    }
    return this.getJson(`/api/v1/models?${qs.toString()}`, 'listModels');
  }

  async fetchModelArrayBuffer(modelUrl) {
    const path = modelUrl.replace(/^https?:\/\/[^/]+/, '');
    const res = await this.fetch(path);
    if (!res.ok) throw new ApiError('Model download failed', res.status);
    return res.arrayBuffer();
  }
}
