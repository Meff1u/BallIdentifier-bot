const express = require("express");
const cors = require("cors");
const crypto = require("crypto");

// Import helpers
const { getData, updateData } = require("./utils/helpers");
const { SUPPORTED_BOT_IDS, ADMIN_ID } = require("./utils/constants");
const { getDatabase } = require("./utils/database");
const { getRecentLogs } = require("./utils/logger");
const { getResources } = require("./utils/resources");
const {
    connectOAuth,
    isLinked,
    needsReconnect,
    unlinkAccount,
    getStoredCollection,
    getCrafting,
    getSyncState,
    getRateLimits,
    getCompletion,
    getSharedRateLimits,
    setSyncSwitches,
    startSync,
    cancelSync,
    computeRaws,
    getSyncOverview,
    cancelActiveSync,
    previewFastSync,
    confirmFastSync,
    getCollectionCounts,
    apiPassthroughRead,
} = require("./utils/ballsdex");
const notifications = require("./utils/notifications");
const collectorStore = require("./utils/collector-store");
const specialCollectors = require("./utils/special-collectors");
const specials = require("./utils/specials");
const dexEditor = require("./utils/dex-editor");
const dexes = require("./utils/dexes");
const deploy = require("./utils/deploy");
const profiles = require("./utils/profiles");
const siteUsers = require("./utils/site-users");
const catchStats = require("./utils/catch-stats");
const contact = require("./utils/contact");

const PORT = process.env.PORT || 3001;

const app = express();

