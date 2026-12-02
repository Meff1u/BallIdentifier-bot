const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const readline = require("readline");
const zlib = require("zlib");

const { getData, updateData } = require("./helpers");
const { getDatabase } = require("./database");
const { ADMIN_ID, SPECIAL_ONLY_BALLS } = require("./constants");

const fetch = (...args) => import("node-fetch").then(({ default: fetch }) => fetch(...args));

// API v2: every call is made for a player who signed in to BallIdentifier's Ballsdex app (OAuth 2 + PKCE).
// v1 and its personal bdx_live_ keys were switched off on November 1, 2026.
const API_BASE_URL = process.env.BALLSDEX_API_URL || "https://ballsdex.com/api/v2";
const OAUTH_URL = process.env.BALLSDEX_OAUTH_URL || "https://ballsdex.com/api/oauth";
const ACCESS_REFRESH_MARGIN_MS = 2 * 60 * 1000; // refresh an access token this long before it expires
const ENCRYPTION_ALGORITHM = "aes-256-gcm";
const PAGE_SIZE = 50; // items per page on /me/balls, /me/trades, /players/{id}/balls until /me says otherwise
let collectionPageSize = PAGE_SIZE;
function notePageSize(profile) {
    const size = Number(profile?.collection_page_size);
    if (Number.isInteger(size) && size >= 1 && size <= 100) collectionPageSize = size;
}
// Every request from the bot's one IP counts toward a shared per-IP limit (2000 a day and 30 a minute when
// v2 launched; read from the headers, never hardcoded). A sync stops when the shared daily quota gets down to
// this share of it, so the rest of the bot keeps working.
const IP_DAY_RESERVE_SHARE = 0.2;
// A paused sync waits until this share of the daily limit (or what's left of the sync, if less) is free above the reserve
const IP_RESUME_MIN_SHARE = 0.05;
const IP_RESUME_FALLBACK_MS = 15 * 60 * 1000; // when the own request log can't tell
// A sync stopped by the quota keeps its progress and continues by itself as soon as enough requests have come back
// (the daily limit is a rolling window, see ipQuotaResumeAt), not only after a full reset.
const PAUSED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Sync pacing (see syncPageDelay): pages go as fast as the per-minute limits allow, but part of the bot's
// shared per-IP minute limit always stays free for everything else, more of it while others are using it.
const MIN_PAGE_DELAY = 100;
const FALLBACK_PAGE_DELAY = 1000; // before the first response has shown whether there are rate limits at all
const IP_MINUTE_FREE_IDLE_SHARE = 0.1; // of the IP's per-minute limit, kept free when nothing else is calling the API
const IP_MINUTE_FREE_BUSY_SHARE = 0.5; // kept free while other requests are coming in
const IP_MINUTE_BUSY_OTHERS = 4; // that many other requests in the current minute = busy
const SYNC_COOLDOWN_MS = 24 * 60 * 60 * 1000; // after a successful sync
const SYNC_RETRY_COOLDOWN_MS = 5 * 60 * 1000; // after a failed or cancelled sync
const TOP_ENTRIES = 5;

// Raw value of one non-special ball per rarity tier (t19-t23 share 0.1). Tiers are the dex "rarity" rank.
const RAW_TIER_VALUES = [
    [1, 1],
    [4, 0.8],
    [6, 0.75],
    [7, 0.5],
    [10, 0.4],
    [12, 0.25],
    [15, 0.2],
    [18, 0.15],
    [19, 0.1],
];
const RAW_MAX_TIER = 23;
const LINK_COOLDOWN_MS = 20 * 1000;
const SPECIAL_WRITE_BATCH_SIZE = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getEncryptionKey() {
    const secret = process.env.BALLSDEX_API_ENCRYPTION_KEY;

    if (!secret) {
        throw new Error("BALLSDEX_API_ENCRYPTION_KEY is not configured.");
    }

    return crypto.createHash("sha256").update(secret).digest();
}

function encryptApiKey(apiKey) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, getEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);

    return {
        version: 1,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        value: encrypted.toString("base64"),
    };
}

function decryptApiKey(encryptedKey) {
    if (!encryptedKey?.iv || !encryptedKey?.tag || !encryptedKey?.value) {
        throw new Error("Saved Ballsdex API key is invalid.");
    }

    const decipher = crypto.createDecipheriv(
        ENCRYPTION_ALGORITHM,
        getEncryptionKey(),
        Buffer.from(encryptedKey.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(encryptedKey.tag, "base64"));

    return Buffer.concat([
        decipher.update(Buffer.from(encryptedKey.value, "base64")),
        decipher.final(),
    ]).toString("utf8");
}

const MAX_RATE_LIMIT_WAIT_MS = 120 * 1000;
const MAX_429_RETRIES = 5;
const REQUEST_TIMEOUT_MS = 30 * 1000;
// Requests someone is waiting for (website, commands): no long waits on a 429, a short timeout.
// The website's functions give up after about 10 s, so these must answer well before that.
const INTERACTIVE = { maxWaitMs: 3000, retries: 1, timeoutMs: 7000 };

const formatWait = (seconds) => {
    const s = Math.max(1, Math.ceil(seconds));
    if (s < 60) return `${s} s`;
    if (s < 3600) return `${Math.ceil(s / 60)} min`;
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
};

/** Which limit a 429 came from, from the headers recorded with it: "key", "ip" or null when unknown. */
function exhaustedScope(cred) {
    const key = viewRateLimits(keyRateLimits.get(hashKey(cred)))?.limits.some((limit) => limit.remaining <= 0);
    if (key) return "key";
    return viewRateLimits(ipRateLimits)?.limits.some((limit) => limit.remaining <= 0) ? "ip" : null;
}

/**
 * Every failed Ballsdex API call ends up here, so users always get a readable message.
 * error.status: the HTTP status (503 when Ballsdex couldn't be reached at all), error.code: what went wrong,
 * error.reason: the message without "try again in…", error.retryAfterSec: when it makes sense to retry.
 */
function apiError(status, { detail = null, retryAfterSec = null, cred = null, type = null } = {}) {
    let code;
    let reason;
    if (status === 429) {
        code = "RATE_LIMITED";
        const scope = cred ? exhaustedScope(cred) : null;
        reason =
            scope === "ip"
                ? "BallIdentifier has used up its Ballsdex API requests for now (they're shared by everyone)."
                : scope === "key"
                  ? "Your Ballsdex account has run out of API requests for now."
                  : "The Ballsdex API is rate limiting requests right now.";
    } else if (status === 401) {
        code = "RECONNECT";
        reason = "Your Ballsdex sign-in isn't valid anymore (it expired or access was removed). Sign in with Ballsdex again in the Ballsdex tab.";
    } else if (status === 403 && type === "app_not_approved") {
        code = "APP_NOT_APPROVED";
        reason = "BallIdentifier's Ballsdex app is still waiting for approval by the Ballsdex team. Try again later.";
    } else if (status === 403) {
        code = "FORBIDDEN";
        reason = `Ballsdex refused this request${detail ? ` (${detail})` : ""}. Your API key may be missing a permission.`;
    } else if (status === 404) {
        code = "NOT_FOUND";
        reason = detail || "Not found on Ballsdex.";
    } else if (status === 503 && type === "scope_disabled") {
        code = "UNAVAILABLE";
        reason = "Ballsdex has temporarily switched off this part of its API.";
    } else if (status >= 500) {
        code = "UNAVAILABLE";
        reason = "The Ballsdex API isn't responding right now.";
    } else {
        code = "API_ERROR";
        reason = detail ? `The Ballsdex API said: ${detail}` : `The Ballsdex API returned an error (HTTP ${status}).`;
    }
    const retry = code === "RATE_LIMITED" ? (retryAfterSec ? ` Try again in ${formatWait(retryAfterSec)}.` : " Try again later.") : code === "UNAVAILABLE" ? " Try again in a few minutes." : "";
    return Object.assign(new Error(reason + retry), {
        status,
        code,
        reason,
        detail,
        type,
        scope: status === 429 && cred ? exhaustedScope(cred) : null,
        retryAfterSec: retryAfterSec ? Math.ceil(retryAfterSec) : null,
        ballsdexApi: true,
    });
}

async function readError(response, cred = null) {
    let detail = null;
    let type = null;
    try {
        const body = await response.json();
        detail = typeof (body.detail || body.title) === "string" ? String(body.detail || body.title).slice(0, 200) : null;
        // A stable error id: "code", or problem+json "type" (a link to the error reference, e.g. …/errors/#app_not_approved)
        const id = typeof body.code === "string" ? body.code : typeof body.type === "string" ? body.type : null;
        type = id ? id.split(/[/#]/).filter(Boolean).pop() || null : null;
    } catch (error) {}
    let retryAfterSec = null;
    if (response.status === 429) {
        retryAfterSec = Number(response.headers.get("retry-after")) || (cred && exhaustedScope(cred) ? Math.max(1, (exhaustedResetTime(cred) - 60 * 1000 - Date.now()) / 1000) : null);
    }
    return apiError(response.status, { detail, retryAfterSec, cred, type });
}

// Checking a user's limits costs a request from them and from the shared IP: at most every 5 minutes
const RATE_PROBE_MAX_AGE_MS = 5 * 60 * 1000;
const RATE_LIMIT_LABELS = {
    minute: "Per minute",
    day: "Per day",
    player_minute: "Player lookups per minute",
    ip_minute: "Per minute",
    ip_day: "Per day",
};
const keyRateLimits = new Map(); // user id -> { at, limits } (each player has their own limits with our app)
let ipRateLimits = null; // { at, limits }

const hashKey = (cred) => `user:${cred.userId}`;
// Log text for a lock scope: "user:<id>[:player]" as a Discord mention, "ip" as is
const scopeLabel = (scope) => scope.replace(/^user:(\d{17,20})/, "<@$1>");

// Keys whose last successful response had no rate limit headers (an unlimited key that bypasses the shared IP
// limit): their syncs don't wait, don't stop for the IP quota and ignore IP lockouts.
const unlimitedKeys = new Set();

function parseRateLimitList(value) {
    const out = new Map();
    for (const part of String(value || "").split(",")) {
        const match = /^\s*"([^"]+)"\s*;(.*)$/.exec(part);
        if (!match) continue;
        const params = {};
        for (const pair of match[2].split(";")) {
            const [key, raw] = pair.trim().split("=");
            if (key && raw !== undefined && Number.isFinite(Number(raw))) params[key] = Number(raw);
        }
        out.set(match[1], params);
    }
    return out;
}

/**
 * True when a response carries no rate limit at all (no policy with a quota, no X-RateLimit-Limit): Ballsdex
 * sends the headers only where a limit applies, so there is nothing to wait for.
 */
function hasNoRateLimits(headers) {
    for (const policy of parseRateLimitList(headers.get("ratelimit-policy")).values()) if (policy.q > 0) return false;
    return !(Number(headers.get("x-ratelimit-limit")) > 0);
}

function recordRateLimits(cred, headers) {
    const policies = parseRateLimitList(headers.get("ratelimit-policy"));
    if (!policies.size) return;
    const states = parseRateLimitList(headers.get("ratelimit"));
    const limits = [];
    for (const [name, policy] of policies) {
        if (!Number.isFinite(policy.q) || policy.q <= 0) continue;
        const state = states.get(name) || {};
        limits.push({
            name,
            limit: policy.q,
            windowSec: policy.w,
            remaining: Number.isFinite(state.r) ? state.r : policy.q,
            resetSec: Number.isFinite(state.t) ? state.t : policy.w,
        });
    }
    const at = Date.now();
    const keyLimits = limits.filter((limit) => !limit.name.startsWith("ip_"));
    const ipLimits = limits.filter((limit) => limit.name.startsWith("ip_"));
    if (keyLimits.length) keyRateLimits.set(hashKey(cred), { at, limits: keyLimits });
    if (ipLimits.length) ipRateLimits = { at, limits: ipLimits };
}

// A snapshot as it stands now: a window that has reset since is shown as unused
function syncError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
}

/** What's left today of a limit (by name) in a snapshot, or null when unknown. */
function remainingToday(snapshot, name) {
    const limit = viewRateLimits(snapshot)?.limits.find((entry) => entry.name === name);
    return limit ? limit.remaining : null;
}

/**
 * Stops a sync before the next page when today's quota runs out: the bot's shared IP keeps
 * IP_DAY_RESERVE requests for everyone else, and the user's own key must have a request left.
 */
function assertQuota(cred, pagesLeft = Infinity) {
    const ipDay = unlimitedKeys.has(hashKey(cred)) ? null : viewRateLimits(ipRateLimits)?.limits.find((entry) => entry.name === "ip_day");
    const ipLeft = ipDay ? ipDay.remaining : null;
    if (ipLeft !== null && ipLeft <= Math.ceil(ipDay.limit * IP_DAY_RESERVE_SHARE)) {
        const error = syncError("BallIdentifier has used most of today's Ballsdex API requests.", "QUOTA");
        error.resumeAt = ipQuotaResumeAt(pagesLeft);
        throw error;
    }
    const keySnapshot = keyRateLimits.get(hashKey(cred));
    const keyLeft = remainingToday(keySnapshot, "day");
    if (keyLeft !== null && keyLeft <= 0) {
        const error = syncError("Your Ballsdex account has no API requests left today.", "QUOTA");
        error.resumeAt = resetTime(keySnapshot, "day");
        throw error;
    }
}

// The bot's own log of Ballsdex requests (ms timestamps, oldest first). The daily limit is a rolling window:
// each request comes back one window after it was made, so the log shows when budget above the reserve returns.
const ipRequestLog = [];
const IP_REQUEST_LOG_MAX = 20000;

function noteIpRequest(cred) {
    if (unlimitedKeys.has(hashKey(cred))) return; // doesn't count toward the shared IP limit
    const now = Date.now();
    ipRequestLog.push(now);
    while (ipRequestLog.length && (now - ipRequestLog[0] > 25 * 3600 * 1000 || ipRequestLog.length > IP_REQUEST_LOG_MAX)) ipRequestLog.shift();
}

/**
 * When a sync stopped by the shared daily limit can go on (ms timestamp): once the requests above the reserve that
 * the sync needs (`pagesLeft`, but at least a few and at most IP_RESUME_MIN_SHARE of the limit) have come back.
 * Without enough entries in the log (restart) the check is repeated soon; the next response shows the real state.
 */
