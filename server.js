const express = require("express");

const app = express();

// ==========================================
// CORS CONFIGURATION
// ==========================================

app.use((req, res, next) => {

    res.setHeader(
        "Access-Control-Allow-Origin",
        "https://conreskate.github.io"
    );

    res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, OPTIONS"
    );

    res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type"
    );

    if (req.method === "OPTIONS") {
        return res.sendStatus(204);
    }

    next();

});

// ==========================================
// INCOMING REQUEST LOGGING
// ==========================================

app.use((req, res, next) => {

    console.log(
        "[HTTP]",
        req.method,
        req.originalUrl,
        "Origin:",
        req.headers.origin || "None"
    );

    next();

});

// ==========================================
// HEALTH CHECK ENDPOINTS
// ==========================================

app.get("/", (req, res) => {

    res.json({
        success: true,
        message: "Webex Chat API is running."
    });

});

app.get("/health", (req, res) => {

    res.json({
        status: "healthy",
        timestamp: new Date().toISOString()
    });

});

// ==========================================
// WEBEX API SETTINGS
// ==========================================

const WEBEX_TOKEN = process.env.WEBEX_TOKEN;
const WEBEX_ORG_ID = process.env.WEBEX_ORG_ID;
const WEBEX_TEAM_ID = process.env.WEBEX_TEAM_ID;
const WEBEX_SEARCH_URL = process.env.WEBEX_SEARCH_URL;

// ==========================================
// APPLICATION SETTINGS
// ==========================================

const PORT = process.env.PORT || 3000;

const LOOKBACK_HOURS = 24;
const MIN_CHAT_AGENTS = 1;
const API_TIMEOUT = 10000;
const CACHE_DURATION = 30000;

// ==========================================
// SHARED API RESPONSE CACHE
// ==========================================

let cachedResult = null;
let cacheTimestamp = 0;
let pendingRequest = null;

// ==========================================
// WEBEX CONTACT CENTER GRAPHQL QUERY
// ==========================================

async function getChatAgentStatus() {

    // Validate server configuration.
    if (
        !WEBEX_TOKEN ||
        !WEBEX_ORG_ID ||
        !WEBEX_TEAM_ID ||
        !WEBEX_SEARCH_URL
    ) {

        throw new Error(
            "Missing Webex environment variables."
        );

    }

    // ======================================
    // REPLACEMENT FOR POSTMAN PRE-REQUEST
    // ======================================

    const to_time = Date.now();

    const from_time =
        to_time - (LOOKBACK_HOURS * 60 * 60 * 1000);

    // ======================================
    // GRAPHQL QUERY
    // ======================================

    const query = `
    {
        agentSession(
            from: ${from_time}
            to: ${to_time}
            filter: {
                and: [
                    {
                        teamId: {
                            equals: ${JSON.stringify(WEBEX_TEAM_ID)}
                        }
                    }
                    {
                        isActive: {
                            equals: true
                        }
                    }
                ]
            }
            aggregations: [
                {
                    field: "agentId"
                    type: cardinality
                    name: "loggedInChat"
                    filter: {
                        channelInfo: {
                            channelType: {
                                equals: "chat"
                            }
                        }
                    }
                }
            ]
        ) {
            agentSessions {
                aggregation {
                    name
                    value
                }
            }
        }
    }
    `;

    // ======================================
    // BUILD WEBEX API URL
    // ======================================

    const url = new URL(WEBEX_SEARCH_URL);

    url.searchParams.set(
        "orgId",
        WEBEX_ORG_ID
    );

    // ======================================
    // EXECUTE WEBEX API REQUEST
    // ======================================

    console.log(
        "[WEBEX] Requesting chat agent status..."
    );

    const response = await fetch(
        url,
        {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${WEBEX_TOKEN}`,
                "Content-Type": "application/json",
                "Accept": "application/json"
            },
            body: JSON.stringify({
                query: query
            }),
            signal: AbortSignal.timeout(API_TIMEOUT)
        }
    );

    // ======================================
    // VALIDATE HTTP RESPONSE
    // ======================================

    if (!response.ok) {

        throw new Error(
            `Webex API returned HTTP ${response.status}`
        );

    }

    const result = await response.json();

    // ======================================
    // VALIDATE GRAPHQL RESPONSE
    // ======================================

    if (result.errors?.length) {

        throw new Error(
            JSON.stringify(result.errors)
        );

    }

    // ======================================
    // EXTRACT LOGGED-IN CHAT AGENT COUNT
    // ======================================

    const aggregations =
        result.data?.agentSession?.agentSessions
            ?.flatMap(
                session => session.aggregation || []
            );

    const rawAgentCount = aggregations?.find(
        item => item.name === "loggedInChat"
    )?.value;

    // Reject missing or invalid aggregation values.
    if (
        rawAgentCount == null ||
        (
            typeof rawAgentCount !== "number" &&
            typeof rawAgentCount !== "string"
        ) ||
        String(rawAgentCount).trim() === "" ||
        !Number.isInteger(Number(rawAgentCount)) ||
        Number(rawAgentCount) < 0
    ) {

        throw new Error(
            "Missing or invalid loggedInChat aggregation."
        );

    }

    const loggedInChat = Number(rawAgentCount);

    console.log(
        "[WEBEX] Logged-in chat agents:",
        loggedInChat
    );

    // ======================================
    // RETURN SIMPLIFIED RESPONSE
    // ======================================

    return {
        success: true,
        loggedInChat: loggedInChat,
        showChatWidget: loggedInChat >= MIN_CHAT_AGENTS,
        timestamp: new Date().toISOString()
    };
}

// ==========================================
// CACHED STATUS FUNCTION
// ==========================================

async function getCachedChatAgentStatus() {

    // Return cached data if it is still fresh.
    if (
        cachedResult &&
        Date.now() - cacheTimestamp < CACHE_DURATION
    ) {

        console.log(
            "[CACHE] Returning cached agent status."
        );

        return cachedResult;

    }

    // Reuse an existing API request if one is in progress.
    if (pendingRequest) {

        return pendingRequest;

    }

    pendingRequest = (async () => {

        try {

            cachedResult = await getChatAgentStatus();

        } catch (error) {

            console.error(
                "[WEBEX] API failure:",
                error.message
            );

            // FAIL-OPEN:
            // Unknown agent count must not hide the widget.
            cachedResult = {
                success: false,
                loggedInChat: null,
                showChatWidget: true,
                timestamp: new Date().toISOString()
            };

        } finally {

            cacheTimestamp = Date.now();
            pendingRequest = null;

        }

        return cachedResult;

    })();

    return pendingRequest;
}

// ==========================================
// BROWSER-FACING API ENDPOINT
// ==========================================

app.get("/api/chat-status", async (req, res) => {

    res.set("Cache-Control", "no-store");

    const result = await getCachedChatAgentStatus();

    res.status(
        result.success ? 200 : 502
    ).json(result);

});

// ==========================================
// START SERVER
// ==========================================

app.listen(PORT, () => {

    console.log(
        `Webex Contact Center Demo running on port ${PORT}`
    );

    console.log(
        `Website: http://localhost:${PORT}`
    );

    console.log(
        `Chat Status API: http://localhost:${PORT}/api/chat-status`
    );

});