// CORS configuration - restrict to ballidentifier.xyz
app.use(
    cors({
        origin: process.env.CORS_ORIGIN || "https://ballidentifier.xyz",
        credentials: true,
        methods: ["GET", "POST", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization"],
    })
);

// Request size limit - 1KB to prevent DoS attacks (the owner's dex art upload has its own, bigger limit)
// rawBody is kept so request signatures can be verified
const jsonBody = (limit) =>
    express.json({
        limit,
        verify: (req, res, buf) => {
            req.rawBody = buf.toString("utf8");
        },
    });
const smallJson = jsonBody("1kb");
// Routes with their own, bigger body limit: dex art uploads, new dex icons
const BIG_BODY_PATH = /^\/api\/users\/\d{17,20}\/(dex\/save|admin\/dexes\/add)$/;
// Profile settings (bio, showcase) don't fit in 1 KB
const PROFILE_BODY_PATH = /^\/api\/users\/\d{17,20}\/profile$/;
const profileJson = jsonBody("8kb");
// Contact form messages (up to 1500 characters)
const CONTACT_BODY_PATH = /^\/api\/users\/\d{17,20}\/contact$/;
const contactJson = jsonBody("8kb");
// Dex settings (catch phrase lists)
const DEX_SETTINGS_PATH = /^\/api\/users\/\d{17,20}\/admin\/dexes\/(update|delete)$/;
const dexSettingsJson = jsonBody("16kb");
// Fast Sync: the whole export file
const FAST_SYNC_BODY_PATH = /^\/api\/users\/\d{17,20}\/ballsdex\/fast-sync$/;
const fastSyncJson = jsonBody("52mb");
app.use((req, res, next) => {
    if (BIG_BODY_PATH.test(req.path)) return next();
    if (PROFILE_BODY_PATH.test(req.path)) return profileJson(req, res, next);
    if (CONTACT_BODY_PATH.test(req.path)) return contactJson(req, res, next);
    if (DEX_SETTINGS_PATH.test(req.path)) return dexSettingsJson(req, res, next);
    if (FAST_SYNC_BODY_PATH.test(req.path)) return fastSyncJson(req, res, next);
    return smallJson(req, res, next);
});

let client;

const initializeServer = (c) => {
    client = c;
    dexEditor.setClient(c);
    deploy.setClient(c);
    profiles.setClient(c);
    siteUsers.setClient(c);
    catchStats.setClient(c);
    specials.setClient(c);
    contact.setClient(c);
    require("./utils/ballsdex").setClient(c);
};

// Rate limit middleware (each limiter has its own store, so public and API limits don't share a budget)
const rateLimiterStores = [];

// Self-hosted website (docker-compose, TRUST_CLIENT_IP_HEADER=1): the website container sends the visitor's IP in
// X-Client-IP, so limits apply per visitor instead of to the whole website. Trusted only from private addresses
// (the Docker network), never from the internet.
const PRIVATE_ADDRESS = /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$|^f[cd][0-9a-f]{2}:/i;
const VALID_IP = /^[0-9a-f.:]{2,45}$/i;
const clientIp = (req) => {
    const direct = req.socket.remoteAddress || "";
    if (process.env.TRUST_CLIENT_IP_HEADER === "1" && PRIVATE_ADDRESS.test(direct)) {
        const forwarded = String(req.get("X-Client-IP") || "").trim();
        if (VALID_IP.test(forwarded)) return forwarded;
    }
    return req.ip || direct;
};

const createRateLimiter = (maxRequests, windowMs, keyOf = clientIp) => {
    const store = new Map();
    rateLimiterStores.push({ store, windowMs });

    return (req, res, next) => {
        const ip = keyOf(req);
        const now = Date.now();
        const recentTimestamps = (store.get(ip) || []).filter((timestamp) => timestamp > now - windowMs);

        if (recentTimestamps.length >= maxRequests) {
            store.set(ip, recentTimestamps);
            return res.status(429).json({
                error: "Too many requests. Please try again later.",
            });
        }

        recentTimestamps.push(now);
        store.set(ip, recentTimestamps);

        // Set rate limit headers
        res.setHeader("X-RateLimit-Limit", maxRequests);
        res.setHeader("X-RateLimit-Remaining", Math.max(0, maxRequests - recentTimestamps.length));
        res.setHeader("X-RateLimit-Reset", new Date(recentTimestamps[0] + windowMs).toISOString());

        next();
    };
};

// Rate limiters. Website requests all come from the website container (it forwards the visitor's IP, see clientIp),
// so the signed endpoints are limited per Discord user / server instead of per IP (with a high per-IP ceiling).
const generalLimiter = createRateLimiter(60, 60 * 1000); // public endpoints
const perOwnerLimiter = createRateLimiter(50, 60 * 1000, (req) => {
    const owner = req.params.userId ? `user:${req.params.userId}` : req.params.guildId ? `guild:${req.params.guildId}` : null;
    return owner || clientIp(req);
});
// 50/min per user or server; the bot owner is not limited here (Moderation polls often; the per-IP ceiling below still applies)
const apiLimiter = (req, res, next) => (req.params.userId === ADMIN_ID ? next() : perOwnerLimiter(req, res, next));
const apiCeiling = createRateLimiter(1200, 60 * 1000); // everything under /api, per IP
app.use("/api", apiCeiling);

// Cleanup old entries every 30 minutes
setInterval(() => {
    const now = Date.now();
    for (const { store, windowMs } of rateLimiterStores) {
        for (const [ip, timestamps] of store.entries()) {
            const recent = timestamps.filter((timestamp) => timestamp > now - windowMs);
            recent.length ? store.set(ip, recent) : store.delete(ip);
        }
    }
}, 30 * 60 * 1000).unref();

// Max allowed difference between request timestamp and server time
const SIGNATURE_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes

const verifySignature = (req, res, next) => {
    const secret = process.env.BOT_API_SECRET;

    if (!secret) {
        return res.status(500).json({ error: "API secret not configured" });
    }

    const timestamp = req.get("X-Timestamp");
    const signature = req.get("X-Signature") || "";

    if (!timestamp || !/^\d+$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(signature)) {
        return res.status(401).json({ error: "Missing or invalid signature headers" });
    }

    if (Math.abs(Date.now() - Number(timestamp)) > SIGNATURE_MAX_AGE_MS) {
        return res.status(401).json({ error: "Request expired" });
    }

    const expected = crypto
        .createHmac("sha256", secret)
        .update(`${timestamp}.${req.method}.${req.originalUrl}.${req.rawBody || ""}`)
        .digest("hex");

    if (!crypto.timingSafeEqual(Buffer.from(signature.toLowerCase(), "hex"), Buffer.from(expected, "hex"))) {
        client?.logAPI?.(`${req.method} ${req.originalUrl} | Status: Rejected - invalid signature`);
        return res.status(403).json({ error: "Invalid signature" });
    }

    // Per-user routes: a blocked account is refused here, whatever the route (the owner can't be blocked)
    const userId = req.params.userId;
    if (!userId || !req.originalUrl.startsWith("/api/users/") || userId === ADMIN_ID) return next();
    siteUsers
        .checkAccess(userId)
        .then((block) => {
            if (block) return res.status(403).json({ error: siteUsers.blockedMessage(block.reason), code: "ACCOUNT_BLOCKED", reason: block.reason });
            // Logged out for inactivity: everything except the login registration itself needs a new login first
            if (siteUsers.needsLogin(userId) && !req.originalUrl.startsWith(`/api/users/${userId}/login`)) {
                return res.status(401).json({ error: "You were logged out for inactivity. Log in again.", code: "LOGIN_REQUIRED" });
            }
            siteUsers.touch(userId);
            next();
        })
        .catch(() => res.status(503).json({ error: "Account check is unavailable right now. Try again in a moment." }));
};

// Middleware to validate guild config request body
const validateGuildConfigInput = (req, res, next) => {
    const { selectedBots, selectedRole, customMessage, setupBy, setupAt, isDelete } = req.body;

    // Skip validation for delete operations (minimal data needed)
    if (isDelete) {
        return next();
    }

    // Validate customMessage (same rules as the dashboard, enforced server-side)
    if (customMessage !== undefined && typeof customMessage !== "string") {
        return res.status(400).json({ error: "customMessage must be a string" });
    }

    if (customMessage) {
        if (customMessage.length > 200) {
            return res.status(400).json({
                error: "customMessage exceeds maximum length of 200 characters",
            });
        }

        if (!customMessage.includes("{role}")) {
            return res.status(400).json({ error: "customMessage must contain the {role} placeholder" });
        }

        if (/(https?:\/\/|www\.|\[.*?\]\(.*?\))/i.test(customMessage)) {
            return res.status(400).json({ error: "Links are not allowed in customMessage" });
        }

        if (/@(everyone|here)/i.test(customMessage) || /<@[!&]?\d+>/.test(customMessage)) {
            return res.status(400).json({ error: "Mentions are not allowed in customMessage (use {role})" });
        }
    }

    // Validate selectedRole is a valid Discord snowflake ID (18-20 digits)
    if (selectedRole && typeof selectedRole === "string") {
        if (!/^\d{17,20}$/.test(selectedRole)) {
            return res.status(400).json({
                error: "selectedRole must be a valid Discord role ID (17-20 digits)",
            });
        }
    }

    // Validate setupBy is a valid Discord username (2-32 chars, alphanumeric + . _ -)
    if (setupBy && typeof setupBy === "string") {
        if (!/^[a-zA-Z0-9._-]{2,32}$/.test(setupBy)) {
            return res.status(400).json({
                error: "setupBy must be a valid Discord username (2-32 characters, alphanumeric with . _ -)",
            });
        }
    }

    // Validate setupAt is a valid timestamp
    if (setupAt) {
        if (typeof setupAt !== "number" || setupAt <= 0) {
            return res.status(400).json({
                error: "setupAt must be a valid positive timestamp",
            });
        }
    }

    next();
};

// Reject malformed guild IDs before any route handler runs
app.param("guildId", (req, res, next, guildId) => {
    if (!/^\d{17,20}$/.test(guildId)) {
        return res.status(400).json({ error: "Invalid guild ID" });
    }
    next();
});

// API Routes

// Health check endpoint
app.get("/api/health", generalLimiter, (req, res) => {
    client?.logAPI?.(`GET /api/health | Status: OK`);
    res.status(200).json({
        status: "online",
        timestamp: new Date().toISOString(),
        botReady: client ? client.isReady() : false,
    });
});

// Bot stats endpoint (cached - application.fetch() is a Discord API call)
const STATS_CACHE_MS = 60 * 1000;
let statsCache = { at: 0, value: null };

app.get("/api/stats", generalLimiter, async (req, res) => {
    if (!client?.isReady()) {
        return res.status(503).json({ error: "Discord bot not connected" });
    }

    if (statsCache.value && Date.now() - statsCache.at < STATS_CACHE_MS) {
        return res.status(200).json(statsCache.value);
    }

    try {
        const appData = await client.application.fetch();
        const { users, guilds } = getData();
        const sumIdentified = (entries) => Object.values(entries).reduce((acc, entry) => acc + (entry.identifyAmount || 0), 0);

        const value = {
            guilds: client.guilds.cache.size,
            users: Math.max(appData.approximateUserInstallCount || 0, Object.keys(users).length),
            identifiedBalls: sumIdentified(users) + sumIdentified(guilds),
        };
        statsCache = { at: Date.now(), value };

        client.logAPI?.(`GET /api/stats | Guilds: ${value.guilds} | Users: ${value.users}`);
        res.status(200).json(value);
    } catch (err) {
        console.error("[API] Stats endpoint error:", err);
        client.logAPI?.(`GET /api/stats | Status: Error - ${err.message}`);
        res.status(500).json({ error: "Failed to fetch stats" });
    }
});

// Get list of guilds where bot is present
app.get("/api/guilds", apiLimiter, verifySignature, (req, res) => {
    if (!client) {
        client?.logAPI?.(`GET /api/guilds | Status: Error - Bot not connected`);
        return res.status(503).json({ error: "Discord bot not connected" });
    }

    const guilds = client.guilds.cache.map(guild => ({
        id: guild.id,
        name: guild.name,
        icon: guild.icon,
        memberCount: guild.memberCount,
    }));

    client.logAPI(`GET /api/guilds | Retrieved ${guilds.length} guilds`);

    res.status(200).json({
        guilds: guilds,
        total: guilds.length,
    });
});

// Get server configuration
app.get("/api/guilds/:guildId/config", apiLimiter, verifySignature, async (req, res) => {
    if (!client) {
        return res.status(503).json({ error: "Discord bot not connected" });
    }

    const { guildId } = req.params;
    const guild = client.guilds.cache.get(guildId);

    if (!guild) {
        client.logAPI(`GET /api/guilds/${guildId}/config | Status: Error - Guild not found`);
        return res.status(404).json({ error: "Guild not found" });
    }

    try {
        // Fetch all members with timeout to avoid hanging on large servers
        try {
            await Promise.race([
                guild.members.fetch(),
                new Promise((_, reject) => 
                    setTimeout(() => reject(new Error("Members fetch timeout")), 5000)
                )
            ]);
        } catch (fetchError) {
            console.warn(`[API] Members fetch failed for guild ${guildId}: ${fetchError.message}. Using cached members.`);
            client.logAPI(`GET /api/guilds/${guildId}/config | Members fetch timeout, using cache`);
        }

        // 1. Get supported bots present on this server (uses cache, which may be partial if fetch timed out)
        const botMembers = guild.members.cache.filter(member => 
            member.user.bot && SUPPORTED_BOT_IDS.includes(member.id)
        );
        const supportedBots = Array.from(botMembers.values()).map(member => ({
            id: member.id,
            name: member.user.username,
        }));

        // 2. Get roles below BallIdentifier bot's highest role
        const botMember = guild.members.cache.get(client.user.id);
        let availableRoles = [];

        if (botMember && botMember.roles.highest) {
            const botHighestRolePosition = botMember.roles.highest.position;
            availableRoles = guild.roles.cache
                .filter(role => 
                    role.position < botHighestRolePosition && 
                    role.id !== guild.id
                )
                .map(role => ({
                    id: role.id,
                    name: role.name,
                    position: role.position,
                }))
                .sort((a, b) => b.position - a.position);
        }

        // 3. Get current configuration from data.json
        const guildConfig = getData().guilds[guildId] || null;

        client.logAPI(`GET /api/guilds/${guildId}/config | Guild: ${guild.name} | Bots: ${supportedBots.length} | Roles: ${availableRoles.length}`);

        res.status(200).json({
            guildId: guildId,
            guildName: guild.name,
            supportedBots: supportedBots,
            availableRoles: availableRoles,
            configuration: guildConfig || { message: "No configuration set up yet" },
        });
    } catch (error) {
        console.error("[API] Server config endpoint error:", error);
        client.logAPI(`GET /api/guilds/${guildId}/config | Status: Error - ${error.message}`);
        res.status(500).json({ error: "Failed to fetch server configuration" });
    }
});

// Update server configuration
app.post("/api/guilds/:guildId/config", apiLimiter, verifySignature, validateGuildConfigInput, (req, res) => {
    if (!client) {
        return res.status(503).json({ error: "Discord bot not connected" });
    }

    const { guildId } = req.params;
    const { selectedBots, selectedRole, customMessage, setupBy, setupAt, isDelete } = req.body;
    // The Discord ID of the person who saved it: notifier problems are reported to them
    const setupById = /^\d{17,20}$/.test(String(req.body.setupById || "")) ? String(req.body.setupById) : undefined;
    // "spawn" (default) = Spawn notifier, "tradesman" = Tradesman notifier; stored side by side
    const kind = req.body.kind === "tradesman" ? "tradesman" : "notifier";

    // Validate guild exists
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
        client.logAPI(`POST /api/guilds/${guildId}/config | Status: Error - Guild not found`);
        return res.status(404).json({ error: "Guild not found" });
    }

    try {
        // Handle delete operation
        if (isDelete) {
            updateData((data) => {
                if (data.guilds[guildId]) delete data.guilds[guildId][kind];
            });

            client.logAPI(`POST /api/guilds/${guildId}/config | ${kind} deleted for guild: ${guild.name} (${guildId}) by ${setupBy}`);

            return res.status(200).json({
                success: true,
                message: "Configuration deleted successfully",
                guildId: guildId,
            });
        }

        // Handle save/update operation
        // Validate required fields
        if (!selectedBots || !selectedRole || !customMessage || !setupBy || !setupAt) {
            return res.status(400).json({ 
                error: "Missing required fields: selectedBots, selectedRole, customMessage, setupBy, setupAt" 
            });
        }

        // Validate selectedBots is an array
        if (!Array.isArray(selectedBots) || selectedBots.length === 0) {
            return res.status(400).json({ error: "selectedBots must be a non-empty array" });
        }

        // Validate all selectedBots are supported
        const unsupportedBots = selectedBots.filter(botId => !SUPPORTED_BOT_IDS.includes(botId));
        if (unsupportedBots.length > 0) {
            return res.status(400).json({ 
                error: `Unsupported bot IDs: ${unsupportedBots.join(", ")}` 
            });
        }

        // Validate role: must exist, not @everyone, not a managed (bot/integration) role,
        // and be below the bot's highest role (same list the dashboard shows)
        const role = guild.roles.cache.get(selectedRole);
        const botHighestPosition = guild.members.me?.roles.highest.position ?? 0;
        if (!role || role.id === guild.id || role.managed || role.position >= botHighestPosition) {
            return res.status(400).json({ error: "Invalid role selected" });
        }

        // Update notifier configuration (atomic read-modify-write)
        const notifier = { selectedBots, selectedRole, customMessage, setupBy, setupAt, ...(setupById ? { setupById } : {}) };
        updateData((data) => {
            data.guilds[guildId] ??= {};
            data.guilds[guildId][kind] = notifier;
        });

        client.logAPI(`POST /api/guilds/${guildId}/config | ${kind} updated for guild: ${guild.name} (${guildId}) by ${setupBy} | Bots: ${selectedBots.length}`);

        res.status(200).json({
            success: true,
            message: "Configuration updated successfully",
            guildId: guildId,
            configuration: notifier,
        });
    } catch (error) {
        console.error("[API] Update config endpoint error:", error);
        client.logAPI(`POST /api/guilds/${guildId}/config | Status: Error - ${error.message}`);
        res.status(500).json({ 
            error: "Failed to update server configuration",
            details: error.message 
        });
    }
});