function ipQuotaResumeAt(pagesLeft = Infinity) {
    const raw = ipRateLimits?.limits.find((entry) => entry.name === "ip_day");
    const day = viewRateLimits(ipRateLimits)?.limits.find((entry) => entry.name === "ip_day");
    if (!raw || !day) return Date.now() + 3600 * 1000;
    const reserve = Math.ceil(day.limit * IP_DAY_RESERVE_SHARE);
    const want = Math.min(Math.max(1, pagesLeft), Math.max(1, Math.ceil(day.limit * IP_RESUME_MIN_SHARE)));
    const missing = Math.max(1, reserve + want - day.remaining); // requests that must come back
    const windowMs = (raw.windowSec || 86400) * 1000;
    const now = Date.now();
    const live = ipRequestLog.filter((time) => now - time < windowMs);
    if (live.length >= missing) return live[missing - 1] + windowMs + 60 * 1000;
    return Math.min(resetTime(ipRateLimits, "ip_day"), now + IP_RESUME_FALLBACK_MS);
}

/** When a limit resets (ms timestamp, with a minute to spare); an hour from now when unknown. */
function resetTime(snapshot, name) {
    const limit = viewRateLimits(snapshot)?.limits.find((entry) => entry.name === name);
    return Date.now() + ((limit?.resetInSec ?? 3600) + 60) * 1000;
}

/** After a 429: the latest reset among the limits that ran out. */
function exhaustedResetTime(cred) {
    const limits = [viewRateLimits(ipRateLimits), viewRateLimits(keyRateLimits.get(hashKey(cred)))].flatMap((view) => view?.limits || []);
    const waits = limits.filter((limit) => limit.remaining <= 0 && limit.resetInSec).map((limit) => limit.resetInSec);
    return Date.now() + ((waits.length ? Math.max(...waits) : 3600) + 60) * 1000;
}

function viewRateLimits(snapshot) {
    if (!snapshot) return null;
    const elapsedSec = (Date.now() - snapshot.at) / 1000;
    return {
        updatedAt: new Date(snapshot.at).toISOString(),
        limits: snapshot.limits.map((limit) => {
            const reset = elapsedSec >= limit.resetSec;
            const remaining = reset ? limit.limit : limit.remaining;
            return {
                name: limit.name,
                label: RATE_LIMIT_LABELS[limit.name] || limit.name,
                limit: limit.limit,
                remaining,
                used: limit.limit - remaining,
                resetInSec: reset ? null : Math.max(0, Math.ceil(limit.resetSec - elapsedSec)),
            };
        }),
    };
}

/** Rate-limit usage of the user's key and of the bot's shared IP. Probes /me when the snapshot is stale. */
async function getRateLimits(userId) {
    if (!getGrant(userId)) return null;
    const cred = credentialFor(userId);
    const hash = hashKey(cred);
    const snapshot = keyRateLimits.get(hash);
    if (!snapshot || Date.now() - snapshot.at > RATE_PROBE_MAX_AGE_MS) {
        try {
            await ballsdexFetch(cred, "/me", {}, { ...INTERACTIVE, retry: false });
        } catch (error) {
            if (error.status !== 429) throw error; // a 429 still carries the headers
        }
    }
    return { key: viewRateLimits(keyRateLimits.get(hash)), ip: viewRateLimits(ipRateLimits) };
}

/** The bot's shared per-IP limits as last seen (no request is made; every API call refreshes them). */
function getSharedRateLimits() {
    return {
        ip: viewRateLimits(ipRateLimits),
        reserveShare: IP_DAY_RESERVE_SHARE,
        syncRunning: Boolean(activeSync),
    };
}

/*
 * Lockouts (https://ballsdex.com/api/docs/): going over a limit returns 429 and locks that limit, longer each
 * time (2 s, 4 s, 8 s… up to 1 h), and requests sent during a lockout still count toward the shared IP limit.
 * So nothing is sent while a limit we know of is used up or locked:
 *   "ip"                   the bot's shared IP limits (blocks every user)
 *   "user:<id>"            one player's limits with our app (minute, day)
 *   "user:<id>:player"     their player lookups (player_minute, /players/... only)
 * Locks come from the RateLimit headers of every response (a limit at 0 until it resets: no 429 at all)
 * and from Retry-After on a 429.
 */
const lockouts = new Map(); // scope -> until (ms timestamp)

const lockScopeOf = (cred, limitName) => (limitName.startsWith("ip_") ? "ip" : limitName === "player_minute" ? `${hashKey(cred)}:player` : hashKey(cred));

function lockScope(scope, ms) {
    const until = Date.now() + ms;
    if (until > (lockouts.get(scope) || 0)) lockouts.set(scope, until);
}

/** How long (ms) a request for this path has to wait before it may be sent; 0 when it can go now. */
function lockedFor(cred, path) {
    const now = Date.now();
    // A key without limits doesn't count toward the shared IP limit, so the IP's lockouts don't concern it
    const scopes = [...(unlimitedKeys.has(hashKey(cred)) ? [] : ["ip"]), hashKey(cred), ...(path.startsWith("/players") ? [`${hashKey(cred)}:player`] : [])];
    let wait = 0;
    for (const scope of scopes) {
        const until = lockouts.get(scope) || 0;
        if (until <= now) lockouts.delete(scope);
        else wait = Math.max(wait, until - now);
    }
    return wait;
}

/** Locks every limit the response shows as used up, until it resets; on a 429 at least for Retry-After. */
function noteLockouts(cred, path, response) {
    // Only real limits count (a policy with a quota); unlimited tiers may report others at 0
    const policies = parseRateLimitList(response.headers.get("ratelimit-policy"));
    const states = parseRateLimitList(response.headers.get("ratelimit"));
    const used = [...states].filter(([name, state]) => state.r === 0 && policies.get(name)?.q > 0);
    let locked = false;
    for (const [name, state] of used) {
        if (state.t > 0) {
            lockScope(lockScopeOf(cred, name), Math.min(state.t, policies.get(name).w || state.t) * 1000 + 250);
            locked = true;
        }
    }
    const remaining = response.headers.get("x-ratelimit-remaining");
    const limit = Number(response.headers.get("x-ratelimit-limit")) || 0;
    const resetAfter = Number(response.headers.get("x-ratelimit-reset-after")) || 0;
    if (!locked && remaining === "0" && limit > 0 && resetAfter > 0) lockScope(hashKey(cred), resetAfter * 1000 + 250);
    if (response.status !== 429) return;

    const retryAfterSec = Number(response.headers.get("retry-after")) || 2;
    const scopes = used.length ? [...new Set(used.map(([name]) => lockScopeOf(cred, name)))] : [hashKey(cred)];
    for (const scope of scopes) lockScope(scope, retryAfterSec * 1000 + 250);
    // What Ballsdex said, for the logs (once a minute per scope)
    const key = `429:${scopes.join(",")}`;
    if (Date.now() - (lastLogged.get(key) || 0) > 60 * 1000) {
        lastLogged.set(key, Date.now());
        const headers = ["ratelimit-policy", "ratelimit", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset-after"]
            .map((name) => (response.headers.get(name) ? `${name}: ${response.headers.get(name)}` : null))
            .filter(Boolean)
            .join(" | ");
        log(`⛔ 429 on ${path} (${scopes.map(scopeLabel).join(", ")}), Retry-After ${retryAfterSec} s${headers ? ` — ${headers}` : " — no rate-limit headers"}`);
    }
}

// Logs to the bot's Ballsdex log thread (console when the client isn't set yet)
let logClient = null;
const lastLogged = new Map();
function log(message) {
    if (logClient?.log) logClient.log("BALLSDEX", message);
    else console.warn(`[BALLSDEX] ${message}`);
}

// One API call that follows the documented rate-limit headers (https://ballsdex.com/api/docs/):
// waits out a short 429 using Retry-After, and returns how long to pause before the next call.
// Background work (syncs) waits up to 2 min per 429; INTERACTIVE calls give up after a few seconds.
async function ballsdexFetch(cred, path, query = {}, { retry = true, maxWaitMs = MAX_RATE_LIMIT_WAIT_MS, retries = MAX_429_RETRIES, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const url = new URL(`${API_BASE_URL}${path}`);
    Object.entries(query).forEach(([key, value]) => {
        if (value !== undefined && value !== null) url.searchParams.set(key, value);
    });

    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
        // A used-up or locked limit: wait for it (background work) or give up without asking Ballsdex
        const lockedMs = lockedFor(cred, path);
        if (lockedMs > 0) {
            if (!retry || lockedMs > maxWaitMs || attempt > retries) {
                const key = `skip:${hashKey(cred)}`;
                if (Date.now() - (lastLogged.get(key) || 0) > 60 * 1000) {
                    lastLogged.set(key, Date.now());
                    log(`⏸️ Not sent (limit locked for ${Math.ceil(lockedMs / 1000)} s): ${path} for ${scopeLabel(hashKey(cred))}`);
                }
                throw apiError(429, { retryAfterSec: lockedMs / 1000, cred });
            }
            await sleep(lockedMs);
        }
        const token = cred.token || (await accessToken(cred.userId, { force: refreshed }));
        let response;
        try {
            response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
        } catch (error) {
            // Network error or timeout: Ballsdex couldn't be reached at all
            throw apiError(503, { detail: error.name === "TimeoutError" || error.name === "AbortError" ? "timeout" : error.message });
        }
        recordRateLimits(cred, response.headers);
        noteIpRequest(cred);
        noteLockouts(cred, path, response);
        if (response.ok) {
            if (hasNoRateLimits(response.headers)) unlimitedKeys.add(hashKey(cred));
            else unlimitedKeys.delete(hashKey(cred));
        }

        // The access token was revoked or expired early: get a new one once, then give up
        if (response.status === 401 && !cred.token && !refreshed) {
            refreshed = true;
            attempt--;
            continue;
        }
        if (response.status === 429) {
            // noteLockouts() locked the limit: the check at the top of the loop waits it out (or gives up)
            if (retry && attempt < retries && lockedFor(cred, path) <= maxWaitMs) continue;
            throw await readError(response, cred);
        }
        if (!response.ok) throw await readError(response, cred);

        const remaining = response.headers.get("x-ratelimit-remaining");
        const resetAfter = Number(response.headers.get("x-ratelimit-reset-after")) || 0;
        const waitMs = remaining === "0" ? Math.min(resetAfter * 1000 + 250, MAX_RATE_LIMIT_WAIT_MS) : 0;
        let data;
        try {
            data = await response.json();
        } catch {
            throw apiError(502, { detail: "invalid response" });
        }
        return { data, waitMs, unlimited: hasNoRateLimits(response.headers) };
    }
}

// Sync page requests in the last minute (one sync runs at a time), to tell them apart from other traffic
const syncRequestTimes = [];
function noteSyncRequest() {
    const now = Date.now();
    syncRequestTimes.push(now);
    while (syncRequestTimes.length && now - syncRequestTimes[0] > 60 * 1000) syncRequestTimes.shift();
}

/**
 * Pause before the next sync page: what's left of each per-minute limit is spread over the rest of
 * its window. The key's own limit is used up to its last request; the shared IP limit keeps
 * IP_MINUTE_FREE_IDLE free, or IP_MINUTE_FREE_BUSY when other requests are using it this minute
 * (website, commands, other users), so the sync slows down by itself and speeds up again after.
 * When the last response had no rate limit at all (`unlimited`), there is no pause.
 */
function syncPageDelay(cred, waitMs = 0, unlimited = false) {
    if (unlimited) return 0;
    const ip = viewRateLimits(ipRateLimits)?.limits.find((limit) => limit.name === "ip_minute");
    const key = viewRateLimits(keyRateLimits.get(hashKey(cred)))?.limits.find((limit) => limit.name === "minute");
    if (!ip && !key) return Math.max(waitMs, FALLBACK_PAGE_DELAY);

    const budgets = [];
    if (key) budgets.push({ left: key.remaining - 1, windowMs: (key.resetInSec ?? 60) * 1000 });
    if (ip) {
        const others = Math.max(0, ip.used - syncRequestTimes.length);
        const keepFree = Math.ceil(ip.limit * (others >= IP_MINUTE_BUSY_OTHERS ? IP_MINUTE_FREE_BUSY_SHARE : IP_MINUTE_FREE_IDLE_SHARE));
        budgets.push({ left: ip.remaining - keepFree, windowMs: (ip.resetInSec ?? 60) * 1000 });
    }
    let delay = MIN_PAGE_DELAY;
    for (const { left, windowMs } of budgets) delay = Math.max(delay, left > 0 ? windowMs / left : windowMs + 250);
    return Math.min(Math.max(delay, waitMs), MAX_RATE_LIMIT_WAIT_MS);
}

async function ballsdexRequest(cred, path, query = {}, options = {}) {
    return (await ballsdexFetch(cred, path, query, options)).data;
}

function getItems(response) {
    if (Array.isArray(response)) return response;
    return response.items || response.results || response.data || [];
}

// /me/balls returns at most collectionPageSize per page; walk next_cursor to the end
class SyncCancelled extends Error {
    constructor() {
        super("Sync cancelled.");
        this.code = "CANCELLED";
    }
}

async function getAllMyBalls(cred, onPage, shouldStop = () => false) {
    const balls = [];
    let cursor;

    do {
        if (shouldStop()) throw new SyncCancelled();
        const { data, waitMs, unlimited } = await ballsdexFetch(cred, "/me/balls", { limit: collectionPageSize, cursor });
        noteSyncRequest();
        balls.push(...getItems(data));
        cursor = data.next_cursor;
        onPage?.(balls.length);
        if (cursor) await sleep(syncPageDelay(cred, waitMs, unlimited));
    } while (cursor);

    return balls;
}

// Ball totals as Ballsdex itself counts them (own account: /me/summary, falls back to /players/{id}).
// ballCount counts Bronze/Silver/Gold compressed cards at their full value; instanceCount counts every card
// once, like the /me/balls list (null on older answers). Null when unavailable (e.g. private profile).
// special_count is NOT the number of special balls (it's far lower, e.g. 44 vs 2,825 owned),
// so specials are always counted from the synced balls.
async function getPlayerTotals(cred, discordUserId) {
    const read = (player) =>
        Number.isFinite(player?.ball_count)
            ? { ballCount: player.ball_count, instanceCount: Number.isFinite(player.instance_count) ? player.instance_count : null, compressedCount: Number.isFinite(player.compressed_count) ? player.compressed_count : null }
            : null;
    try {
        return read(await ballsdexRequest(cred, "/me/summary"));
    } catch (error) {
        if (error.status !== 404) {
            if (error.status === 403) return null;
            throw error;
        }
    }
    try {
        return read(await ballsdexRequest(cred, `/players/${discordUserId}`));
    } catch (error) {
        if (error.status === 404 || error.status === 403) return null;
        throw error;
    }
}

/** How many entries the /me/balls list will have (compressed cards count once there). */
const listedTotal = (totals) => totals?.instanceCount ?? totals?.ballCount ?? null;

function getBallId(ball) {
    return ball.ball?.id || ball.ball_id || ball.id;
}

function getSpecialId(ball) {
    return ball.special?.id || ball.special_id || null;
}

// Streams (async iterables) or arrays: a 2-million-ball collection is read from disk page by page, never held whole
async function buildCollectionSummary(profile, balls, totals = null) {
    const ballCounts = new Map();
    const countryCounts = new Map();
    const specialCounts = new Map();
    const specialBallCounts = new Map();
    let listed = 0;
    let specialCount = 0;
    let selfCaughtCount = 0;
    let favoriteCount = 0;
    let frameCount = 0;
    let catchTimeTotal = 0;
    let fastestCatchMs = null;
    let slowestCatchMs = null;
    let fastestCatch = null;
    let slowestCatch = null;
    let timedCatchCount = 0;
    let oldestCaughtAt = null;
    let newestCaughtAt = null;
    const catchesByDay = new Map();
    // Self-caught catch times of the last 31 days, per UTC day and ball: [count, totalMs, bestMs].
    // Catch stats rankings and the profile's Recent catch stats are computed from this (see catch-stats.js).
    const catchDayCutoff = Date.now() - 31 * 86400000;
    const catchDayBalls = new Map();

    for await (const ball of balls) {
        listed += 1;
        const ballId = getBallId(ball);
        if (ballId !== undefined) ballCounts.set(ballId, (ballCounts.get(ballId) || 0) + 1);
        if (getSpecialId(ball)) specialCount += 1;
        if (ball.self_caught) selfCaughtCount += 1;
        if (ball.favorite) favoriteCount += 1;
        if (ball.is_frame) frameCount += 1;

        const country = ball.ball?.country;
        // Bronze/Silver/Gold count as the non-specials they stand for
        if (country) countryCounts.set(country, (countryCounts.get(country) || 0) + Math.max(1, nonSpecialWorth(ball)));

        const special = ball.special?.name;
        if (special) specialCounts.set(special, (specialCounts.get(special) || 0) + 1);
        if (special && ball.ball?.id && country) {
            const specialBallKey = String(ball.ball.id);
            const current = specialBallCounts.get(specialBallKey) || {
                ballId: ball.ball.id,
                name: country,
                count: 0,
            };
            current.count += 1;
            specialBallCounts.set(specialBallKey, current);
        }

        if (ball.caught_at) {
            if (!oldestCaughtAt || ball.caught_at < oldestCaughtAt) oldestCaughtAt = ball.caught_at;
            if (!newestCaughtAt || ball.caught_at > newestCaughtAt) newestCaughtAt = ball.caught_at;

            const caughtAt = new Date(ball.caught_at);
            if (Number.isFinite(caughtAt.getTime())) {
                const date = caughtAt.toISOString().slice(0, 10);
                const dayStats = catchesByDay.get(date) || {
                    count: 0,
                    firstCaughtAt: caughtAt.getTime(),
                    lastCaughtAt: caughtAt.getTime(),
                };
                dayStats.count += 1;
                dayStats.firstCaughtAt = Math.min(dayStats.firstCaughtAt, caughtAt.getTime());
                dayStats.lastCaughtAt = Math.max(dayStats.lastCaughtAt, caughtAt.getTime());
                catchesByDay.set(date, dayStats);
            }
        }

        if (ball.self_caught && ball.caught_at && ball.spawned_at) {
            const catchTimeMs = new Date(ball.caught_at).getTime() - new Date(ball.spawned_at).getTime();
            if (Number.isFinite(catchTimeMs) && catchTimeMs >= 0) {
                catchTimeTotal += catchTimeMs;
                const catchRecord = {
                    instanceId: ball.id || null,
                    ballName: ball.ball?.country || "Unknown",
                    durationMs: catchTimeMs,
                };

                if (catchTimeMs > 0 && (fastestCatchMs === null || catchTimeMs < fastestCatchMs)) {
                    fastestCatchMs = catchTimeMs;
                    fastestCatch = catchRecord;
                }
                if (slowestCatchMs === null || catchTimeMs > slowestCatchMs) {
                    slowestCatchMs = catchTimeMs;
                    slowestCatch = catchRecord;
                }
                timedCatchCount += 1;

                const caughtMs = new Date(ball.caught_at).getTime();
                if (catchTimeMs > 0 && caughtMs >= catchDayCutoff) {
                    const day = new Date(caughtMs).toISOString().slice(0, 10);
                    const dayBalls = catchDayBalls.get(day) || new Map();
                    const name = ball.ball?.country || "Unknown";
                    const entry = dayBalls.get(name) || [0, 0, Infinity];
                    entry[0] += 1;
                    entry[1] += catchTimeMs;
                    entry[2] = Math.min(entry[2], catchTimeMs);
                    dayBalls.set(name, entry);
                    catchDayBalls.set(day, dayBalls);
                }
            }
        }
    }

    const duplicateCount = [...ballCounts.values()].reduce((total, count) => total + Math.max(0, count - 1), 0);
    const getTopEntries = (counts) => [...counts.entries()]
        .sort(([, firstCount], [, secondCount]) => secondCount - firstCount)
        .slice(0, TOP_ENTRIES)
        .map(([name, count]) => ({ name, count }));
    const topSpecialBalls = [...specialBallCounts.values()]
        .sort((first, second) => second.count - first.count)
        .slice(0, TOP_ENTRIES);
    const [mostActiveCatchDay, mostActiveCatchStats] = [...catchesByDay.entries()]
        .sort(([, firstStats], [, secondStats]) => secondStats.count - firstStats.count)[0] || [null, null];

    return {
        displayName: profile.display_name || profile.username || profile.name || profile.user?.username || profile.player?.username || null,
        totalBalls: totals?.ballCount ?? listed,
        listedBalls: listed,
        uniqueBalls: ballCounts.size,
        duplicateCount,
        specialCount,
        specialKinds: specialCounts.size,
        selfCaughtCount,
        favoriteCount,
        frameCount,
        timedCatchCount,
        fastestCatchMs,
        slowestCatchMs,
        fastestCatch,
        slowestCatch,
        averageCatchMs: timedCatchCount ? Math.round(catchTimeTotal / timedCatchCount) : null,
        oldestCaughtAt,
        newestCaughtAt,
        mostActiveCatchDay,
        mostActiveCatchCount: mostActiveCatchStats?.count || 0,
        catchDays: [...catchDayBalls.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, dayBalls]) => ({ d, b: [...dayBalls.entries()].map(([name, entry]) => [name, ...entry]) })),
        averageCatchIntervalMs: mostActiveCatchStats?.count > 1
            ? Math.round((mostActiveCatchStats.lastCaughtAt - mostActiveCatchStats.firstCaughtAt) / (mostActiveCatchStats.count - 1))
            : null,
        topCountries: getTopEntries(countryCounts),
        topSpecials: getTopEntries(specialCounts),
        topSpecialBalls,
    };
}

