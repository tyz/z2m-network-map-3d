/**
 * Zigbee2MQTT external extension: interactive 3D network map.
 *
 * The extension runs a small HTTP server that serves a Three.js powered 3D
 * graph of the Zigbee network. The topology itself is produced by Zigbee2MQTT's
 * built-in network map extension: this extension only asks for a scan over MQTT
 * (`bridge/request/networkmap`) and waits for `bridge/response/networkmap`.
 *
 * Configuration is read from `network-map-3d.config.json` next to this file.
 * Every option can also be set through environment variables:
 *
 *   NETWORK_MAP_3D_HOST, NETWORK_MAP_3D_PORT, NETWORK_MAP_3D_TOKEN,
 *   NETWORK_MAP_3D_CONFIG, NETWORK_MAP_3D_ROUTES
 */

import {createReadStream, existsSync, readFileSync, writeFileSync} from "node:fs";
import {stat as statFile} from "node:fs/promises";
import {createServer} from "node:http";
import path from "node:path";
import {fileURLToPath} from "node:url";

const VERSION = "1.0.0";
const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(EXT_DIR, "network-map-3d-web");
const CONFIG_FILE = process.env.NETWORK_MAP_3D_CONFIG ?? path.join(EXT_DIR, "network-map-3d.config.json");
const CACHE_FILE = path.join(EXT_DIR, "network-map-3d.cache.json");

const DEFAULT_CONFIG = {
    host: "0.0.0.0",
    port: 8099,
    // Optional shared secret. When set, the UI and the API require `?token=...`
    // (or an `x-auth-token` header). Leave empty to disable.
    token: "",
    // Ask for routing tables as well (`routes: true`). This makes the scan slower.
    routes: false,
    // Request a scan automatically when the UI is opened and no cached map exists.
    autoScan: true,
    // A full scan sleeps roughly one second per router, give it plenty of time.
    scanTimeoutMs: 10 * 60 * 1000,
    // Persist the last topology next to the extension so it survives restarts.
    cache: true,
};

const SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
};

function sendJson(response, status, body) {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
        "Cache-Control": "no-store",
    });
    response.end(payload);
}

function readConfig(logger) {
    const config = {...DEFAULT_CONFIG};

    if (existsSync(CONFIG_FILE)) {
        try {
            Object.assign(config, JSON.parse(readFileSync(CONFIG_FILE, "utf8")));
        } catch (error) {
            logger.error(`Network map 3D: could not read '${CONFIG_FILE}': ${error.message}`);
        }
    }

    const fromEnv = {
        host: process.env.NETWORK_MAP_3D_HOST,
        port: process.env.NETWORK_MAP_3D_PORT,
        token: process.env.NETWORK_MAP_3D_TOKEN,
        routes: process.env.NETWORK_MAP_3D_ROUTES,
    };

    if (fromEnv.host !== undefined) config.host = fromEnv.host;
    if (fromEnv.port !== undefined) config.port = Number(fromEnv.port);
    if (fromEnv.token !== undefined) config.token = fromEnv.token;
    if (fromEnv.routes !== undefined) config.routes = fromEnv.routes === "true" || fromEnv.routes === "1";

    config.port = Number(config.port);

    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
        logger.warn(`Network map 3D: invalid port '${config.port}', falling back to ${DEFAULT_CONFIG.port}`);
        config.port = DEFAULT_CONFIG.port;
    }

    config.token = typeof config.token === "string" ? config.token : "";
    config.routes = Boolean(config.routes);
    config.autoScan = config.autoScan !== false;
    config.cache = config.cache !== false;
    config.scanTimeoutMs = Number(config.scanTimeoutMs) > 0 ? Number(config.scanTimeoutMs) : DEFAULT_CONFIG.scanTimeoutMs;

    return config;
}

const STATEFUL_EXPOSES = new Set(["light", "switch", "fan"]);
const DEFAULT_BRIGHTNESS_MAX = 254;
const STATE_FLUSH_MS = 300;
const SSE_HEARTBEAT_MS = 20 * 1000;

function normalizeStateValue(value) {
    if (typeof value !== "string") {
        return undefined;
    }

    const normalized = value.toUpperCase();

    return normalized === "ON" || normalized === "OFF" ? normalized : undefined;
}

function brightnessPercent(value, max) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return undefined;
    }

    const range = typeof max === "number" && Number.isFinite(max) && max > 0 ? max : DEFAULT_BRIGHTNESS_MAX;
    const ratio = Math.min(1, Math.max(0, value / range));

    return Math.round(ratio * 100);
}