// ---------------------------------------------------------------------------
// Ballsdex account (website). The user id comes from the website's encrypted
// Discord session and the request is HMAC-signed, so it can be trusted here.
// ---------------------------------------------------------------------------

app.param("userId", (req, res, next, userId) => {
    if (!/^\d{17,20}$/.test(userId)) {
        return res.status(400).json({ error: "Invalid user ID" });
    }
    next();
});

// Link status, sync status and saved collection summary
app.get("/api/users/:userId/ballsdex", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    const linkedAt = getData().users[userId]?.ballsdex?.linkedAt || null;
    // Linked = an account is connected; reconnect = it needs a new "Sign in with Ballsdex" (old v1 key, revoked sign-in)
    const linked = isLinked(userId);
    const reconnect = needsReconnect(userId);

    let collection = null;
    let databaseAvailable = true;
    if (linked) {
        try {
            const stored = await getStoredCollection(userId);
            if (stored) {
                collection = {
                    summary: stored.summary,
                    ballCount: stored.ballCount,
                    lastSyncedAt: stored.lastSyncedAt,
                    // saved before top-5 rankings and raws existed: one new sync refreshes it
                    needsResync: !Array.isArray(stored.nonSpecial),
                };
            }
        } catch (error) {
            databaseAvailable = false;
            console.error("[API] Ballsdex collection read failed:", error.message);
        }
    }

    res.status(200).json({ linked, reconnect, linkedAt, sync: getSyncState(userId), collection, databaseAvailable });
});