function toSpecialRecord(ball, userId) {
    if (!ball.special || !ball.id || !ball.ball?.country) return null;

    return {
        id: BigInt(String(ball.id)).toString(16).toUpperCase(),
        user_id: String(userId),
        name: ball.ball.country,
        special: ball.special.name || "Unknown",
    };
}

async function replaceSpecialCollection(collection, userId, balls) {
    await collection.deleteMany({ user_id: String(userId) });

    let batch = [];
    let count = 0;
    for await (const ball of balls) {
        const record = toSpecialRecord(ball, userId);
        if (!record) continue;
        batch.push(record);
        count += 1;
        if (batch.length >= SPECIAL_WRITE_BATCH_SIZE) {
            await collection.insertMany(batch, { ordered: false });
            batch = [];
        }
    }
    if (batch.length) await collection.insertMany(batch, { ordered: false });

    return count;
}

/** Non-special instance counts per ball, for the raws list. */
// Specials that stand for a pile of non-special copies of the same ball ("compressed" non-specials)
const COMPRESSED_SPECIALS = { bronze: 1000, silver: 3000, gold: 5000 };

/** How many non-special copies one instance is worth: 1 for a plain ball, 0 for a normal special. */
function nonSpecialWorth(ball) {
    if (!getSpecialId(ball) && !ball.special) return 1;
    return COMPRESSED_SPECIALS[String(ball.special?.name || "").trim().toLowerCase()] || 0;
}

async function countNonSpecial(balls) {
    const counts = new Map();
    for await (const ball of balls) {
        const worth = nonSpecialWorth(ball);
        if (!worth) continue;
        const id = ball.ball?.id ?? ball.ball_id;
        const name = ball.ball?.country;
        if (id === undefined && !name) continue;
        const key = String(id ?? name);
        const entry = counts.get(key) || { ballId: id ?? null, name: name || null, count: 0 };
        entry.count += worth;
        counts.set(key, entry);
    }
    return [...counts.values()];
}

/** Exact number of instances per ball id (a Bronze/Silver/Gold counts as one), for crafting. */
async function countInstances(balls) {
    const counts = {};
    for await (const ball of balls) {
        const id = ball.ball?.id ?? ball.ball_id;
        if (id !== undefined && id !== null) counts[id] = (counts[id] || 0) + 1;
    }
    return counts;
}

/** Instances owned per ball id (specials included), for the Ballsdex collector check. */
async function countOwned(balls) {
    const counts = {};
    for await (const ball of balls) {
        const id = ball.ball?.id ?? ball.ball_id;
        // Bronze/Silver/Gold count as the non-specials they stand for
        if (id !== undefined && id !== null) counts[id] = (counts[id] || 0) + Math.max(1, nonSpecialWorth(ball));
    }
    return counts;
}

/**
 * Plain counts from the last sync: non-special copies per ball,
 * special cards per "Special | Ball", and collector points per ball (Bronze/Silver/Gold at full value).
 */
async function getCollectionCounts(discordUserId, rarityData = {}) {
    const stored = await getStoredCollection(discordUserId);
    if (!stored) return { available: false, reason: "NO_DATA" };
    if (!stored.instanceCounts) return { available: false, reason: "RESYNC" };

    const idToName = {};
    for (const [name, info] of Object.entries(rarityData || {})) if (info?.id !== undefined && info?.id !== null) idToName[info.id] = name;
    for (const entry of stored.nonSpecial || []) if (entry.ballId !== null && entry.ballId !== undefined && entry.name) idToName[entry.ballId] = entry.name;

    const database = await getDatabase();
    const specials = {};
    const specialsPerBall = {};
    const records = database.collection("ballsdexSpecials").find({ user_id: String(discordUserId) }, { projection: { _id: 0, name: 1, special: 1 } });
    for await (const record of records) {
        const key = `${record.special} | ${record.name}`;
        specials[key] = (specials[key] || 0) + 1;
        specialsPerBall[record.name] = (specialsPerBall[record.name] || 0) + 1;
    }

    const normals = {};
    const collectorPoints = {};
    for (const [id, count] of Object.entries(stored.instanceCounts)) {
        const name = idToName[id] || `#${id}`;
        const plain = count - (specialsPerBall[name] || 0);
        if (plain > 0) normals[name] = plain;
        if (stored.ownedCounts?.[id]) collectorPoints[name] = stored.ownedCounts[id];
    }

    const sorted = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));
    return {
        available: true,
        lastSyncedAt: stored.lastSyncedAt,
        source: stored.summary?.source || "api",
        totalBalls: stored.ballCount ?? null,
        normals: sorted(normals),
        specials: sorted(specials),
        collectorPoints: sorted(collectorPoints),
    };
}

/*
 * Read-only Ballsdex API v2 passthrough.
 * Only GET paths on this list, with the player's own OAuth sign-in; rate limits are handled by ballsdexRequest.
 */
const API_PASSTHROUGH_PATHS = [
    /^\/me$/,
    /^\/me\/(summary|completion|trades|balls)$/,
    /^\/players\/\d{17,20}$/,
    /^\/players\/\d{17,20}\/(balls|completion)$/,
    /^\/trade-board$/,
    /^\/trade-board\/\d{1,10}$/,
    /^\/market\/(summary|specials)$/,
    /^\/market\/specials\/\d{1,6}\/history$/,
    /^\/market\/balls\/\d{1,6}\/history$/,
    /^\/(balls|specials|regimes|economies)$/,
    /^\/(balls|specials)\/\d{1,6}$/,
    /^\/leaderboard$/,
];
const API_PASSTHROUGH_FETCH = { maxWaitMs: 10000, retries: 1, timeoutMs: 15000 };

function isPassthroughPath(path) {
    return typeof path === "string" && path.length <= 80 && API_PASSTHROUGH_PATHS.some((re) => re.test(path));
}

async function apiPassthroughRead(discordUserId, path, query = {}) {
    if (!isPassthroughPath(path)) {
        const error = new Error("This API path is not on the allow-list.");
        error.status = 400;
        throw error;
    }
    const clean = {};
    for (const [key, value] of Object.entries(query || {}).slice(0, 12)) {
        if (/^[a-z_]{1,30}$/.test(key) && typeof value === "string" && value.length <= 100) clean[key] = value;
    }
    return ballsdexRequest(credentialFor(discordUserId), path, clean, API_PASSTHROUGH_FETCH);
}

/*
 * Crafting (website: Ballsdex -> Crafting), from the last sync. Names are Ballsdex.json names / special names.
 *   ball recipe     the result is made from one of each ingredient ball (any instance)
 *   special recipe  the result special is made from `requirements` (special x count) on the same ball
 */
const CRAFTING = {
    kievanRus: { result: "Kievan Rus'", ingredients: ["Novgorod", "Kiev"] },
    dragon: { result: "Dragon", requirements: [["Blood", 6], ["Candy", 3], ["Skull", 1], ["Wolf", 1]], anchor: "Wolf" },
};