/**
 * Turn cached device state into the map's normalised on/off + brightness form.
 *
 * Brightness is reported as a percentage of the expose's `value_max` so the
 * browser does not need to know per-device ranges.
 *
 * @param {object | undefined} raw cached state object from Zigbee2MQTT
 * @param {Array<{stateProperty: string, brightnessProperty?: string, brightnessMax?: number}>} capabilities
 * @returns {{state: "ON" | "OFF", brightness?: number} | undefined} undefined when no state property is present
 */
export function extractState(raw, capabilities) {
    if (!raw || !Array.isArray(capabilities)) {
        return undefined;
    }

    let known = false;
    let on = false;
    let brightness;

    for (const capability of capabilities) {
        const state = normalizeStateValue(raw[capability.stateProperty]);

        if (!state) {
            continue;
        }

        known = true;

        if (state === "OFF") {
            continue;
        }

        on = true;
        const percent = brightnessPercent(raw[capability.brightnessProperty], capability.brightnessMax);

        if (percent !== undefined) {
            brightness = brightness === undefined ? percent : Math.max(brightness, percent);
        }
    }

    if (!known) {
        return undefined;
    }

    if (!on) {
        return {state: "OFF"};
    }

    return brightness === undefined ? {state: "ON"} : {state: "ON", brightness};
}

/**
 * Derive the controllable state features of a device.
 *
 * Only top-level `light`, `switch` and `fan` exposes with a `state` feature are
 * considered. Covers, locks, climate, binary sensors, groups and the
 * coordinator are deliberately excluded.
 *
 * @param {object | undefined} entity Zigbee2MQTT device
 * @returns {Array<{stateProperty: string, brightnessProperty?: string, brightnessMax?: number}> | undefined}
 */
export function capabilitiesFor(entity) {
    try {
        if (!entity?.isDevice?.() || entity.zh?.type === "Coordinator" || !entity.definition) {
            return undefined;
        }

        const exposes = entity.exposes();

        if (!Array.isArray(exposes)) {
            return undefined;
        }

        const capabilities = [];

        for (const expose of exposes) {
            if (!expose || !STATEFUL_EXPOSES.has(expose.type) || !Array.isArray(expose.features)) {
                continue;
            }

            const stateFeature = expose.features.find(
                (feature) => feature?.name === "state" && typeof feature.property === "string",
            );

            if (!stateFeature) {
                continue;
            }

            const capability = {stateProperty: stateFeature.property};
            const brightnessFeature = expose.features.find(
                (feature) => feature?.name === "brightness" && typeof feature.property === "string",
            );

            if (brightnessFeature) {
                capability.brightnessProperty = brightnessFeature.property;

                if (typeof brightnessFeature.value_max === "number") {
                    capability.brightnessMax = brightnessFeature.value_max;
                }
            }

            capabilities.push(capability);
        }

        return capabilities.length > 0 ? capabilities : undefined;
    } catch {
        return undefined;
    }
}

function statePropertiesFor(capabilities) {
    const properties = [];

    for (const capability of capabilities) {
        properties.push(capability.stateProperty);

        if (capability.brightnessProperty) {
            properties.push(capability.brightnessProperty);
        }
    }

    return properties;
}

export default class NetworkMap3D {
    constructor(zigbee, mqtt, state, publishEntityState, eventBus, enableDisableExtension, restartCallback, addExtension, settings, logger) {
        this.zigbee = zigbee;
        this.mqtt = mqtt;
        this.state = state;
        this.publishEntityState = publishEntityState;
        this.eventBus = eventBus;
        this.enableDisableExtension = enableDisableExtension;
        this.restartCallback = restartCallback;
        this.addExtension = addExtension;
        this.settings = settings;
        this.logger = logger;

        this.config = readConfig(logger);
        this.baseTopic = settings.get().mqtt.base_topic;
        this.server = undefined;
        this.pendingScans = new Map();
        this.scanPromise = undefined;
        this.transactionCounter = 0;
        this.cache = this.config.cache ? this.readCache() : undefined;
        this.devicesByIeee = new Map();
        this.sseClients = new Set();
        this.pendingStates = new Map();
        this.stateFlushTimer = undefined;
        this.sseHeartbeat = undefined;

        logger.info(`Loaded NetworkMap3D v${VERSION}`);
    }