// Finish "Sign in with Ballsdex": the website's callback hands over the code and its PKCE verifier;
// the bot (which holds the client secret) exchanges them and checks the account is this Discord user
app.post("/api/users/:userId/ballsdex/oauth", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    const { code, codeVerifier, redirectUri } = req.body || {};
    if (typeof code !== "string" || !code || code.length > 500 || typeof codeVerifier !== "string" || !/^[\w.~-]{43,128}$/.test(codeVerifier) || typeof redirectUri !== "string" || !/^https?:\/\//.test(redirectUri) || redirectUri.length > 300) {
        return res.status(400).json({ error: "Invalid request" });
    }
    try {
        const result = await connectOAuth(userId, { code, codeVerifier, redirectUri });
        client?.log?.("BALLSDEX", `<@${userId}> ${result.reconnected ? "reconnected" : "linked"} their Ballsdex account (Sign in with Ballsdex)`);
        res.status(200).json({ success: true, linked: true, reconnected: result.reconnected });
    } catch (error) {
        if (error.code === "COOLDOWN") return res.status(429).json({ error: error.message, code: "COOLDOWN", retryAfterSec: error.retryAfterSec });
        if (error.code === "RATE_LIMITED") {
            client?.log?.("BALLSDEX", `<@${userId}> couldn't connect: Ballsdex rate limit (${error.scope || "unknown"} limit, retry in ${error.retryAfterSec ?? "?"} s)`);
            return res.status(429).json({ error: error.message, code: "RATE_LIMITED", scope: error.scope, retryAfterSec: error.retryAfterSec });
        }
        if (error.status && error.status < 500) return res.status(error.status).json({ error: error.message, code: error.code || "OAUTH_FAILED" });
        if (error.code === "NOT_CONFIGURED") client?.logError?.("Sign in with Ballsdex: BALLSDEX_CLIENT_ID is missing in the bot's environment (.env on the hosting server), restart after adding it", error);
        else if (!error.ballsdexApi) console.error("[API] Ballsdex sign-in failed:", error);
        res.status(503).json({ error: error.ballsdexApi || error.code === "NOT_CONFIGURED" ? error.message : "Could not reach Ballsdex. Try again later.", code: error.code || "UNAVAILABLE" });
    }
});

// Unlink: remove the encrypted key and synced data
app.post("/api/users/:userId/ballsdex/unlink", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    const wasLinked = await unlinkAccount(userId);
    client?.log?.("BALLSDEX", `<@${userId}> ${wasLinked ? "unlinked their Ballsdex account" : "tried to unlink (not linked)"} (website)`);
    res.status(200).json({ success: true, linked: false, wasLinked });
});

// Start a background sync (one sync at a time for everyone; 24 h cooldown shared with /ballsdex sync)
app.post("/api/users/:userId/ballsdex/sync", apiLimiter, verifySignature, (req, res) => {
    const { userId } = req.params;
    const result = startSync(userId);

    if (!result.started) {
        const hours = Math.floor((result.retryAfterSec || 0) / 3600);
        const minutes = Math.ceil(((result.retryAfterSec || 0) % 3600) / 60);
        const errors = {
            NOT_LINKED: [400, "Link your Ballsdex account first."],
            RECONNECT: [400, "Sign in with Ballsdex again first: Ballsdex replaced API keys with a new sign-in."],
            DISABLED: [403, "Syncing is temporarily disabled by the administrators. Try again later."],
            IN_PROGRESS: [409, "Your collection is already being synchronized."],
            BUSY: [409, "Another collection sync is running right now. You'll get a notification when you can start yours."],
            COOLDOWN: [429, `You can sync again in ${hours ? `${hours} h ` : ""}${minutes} min.`],
        };
        const [status, message] = errors[result.reason];
        return res.status(status).json({ error: message, code: result.reason, retryAfterSec: result.retryAfterSec ?? null, sync: getSyncState(userId) });
    }

    client?.log?.("BALLSDEX", `<@${userId}> started a sync (website)`);
    res.status(202).json({ success: true, sync: getSyncState(userId) });
});

// Fast Sync, step 1: check the dropped export file against the account (nothing is saved yet)
app.post("/api/users/:userId/ballsdex/fast-sync", apiLimiter, verifySignature, async (req, res) => {
    try {
        const preview = await previewFastSync(req.params.userId, req.body);
        res.status(200).json({ success: true, preview });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message, code: error.code, retryAfterSec: error.retryAfterSec ?? null });
        console.error("[API] Fast Sync check failed:", error);
        res.status(500).json({ error: "Couldn't check the file. Try again." });
    }
});

// Fast Sync, step 2: the user confirmed the preview, save it
app.post("/api/users/:userId/ballsdex/fast-sync/confirm", apiLimiter, verifySignature, (req, res) => {
    try {
        const sync = confirmFastSync(req.params.userId, { token: req.body?.token });
        client?.log?.("BALLSDEX", `<@${req.params.userId}> confirmed a Fast Sync from an export file (website)`);
        res.status(202).json({ success: true, sync });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message, code: error.code, retryAfterSec: error.retryAfterSec ?? null });
        console.error("[API] Fast Sync failed:", error);
        res.status(500).json({ error: "Couldn't start the Fast Sync. Try again." });
    }
});
// Cancel the user's running sync (stops after the current page)
app.post("/api/users/:userId/ballsdex/cancel", apiLimiter, verifySignature, (req, res) => {
    const { userId } = req.params;
    if (!cancelSync(userId)) return res.status(409).json({ error: "No sync is running.", code: "NOT_RUNNING" });
    client?.log?.("BALLSDEX", `<@${userId}> cancelled their sync (website)`);
    res.status(200).json({ success: true, sync: getSyncState(userId) });
});

// Raws: rare (t1-t23) non-special balls x tier value, from the last sync
app.get("/api/users/:userId/ballsdex/raws", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    if (!isLinked(userId)) return res.status(200).json({ available: false, reason: "NOT_LINKED" });
    try {
        const stored = await getStoredCollection(userId);
        if (!stored) return res.status(200).json({ available: false, reason: "NO_DATA" });
        if (!Array.isArray(stored.nonSpecial)) return res.status(200).json({ available: false, reason: "RESYNC" });
        const rarityData = client?.rarities?.BD;
        if (!rarityData) return res.status(503).json({ error: "Dex data is still loading. Try again in a moment." });
        res.status(200).json({ available: true, lastSyncedAt: stored.lastSyncedAt, raws: computeRaws(stored.nonSpecial, rarityData) });
    } catch (error) {
        console.error("[API] Raws failed:", error.message);
        res.status(503).json({ error: "Collection storage is unavailable right now." });
    }
});

// Read-only Ballsdex API v2 passthrough (allow-listed GET paths only)
app.get("/api/users/:userId/ballsdex/api", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    const { path, ...query } = req.query;
    if (!isLinked(userId)) return res.status(200).json({ available: false, reason: "NOT_LINKED" });
    if (needsReconnect(userId)) return res.status(200).json({ available: false, reason: "RECONNECT" });
    try {
        const data = await apiPassthroughRead(userId, String(path || ""), query);
        res.status(200).json({ available: true, path, data });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ error: error.message });
        if (error.status === 404) return res.status(404).json({ error: error.message || "Not found" });
        if (error.status === 429) return res.status(429).json({ error: error.message, retryAfterSec: error.retryAfterSec ?? null });
        if (!error.ballsdexApi) console.error("[API] Passthrough read failed:", error.message);
        res.status(503).json({ error: error.ballsdexApi || error.code === "RECONNECT" ? error.message : "Couldn't reach the Ballsdex API.", code: error.code || "UNAVAILABLE" });
    }
});

// Plain counts per ball and per special, from the last sync
app.get("/api/users/:userId/ballsdex/counts", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    if (!isLinked(userId)) return res.status(200).json({ available: false, reason: "NOT_LINKED" });
    try {
        res.status(200).json(await getCollectionCounts(userId, client?.rarities?.BD || {}));
    } catch (error) {
        console.error("[API] Counts failed:", error.message);
        res.status(503).json({ error: "Collection storage is unavailable right now." });
    }
});