/**
 * What the player can craft: Kievan Rus' (ingredient counts) and the Dragon special per ball.
 * `mode` "wolf" lists the balls they have the anchor special (Wolf) on, "any" every ball with any ingredient;
 * `ball` shows just that ball. `rarityData` is Ballsdex.json.
 */
async function getCrafting(userId, rarityData, { mode = "wolf", ball = null } = {}) {
    const stored = await getStoredCollection(userId);
    if (!stored) return { available: false, reason: "NO_DATA" };
    if (!stored.instanceCounts) return { available: false, reason: "RESYNC" };

    const recipe = CRAFTING.kievanRus;
    const ingredients = recipe.ingredients.map((name) => {
        const id = rarityData?.[name]?.id ?? null;
        return { name, id, owned: id === null ? 0 : stored.instanceCounts[id] || 0 };
    });

    const dragon = CRAFTING.dragon;
    const database = await getDatabase();
    const rows = await database
        .collection("ballsdexSpecials")
        .aggregate([{ $match: { user_id: String(userId), special: { $in: dragon.requirements.map(([special]) => special) } } }, { $group: { _id: { name: "$name", special: "$special" }, count: { $sum: 1 } } }])
        .toArray();
    const haveByBall = new Map();
    for (const row of rows) {
        const have = haveByBall.get(row._id.name) || {};
        have[row._id.special] = row.count;
        haveByBall.set(row._id.name, have);
    }
    const progress = (name) => {
        const have = haveByBall.get(name) || {};
        const items = dragon.requirements.map(([special, need]) => ({ special, need, have: have[special] || 0 }));
        const done = items.reduce((sum, item) => sum + Math.min(item.have, item.need), 0);
        const total = items.reduce((sum, item) => sum + item.need, 0);
        return { ball: name, id: rarityData?.[name]?.id ?? null, items, ratio: done / total, craftable: Math.min(...items.map((item) => Math.floor(item.have / item.need))) };
    };
    let balls;
    if (ball) balls = rarityData?.[ball] ? [progress(ball)] : [];
    else balls = [...haveByBall.keys()].filter((name) => rarityData?.[name] && (mode === "any" || (haveByBall.get(name)[dragon.anchor] || 0) > 0)).map(progress);
    balls.sort((a, b) => b.craftable - a.craftable || b.ratio - a.ratio || a.ball.localeCompare(b.ball));

    return {
        available: true,
        lastSyncedAt: stored.lastSyncedAt,
        kievanRus: { result: recipe.result, craftable: Math.min(...ingredients.map((item) => item.owned)), ingredients },
        dragon: { result: dragon.result, requirements: dragon.requirements.map(([special, need]) => ({ special, need })), mode, ball, balls },
    };
}

function rawValueForTier(tier) {
    if (!Number.isFinite(tier) || tier < 1 || tier > RAW_MAX_TIER) return 0;
    let value = 0;
    for (const [from, v] of RAW_TIER_VALUES) if (tier >= from) value = v;
    return value;
}

/**
 * Raws: every rare (t1-t23) Ballsdex ball, how many non-special copies the player has,
 * and count x tier value. `rarityData` is Ballsdex.json ({ name: { rarity, id, ... } }).
 */
function computeRaws(nonSpecial = [], rarityData = {}) {
    const byId = new Map();
    const byName = new Map();
    for (const entry of nonSpecial) {
        if (entry.ballId !== null && entry.ballId !== undefined) byId.set(String(entry.ballId), entry);
        if (entry.name) byName.set(entry.name.toLowerCase(), entry);
    }

    const rows = [];
    for (const [name, info] of Object.entries(rarityData)) {
        const tier = Number(info?.rarity);
        const value = rawValueForTier(tier);
        if (!value) continue;
        const owned = byId.get(String(info.id)) || byName.get(name.toLowerCase());
        const count = owned?.count || 0;
        rows.push({ name, tier, value, count, total: Math.round(count * value * 100) / 100 });
    }
    rows.sort((a, b) => a.tier - b.tier || b.count - a.count || a.name.localeCompare(b.name));

    const tiers = [];
    for (const row of rows) {
        let group = tiers[tiers.length - 1];
        if (!group || group.tier !== row.tier) {
            group = { tier: row.tier, value: row.value, count: 0, total: 0, balls: 0 };
            tiers.push(group);
        }
        group.count += row.count;
        group.total = Math.round((group.total + row.total) * 100) / 100;
        group.balls += 1;
    }

    const total = Math.round(rows.reduce((sum, row) => sum + row.total, 0) * 100) / 100;
    return {
        total,
        rareCount: rows.reduce((sum, row) => sum + row.count, 0),
        ownedKinds: rows.filter((row) => row.count > 0).length,
        kinds: rows.length,
        tiers,
        rows,
    };
}

/* ----- Resumable syncs -----
 * A running sync is checkpointed after every page: the job (MongoDB ballsdexSyncJobs, _id = user id) holds the
 * next cursor and the number of saved pages, and the pages fetched so far are appended to a file on the bot's
 * disk (assets/sync-checkpoints/<user id>.ndjson, one line per page; a big collection would not fit in the
 * free MongoDB). A page is appended before the job moves on, so the file always has at least the pages the job
 * counts. If the bot restarts mid-sync, resumeInterruptedSyncs() picks the job up from the last cursor.
 */
const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHECKPOINT_DIR = path.join(__dirname, "../assets/sync-checkpoints");
const checkpointFile = (userId) => path.join(CHECKPOINT_DIR, `${String(userId).replace(/\D/g, "")}.ndjson`);

let legacyPagesDropped = false;
async function syncStorage() {
    const database = await getDatabase();
    if (!legacyPagesDropped) {
        // Checkpoints used to live in MongoDB (ballsdexSyncPages): free that space; a job saved that way restarts
        legacyPagesDropped = true;
        database.collection("ballsdexSyncPages").drop().catch(() => {});
    }
    return { jobs: database.collection("ballsdexSyncJobs") };
}

const removeCheckpoint = (userId) => fsp.rm(checkpointFile(userId), { force: true });

async function appendCheckpointPage(userId, page, items) {
    await fsp.mkdir(CHECKPOINT_DIR, { recursive: true });
    await fsp.appendFile(checkpointFile(userId), `${JSON.stringify({ page, items })}\n`);
}

/**
 * The saved pages in order, as one flat list. With `keepPages`, nothing is loaded: the file is only checked and cut
 * after that many pages (true), or null comes back when it doesn't have them.
 */
async function* checkpointBalls(userId) {
    const lines = readline.createInterface({ input: fs.createReadStream(checkpointFile(userId), { encoding: "utf8" }), crlfDelay: Infinity });
    let pages = 0;
    try {
        for await (const line of lines) {
            let entry;
            try {
                entry = JSON.parse(line);
            } catch {
                break;
            }
            if (entry.page !== pages) break;
            pages += 1;
            for (const item of entry.items || []) yield item;
        }
    } finally {
        lines.close();
    }
}