    start() {
        if (!existsSync(path.join(WEB_DIR, "index.html"))) {
            this.logger.error(`Network map 3D: web assets are missing in '${WEB_DIR}', the UI will not be served.`);
        }

        this.eventBus.onMQTTMessagePublished(this, this.onMQTTMessagePublished);
        this.eventBus.onStateChange(this, this.onStateChange);
        this.rebuildDeviceMap();

        this.sseHeartbeat = setInterval(() => this.sendSseHeartbeat(), SSE_HEARTBEAT_MS);

        this.server = createServer((request, response) => {
            this.handleRequest(request, response).catch((error) => {
                this.logger.error(`Network map 3D: request '${request.url}' failed: ${error.message}`);

                if (response.writableEnded || response.destroyed) {
                    return;
                }

                if (!response.headersSent) {
                    sendJson(response, 500, {status: "error", error: "Internal server error"});
                } else {
                    response.destroy();
                }
            });
        });

        this.server.on("error", (error) => {
            this.logger.error(`Network map 3D: server error: ${error.message}`);
        });

        this.server.listen(this.config.port, this.config.host, () => {
            const host = this.config.host === "0.0.0.0" || this.config.host === "::" ? "localhost" : this.config.host;
            this.logger.info(`Network map 3D available at http://${host}:${this.config.port}/`);
        });
    }