// Crafting: Kievan Rus' ingredients and Dragon special progress per ball, from the last sync
app.get("/api/users/:userId/ballsdex/crafting", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    if (!isLinked(userId)) return res.status(200).json({ available: false, reason: "NOT_LINKED" });
    try {
        const rarityData = client?.rarities?.BD;
        if (!rarityData) return res.status(503).json({ error: "Dex data is still loading. Try again in a moment." });
        const mode = req.query.mode === "any" ? "any" : "wolf";
        const ball = typeof req.query.ball === "string" && req.query.ball ? req.query.ball.slice(0, 100) : null;
        res.status(200).json(await getCrafting(userId, rarityData, { mode, ball }));
    } catch (error) {
        console.error("[API] Crafting failed:", error.message);
        res.status(503).json({ error: "Collection storage is unavailable right now." });
    }
});

// Completion: owned and missing Ballsdex balls (all, or for one special), from /me/completion
app.get("/api/users/:userId/ballsdex/completion", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    if (!isLinked(userId)) return res.status(200).json({ available: false, reason: "NOT_LINKED" });
    if (needsReconnect(userId)) return res.status(200).json({ available: false, reason: "RECONNECT" });
    const specialId = /^\d{1,6}$/.test(String(req.query.specialId || "")) ? Number(req.query.specialId) : null;
    try {
        const completion = await getCompletion(userId, { specialId, refresh: req.query.refresh === "1" });
        res.status(200).json({ available: true, ...completion });
    } catch (error) {
        if (!error.ballsdexApi) console.error("[API] Completion failed:", error.message);
        res.status(503).json({ error: error.ballsdexApi || error.code === "RECONNECT" ? error.message : "Couldn't reach the Ballsdex API.", code: error.code || "UNAVAILABLE" });
    }
});

// The bot's shared Ballsdex limits (public: the Limits tab shows them to everyone)
app.get("/api/ballsdex/limits", generalLimiter, verifySignature, (req, res) => {
    res.status(200).json(getSharedRateLimits());
});

// Ballsdex API rate-limit usage: the user's key and the bot's shared IP
app.get("/api/users/:userId/ballsdex/ratelimit", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    try {
        const limits = await getRateLimits(userId);
        if (!limits) return res.status(200).json({ available: false, reason: "NOT_LINKED" });
        res.status(200).json({ available: true, ...limits });
    } catch (error) {
        if (!error.ballsdexApi) console.error("[API] Rate limits failed:", error.message);
        const message = error.ballsdexApi || error.code === "RECONNECT" ? error.message : "Couldn't reach the Ballsdex API.";
        res.status(503).json({ error: message, code: error.code || "UNAVAILABLE" });
    }
});

// Collectors of one dex (verified from the dex data + self-added on the website)
app.get("/api/collectors/:dexKey", generalLimiter, verifySignature, (req, res) => {
    const result = collectorStore.getDexCollectors(req.params.dexKey);
    if (!result) return res.status(503).json({ error: "Dex data is still loading. Try again in a moment." });
    res.status(200).json(result);
});

// Add or remove yourself as a collector (verified or unverified, see utils/collector-store.js); the owner can also
// add anyone (verified), remove anyone and set a collector's status ("set-status")
app.post("/api/users/:userId/collectors", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    const { action, dexKey, ballId, targetUserId, status } = req.body || {};
    if (!["add", "remove", "set-status"].includes(action) || typeof dexKey !== "string" || !Number.isInteger(ballId)) {
        return res.status(400).json({ error: "Invalid request" });
    }
    if (targetUserId !== undefined && (typeof targetUserId !== "string" || !/^\d{17,20}$/.test(targetUserId))) {
        return res.status(400).json({ error: "Invalid user" });
    }
    try {
        let result;
        if (action === "set-status") {
            if (!targetUserId) return res.status(400).json({ error: "Invalid user" });
            result = await collectorStore.setStatus(userId, targetUserId, dexKey, ballId, status);
        } else if (action === "remove") result = await collectorStore.removeSelf(userId, targetUserId || userId, dexKey, ballId);
        else if (targetUserId && targetUserId !== userId) result = await collectorStore.addVerified(userId, targetUserId, dexKey, ballId);
        else result = await collectorStore.addSelf(userId, dexKey, ballId);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
        console.error("[API] Collectors update failed:", error.message);
        res.status(503).json({ error: "Collector storage is unavailable right now. Try again later." });
    }
});

// Who collects which special (Collectors -> Specials)
app.get("/api/special-collectors", generalLimiter, verifySignature, (req, res) => {
    res.status(200).json(specialCollectors.getAll());
});

// Add or remove yourself as a collector of a special; the owner can also remove anyone
app.post("/api/users/:userId/special-collectors", apiLimiter, verifySignature, async (req, res) => {
    const { userId } = req.params;
    const { action, specialId, targetUserId } = req.body || {};
    if (!["add", "remove"].includes(action) || !Number.isInteger(specialId)) return res.status(400).json({ error: "Invalid request" });
    if (targetUserId !== undefined && (typeof targetUserId !== "string" || !/^\d{17,20}$/.test(targetUserId))) return res.status(400).json({ error: "Invalid user" });
    try {
        const result = action === "remove" ? await specialCollectors.remove(userId, targetUserId || userId, specialId) : await specialCollectors.add(userId, specialId);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
        console.error("[API] Special collectors update failed:", error.message);
        res.status(503).json({ error: "Collector storage is unavailable right now. Try again later." });
    }
});

// ---------------------------------------------------------------------------
// Owner moderation (website: profile menu -> Moderation). Only ADMIN_ID, checked here and on the website.
// ---------------------------------------------------------------------------

const requireOwner = (req, res, next) => (req.params.userId === ADMIN_ID ? next() : res.status(403).json({ error: "Owner only" }));

async function describeUser(userId) {
    try {
        const user = await client.users.fetch(userId);
        return { id: userId, name: user.globalName || user.username, username: user.username, avatarUrl: user.displayAvatarURL({ extension: "png", size: 64 }) };
    } catch {
        return { id: userId, name: null, username: null, avatarUrl: null };
    }
}

// Owner: turn syncing (and Fast Sync) off or on for everyone else
app.post("/api/users/:userId/admin/sync/switches", apiLimiter, verifySignature, requireOwner, (req, res) => {
    const { syncDisabled, fastSyncDisabled } = req.body || {};
    if ((syncDisabled !== undefined && typeof syncDisabled !== "boolean") || (fastSyncDisabled !== undefined && typeof fastSyncDisabled !== "boolean")) {
        return res.status(400).json({ error: "Invalid switches" });
    }
    const switches = setSyncSwitches({ syncDisabled, fastSyncDisabled });
    client?.log?.("BALLSDEX", `🛡️ Owner: sync ${switches.syncDisabled ? "OFF" : "on"}, Fast Sync ${switches.fastSyncDisabled ? "OFF" : "on"}`);
    res.status(200).json({ success: true, switches });
});