async function readCheckpoint(userId, keepPages) {
    const file = checkpointFile(userId);
    let pages = 0;
    let bytes = 0;
    try {
        const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
        for await (const line of lines) {
            if (pages >= keepPages) break;
            let entry;
            try {
                entry = JSON.parse(line);
            } catch {
                break; // a half-written last line
            }
            if (entry.page !== pages) break;
            pages += 1;
            bytes += Buffer.byteLength(line) + 1;
        }
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    if (pages < keepPages) return null;
    await fsp.truncate(file, bytes);
    return true;
}

async function createSyncJob(userId) {
    const { jobs } = await syncStorage();
    await removeCheckpoint(userId);
    await jobs.replaceOne({ _id: userId }, { _id: userId, startedAt: new Date(), cursor: null, pages: 0, fetched: 0, updatedAt: new Date() }, { upsert: true });
}

async function deleteSyncJob(userId) {
    const { jobs } = await syncStorage();
    await Promise.all([jobs.deleteOne({ _id: userId }), removeCheckpoint(userId)]);
}

/** Checkpoint files nobody needs: the job is gone (e.g. the bot stopped in the middle of cleaning up). */
async function removeOrphanCheckpoints(jobIds) {
    let names;
    try {
        names = await fsp.readdir(CHECKPOINT_DIR);
    } catch {
        return;
    }
    const keep = new Set(jobIds.map(String));
    for (const name of names) {
        const userId = name.replace(/\.ndjson$/, "");
        if (!name.endsWith(".ndjson") || keep.has(userId) || syncStates.get(userId)?.inProgress) continue;
        await fsp.rm(path.join(CHECKPOINT_DIR, name), { force: true }).catch(() => {});
    }
}

// Only what the summary, specials and raws need: keeps big collections small in MongoDB and in memory
function compactBall(ball) {
    return {
        id: ball.id,
        ball: ball.ball ? { id: ball.ball.id, country: ball.ball.country } : undefined,
        ball_id: ball.ball_id,
        special: ball.special ? { id: ball.special.id, name: ball.special.name } : null,
        special_id: ball.special_id,
        self_caught: ball.self_caught,
        favorite: ball.favorite,
        is_frame: ball.is_frame,
        caught_at: ball.caught_at,
        spawned_at: ball.spawned_at,
    };
}

async function fetchBallsResumable(userId, cred, onPage, shouldStop, expected = null) {
    const { jobs } = await syncStorage();
    const job = (await jobs.findOne({ _id: userId })) || {};
    let cursor = job.cursor || undefined;
    let page = job.pages || 0;
    let fetched = job.fetched || 0;
    let restarted = false;
    let saving = Promise.resolve(); // the previous page's checkpoint, written while the next page loads
    // The saved pages must be on disk (not after a restart from the MongoDB days, or a deleted file): else start over
    if (page > 0 && !(await readCheckpoint(userId, page))) {
        await removeCheckpoint(userId);
        cursor = undefined;
        page = 0;
        fetched = 0;
    }
    if (page > 0) onPage?.(fetched);

    while (page === 0 || cursor) {
        if (shouldStop()) {
            await saving;
            throw new SyncCancelled();
        }
        assertQuota(cred, expected ? Math.max(1, Math.ceil((expected - fetched) / collectionPageSize)) : Infinity);
        let response;
        try {
            response = await ballsdexFetch(cred, "/me/balls", { limit: collectionPageSize, cursor });
            noteSyncRequest();
        } catch (error) {
            await saving.catch(() => {});
            // A saved cursor the API no longer accepts: start this sync over once
            if (cursor && page > 0 && !restarted && (error.status === 400 || error.status === 422)) {
                restarted = true;
                await removeCheckpoint(userId);
                cursor = undefined;
                page = 0;
                fetched = 0;
                continue;
            }
            throw error;
        }
        const items = getItems(response.data).map(compactBall);
        const pageIndex = page;
        page += 1;
        fetched += items.length;
        cursor = response.data.next_cursor || undefined;
        // Checkpoints stay in order (page first, then the job), but don't hold up the next request
        await saving;
        const checkpoint = { cursor: cursor || null, pages: page, fetched, updatedAt: new Date() };
        saving = (async () => {
            await appendCheckpointPage(userId, pageIndex, items);
            await jobs.updateOne({ _id: userId }, { $set: checkpoint });
        })();
        saving.catch(() => {}); // awaited below
        onPage?.(fetched);
        if (cursor) await sleep(syncPageDelay(cred, response.waitMs, response.unlimited));
    }
    await saving;

    // Re-readable stream from the checkpoint file: the summary, specials and counts each read it once
    return { balls: { [Symbol.asyncIterator]: () => checkpointBalls(userId) }, count: fetched };
}

async function syncCollection(discordUserId, cred, onProgress, shouldStop) {
    const profile = await ballsdexRequest(cred, "/me");
    notePageSize(profile);
    const totals = await getPlayerTotals(cred, discordUserId);
    const expected = listedTotal(totals);


    onProgress?.({ phase: "balls", fetched: 0, total: expected });
    const { balls, count } = await fetchBallsResumable(discordUserId, cred, (fetched) => onProgress?.({ phase: "balls", fetched, total: expected }), shouldStop, expected);
    if (shouldStop()) throw new SyncCancelled(); // e.g. unlinked while the last page was loading
    onProgress?.({ phase: "saving", fetched: count, total: expected });
    return saveCollection(discordUserId, profile, balls, totals);
}

/** Saves a fetched (or imported) collection: summary, specials, raws and collector counts. */
async function saveCollection(discordUserId, profile, balls, totals = null, { source = "api" } = {}) {
    const database = await getDatabase();
    const ballsCollection = database.collection("ballsdexBalls");
    const collectionsCollection = database.collection("ballsdexCollections");
    const specialsCollection = database.collection("ballsdexSpecials");

    const summary = await buildCollectionSummary(profile, balls, totals);
    // Kept next to the summary (not in it): the summary is sent to the website, this is only for catch stats
    const previous = source === "file" ? await collectionsCollection.findOne({ discordUserId }, { projection: { summary: 1, catchDays: 1 } }) : null;
    const catchDays = source === "file" ? previous?.catchDays || [] : summary.catchDays;
    delete summary.catchDays;
    await database.collection("ballsdexFileInstances").deleteMany({ userId: String(discordUserId) });
    if (source === "file") {
        // The export has no frames or spawn times: keep the last normal sync's values, or leave them empty instead of 0
        for (const key of ["frameCount", "timedCatchCount", "fastestCatchMs", "slowestCatchMs", "fastestCatch", "slowestCatch", "averageCatchMs"]) {
            // not in the file: keep what the last normal sync saved
            if (previous?.summary?.[key] !== undefined) summary[key] = previous.summary[key];
            else delete summary[key];
        }
        summary.source = "file";
    }
    const syncedAt = new Date();
    const specialCount = await replaceSpecialCollection(specialsCollection, discordUserId, balls);

    await collectionsCollection.updateOne(
        { discordUserId },
        {
            $set: {
                discordUserId,
                summary,
                nonSpecial: await countNonSpecial(balls),
                ownedCounts: await countOwned(balls),
                instanceCounts: await countInstances(balls),
                catchDays,
                ballCount: summary.totalBalls,
                lastSyncedAt: syncedAt,
            },
            $unset: { profile: "", schemaVersion: "" },
        },
        { upsert: true },
    );
    await ballsCollection.deleteMany({ discordUserId });

    return { ballCount: summary.totalBalls, listedBalls: summary.listedBalls, specialCount, syncedAt };
}

async function getStoredCollection(discordUserId) {
    const database = await getDatabase();
    const stored = await database.collection("ballsdexCollections").findOne({ discordUserId });
    // Summaries saved before specialKinds existed took specialCount from the API's special_count,
    // which isn't the number of special balls; recount from the saved specials instead.
    if (stored?.summary && stored.summary.specialKinds === undefined) {
        const specialCount = await database.collection("ballsdexSpecials").countDocuments({ user_id: String(discordUserId) });
        stored.summary = { ...stored.summary, specialCount };
    }
    return stored;
}

async function deleteStoredCollection(discordUserId) {
    const database = await getDatabase();
    await Promise.all([
        database.collection("ballsdexCollections").deleteOne({ discordUserId }),
        database.collection("ballsdexBalls").deleteMany({ discordUserId }),
        database.collection("ballsdexSpecials").deleteMany({ user_id: String(discordUserId) }),
        database.collection("ballsdexFileInstances").deleteMany({ userId: String(discordUserId) }),
    ]);
}

/* ----- Sign in with Ballsdex (OAuth 2): tokens per user, stored encrypted in data.json ----- */

// users[id].ballsdex = { linkedAt, oauth: { access, refresh (encrypted), expiresAt, scope } }
// needsReconnect: the sign-in stopped working (or it was an old v1 key): stats stay, the API needs a new sign-in.
const ballsdexRecord = (userId) => getData().users[String(userId)]?.ballsdex || null;

/** The sign-in BallIdentifier can call the API with, or null. */
function getGrant(userId) {
    const oauth = ballsdexRecord(userId)?.oauth;
    return oauth?.refresh ? oauth : null;
}

/** Kept for the rest of the bot: truthy when the API can be called for this user. */
function getSavedApiKey(userId) {
    return getGrant(userId);
}

/** A Ballsdex account is connected (maybe needing a new sign-in): its synced stats can be shown. */
function isLinked(userId) {
    const record = ballsdexRecord(userId);
    return Boolean(record?.oauth?.refresh || record?.apiKey || record?.needsReconnect);
}

const needsReconnect = (userId) => isLinked(userId) && !getGrant(userId);

function reconnectError(userId) {
    return needsReconnect(userId)
        ? Object.assign(new Error("Ballsdex now uses Sign in with Ballsdex instead of API keys. Sign in again in the Ballsdex tab to keep syncing."), { status: 401, code: "RECONNECT" })
        : Object.assign(new Error("Connect your Ballsdex account first (Ballsdex tab)."), { status: 400, code: "NOT_LINKED" });
}

/** What API calls for a user are made with (the access token is looked up, and refreshed, per call). */
function credentialFor(userId) {
    if (!getGrant(userId)) throw reconnectError(userId);
    return { userId: String(userId) };
}

const OAUTH_CRED = { userId: "oauth" }; // token/revoke calls: only the IP limits apply to them

/*
 * Last catches (public profile tile): the newest balls of a player, one /me/balls request sorted by
 * catch_date (the API's default sort is favourited first, which is not what the tile shows).
 * Refreshed at most every RECENT_TTL_MS and only when the profile is viewed; an older list is shown
 * while a newer one loads, so a profile never waits on Ballsdex except the very first time.
 */
const RECENT_TTL_MS = 15 * 60 * 1000;
const RECENT_LIMIT = 6;
const recentCatches = new Map(); // user id -> { at, items }
const recentLoading = new Map(); // user id -> Promise
let reverseIsNewest = true; // what reverse=true gives (checked on the first answer)

function ballNameById(ballId) {
    const rarities = logClient?.rarities?.BD || {};
    for (const [name, data] of Object.entries(rarities)) if (data?.id === ballId) return name;
    return null;
}

const recentSpecialCatches = new Map(); // user id -> { at, items }
const recentSpecialLoading = new Map(); // user id -> Promise
const SPECIAL_SCAN_LIMIT = 50; // newest specials looked at to find RECENT_LIMIT self-caught ones

/** One /me/balls page, newest catch first (`filter`: the API's own filter, e.g. "only_specials"). */
async function fetchNewestBalls(userId, { limit, filter }) {
    const cred = credentialFor(userId);
    const fetchPage = async (reverse) =>
        (await ballsdexFetch(cred, "/me/balls", { limit, sort: "catch_date", ...(filter ? { filter } : {}), ...(reverse ? { reverse: "true" } : {}) }, { ...INTERACTIVE, retry: false })).data;
    let items = getItems(await fetchPage(reverseIsNewest));
    const times = items.map((item) => Date.parse(item.caught_at || "") || 0);
    // Oldest first means catch_date sorts newest first: use it without reverse from now on
    if (times.length > 1 && times[0] < times[times.length - 1]) {
        reverseIsNewest = !reverseIsNewest;
        items = getItems(await fetchPage(reverseIsNewest));
    }
    return items;
}

function toRecentItem(item) {
    const ballId = item.ball?.id ?? item.ball_id ?? null;
    return {
        name: item.ball?.country || ballNameById(ballId) || null,
        special: item.special?.name || null,
        caughtAt: item.caught_at || null,
        selfCaught: Boolean(item.self_caught),
    };
}

const newestFirst = (a, b) => (Date.parse(b.caughtAt || "") || 0) - (Date.parse(a.caughtAt || "") || 0);

async function loadRecentCatches(userId) {
    const items = await fetchNewestBalls(userId, { limit: RECENT_LIMIT, filter: "self_caught" });
    const list = items.map(toRecentItem).filter((item) => item.name).sort(newestFirst);
    recentCatches.set(userId, { at: Date.now(), items: list });
    return list;
}

/**
 * Last special catches: /me/balls with filter=only_specials, newest first; only the ones the player caught
 * themselves (self_caught: not received in a trade), and no Bronze/Silver/Gold (awards for owning many balls).
 */
async function loadRecentSpecialCatches(userId) {
    const items = await fetchNewestBalls(userId, { limit: SPECIAL_SCAN_LIMIT, filter: "only_specials" });
    const list = items
        .filter((item) => item.self_caught && item.special && nonSpecialWorth(item) === 0)
        .map(toRecentItem)
        .filter((item) => item.name)
        .sort(newestFirst)
        .slice(0, RECENT_LIMIT);
    recentSpecialCatches.set(userId, { at: Date.now(), items: list });
    return list;
}

/** Cached getter for one kind of recent list: { items, updatedAt } or null when unavailable. */
function recentGetter(cache, loadingMap, load) {
    return async (userId) => {
        userId = String(userId);
        if (!getGrant(userId)) return null;
        const cached = cache.get(userId);
        const stale = !cached || Date.now() - cached.at > RECENT_TTL_MS;
        if (stale && !loadingMap.has(userId)) {
            const loading = load(userId)
                .catch((error) => {
                    // keep the old list (if any); try again in 5 min, or once the limit is over
                    cache.set(userId, { items: cached?.items ?? null, at: Date.now() - RECENT_TTL_MS + Math.max(60, error.retryAfterSec || 300) * 1000 });
                    return null;
                })
                .finally(() => loadingMap.delete(userId));
            loadingMap.set(userId, loading);
        }
        if (cached) return cached.items ? { items: cached.items, updatedAt: new Date(cached.at).toISOString() } : null;
        const items = await loadingMap.get(userId);
        return items ? { items, updatedAt: new Date().toISOString() } : null;
    };
}

/** A player's newest catches for their profile, or null when unavailable. */
const getRecentCatches = recentGetter(recentCatches, recentLoading, loadRecentCatches);
/** A player's newest self-caught special balls for their profile, or null when unavailable. */
const getRecentSpecialCatches = recentGetter(recentSpecialCatches, recentSpecialLoading, loadRecentSpecialCatches);

/*
 * Completion (Ballsdex tab + profile): which enabled balls a player owns and which are missing, straight
 * from /me/completion (one request). Cached per player and special for COMPLETION_TTL_MS.
 */
const COMPLETION_TTL_MS = 15 * 60 * 1000;
const COMPLETION_MIN_REFRESH_MS = 60 * 1000;
const completionCache = new Map(); // "userId:specialId" -> { at, data }
const completionLoading = new Map();

function readCompletion(body) {
    const list = (items) => (Array.isArray(items) ? items.filter((ball) => ball && ball.country).map((ball) => ({ id: ball.id, name: ball.country })) : []);
    return {
        total: Number(body?.total) || 0,
        ownedCount: Number(body?.owned_count) || 0,
        missingCount: Number(body?.missing_count) || 0,
        percent: Number.isFinite(Number(body?.percent)) ? Number(body.percent) : null,
        owned: list(body?.owned),
        missing: list(body?.missing),
    };
}

/* A few event specials only ever spawned on one or two balls (SPECIAL_ONLY_BALLS), but the API counts
 * every ball that existed while the event ran: cut the lists down to the real ones and recount. */
function restrictCompletion(data, specialId) {
    const only = specialId ? SPECIAL_ONLY_BALLS.get(Number(specialId)) : null;
    if (!only) return data;
    const owned = data.owned.filter((ball) => only.includes(ball.id));
    const missing = data.missing.filter((ball) => only.includes(ball.id));
    const total = owned.length + missing.length;
    return {
        ...data,
        total,
        ownedCount: owned.length,
        missingCount: missing.length,
        percent: total ? (owned.length / total) * 100 : data.percent,
        owned,
        missing,
    };
}

/**
 * Completion of a player (optionally for one special). wait: false returns only what's cached (and refreshes
 * it in the background), for the public profile. refresh: true reloads unless it's under a minute old.
 */
async function getCompletion(userId, { specialId = null, wait = true, refresh = false } = {}) {
    userId = String(userId);
    if (!getGrant(userId)) return null;
    const key = `${userId}:${specialId || ""}`;
    const cached = completionCache.get(key);
    const age = cached ? Date.now() - cached.at : Infinity;
    const stale = age > COMPLETION_TTL_MS || (refresh && age > COMPLETION_MIN_REFRESH_MS);
    if (stale && !completionLoading.has(key)) {
        const cred = credentialFor(userId);
        const loading = ballsdexRequest(cred, "/me/completion", specialId ? { special_id: specialId } : {}, INTERACTIVE)
            .then((body) => {
                const data = { ...restrictCompletion(readCompletion(body), specialId), specialId: specialId || null, updatedAt: new Date().toISOString() };
                completionCache.set(key, { at: Date.now(), data });
                if (completionCache.size > 2000) completionCache.delete(completionCache.keys().next().value);
                return data;
            })
            .finally(() => completionLoading.delete(key));
        completionLoading.set(key, loading);
    }
    if (cached && (!stale || !wait || !refresh)) {
        completionLoading.get(key)?.catch(() => {}); // a background refresh failing keeps the old numbers
        return cached.data;
    }
    if (!wait) {
        completionLoading.get(key)?.catch(() => {});
        return null;
    }
    return completionLoading.get(key);
}

/** Forget a player's cached last catches and special catches (unlinked, or they turned the tile off). */
const forgetRecentCatches = (userId) => {
    recentCatches.delete(String(userId));
    recentSpecialCatches.delete(String(userId));
};

function oauthClient() {
    const id = process.env.BALLSDEX_CLIENT_ID;
    if (!id) throw Object.assign(new Error("Sign in with Ballsdex isn't set up on the bot yet."), { status: 503, code: "NOT_CONFIGURED" });
    return { id, secret: process.env.BALLSDEX_CLIENT_SECRET || null };
}

/** POST to the token or revoke endpoint. Errors there follow OAuth 2 ({ error, error_description }). */
async function oauthPost(path, params) {
    const { id, secret } = oauthClient();
    const body = new URLSearchParams(params);
    const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
    if (secret) headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
    else body.set("client_id", id);

    let response;
    try {
        response = await fetch(`${OAUTH_URL}${path}`, { method: "POST", headers, body: body.toString(), signal: AbortSignal.timeout(10000) });
    } catch (error) {
        throw apiError(503, { detail: error.message });
    }
    // The shared per-IP limits count here too: keep them up to date
    recordRateLimits(OAUTH_CRED, response.headers);
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    if (response.status === 429) throw await readError(response, OAUTH_CRED);
    if (response.status >= 500) throw apiError(response.status);
    const error = new Error(typeof data.error_description === "string" ? data.error_description.slice(0, 200) : "Ballsdex refused the sign-in.");
    error.status = response.status;
    error.code = "OAUTH";
    error.oauthError = typeof data.error === "string" ? data.error : null;
    throw error;
}

function saveGrant(userId, tokens, { fresh = false } = {}) {
    if (!tokens?.access_token || !tokens?.refresh_token) throw apiError(502, { detail: "no tokens in the answer" });
    const oauth = {
        access: encryptApiKey(tokens.access_token),
        refresh: encryptApiKey(tokens.refresh_token),
        expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
        scope: typeof tokens.scope === "string" ? tokens.scope : null,
    };
    updateData((data) => {
        const user = (data.users[userId] ??= {});
        const current = user.ballsdex || {};
        // A new sign-in replaces an old v1 key and clears "needs reconnect"
        user.ballsdex = { linkedAt: fresh || !current.linkedAt ? new Date().toISOString() : current.linkedAt, oauth };
    });
}

/** The sign-in stopped working (revoked, expired): keep the account and its stats, ask for a new sign-in. */
function dropGrant(userId) {
    updateData((data) => {
        const record = data.users[userId]?.ballsdex;
        if (!record) return;
        delete record.oauth;
        delete record.apiKey;
        record.needsReconnect = true;
    });
    getNotifier()
        .notify(userId, "ballsdex_account", {
            title: "Sign in with Ballsdex again",
            body: "BallIdentifier can't reach your Ballsdex account anymore (the sign-in expired or access was removed). Your stats are still here; sign in again to sync.",
            link: "/ballsdex",
        })
        .catch(() => {});
}

// Each refresh token works once (a reused one signs the player out): one refresh per user at a time,
// and the new pair is saved as soon as it arrives
const refreshes = new Map();

async function accessToken(userId, { force = false } = {}) {
    const grant = getGrant(userId);
    if (!grant) throw reconnectError(userId);
    if (!force && grant.expiresAt - Date.now() > ACCESS_REFRESH_MARGIN_MS) return decryptApiKey(grant.access);
    if (!refreshes.has(userId)) {
        const job = (async () => {
            try {
                const tokens = await oauthPost("/token", { grant_type: "refresh_token", refresh_token: decryptApiKey(grant.refresh) });
                saveGrant(userId, tokens);
                return tokens.access_token;
            } catch (error) {
                if (error.code === "OAUTH" && error.oauthError === "invalid_grant") {
                    dropGrant(userId);
                    throw Object.assign(new Error("Your Ballsdex sign-in expired or access was removed. Sign in with Ballsdex again in the Ballsdex tab."), { status: 401, code: "RECONNECT" });
                }
                if (error.code === "OAUTH") {
                    console.error(`[BALLSDEX] Token refresh refused (${error.oauthError}): ${error.message}`);
                    throw Object.assign(new Error("Ballsdex refused BallIdentifier's sign-in right now. Try again later."), { status: 503, code: "UNAVAILABLE" });
                }
                throw error;
            }
        })().finally(() => refreshes.delete(userId));
        refreshes.set(userId, job);
    }
    return refreshes.get(userId);
}

async function revokeGrant(grant) {
    try {
        if (grant?.refresh) await oauthPost("/revoke", { token: decryptApiKey(grant.refresh), token_type_hint: "refresh_token" });
    } catch (error) {
        console.error("[BALLSDEX] Couldn't revoke a sign-in:", error.message);
    }
}

function removeApiKey(userId) {
    if (!isLinked(userId)) return false;
    const grant = getGrant(userId);
    const removed = updateData((data) => {
        if (!data.users[userId]?.ballsdex) return false;
        delete data.users[userId].ballsdex;
        return true;
    });
    if (removed && grant) revokeGrant(grant);
    return removed;
}

const linkCooldowns = new Map();

/**
 * Finish "Sign in with Ballsdex": exchange the code from the website's callback for tokens,
 * check that the Ballsdex account is the logged-in Discord user, and save the sign-in.
 */
async function connectOAuth(userId, { code, codeVerifier, redirectUri }) {
    userId = String(userId);
    const cooldownUntil = linkCooldowns.get(userId) || 0;
    if (cooldownUntil > Date.now()) {
        throw Object.assign(new Error("Please wait a moment before trying again."), { code: "COOLDOWN", retryAfterSec: Math.ceil((cooldownUntil - Date.now()) / 1000) });
    }
    linkCooldowns.set(userId, Date.now() + LINK_COOLDOWN_MS);

    let tokens;
    try {
        tokens = await oauthPost("/token", { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: codeVerifier });
    } catch (error) {
        linkCooldowns.delete(userId);
        if (error.code === "OAUTH") {
            throw Object.assign(new Error(error.oauthError === "invalid_grant" ? "This sign-in expired or was already used. Try again." : `Ballsdex refused the sign-in: ${error.message}`), { status: 400, code: "OAUTH_FAILED" });
        }
        throw error;
    }

    const refreshOnly = { refresh: encryptApiKey(tokens.refresh_token || "") };
    let profile;
    try {
        profile = await ballsdexRequest({ userId, token: tokens.access_token }, "/me", {}, INTERACTIVE);
        notePageSize(profile);
    } catch (error) {
        linkCooldowns.delete(userId);
        await revokeGrant(refreshOnly);
        throw error;
    }
    if (String(profile.discord_id || "") !== userId) {
        linkCooldowns.delete(userId); // a mix-up, not abuse: let them sign in with the right account right away
        await revokeGrant(refreshOnly);
        throw Object.assign(new Error("You signed in to Ballsdex with a different Discord account than the one logged in here. Use the same account."), { status: 403, code: "WRONG_ACCOUNT" });
    }

    const wasLinked = isLinked(userId);
    saveGrant(userId, tokens, { fresh: !wasLinked });
    getNotifier()
        .notify(userId, "ballsdex_account", {
            title: wasLinked ? "Ballsdex account reconnected" : "Ballsdex account linked",
            body: "Your Ballsdex account was connected to BallIdentifier with Sign in with Ballsdex. Not you? Unlink it in the Ballsdex tab.",
            link: "/ballsdex",
            noDm: wasLinked, // only the first connection is worth a DM; a reconnect is something you just did
        })
        .catch(() => {});
    return { reconnected: wasLinked, scope: tokens.scope || null };
}

// Remove the stored key and synced data. Returns false when nothing was linked.
async function unlinkAccount(userId) {
    const wasLinked = removeApiKey(userId);
    cancelSync(userId);
    if (wasLinked) {
        getNotifier()
            .notify(userId, "ballsdex_account", {
                title: "Ballsdex account unlinked",
                body: "Your Ballsdex sign-in and synced collection data were removed.",
                link: "/ballsdex",
                noDm: true,
            })
            .catch(() => {});
        try {
            await deleteStoredCollection(userId);
        } catch (error) {
            console.error("[BALLSDEX] Failed to delete stored collection:", error);
        }
    }
    return wasLinked;
}

// ---------------------------------------------------------------------------
// Sync control, shared by /ballsdex and the website.
// Only ONE sync runs at a time (all syncs share the bot's IP rate limit at Ballsdex). Someone who tries
// while another sync runs is told so and gets a "sync available" notification when the slot frees up.
// Per-user cooldown: 24 h after a successful sync, 5 min after a failed or cancelled one; persisted in
// data.json users[id].ballsdexSync so restarts and unlink/relink don't reset it.
// ---------------------------------------------------------------------------

const syncStates = new Map(); // userId -> live state of the user's current/last sync this run
let activeSync = null; // { userId, state }
const slotWaiters = new Set(); // users to notify when the running sync ends (insertion order = who asked first)
// The list survives restarts: users[id].ballsdexSync.waitingSince (ISO) is the persistent copy of this set,
// restored by restoreSlotWaiters() and cleared whenever a waiter is released or starts their own sync.
const WAITER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function setWaiting(userId, waiting) {
    updateData((data) => {
        const record = ((data.users[userId] ??= {}).ballsdexSync ??= {});
        if (waiting) record.waitingSince ??= new Date().toISOString();
        else delete record.waitingSince;
    });
}

/** After a restart: puts back (in the original order) the users who were turned away while a sync was running. */
function restoreSlotWaiters() {
    const users = getData().users || {};
    const saved = Object.entries(users)
        .filter(([, user]) => user.ballsdexSync?.waitingSince)
        .map(([id, user]) => [id, new Date(user.ballsdexSync.waitingSince).getTime()])
        .sort((a, b) => a[1] - b[1]);
    for (const [id, since] of saved) {
        if (!Number.isFinite(since) || Date.now() - since > WAITER_MAX_AGE_MS || !getSavedApiKey(id)) setWaiting(id, false);
        else slotWaiters.add(id);
    }
}

/** The slot is free: tells everyone who was turned away (in the order they asked) and forgets the list. */
function releaseSlotWaiters(exceptUserId = null) {
    const waiters = [...slotWaiters].filter((id) => id !== exceptUserId);
    slotWaiters.clear();
    for (const waiterId of waiters) {
        setWaiting(waiterId, false);
        if (!getSavedApiKey(waiterId) || cooldownLeftMs(waiterId) > 0 || syncBlocked(waiterId)) continue;
        getNotifier()
            .notify(waiterId, "sync_slot", {
                title: "You can sync your Ballsdex collection now",
                body: "The sync that was running has finished.",
                link: "/ballsdex",
                dmText: "The Ballsdex sync slot is free: sync your collection now with `/ballsdex sync` or on the website.",
                linkLabel: "Open the Ballsdex tab",
            })
            .catch(() => {});
    }
}

function getNotifier() {
    return require("./notifications");
}

/* ----- Owner switches (website Moderation): syncing on/off for everyone but the owner ----- */

function getSyncSwitches() {
    const settings = getData().settings || {};
    return { syncDisabled: Boolean(settings.syncDisabled), fastSyncDisabled: Boolean(settings.fastSyncDisabled) };
}

function setSyncSwitches({ syncDisabled, fastSyncDisabled } = {}) {
    updateData((data) => {
        data.settings ??= {};
        if (typeof syncDisabled === "boolean") data.settings.syncDisabled = syncDisabled;
        if (typeof fastSyncDisabled === "boolean") data.settings.fastSyncDisabled = fastSyncDisabled;
    });
    const switches = getSyncSwitches();
    // Turned back on: paused and interrupted syncs continue, and whoever waited can sync again
    if (!switches.syncDisabled) resumeInterruptedSyncs().catch(() => {});
    return switches;
}

const syncBlocked = (userId) => String(userId) !== ADMIN_ID && getSyncSwitches().syncDisabled;
const fastSyncBlocked = (userId) => String(userId) !== ADMIN_ID && getSyncSwitches().fastSyncDisabled;

function getSyncRecord(userId) {
    return getData().users[userId]?.ballsdexSync || {};
}

function cooldownLeftMs(userId) {
    if (userId === ADMIN_ID) return 0; // the owner has no sync cooldown
    const until = getSyncRecord(userId).nextSyncAt ? new Date(getSyncRecord(userId).nextSyncAt).getTime() : 0;
    return Math.max(0, until - Date.now());
}

function getSyncState(userId) {
    userId = String(userId);
    const state = syncStates.get(userId);
    const record = getSyncRecord(userId);
    const busy = Boolean(activeSync && activeSync.userId !== userId);
    return {
        inProgress: Boolean(state?.inProgress),
        startedAt: state?.startedAt ? new Date(state.startedAt).toISOString() : null,
        finishedAt: state?.finishedAt ? new Date(state.finishedAt).toISOString() : record.lastFinishedAt || null,
        error: state?.error || null,
        cancelled: Boolean(state?.cancelled && !state?.inProgress),
        ballCount: state?.ballCount ?? null,
        progress: state?.inProgress ? state.progress : null,
        cancelRequested: Boolean(state?.inProgress && state.cancelRequested),
        retryAfterSec: state?.inProgress ? null : Math.ceil(cooldownLeftMs(userId) / 1000),
        nextSyncAt: record.nextSyncAt || null,
        // stopped by today's quota: progress kept, continues by itself at resumeAt
        paused: Boolean(record.pausedUntil && !state?.inProgress),
        resumeAt: record.pausedUntil && !state?.inProgress ? record.pausedUntil : null,
        pausedFetched: record.pausedUntil ? record.pausedFetched ?? null : null,
        busy,
        waiting: busy && slotWaiters.has(userId),
        source: state?.source || "api",
        fastRetryAfterSec: Math.ceil(fastCooldownLeftMs(userId) / 1000),
        // turned off by the owner in Moderation
        disabled: syncBlocked(userId),
        fastDisabled: fastSyncBlocked(userId),
    };
}

function finishSync(userId, state, outcome) {
    const cooldown = userId === ADMIN_ID || outcome === "paused" ? 0 : outcome === "success" ? SYNC_COOLDOWN_MS : SYNC_RETRY_COOLDOWN_MS;
    const nextSyncAt = new Date(Date.now() + cooldown).toISOString();
    updateData((data) => {
        data.users[userId] ??= {};
        const previous = data.users[userId].ballsdexSync || {};
        data.users[userId].ballsdexSync = {
            // Fast Sync keeps its own cooldown
            fastNextAt: previous.fastNextAt,
            lastFastAt: previous.lastFastAt,
            lastFastOutcome: previous.lastFastOutcome,
            lastFinishedAt: new Date().toISOString(),
            lastOutcome: outcome,
            lastSuccessAt: outcome === "success" ? new Date().toISOString() : previous.lastSuccessAt,
            nextSyncAt,
            // remind only after a real sync; a quick retry window needs no notification
            notifyAvailableAt: outcome === "success" && userId !== ADMIN_ID ? nextSyncAt : null,
            ...(outcome === "paused" ? { pausedUntil: new Date(state.resumeAt).toISOString(), pausedFetched: state.progress?.fetched ?? null } : {}),
        };
    });
    state.inProgress = false;
    state.finishedAt = Date.now();
    if (activeSync?.userId === userId) activeSync = null;

    releaseSlotWaiters(userId);
}

/**
 * Start a background collection sync.
 * @returns {{started: true} | {started: false, reason: "NOT_LINKED"|"RECONNECT"|"DISABLED"|"IN_PROGRESS"|"BUSY"|"COOLDOWN", retryAfterSec?: number}}
 */
function startSync(userId) {
    userId = String(userId);
    if (!getGrant(userId)) return { started: false, reason: needsReconnect(userId) ? "RECONNECT" : "NOT_LINKED" };
    if (syncBlocked(userId)) return { started: false, reason: "DISABLED" };

    if (syncStates.get(userId)?.inProgress) return { started: false, reason: "IN_PROGRESS" };

    const left = cooldownLeftMs(userId);
    if (left > 0) return { started: false, reason: "COOLDOWN", retryAfterSec: Math.ceil(left / 1000) };

    if (activeSync) {
        if (!slotWaiters.has(userId)) {
            slotWaiters.add(userId);
            setWaiting(userId, true);
        }
        return { started: false, reason: "BUSY" };
    }

    runSync(userId);
    return { started: true };
}

const ETA_WINDOW_MS = 120000;

/**
 * Adds etaMs (time left while fetching balls) to a progress update, from the speed over the last two minutes.
 * Waits for a couple of samples; a rate-limit pause shows up as a slower speed, so the estimate grows with it.
 */
function withEta(state, progress) {
    if (progress.phase !== "balls" || !progress.total) {
        state.etaSamples = null;
        return progress;
    }
    const now = Date.now();
    const samples = (state.etaSamples ??= []);
    if (samples.length && progress.fetched < samples[samples.length - 1].fetched) samples.length = 0;
    samples.push({ at: now, fetched: progress.fetched });
    while (samples.length > 2 && now - samples[0].at > ETA_WINDOW_MS) samples.shift();
    const first = samples[0];
    const elapsed = now - first.at;
    const gained = progress.fetched - first.fetched;
    if (elapsed < 3000 || gained <= 0) return { ...progress, etaMs: null };
    return { ...progress, etaMs: Math.max(0, Math.round(((progress.total - progress.fetched) / gained) * elapsed)) };
}

/** Runs a sync in the background; with `resume`, continues a checkpointed job after a restart. */
function runSync(userId, { resume = null } = {}) {
    const state = {
        inProgress: true,
        startedAt: resume?.startedAt ? new Date(resume.startedAt).getTime() : Date.now(),
        finishedAt: null,
        error: null,
        cancelled: false,
        cancelRequested: false,
        ballCount: null,
        progress: { phase: "starting", fetched: resume?.fetched || 0, total: null },
        resumed: Boolean(resume),
    };
    syncStates.set(userId, state);
    activeSync = { userId, state };
    if (slotWaiters.delete(userId)) setWaiting(userId, false);
    // a new sync replaces the pending "available" reminder
    updateData((data) => {
        if (data.users[userId]?.ballsdexSync) data.users[userId].ballsdexSync.notifyAvailableAt = null;
    });

    void (async () => {
        let outcome = "failed";
        let cred = null;
        try {
            const { jobs } = await syncStorage();
            // Starting again after a pause continues the saved progress instead of starting over
            const paused = resume ? null : await jobs.findOne({ _id: userId, pausedUntil: { $exists: true } });
            if (!resume && !paused) await createSyncJob(userId);
            else await jobs.updateOne({ _id: userId }, { $unset: { pausedUntil: "" } });
            if (paused || resume) state.resumed = true;
            cred = credentialFor(userId);
            const result = await syncCollection(
                userId,
                cred,
                (progress) => {
                    state.progress = withEta(state, progress);
                },
                () => state.cancelRequested,
            );
            state.ballCount = result.ballCount;
            outcome = "success";
            getNotifier()
                .notify(userId, "sync_finished", {
                    title: "Ballsdex sync finished",
                    body: `${result.ballCount.toLocaleString("en-US")} balls synced. Your stats and raws are up to date.`,
                    link: "/ballsdex",
                    dmText: `Your Ballsdex collection sync is complete. ${result.ballCount.toLocaleString("en-US")} balls were updated.`,
                })
                .catch(() => {});
        } catch (error) {
            if (error.code === "CANCELLED") {
                outcome = "cancelled";
                state.cancelled = true;
            } else if (error.code === "QUOTA" || error.status === 429) {
                // Out of today's requests: keep the progress and continue when the quota resets
                outcome = "paused";
                state.resumeAt =
                    error.resumeAt ||
                    Math.max(cred ? exhaustedResetTime(cred) : 0, error.retryAfterSec ? Date.now() + (error.retryAfterSec + 60) * 1000 : 0) ||
                    Date.now() + 3600 * 1000;
                const minutes = Math.max(1, Math.round((state.resumeAt - Date.now()) / 60000));
                const when = minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
                const fetched = (state.progress?.fetched || 0).toLocaleString("en-US");
                getNotifier()
                    .notify(userId, "sync_finished", {
                        title: "Ballsdex sync paused",
                        body: `${error.reason || error.message} ${fetched} balls are saved; the sync continues by itself in about ${when}.`,
                        link: "/ballsdex",
                        noDm: true, // it continues by itself; the "finished" notification is the one worth a DM
                    })
                    .catch(() => {});
            } else {
                if (!error.ballsdexApi) console.error("[BALLSDEX] Failed to sync collection:", error);
                state.error = error.message;
                getNotifier()
                    .notify(userId, "sync_finished", {
                        title: "Ballsdex sync failed",
                        body: state.error,
                        link: "/ballsdex",
                        dmText: `Your Ballsdex collection sync failed: ${state.error}`,
                    })
                    .catch(() => {});
            }
        } finally {
            if (outcome === "paused") {
                await syncStorage()
                    .then(({ jobs }) => jobs.updateOne({ _id: userId }, { $set: { pausedUntil: new Date(state.resumeAt), updatedAt: new Date() } }))
                    .catch((error) => console.error("[BALLSDEX] Couldn't save the paused sync:", error.message));
            } else {
                await deleteSyncJob(userId).catch((error) => console.error("[BALLSDEX] Couldn't clear sync checkpoint:", error.message));
            }
            finishSync(userId, state, outcome);
            resumeNext();
        }
    })();
}

const resumeQueue = []; // interrupted jobs waiting for the sync slot (normally at most one)

function resumeNext() {
    while (!activeSync && resumeQueue.length) {
        const job = resumeQueue.shift();
        if (!getGrant(job._id)) {
            deleteSyncJob(job._id).catch(() => {});
            continue;
        }
        if (syncBlocked(job._id)) continue; // stays saved: picked up again once syncing is back on
        runSync(job._id, { resume: job });
    }
}

function clearPaused(userId) {
    if (!getSyncRecord(userId).pausedUntil) return;
    updateData((data) => {
        const record = data.users[userId]?.ballsdexSync;
        if (record) {
            delete record.pausedUntil;
            delete record.pausedFetched;
        }
    });
}

/**
 * After a restart: continue syncs that were cut off, from their last saved page.
 * Called every minute too, which picks up paused syncs once their quota has reset.
 * Jobs older than a day, or of users who unlinked, are dropped.
 * @returns {Promise<string[]>} user ids whose sync was resumed or queued
 */
let waitersRestored = false;

async function resumeInterruptedSyncs() {
    if (!waitersRestored) {
        waitersRestored = true;
        restoreSlotWaiters();
    }
    const { jobs } = await syncStorage();
    const found = await jobs.find({}).sort({ startedAt: 1 }).toArray();
    await removeOrphanCheckpoints(found.map((job) => job._id)).catch(() => {});
    const resumed = [];
    for (const job of found) {
        if (syncStates.get(job._id)?.inProgress || resumeQueue.some((queued) => queued._id === job._id)) continue;
        if (job.pausedUntil && new Date(job.pausedUntil).getTime() > Date.now()) continue; // not due yet
        const maxAge = job.pausedUntil ? PAUSED_MAX_AGE_MS : RESUME_MAX_AGE_MS;
        const fresh = Date.now() - new Date(job.updatedAt || job.startedAt).getTime() < maxAge;
        if (!fresh || !getSavedApiKey(job._id)) {
            await deleteSyncJob(job._id);
            clearPaused(job._id);
            continue;
        }
        if (syncBlocked(job._id)) continue; // syncing is off: keep the progress for later
        resumeQueue.push(job);
        resumed.push(job._id);
    }
    resumeNext();
    // Nothing is running (and nothing resumed): the users who were waiting before the restart can sync right away
    if (!activeSync && slotWaiters.size) releaseSlotWaiters();
    return resumed;
}

/** When a user's last successful sync (API or Fast Sync) finished, in ms; null when they never had one. */
function lastSuccessMs(record = {}) {
    const times = [record.lastSuccessAt, record.lastOutcome === "success" ? record.lastFinishedAt : null, record.lastFastOutcome === "success" ? record.lastFastAt : null]
        .map((value) => (value ? new Date(value).getTime() : NaN))
        .filter(Number.isFinite);
    return times.length ? Math.max(...times) : null;
}

/** Owner view: the running sync, who's waiting for the slot, and interrupted syncs queued to resume. */
function getSyncOverview() {
    const users = getData().users;
    const successTimes = Object.values(users).map((user) => lastSuccessMs(user.ballsdexSync)).filter((time) => time !== null);
    return {
        active: activeSync ? { userId: activeSync.userId, resumed: Boolean(activeSync.state.resumed), ...getSyncState(activeSync.userId) } : null,
        waiting: [...slotWaiters],
        resumeQueue: resumeQueue.map((job) => job._id),
        paused: Object.entries(users)
            .filter(([, user]) => user.ballsdexSync?.pausedUntil)
            .map(([userId, user]) => ({ userId, resumeAt: user.ballsdexSync.pausedUntil, fetched: user.ballsdexSync.pausedFetched ?? null })),
        linkedAccounts: Object.values(users).filter((user) => user.ballsdex?.oauth?.refresh).length,
        switches: getSyncSwitches(),
        // Accounts by their last successful sync (API or Fast Sync); the record survives unlinking
        syncedLast24h: successTimes.filter((time) => Date.now() - time < 86400000).length,
        syncedAllTime: successTimes.length,
    };
}

/** Owner: stop whichever sync is running. Returns the user id, or null when nothing runs. */
function cancelActiveSync() {
    if (!activeSync) return null;
    const { userId } = activeSync;
    cancelSync(userId);
    return userId;
}

/** Ask the user's running sync to stop after the current page. */
function cancelSync(userId) {
    userId = String(userId);
    const state = syncStates.get(userId);
    if (state?.inProgress) {
        state.cancelRequested = true;
        return true;
    }
    // A paused sync: drop its saved progress
    if (getSyncRecord(userId).pausedUntil) {
        const index = resumeQueue.findIndex((job) => job._id === userId);
        if (index >= 0) resumeQueue.splice(index, 1);
        deleteSyncJob(userId).catch(() => {});
        clearPaused(userId);
        return true;
    }
    return false;
}

/** Sends due "you can sync again" reminders. Called every minute from clientReady. */
async function sendDueSyncReminders() {
    if (getSyncSwitches().syncDisabled) return; // "you can sync again" would be wrong now; sent once syncing is back on
    const now = Date.now();
    const due = Object.entries(getData().users)
        .filter(([, user]) => user.ballsdexSync?.notifyAvailableAt && new Date(user.ballsdexSync.notifyAvailableAt).getTime() <= now)
        .map(([userId]) => userId);
    if (!due.length) return;
    updateData((data) => {
        for (const userId of due) if (data.users[userId]?.ballsdexSync) data.users[userId].ballsdexSync.notifyAvailableAt = null;
    });
    for (const userId of due) {
        if (!getSavedApiKey(userId)) continue;
        await getNotifier()
            .notify(userId, "sync_available", {
                title: "Your Ballsdex sync is available again",
                body: "24 hours have passed since your last sync.",
                link: "/ballsdex",
                dmText: "24 hours have passed: sync your collection again with `/ballsdex sync` or on the website.",
                linkLabel: "Open the Ballsdex tab",
            })
            .catch(() => {});
    }
}

/* ----- Fast Sync: import the JSON export from ballsdex.com/account (Data & privacy -> JSON) -----
 * Two steps. 1) The user drops collection-<discord id>-<YYYYMMDD>.json: previewFastSync checks it and keeps it
 * in memory for FAST_PENDING_MS, nothing is saved yet. The file name must hold the user's Discord id and a
 * date of today or yesterday (UTC); the browser's "last modified" date must be that day; every item is
 * validated (hex id, names, stats, dates, no repeats, newest catch not after the file's date). Then it's
 * checked against the account with the user's own key: /me, the ball total, FAST_SYNC_SAMPLES random balls
 * looked up by id, and the newest ball (sorted by catch date). 2) The user sees what was read next to what
 * the last syncs saved and confirms: confirmFastSync saves it (in the background, shown as a sync).
 * A file alone doesn't prove Ballsdex made it, so collector claims based on it are checked again per ball
 * (verifyFileBall).
 */
const FAST_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
const FAST_SYNC_RETRY_MS = 5 * 60 * 1000; // after a file that didn't match the account
const FAST_PENDING_MS = 15 * 60 * 1000;
const FAST_SYNC_MAX_ROWS = 600000;
const FAST_SYNC_MAX_CHARS = 50 * 1024 * 1024;
const FAST_SYNC_SAMPLES = 12;
const FILE_CHECK_SAMPLES = 10; // per ball, when a collector claim rests on Fast Sync data
const FAST_SYNC_FILE = /^collection-(\d{17,20})-(\d{4})(\d{2})(\d{2})\.json$/i;
const catalogCache = { at: 0, balls: null, specials: null };
const pendingFast = new Map(); // user id -> { token, at, rows, profile, fileName }

function fastCooldownLeftMs(userId) {
    if (userId === ADMIN_ID) return 0;
    const until = getSyncRecord(userId).fastNextAt ? new Date(getSyncRecord(userId).fastNextAt).getTime() : 0;
    return Math.max(0, until - Date.now());
}

function fastError(message, status = 400, code = "INVALID_FILE", extra = {}) {
    return Object.assign(new Error(message), { status, code }, extra);
}

let fileIndexReady = null;
async function fileInstances() {
    const collection = (await getDatabase()).collection("ballsdexFileInstances");
    fileIndexReady ??= collection.createIndex({ userId: 1, ballId: 1 }).catch(() => (fileIndexReady = null));
    await fileIndexReady;
    return collection;
}

/** Ball and special ids by name (the export only has names), from the Ballsdex API, cached for a day. */
async function getCatalog(cred) {
    if (catalogCache.balls && Date.now() - catalogCache.at < 24 * 60 * 60 * 1000) return catalogCache;
    const balls = new Map();
    const specials = new Map();
    for (const [path, map, nameOf] of [
        ["/balls", balls, (item) => item.country],
        ["/specials", specials, (item) => item.name],
    ]) {
        let cursor;
        do {
            const page = await ballsdexRequest(cred, path, { limit: 100, cursor });
            for (const item of getItems(page)) if (nameOf(item)) map.set(nameOf(item).toLowerCase(), item.id);
            cursor = page.next_cursor || undefined;
        } while (cursor);
    }
    Object.assign(catalogCache, { at: Date.now(), balls, specials });
    return catalogCache;
}

function assertFastAllowed(userId) {
    if (!getGrant(userId)) {
        throw needsReconnect(userId)
            ? fastError("Sign in with Ballsdex again first: Fast Sync checks the file against your account.", 400, "RECONNECT")
            : fastError("Link your Ballsdex account first: Fast Sync checks the file against it.", 400, "NOT_LINKED");
    }
    if (fastSyncBlocked(userId)) throw fastError("Fast Sync is temporarily disabled by the administrators.", 403, "DISABLED");
    if (syncStates.get(userId)?.inProgress) throw fastError("Your collection is already being synchronized.", 409, "IN_PROGRESS");
    const left = fastCooldownLeftMs(userId);
    if (left > 0) throw fastError(`You can use Fast Sync again in ${Math.ceil(left / 60000)} min.`, 429, "COOLDOWN", { retryAfterSec: Math.ceil(left / 1000) });
}

function setFastCooldown(userId, ms, outcome) {
    updateData((data) => {
        data.users[userId] ??= {};
        data.users[userId].ballsdexSync ??= {};
        const record = data.users[userId].ballsdexSync;
        record.fastNextAt = new Date(Date.now() + (userId === ADMIN_ID ? 0 : ms)).toISOString();
        record.lastFastAt = new Date().toISOString();
        record.lastFastOutcome = outcome;
        if (outcome === "success") record.lastFinishedAt = record.lastSuccessAt = new Date().toISOString();
    });
}

/** The export's JSON -> rows [instance id (decimal), ball, special or "", caught at (unix s), traded 0/1, favorite 0/1], every item checked. */
function parseExport(text) {
    let items;
    try {
        items = JSON.parse(text);
    } catch {
        throw fastError("The file isn't valid JSON. Download it again from ballsdex.com/account.");
    }
    if (!Array.isArray(items) || !items.length) throw fastError("The export has no balls in it.");
    if (items.length > FAST_SYNC_MAX_ROWS) throw fastError("The export is too big.");

    const rows = [];
    const ids = new Set();
    const now = Date.now() / 1000;
    const isInt = (value) => Number.isInteger(value);
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const bad = (what) => fastError(`Item ${i + 1} of the export ${what}.`);
        if (!item || typeof item !== "object") throw bad("isn't a ball");
        const { id, countryball, special, attack, health, attack_bonus: attackBonus, health_bonus: healthBonus, caught_at: caughtAtText, obtained, favorite } = item;
        if (typeof id !== "string" || !/^[0-9a-f]{1,16}$/i.test(id)) throw bad("has an invalid ball id");
        const decimal = BigInt(`0x${id}`).toString();
        if (ids.has(decimal)) throw bad("repeats a ball");
        const caughtAt = Math.floor(Date.parse(caughtAtText) / 1000);
        if (typeof caughtAtText !== "string" || !Number.isFinite(caughtAt) || caughtAt < 1500000000 || caughtAt > now + 86400) throw bad("has an invalid catch date");
        if (![attack, health, attackBonus, healthBonus].every(isInt) || Math.abs(attackBonus) > 100 || Math.abs(healthBonus) > 100) throw bad("has invalid stats");
        if (obtained !== "caught" && obtained !== "traded") throw bad("has an invalid way of obtaining");
        if (typeof countryball !== "string" || !countryball.trim() || countryball.length > 100) throw bad("has an invalid ball name");
        if (special !== undefined && special !== null && (typeof special !== "string" || special.length > 100)) throw bad("has an invalid special");
        ids.add(decimal);
        rows.push([decimal, countryball, special || "", caughtAt, obtained === "traded" ? 1 : 0, favorite === true ? 1 : 0]);
    }
    return rows;
}