    async stop() {
        this.eventBus.removeListeners(this);

        clearTimeout(this.stateFlushTimer);
        this.stateFlushTimer = undefined;
        clearInterval(this.sseHeartbeat);
        this.sseHeartbeat = undefined;

        for (const client of [...this.sseClients]) {
            if (client.writableEnded || client.destroyed) {
                continue;
            }

            try {
                client.end();
            } catch {
                // The connection may already be gone; there is nothing left to close.
            }
        }

        this.sseClients.clear();
        this.pendingStates.clear();

        for (const [transaction, pending] of this.pendingScans) {
            clearTimeout(pending.timer);
            pending.reject(new Error("Extension stopped"));
            this.pendingScans.delete(transaction);
        }

        const server = this.server;
        this.server = undefined;

        if (server) {
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    }

    onMQTTMessagePublished = (data) => {
        // The built-in network map extension publishes the response to this topic.
        if (!data.topic || data.topic !== `${this.baseTopic}/bridge/response/networkmap`) {
            return;
        }

        let message;

        try {
            message = JSON.parse(data.payload);
        } catch {
            return;
        }

        const transaction = message?.transaction;
        const pending = transaction ? this.pendingScans.get(transaction) : undefined;

        if (!pending) {
            return;
        }

        clearTimeout(pending.timer);
        this.pendingScans.delete(transaction);
        pending.resolve(message);
    };

    readCache() {
        try {
            if (!existsSync(CACHE_FILE)) {
                return undefined;
            }

            const parsed = JSON.parse(readFileSync(CACHE_FILE, "utf8"));

            if (parsed?.topology?.nodes && parsed?.topology?.links) {
                return parsed;
            }
        } catch (error) {
            this.logger.warn(`Network map 3D: could not read cache '${CACHE_FILE}': ${error.message}`);
        }

        return undefined;
    }

    writeCache(result) {
        if (!this.config.cache) {
            return;
        }

        try {
            writeFileSync(CACHE_FILE, JSON.stringify(result));
        } catch (error) {
            this.logger.warn(`Network map 3D: could not write cache '${CACHE_FILE}': ${error.message}`);
        }
    }

    /**
     * Resolve each topology node to its Zigbee2MQTT device and cache its capabilities.
     *
     * Definitions can resolve after startup, so this is called again after a scan
     * and lazily by the state API endpoints.
     */
    rebuildDeviceMap() {
        const devicesByIeee = new Map();

        for (const node of this.cache?.topology?.nodes ?? []) {
            if (!node?.ieeeAddr || node.type === "Coordinator") {
                continue;
            }

            let entity;

            try {
                entity = this.zigbee.resolveEntity(node.ieeeAddr);
            } catch (error) {
                this.logger.debug(`Network map 3D: could not resolve '${node.ieeeAddr}': ${error.message}`);
                continue;
            }

            if (!entity?.isDevice?.()) {
                continue;
            }

            const capabilities = capabilitiesFor(entity);

            if (!capabilities) {
                continue;
            }

            devicesByIeee.set(entity.ID, {entity, capabilities});
        }

        this.devicesByIeee = devicesByIeee;
    }

    readDeviceState(entry, source) {
        return extractState(source ?? this.state.get(entry.entity), entry.capabilities);
    }

    buildStateSnapshot() {
        const states = {};

        for (const ieee of [...this.devicesByIeee.keys()].sort()) {
            const state = this.readDeviceState(this.devicesByIeee.get(ieee));

            if (state) {
                states[ieee] = state;
            }
        }

        return {at: new Date().toISOString(), states};
    }

    onStateChange = (data) => {
        const entity = data?.entity;

        if (!entity?.isDevice?.()) {
            return;
        }

        const entry = this.devicesByIeee.get(entity.ID);

        if (!entry) {
            return;
        }

        const update = data.update ?? {};

        if (!statePropertiesFor(entry.capabilities).some((property) => Object.hasOwn(update, property))) {
            return;
        }

        const state = this.readDeviceState(entry, data.to);

        if (!state) {
            return;
        }

        this.pendingStates.set(entity.ID, state);
        this.scheduleStateFlush();
    };

    scheduleStateFlush() {
        if (this.stateFlushTimer !== undefined) {
            return;
        }

        this.stateFlushTimer = setTimeout(() => {
            this.stateFlushTimer = undefined;
            this.flushPendingStates();
        }, STATE_FLUSH_MS);
    }

    flushPendingStates() {
        if (this.pendingStates.size === 0) {
            return;
        }

        const states = {};

        for (const ieee of [...this.pendingStates.keys()].sort()) {
            states[ieee] = this.pendingStates.get(ieee);
        }

        this.pendingStates.clear();
        this.broadcastSse("states", {at: new Date().toISOString(), states});
    }

    writeSse(client, payload) {
        if (client.writableEnded || client.destroyed) {
            return false;
        }

        try {
            client.write(payload);
            return true;
        } catch {
            return false;
        }
    }

    broadcastSse(event, data) {
        if (this.sseClients.size === 0) {
            return;
        }

        const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

        for (const client of [...this.sseClients]) {
            if (!this.writeSse(client, payload)) {
                this.sseClients.delete(client);
            }
        }
    }

    sendSseHeartbeat() {
        for (const client of [...this.sseClients]) {
            if (!this.writeSse(client, ": ping\n\n")) {
                this.sseClients.delete(client);
            }
        }
    }

    handleSse(response) {
        this.rebuildDeviceMap();

        if (response.writableEnded || response.destroyed) {
            return;
        }

        response.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        });
        response.write("retry: 3000\n\n");
        response.write(`event: snapshot\ndata: ${JSON.stringify(this.buildStateSnapshot())}\n\n`);
        this.sseClients.add(response);
        response.on("close", () => this.sseClients.delete(response));
    }

    /**
     * Ask the built-in network map extension for a fresh scan and wait for its response.
     */
    async requestScan(routes) {
        const transaction = `network-map-3d-${Date.now()}-${++this.transactionCounter}`;

        const responsePromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingScans.delete(transaction);
                reject(new Error(`Network scan timed out after ${Math.round(this.config.scanTimeoutMs / 1000)} seconds`));
            }, this.config.scanTimeoutMs);

            this.pendingScans.set(transaction, {resolve, reject, timer});
        });

        try {
            // Zigbee2MQTT defaults skipReceive to true, which filters this locally published
            // request out of Mqtt.onMessage; the built-in NetworkMap extension listens there.
            await this.mqtt.publish("bridge/request/networkmap", JSON.stringify({type: "raw", routes, transaction}), {skipReceive: false});
        } catch (error) {
            const pending = this.pendingScans.get(transaction);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingScans.delete(transaction);
            }
            throw error;
        }

        const response = await responsePromise;

        if (response.status !== "ok") {
            throw new Error(response.error || "Network scan failed");
        }

        return {
            scannedAt: new Date().toISOString(),
            routes: Boolean(response.data?.routes),
            topology: response.data?.value,
        };
    }

    /**
     * Run a scan, deduplicating concurrent requests so the mesh is only scanned once.
     */
    scan(routes) {
        if (this.scanPromise) {
            return this.scanPromise;
        }

        this.scanPromise = (async () => {
            this.logger.info(`Network map 3D: starting network scan (routes: ${routes})`);
            const result = await this.requestScan(routes);

            if (!result.topology?.nodes) {
                throw new Error("Network scan returned no topology");
            }

            this.cache = result;
            this.writeCache(result);
            this.rebuildDeviceMap();
            this.broadcastSse("snapshot", this.buildStateSnapshot());
            this.logger.info(`Network map 3D: scan finished (${result.topology.nodes.length} nodes, ${result.topology.links.length} links)`);

            return result;
        })().finally(() => {
            this.scanPromise = undefined;
        });

        return this.scanPromise;
    }

    isAuthorized(request, url) {
        if (!this.config.token) {
            return true;
        }

        const token = request.headers["x-auth-token"] ?? url.searchParams.get("token");

        return token === this.config.token;
    }

    async readJsonBody(request) {
        if (request.method !== "POST" || !request.headers["content-type"]?.includes("application/json")) {
            return {};
        }

        let body = "";

        for await (const chunk of request) {
            body += chunk;

            if (body.length > 64 * 1024) {
                throw new Error("Request body too large");
            }
        }

        if (!body.trim()) {
            return {};
        }

        return JSON.parse(body);
    }

    async handleRequest(request, response) {
        const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

        if (url.pathname.startsWith("/api/")) {
            if (!this.isAuthorized(request, url)) {
                sendJson(response, 401, {status: "error", error: "Unauthorized"});
                return;
            }

            await this.handleApi(request, response, url);
            return;
        }

        if (request.method !== "GET" && request.method !== "HEAD") {
            sendJson(response, 405, {status: "error", error: "Method not allowed"});
            return;
        }

        await this.serveStatic(request, response, url.pathname);
    }

    async handleApi(request, response, url) {
        if (url.pathname === "/api/health") {
            sendJson(response, 200, {status: "ok", version: VERSION});
            return;
        }

        if (url.pathname === "/api/events") {
            if (request.method !== "GET") {
                sendJson(response, 405, {status: "error", error: "Method not allowed"});
                return;
            }

            this.handleSse(response);
            return;
        }

        if (url.pathname === "/api/state") {
            if (request.method !== "GET") {
                sendJson(response, 405, {status: "error", error: "Method not allowed"});
                return;
            }

            this.rebuildDeviceMap();
            sendJson(response, 200, {status: "ok", ...this.buildStateSnapshot()});
            return;
        }

        if (url.pathname === "/api/config" && request.method === "GET") {
            sendJson(response, 200, {
                status: "ok",
                version: VERSION,
                autoScan: this.config.autoScan,
                routesDefault: this.config.routes,
                hasTopology: Boolean(this.cache),
                scanning: Boolean(this.scanPromise),
                scannedAt: this.cache?.scannedAt,
                deviceCount: this.cache?.topology?.nodes?.length,
            });
            return;
        }

        if (url.pathname === "/api/topology" && request.method === "GET") {
            if (!this.cache) {
                sendJson(response, 200, {status: "empty", scanning: Boolean(this.scanPromise)});
                return;
            }

            sendJson(response, 200, {
                status: "ok",
                cached: true,
                scanning: Boolean(this.scanPromise),
                scannedAt: this.cache.scannedAt,
                routes: this.cache.routes,
                topology: this.cache.topology,
            });
            return;
        }

        if (url.pathname === "/api/scan" && request.method === "POST") {
            let body;

            try {
                body = await this.readJsonBody(request);
            } catch (error) {
                sendJson(response, 400, {status: "error", error: error.message});
                return;
            }

            const routes = typeof body.routes === "boolean" ? body.routes : this.config.routes;

            try {
                const result = await this.scan(routes);
                sendJson(response, 200, {status: "ok", cached: false, scannedAt: result.scannedAt, routes: result.routes, topology: result.topology});
            } catch (error) {
                this.logger.error(`Network map 3D: scan failed: ${error.message}`);
                sendJson(response, 502, {status: "error", error: error.message});
            }
            return;
        }

        sendJson(response, 404, {status: "error", error: "Unknown API endpoint"});
    }

    async serveStatic(request, response, pathname) {
        let relativePath;

        try {
            relativePath = decodeURIComponent(pathname);
        } catch {
            sendJson(response, 400, {status: "error", error: "Invalid URL"});
            return;
        }

        if (relativePath === "/") {
            relativePath = "/index.html";
        }

        const filePath = path.normalize(path.join(WEB_DIR, relativePath));

        if (filePath !== WEB_DIR && !filePath.startsWith(`${WEB_DIR}${path.sep}`)) {
            sendJson(response, 403, {status: "error", error: "Forbidden"});
            return;
        }

        let stats;

        try {
            stats = await statFile(filePath);
        } catch {
            sendJson(response, 404, {status: "error", error: "Not found"});
            return;
        }

        if (!stats.isFile()) {
            sendJson(response, 404, {status: "error", error: "Not found"});
            return;
        }

        const extension = path.extname(filePath).toLowerCase();
        const isHtml = extension === ".html";
        const isVendor = filePath.includes(`${path.sep}vendor${path.sep}`);
        const cacheControl = isHtml ? "no-store" : isVendor ? "public, max-age=31536000, immutable" : "no-cache";

        response.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": MIME_TYPES[extension] ?? "application/octet-stream",
            "Content-Length": stats.size,
            "Cache-Control": cacheControl,
        });

        if (request.method === "HEAD") {
            response.end();
            return;
        }

        createReadStream(filePath)
            .on("error", () => response.destroy())
            .pipe(response);
    }
}