app.get("/api/users/:userId/admin/overview", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    const sync = getSyncOverview();
    const ids = [...new Set([sync.active?.userId, ...sync.waiting, ...sync.resumeQueue, ...sync.paused.map((entry) => entry.userId)].filter(Boolean))];
    const people = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await describeUser(id)])));

    let database = "ok";
    try {
        await (await getDatabase()).command({ ping: 1 });
    } catch {
        database = "unavailable";
    }

    res.status(200).json({
        sync,
        people,
        bot: {
            uptimeMs: client.uptime,
            pingMs: client.ws.ping,
            guilds: client.guilds.cache.size,
            memoryMb: Math.round(process.memoryUsage().rss / 1048576),
            node: process.version,
            database,
            upvoters: client.upvotes?.upvotes?.length ?? 0,
            lastDataRefresh: client.lastDataRefresh || null,
            dexes: Object.fromEntries(Object.entries(client.rarities || {}).map(([key, data]) => [key, Object.keys(data || {}).length])),
        },
        logs: getRecentLogs(["ERRORS", "BALLSDEX", "CATCH_STATS", "COLLECTORS", "API", "VOTES", "SPECIALS", "SYSTEM"], (id) => client?.users?.cache.get(id)?.username || collectorStore.getDiscordProfile(id)?.username || null),
    });
});

// Stop whichever sync is running (the user is told it was the owner)
app.post("/api/users/:userId/admin/sync/cancel", apiLimiter, verifySignature, requireOwner, (req, res) => {
    const target = cancelActiveSync();
    if (!target) return res.status(409).json({ error: "No sync is running." });
    client?.log?.("BALLSDEX", `Owner cancelled the running sync of <@${target}>`);
    notifications
        .notify(target, "sync_finished", {
            title: "Ballsdex sync cancelled",
            body: "Your sync was stopped by the BallIdentifier owner. You can start a new one in 5 minutes.",
            link: "/ballsdex",
        })
        .catch(() => {});
    res.status(200).json({ success: true, userId: target });
});

// Reload dex data (arts, hashes, details) now instead of waiting for the hourly refresh
// Dex collectibles (owner, Spawn Arts tab): add / update / remove, committed to the website repo
const dexEditorError = (res, error) => {
    if (error.status) return res.status(error.status).json({ error: error.message });
    client?.logError?.("Dex editor failed", error);
    return res.status(502).json({ error: error.message.startsWith("GitHub") ? error.message : "Couldn't save the collectible. Check the Errors log." });
};

app.post("/api/users/:userId/dex/save", apiLimiter, jsonBody("8mb"), verifySignature, requireOwner, async (req, res) => {
    try {
        const { dex, originalName, name, details, image, shift, previousAlt, previousUntil, artType } = req.body || {};
        if (image !== undefined && image !== null && typeof image !== "string") return res.status(400).json({ error: "Invalid image" });
        const result = await dexEditor.saveEntry({
            dex,
            originalName: originalName || null,
            name,
            details: details && typeof details === "object" ? details : {},
            image: image ? Buffer.from(image, "base64") : null,
            shift: shift === "same" || shift === "higher" ? shift : null,
            previousAlt: typeof previousAlt === "string" ? previousAlt : "",
            previousUntil: typeof previousUntil === "string" ? previousUntil : "",
            artType: typeof artType === "string" ? artType : "new",
            actor: "website",
        });
        res.status(200).json(result);
    } catch (error) {
        dexEditorError(res, error);
    }
});

// Ballsdex frame art: which collectibles have one, and putting the original back
app.post("/api/users/:userId/dex/frames", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json(await dexEditor.listFrames({ dex: req.body?.dex }));
    } catch (error) {
        dexEditorError(res, error);
    }
});

app.post("/api/users/:userId/dex/restore", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        const { dex, name, previousAlt, previousUntil } = req.body || {};
        res.status(200).json(
            await dexEditor.restoreFrameArt({
                dex,
                name,
                previousAlt: typeof previousAlt === "string" ? previousAlt : "",
                previousUntil: typeof previousUntil === "string" ? previousUntil : "",
                actor: "website",
            }),
        );
    } catch (error) {
        dexEditorError(res, error);
    }
});

app.post("/api/users/:userId/dex/delete", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json(await dexEditor.deleteEntry({ dex: req.body?.dex, name: req.body?.name, actor: "website" }));
    } catch (error) {
        dexEditorError(res, error);
    }
});

app.post("/api/users/:userId/admin/refresh-data", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        await client.fetchHashes();
        specials.refreshOfficial(true).catch(() => {});
        client?.logGeneral?.("Dex data refreshed from the website (owner)");
        res.status(200).json({ success: true, lastDataRefresh: client.lastDataRefresh || null });
    } catch (error) {
        client?.logError?.("Manual dex data refresh failed", error);
        res.status(502).json({ error: "Couldn't refresh the dex data. Check the Errors log." });
    }
});

// Supported dexes (owner, Moderation -> Dexes): list, add, turn on/off, settings, delete; committed to the website repo
const dexListError = (res, error, what) => {
    if (error.status) return res.status(error.status).json({ error: error.message });
    client?.logError?.(what, error);
    return res.status(502).json({ error: error.message.startsWith("GitHub") ? error.message : `${what}. Check the Errors log.` });
};

app.get("/api/users/:userId/admin/dexes", apiLimiter, verifySignature, requireOwner, (req, res) => {
    res.status(200).json(dexes.overview(client));
});

app.post("/api/users/:userId/admin/dexes/add", apiLimiter, jsonBody("4mb"), verifySignature, requireOwner, async (req, res) => {
    try {
        const { name, botId, key, waves, enabled, icon, announce } = req.body || {};
        if (icon !== undefined && icon !== null && typeof icon !== "string") return res.status(400).json({ error: "Invalid icon" });
        await dexes.addDex({ name, botId, key, waves: waves === true, enabled: enabled === true, icon: icon ? Buffer.from(icon, "base64") : null, announce: announce !== false });
        client?.log?.("SYSTEM", `🧩 Owner added the dex ${name} (${enabled === true ? "on" : "off"})`);
        res.status(200).json({ success: true, ...dexes.overview(client) });
    } catch (error) {
        dexListError(res, error, "Couldn't add the dex");
    }
});

app.post("/api/users/:userId/admin/dexes/update", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        const { name, enabled, waves, incomplete, catchPhrases, catchIgnore, announce } = req.body || {};
        if (typeof name !== "string") return res.status(400).json({ error: "Invalid dex" });
        const input = { announce: announce !== false };
        if (typeof enabled === "boolean") input.enabled = enabled;
        if (typeof waves === "boolean") input.waves = waves;
        if (typeof incomplete === "boolean") input.incomplete = incomplete;
        if (Array.isArray(catchPhrases)) input.catchPhrases = catchPhrases;
        if (Array.isArray(catchIgnore)) input.catchIgnore = catchIgnore;
        await dexes.updateDex(name, input);
        if (input.enabled !== undefined) client?.log?.("SYSTEM", `🧩 Owner turned the dex ${name} ${input.enabled ? "on" : "off"}`);
        res.status(200).json({ success: true, ...dexes.overview(client) });
    } catch (error) {
        dexListError(res, error, "Couldn't save the dex");
    }
});

app.post("/api/users/:userId/admin/dexes/delete", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        const { name, confirm, announce, reason } = req.body || {};
        if (typeof name !== "string" || confirm !== name) return res.status(400).json({ error: "Type the dex name to confirm." });
        const result = await dexes.deleteDex(name, { announce: announce !== false, reason: typeof reason === "string" ? reason.trim().slice(0, 200) : "" });
        client?.log?.("SYSTEM", `🗑️ Owner deleted the dex ${name} (${result.removedFiles} files)`);
        res.status(200).json({ success: true, removedFiles: result.removedFiles, ...dexes.overview(client) });
    } catch (error) {
        dexListError(res, error, "Couldn't delete the dex");
    }
});