const dayText = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Check a dropped file and keep it for confirmation. Nothing is saved here. */
async function previewFastSync(userId, { file, fileName, lastModified, tzOffset } = {}) {
    userId = String(userId);
    assertFastAllowed(userId);
    // what was checked and which check failed is deliberately not reported back
    const check = () => {};
    const fail = (message, code = "INVALID_FILE") => {
        throw fastError(message, 400, code);
    };

    // 1) the file's name and dates
    const nameMatch = FAST_SYNC_FILE.exec(String(fileName || "").replace(/ ?\(\d+\)(?=\.json$)/i, ""));
    if (!nameMatch) fail("The file name should look like collection-<your Discord id>-<date>.json. Download it from ballsdex.com/account.");
    if (nameMatch[1] !== userId) fail("This export belongs to another Discord account.", "WRONG_ACCOUNT");
    check("File name has your Discord id", true);
    const nameDay = `${nameMatch[2]}-${nameMatch[3]}-${nameMatch[4]}`;
    const today = dayText(Date.now());
    const yesterday = dayText(Date.now() - 86400000);
    const fresh = nameDay === today || nameDay === yesterday;
    check("Export is from today or yesterday", fresh, `File name date: ${nameDay}`);
    if (!fresh) fail("This export is more than a day old. Download a fresh one from ballsdex.com/account.", "TOO_OLD");

    const modified = Number(lastModified);
    const offset = Number.isFinite(Number(tzOffset)) ? Math.max(-840, Math.min(840, Number(tzOffset))) : 0;
    if (!Number.isFinite(modified) || modified <= 0) fail("Couldn't read the file's modification date. Drop the file again.");
    const modifiedDays = new Set([dayText(modified), dayText(modified - offset * 60000)]);
    const dateMatches = modifiedDays.has(nameDay) && modified <= Date.now() + 5 * 60000;
    check("File's modification date matches the date in its name", dateMatches, `Modified: ${[...modifiedDays].join(" / ")}`);
    if (!dateMatches) fail("The file didn't pass the verification. Download a fresh one from ballsdex.com/account and drop it without changing it.", "DATE_MISMATCH");

    // 2) the content
    if (typeof file !== "string" || file.length > FAST_SYNC_MAX_CHARS) fail("The file is too big.");
    const rows = parseExport(file);
    check("Every ball in the file is valid", true, `${rows.length.toLocaleString("en-US")} balls, no repeats`);
    let newest = 0;
    let oldest = Infinity;
    for (const row of rows) {
        newest = Math.max(newest, row[3]);
        oldest = Math.min(oldest, row[3]);
    }
    const endOfDay = Date.parse(`${nameDay}T23:59:59Z`) / 1000;
    const timeline = newest <= endOfDay;
    check("No catch is newer than the file's date", timeline);
    if (!timeline) fail("The file didn't pass the verification. Download a fresh one from ballsdex.com/account and drop it without changing it.", "FILE_EDITED");

    // 3) against the account
    const cred = credentialFor(userId);
    let verdict = null;
    let profileForSave = null;
    try {
        const profile = await ballsdexRequest(cred, "/me");
        notePageSize(profile);
        if (profile?.discord_id && String(profile.discord_id) !== userId) throw fastError("Your linked Ballsdex key belongs to another account.", 403);

        const totals = await getPlayerTotals(cred, userId);
        if (totals) {
            const accountTotal = listedTotal(totals);
            const drift = Math.abs(accountTotal - rows.length);
            const ok = drift <= Math.max(25, rows.length * 0.01);
            check("Ball total matches your account", ok, `File: ${rows.length.toLocaleString("en-US")}, account: ${accountTotal.toLocaleString("en-US")}`);
            if (!ok) verdict = "The file didn't pass the verification. Download a fresh one from ballsdex.com/account and drop it without changing it.";
        }

        const byId = new Map(rows.map((row) => [row[0], row]));
        if (!verdict) {
            const samples = [...new Set(Array.from({ length: Math.min(FAST_SYNC_SAMPLES, rows.length) }, () => rows[crypto.randomInt(rows.length)]))];
            let matches = 0;
            for (const row of samples) {
                try {
                    const ball = await ballsdexRequest(cred, `/me/balls/${row[0]}`);
                    const apiTime = Math.floor(Date.parse(ball?.caught_at || "") / 1000);
                    if (ball?.ball?.country === row[1] && (ball.special?.name || "") === row[2] && Math.abs(apiTime - row[3]) <= 2) matches += 1;
                } catch (error) {
                    if (error.status !== 404 && error.status !== 403) throw error;
                }
            }
            const ok = matches >= samples.length - 1;
            check("Random balls match your account", ok, `${matches} of ${samples.length}: name, special and catch time`);
            if (!ok) verdict = "The file didn't pass the verification. Download a fresh one from ballsdex.com/account and drop it without changing it.";
        }

        if (!verdict) {
            // the newest ball of the account (sorted by catch date) must be in the file, unless it was caught after the export
            const [latest] = await fetchNewestBalls(userId, { limit: 1 });
            const latestTime = latest ? Math.floor(Date.parse(latest.caught_at || "") / 1000) : 0;
            const inFile = latest && byId.has(String(latest.id));
            const ok = !latest || inFile || latestTime > newest;
            check("Latest ball matches your account", ok, inFile ? "Found in the file" : latest && latestTime > newest ? "Caught after the file was made" : "");
            if (!ok) verdict = "The file didn't pass the verification. Download a fresh one from ballsdex.com/account and drop it without changing it.";
        }
        profileForSave = profile;
    } catch (error) {
        if (error.code === "RATE_LIMITED" && error.retryAfterSec) throw error;
        if (error.status && !error.checks) throw fastError(error.message, error.status, error.code, { retryAfterSec: error.retryAfterSec });
        throw error;
    }
    if (verdict) {
        setFastCooldown(userId, FAST_SYNC_RETRY_MS, "failed");
        fail(verdict, "NO_MATCH");
    }

    // 4) what was read and what changes
    let specials = 0;
    let caught = 0;
    let favorites = 0;
    const kinds = new Set();
    for (const row of rows) {
        if (row[2]) specials += 1;
        if (!row[4]) caught += 1;
        if (row[5]) favorites += 1;
        kinds.add(row[1]);
    }
    const stored = await getStoredCollection(userId);
    const summary = stored?.summary;
    const current = summary
        ? {
              source: summary.source === "file" ? "Fast Sync" : "sync",
              syncedAt: stored.lastSyncedAt ? new Date(stored.lastSyncedAt).toISOString() : null,
              totalBalls: summary.listedBalls ?? summary.totalBalls ?? 0,
              uniqueBalls: summary.uniqueBalls ?? null,
              specialCount: summary.specialCount ?? 0,
              selfCaughtCount: summary.selfCaughtCount ?? null,
              favoriteCount: summary.favoriteCount ?? null,
              newestCaughtAt: summary.newestCaughtAt ?? null,
          }
        : null;
    const token = crypto.randomBytes(16).toString("hex");
    pendingFast.set(userId, { token, at: Date.now(), rows, profile: profileForSave, fileName });
    return {
        token,
        expiresAt: new Date(Date.now() + FAST_PENDING_MS).toISOString(),
        file: {
            totalBalls: rows.length,
            uniqueBalls: kinds.size,
            specialCount: specials,
            selfCaughtCount: caught,
            tradedCount: rows.length - caught,
            favoriteCount: favorites,
            oldestCaughtAt: new Date(oldest * 1000).toISOString(),
            newestCaughtAt: new Date(newest * 1000).toISOString(),
        },
        current,
    };
}