// Website deploys (owner, Moderation -> Deploy): dex changes wait here until the owner presses Deploy (see utils/deploy.js)
app.get("/api/users/:userId/admin/deploy", apiLimiter, verifySignature, requireOwner, (req, res) => {
    try {
        res.status(200).json(deploy.status());
    } catch (error) {
        client?.logError?.("Couldn't read the deploy list", error);
        res.status(500).json({ error: "Couldn't read the deploy list. Check the Errors log." });
    }
});

// Database and disk usage (owner, Moderation -> Resources): real numbers only, see utils/resources.js
// Website users (everyone who logged in with Discord): registered at login, owner panel with block / unblock
app.post("/api/users/:userId/login", apiLimiter, verifySignature, async (req, res) => {
    try {
        await siteUsers.recordLogin(req.params.userId, req.body || {});
        res.status(200).json({ success: true });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
        console.error("[API] Login record failed:", error.message);
        res.status(503).json({ error: "Account check is unavailable right now. Try again in a moment." });
    }
});

// Lets website functions that don't call a /api/users route (server settings) ask whether the account is blocked
app.get("/api/users/:userId/access", apiLimiter, verifySignature, (req, res) => res.status(200).json({ ok: true }));

const siteUserError = (res, error, what) => {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    client?.logError?.(what, error);
    res.status(503).json({ error: "User storage is unavailable right now. Try again later." });
};

app.get("/api/users/:userId/admin/users", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json(await siteUsers.list(req.query));
    } catch (error) {
        siteUserError(res, error, "Site users list failed");
    }
});

app.post("/api/users/:userId/admin/users/logout-inactive", apiLimiter, jsonBody("1kb"), verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json({ success: true, ...(await siteUsers.logoutInactive(req.params.userId, req.body?.days, req.body?.dryRun === true)) });
    } catch (error) {
        siteUserError(res, error, "Logging out inactive users failed");
    }
});

app.get("/api/users/:userId/admin/users/:targetId", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json(await siteUsers.detail(req.params.targetId));
    } catch (error) {
        siteUserError(res, error, "Site user detail failed");
    }
});

app.post("/api/users/:userId/admin/users/:targetId/block", apiLimiter, jsonBody("4kb"), verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json({ success: true, ...(await siteUsers.block(req.params.userId, req.params.targetId, req.body?.reason)) });
    } catch (error) {
        siteUserError(res, error, "Site user block failed");
    }
});

app.post("/api/users/:userId/admin/users/:targetId/unblock", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json({ success: true, ...(await siteUsers.unblock(req.params.userId, req.params.targetId)) });
    } catch (error) {
        siteUserError(res, error, "Site user unblock failed");
    }
});

app.get("/api/users/:userId/admin/resources", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json(await getResources());
    } catch (error) {
        client?.logError?.("Couldn't read the resource usage", error);
        res.status(500).json({ error: "Couldn't read the resource usage. Check the Errors log." });
    }
});

app.post("/api/users/:userId/admin/deploy", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        res.status(200).json({ success: true, ...(await deploy.trigger()) });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        client?.logError?.("Website deploy failed", error);
        res.status(502).json({ error: "The website didn't accept the deploy. Check the Errors log." });
    }
});

// Ballsdex specials (public list; the owner can edit aliases, prices and event details)
// Specials one Ballsdex ball can have (Spawn Arts ball popup)
app.get("/api/specials/ball/:ballId", generalLimiter, verifySignature, async (req, res) => {
    const ballId = Number(req.params.ballId);
    if (!Number.isInteger(ballId) || ballId < 1 || ballId > 1000000) return res.status(400).json({ error: "Invalid ball" });
    try {
        res.status(200).json(await specials.specialsForBall(ballId));
    } catch (error) {
        if (!error.ballsdexApi) client?.logError?.("Specials for a ball failed", error);
        res.status(503).json({ error: "Couldn't load the specials." });
    }
});
app.get("/api/specials", generalLimiter, verifySignature, async (req, res) => {
    try {
        res.status(200).json(await specials.getSpecials());
    } catch (error) {
        if (!error.ballsdexApi) client?.logError?.("Specials list failed", error);
        res.status(503).json({ error: error.ballsdexApi ? `Couldn't load the specials. ${error.message}` : "Couldn't load the specials." });
    }
});

app.get("/api/specials/:specialId/market", generalLimiter, verifySignature, async (req, res) => {
    try {
        res.status(200).json(await specials.getSpecialMarket(Number(req.params.specialId)));
    } catch (error) {
        if (error.status === 404 && !error.ballsdexApi) return res.status(404).json({ error: "Unknown special" });
        if (error.code === "RATE_LIMITED") return res.status(429).json({ error: `Couldn't load the market data. ${error.message}`, code: "RATE_LIMITED", retryAfterSec: error.retryAfterSec });
        if (!error.ballsdexApi) client?.logError?.("Special market data failed", error);
        res.status(503).json({ error: error.ballsdexApi ? `Couldn't load the market data. ${error.message}` : "Couldn't load the market data from Ballsdex. Try again later." });
    }
});

app.post("/api/users/:userId/specials/:specialId", apiLimiter, verifySignature, requireOwner, async (req, res) => {
    try {
        const id = Number(req.params.specialId);
        const fields = await specials.updateSpecial(req.params.userId, id, req.body || {});
        client?.logGeneral?.(`Special #${id} edited from the website: ${Object.keys(fields).join(", ") || "nothing"}`);
        res.status(200).json({ success: true, fields });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        client?.logError?.("Special edit failed", error);
        res.status(500).json({ error: "Couldn't save the special." });
    }
});

// Notifications (website history + per-type settings)
app.get("/api/users/:userId/notifications", apiLimiter, verifySignature, (req, res) => {
    const { userId } = req.params;
    notifications.markWebUser(userId);
    res.status(200).json({ ...notifications.getInbox(userId), types: notifications.publicTypes() });
});

app.post("/api/users/:userId/notifications/read", apiLimiter, verifySignature, (req, res) => {
    const { userId } = req.params;
    const ids = req.body?.all ? null : Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 100).map(String) : [];
    const unread = notifications.markRead(userId, ids);
    res.status(200).json({ success: true, unread });
});

app.post("/api/users/:userId/notifications/settings", apiLimiter, verifySignature, (req, res) => {
    const { userId } = req.params;
    const { type, enabled, dm } = req.body || {};
    if (!notifications.TYPES[type]) return res.status(400).json({ error: "Unknown notification type" });
    if ((enabled !== undefined && typeof enabled !== "boolean") || (dm !== undefined && typeof dm !== "boolean")) {
        return res.status(400).json({ error: "enabled and dm must be booleans" });
    }
    res.status(200).json({ success: true, settings: notifications.setSetting(userId, type, { enabled, dm }) });
});

// Contact form: suggestions / bug reports go to the owner's DMs (10 minute cooldown per user)
app.get("/api/users/:userId/contact", apiLimiter, verifySignature, (req, res) => {
    res.status(200).json({ cooldownMs: contact.cooldownLeft(req.params.userId), maxLength: contact.MAX_LENGTH, minLength: contact.MIN_LENGTH });
});

app.post("/api/users/:userId/contact", apiLimiter, verifySignature, async (req, res) => {
    try {
        const { type, message, discord } = req.body || {};
        const result = await contact.submit(req.params.userId, { type, message }, discord && typeof discord === "object" ? discord : {});
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        if (error instanceof contact.ContactError) {
            if (error.retryAfterMs) res.setHeader("Retry-After", Math.ceil(error.retryAfterMs / 1000));
            return res.status(error.status).json({ error: error.message, code: error.code, retryAfterMs: error.retryAfterMs });
        }
        client?.logError?.("Contact form", error);
        res.status(500).json({ error: "Couldn't send your message. Try again later." });
    }
});

// ---------------------------------------------------------------------------
// Public profiles (website /u/<id> and the Users tab). Private until the owner turns them on.
// ---------------------------------------------------------------------------

// Profile pages are read through the website's functions (a few shared IPs), so this limit is generous
const profileLimiter = createRateLimiter(600, 60 * 1000);

const profileError = (res, error, what) => {
    if (error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    client?.logError?.(what, error);
    res.status(500).json({ error: "Profiles are unavailable right now. Try again later." });
};

app.param("targetId", (req, res, next, targetId) => (/^\d{17,20}$/.test(targetId) ? next() : res.status(400).json({ error: "Invalid user ID" })));

// Search public profiles by Discord name (empty query: recently updated)
app.get("/api/profiles", profileLimiter, verifySignature, (req, res) => {
    try {
        res.status(200).json(profiles.searchProfiles(typeof req.query.q === "string" ? req.query.q : ""));
    } catch (error) {
        profileError(res, error, "Profile search failed");
    }
});

app.get("/api/profiles/:userId", profileLimiter, verifySignature, async (req, res) => {
    try {
        const profile = await profiles.getPublicProfile(req.params.userId);
        if (!profile) return res.status(404).json({ error: "This profile is private or doesn't exist.", code: "NOT_FOUND" });
        res.status(200).json({ profile });
    } catch (error) {
        profileError(res, error, "Profile read failed");
    }
});

// Own settings + own profile (also while it's private)
app.get("/api/users/:userId/profile", apiLimiter, verifySignature, async (req, res) => {
    try {
        const { userId } = req.params;
        res.status(200).json({ ...profiles.getSettings(userId), catchStats: catchStats.userSettings(userId), profile: await profiles.getPublicProfile(userId, { self: true }) });
    } catch (error) {
        profileError(res, error, "Profile settings read failed");
    }
});

app.post("/api/users/:userId/profile", apiLimiter, verifySignature, async (req, res) => {
    try {
        const { userId } = req.params;
        const { settings, discord, catchStats: catchInput } = req.body || {};
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) return res.status(400).json({ error: "Invalid settings" });
        const wasPublic = profiles.isPublic(userId);
        const result = await profiles.saveSettings(userId, settings, discord);
        // Catch stats privacy (public / tracking) is saved with the profile; tracking off deletes the data
        if (catchInput && typeof catchInput === "object") {
            const before = catchStats.userSettings(userId);
            await catchStats.setUserSettings(userId, { public: catchInput.public, tracking: catchInput.tracking });
            if (before.tracking && catchInput.tracking === false) client?.log?.("CATCH_STATS", `🔕 <@${userId}> opted out of Catch stats (website)`);
        }
        if (wasPublic !== profiles.isPublic(userId)) client?.log?.("PROFILES", `${profiles.isPublic(userId) ? "🌐" : "🔒"} <@${userId}> made their profile ${profiles.isPublic(userId) ? "public" : "private"}`);
        res.status(200).json({ ...result, catchStats: catchStats.userSettings(userId), profile: await profiles.getPublicProfile(userId, { self: true }) });
    } catch (error) {
        profileError(res, error, "Profile save failed");
    }
});

// Owner: hide a profile (bio etc. against the rules), show it again or clear its texts
app.post("/api/users/:userId/admin/profiles/:targetId", apiLimiter, verifySignature, requireOwner, (req, res) => {
    try {
        const result = profiles.moderate(req.params.targetId, req.body?.action);
        client?.log?.("PROFILES", `🛡️ Owner: ${req.body?.action} on the profile of <@${req.params.targetId}>`);
        res.status(200).json({ success: true, ...result });
    } catch (error) {
        profileError(res, error, "Profile moderation failed");
    }
});

// ---------------------------------------------------------------------------
// Catch stats (website: Bot -> Catch stats). Rankings list only users with public catch stats.
// ---------------------------------------------------------------------------

const catchError = (res, error, what) => {
    if (error.status) return res.status(error.status).json({ error: error.message });
    client?.logError?.(what, error);
    res.status(503).json({ error: "Catch stats are unavailable right now. Try again later." });
};

app.get("/api/catch-stats/leaderboard", profileLimiter, verifySignature, async (req, res) => {
    try {
        const period = Object.hasOwn(catchStats.PERIODS, req.query.period) ? req.query.period : "30d";
        res.status(200).json(await catchStats.leaderboard({ period, limit: 15 }));
    } catch (error) {
        catchError(res, error, "Catch leaderboard failed");
    }
});

// Catch stats settings of several servers (the website's server list); ids=1,2,3
app.get("/api/catch-stats/guilds", apiLimiter, verifySignature, (req, res) => {
    const ids = String(req.query.ids || "")
        .split(",")
        .filter((id) => /^\d{17,20}$/.test(id))
        .slice(0, 200);
    const configs = catchStats.guildConfigs(ids);
    for (const id of ids) configs[id].botPresent = Boolean(client?.guilds.cache.has(id));
    res.status(200).json({ configs });
});

// Admin check happens on the website (Discord says who administers the server)
app.post("/api/guilds/:guildId/catch-stats", apiLimiter, verifySignature, (req, res) => {
    const { guildId } = req.params;
    const guild = client?.guilds.cache.get(guildId);
    if (!guild) return res.status(404).json({ error: "BallIdentifier isn't on this server." });
    try {
        const { enabled, mode, lines, setupBy } = req.body || {};
        const before = catchStats.guildConfig(guildId).enabled;
        const config = catchStats.setGuildConfig(guildId, { enabled, mode, lines }, typeof setupBy === "string" ? setupBy.slice(0, 40) : null);
        if (before !== config.enabled) client?.log?.("CATCH_STATS", `${config.enabled ? "▶️" : "⏹️"} Catch stats ${config.enabled ? "on" : "off"} in ${guild.name} (${guildId}) by ${setupBy || "?"}`);
        res.status(200).json({ success: true, config });
    } catch (error) {
        catchError(res, error, "Catch stats config failed");
    }
});

app.get("/api/users/:userId/catch-stats", apiLimiter, verifySignature, async (req, res) => {
    try {
        res.status(200).json(await catchStats.getUserStats(req.params.userId));
    } catch (error) {
        catchError(res, error, "Catch stats read failed");
    }
});

app.post("/api/users/:userId/catch-stats/settings", apiLimiter, verifySignature, async (req, res) => {
    try {
        const { public: isPublic, tracking } = req.body || {};
        res.status(200).json({ success: true, settings: await catchStats.setUserSettings(req.params.userId, { public: isPublic, tracking }) });
    } catch (error) {
        catchError(res, error, "Catch stats settings failed");
    }
});

// Error handling middleware
app.use((err, req, res, next) => {
    console.error("[API] Server error:", err);
    res.status(500).json({ error: "Internal server error" });
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({ error: "Not found" });
});

// Start server
const startServer = () => {
    app.listen(PORT, () => {
        console.log(`[API] Listening on port ${PORT}`);
    });
};

module.exports = { app, startServer, initializeServer };