/** Save the previewed file (in the background, shown as a sync). */
function confirmFastSync(userId, { token } = {}) {
    userId = String(userId);
    assertFastAllowed(userId);
    const pending = pendingFast.get(userId);
    if (!pending || pending.token !== token || Date.now() - pending.at > FAST_PENDING_MS) {
        pendingFast.delete(userId);
        throw fastError("The check expired. Drop the file again.", 410, "EXPIRED");
    }
    pendingFast.delete(userId);

    const state = {
        inProgress: true,
        startedAt: Date.now(),
        finishedAt: null,
        error: null,
        cancelled: false,
        cancelRequested: false,
        ballCount: null,
        source: "file",
        progress: { phase: "saving", fetched: pending.rows.length, total: pending.rows.length },
    };
    syncStates.set(userId, state);

    void (async () => {
        let outcome = "failed";
        try {
            const cred = credentialFor(userId);
            const { balls: ballIds, specials: specialIds } = await getCatalog(cred);
            const balls = pending.rows.map(([id, country, special, caughtAt, traded, favorite]) => ({
                id,
                ball: { id: ballIds.get(country.toLowerCase()), country },
                special: special ? { id: specialIds.get(special.toLowerCase()) ?? special, name: special } : null,
                self_caught: traded === 0,
                favorite: favorite === 1,
                caught_at: new Date(caughtAt * 1000).toISOString(),
            }));
            const result = await saveCollection(userId, pending.profile, balls, null, { source: "file" });
            // instance ids per ball, so collector claims can be checked against the API later
            const idsByBall = new Map();
            for (const ball of balls) {
                if (ball.ball.id === undefined) continue;
                if (!idsByBall.has(ball.ball.id)) idsByBall.set(ball.ball.id, []);
                idsByBall.get(ball.ball.id).push(ball.id);
            }
            const instances = await fileInstances();
            const docs = [...idsByBall].map(([ballId, ids]) => ({ userId, ballId, ids }));
            for (let index = 0; index < docs.length; index += 100) await instances.insertMany(docs.slice(index, index + 100), { ordered: false });
            state.ballCount = result.ballCount;
            outcome = "success";

            // a paused API sync would overwrite this later: drop it
            if (getSyncRecord(userId).pausedUntil) {
                const queued = resumeQueue.findIndex((job) => job._id === userId);
                if (queued >= 0) resumeQueue.splice(queued, 1);
                await deleteSyncJob(userId).catch(() => {});
                clearPaused(userId);
            }
        } catch (error) {
            if (!error.status) console.error("[BALLSDEX] Fast Sync failed:", error);
            state.error = error.message;
        } finally {
            setFastCooldown(userId, outcome === "success" ? FAST_SYNC_COOLDOWN_MS : FAST_SYNC_RETRY_MS, outcome);
            state.inProgress = false;
            state.finishedAt = Date.now();
        }
    })();
    return getSyncState(userId);
}

/**
 * A collection imported from a file: are the user's `ballId` balls really in their Ballsdex account?
 * Looks up FILE_CHECK_SAMPLES random instances of that ball by id (one may be gone since the export).
 */
async function verifyFileBall(userId, ballId) {
    userId = String(userId);
    const cred = credentialFor(userId); // throws when the sign-in is missing
    const doc = await (await fileInstances()).findOne({ userId, ballId: Number(ballId) });
    const ids = doc?.ids || [];
    if (!ids.length) return false;
    const picks = new Set();
    while (picks.size < Math.min(FILE_CHECK_SAMPLES, ids.length)) picks.add(ids[crypto.randomInt(ids.length)]);

    let matches = 0;
    const list = [...picks];
    for (let index = 0; index < list.length; index += 5) {
        const results = await Promise.all(
            list.slice(index, index + 5).map((id) =>
                ballsdexRequest(cred, `/me/balls/${id}`, {}, INTERACTIVE).then(
                    (ball) => Number(ball?.ball?.id) === Number(ballId),
                    (error) => {
                        if (error.status === 404 || error.status === 403) return false;
                        throw error;
                    },
                ),
            ),
        );
        matches += results.filter(Boolean).length;
    }
    return matches >= list.length - (list.length >= 5 ? 1 : 0);
}

module.exports = {
    setClient: (client) => (logClient = client),
    SYNC_COOLDOWN_MS,
    verifyFileBall,
    previewFastSync,
    confirmFastSync,
    cancelSync,
    computeRaws,
    sendDueSyncReminders,
    resumeInterruptedSyncs,
    connectOAuth,
    credentialFor,
    getRecentCatches,
    getRecentSpecialCatches,
    forgetRecentCatches,
    getCompletion,
    isLinked,
    needsReconnect,
    unlinkAccount,
    getSyncState,
    lastSuccessMs,
    getSyncOverview,
    cancelActiveSync,
    getRateLimits,
    getSharedRateLimits,
    getSyncSwitches,
    setSyncSwitches,
    startSync,
    ballsdexRequest,
    INTERACTIVE,
    buildCollectionSummary,
    decryptApiKey,
    deleteStoredCollection,
    getAllMyBalls,
    getSavedApiKey,
    getStoredCollection,
    getCrafting,
    getCollectionCounts,
    apiPassthroughRead,
    isPassthroughPath,
    removeApiKey,
    syncCollection,
};