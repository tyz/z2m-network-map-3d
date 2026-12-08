import assert from "node:assert/strict";
import {once} from "node:events";
import http from "node:http";
import test from "node:test";

import NetworkMap3D from "../network-map-3d.mjs";

const IEEE = "0x00158d0000000003";

function parseFrame(raw) {
    const frame = {event: "message", data: ""};
    const data = [];

    for (const line of raw.split("\n")) {
        if (line.startsWith(":")) {
            continue;
        }

        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);

        if (value.startsWith(" ")) {
            value = value.slice(1);
        }

        if (field === "event") {
            frame.event = value;
        } else if (field === "data") {
            data.push(value);
        } else if (field === "retry") {
            frame.retry = Number(value);
        }
    }

    frame.data = data.join("\n");

    return frame;
}

class EventStream {
    constructor(port) {
        this.frames = [];
        this.buffer = "";
        this.waiters = [];
        this.request = http.get({host: "127.0.0.1", port, path: "/api/events"});
        this.responsePromise = new Promise((resolve, reject) => {
            this.request.on("error", reject);
            this.request.once("response", (response) => {
                response.setEncoding("utf8");
                response.on("error", () => {});
                response.on("data", (chunk) => this.receive(chunk));
                this.response = response;
                resolve(response);
            });
        });
    }

    receive(chunk) {
        this.buffer += chunk;

        for (;;) {
            const boundary = this.buffer.indexOf("\n\n");

            if (boundary === -1) {
                return;
            }

            const raw = this.buffer.slice(0, boundary);
            this.buffer = this.buffer.slice(boundary + 2);
            this.frames.push(parseFrame(raw));
            this.settle();
        }
    }

    settle() {
        this.waiters = this.waiters.filter((waiter) => {
            const frame = this.frames.find((candidate) => waiter.match(candidate));

            if (!frame) {
                return true;
            }

            waiter.finish(frame);
            return false;
        });
    }

    waitForFrame(match, description, timeoutMs = 3000) {
        const existing = this.frames.find(match);

        if (existing) {
            return Promise.resolve(existing);
        }

        return new Promise((resolve, reject) => {
            const waiter = {match};
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
                reject(new Error(`Timed out waiting for ${description}`));
            }, timeoutMs);

            waiter.finish = (frame) => {
                clearTimeout(timer);
                resolve(frame);
            };
            this.waiters.push(waiter);
        });
    }

    waitForEvent(event, timeoutMs = 3000) {
        return this.waitForFrame((frame) => frame.event === event, `SSE event '${event}'`, timeoutMs);
    }

    destroy() {
        this.request.destroy();
        this.response?.destroy();
    }
}

function getJson(port, path) {
    return new Promise((resolve, reject) => {
        const request = http.get({host: "127.0.0.1", port, path, agent: false}, (response) => {
            let body = "";

            response.setEncoding("utf8");
            response.on("data", (chunk) => {
                body += chunk;
            });
            response.on("end", () => {
                try {
                    resolve({statusCode: response.statusCode, body: JSON.parse(body)});
                } catch (error) {
                    reject(error);
                }
            });
        });

        request.on("error", reject);
    });
}

function createExtension({availabilityEnabled = false, lastSeen = Date.now(), entityOptions = {}, cachedState = {state: "ON", brightness: 127}} = {}) {
    const entity = {
        ID: IEEE,
        name: "lamp",
        options: entityOptions,
        zh: {type: "Router", lastSeen},
        definition: {},
        isDevice: () => true,
        exposes: () => [
            {
                type: "light",
                features: [
                    {name: "state", property: "state"},
                    {name: "brightness", property: "brightness", value_max: 254},
                ],
            },
        ],
    };
    const settings = {
        get: () => ({
            mqtt: {base_topic: "zigbee2mqtt"},
            availability: {enabled: availabilityEnabled, active: {timeout: 10}, passive: {timeout: 1500}},
        }),
    };
    const logger = {info() {}, debug() {}, warn() {}, error() {}};
    const eventBus = {
        stateChangeRegistration: undefined,
        mqttPublishedRegistration: undefined,
        removedListeners: [],
        onMQTTMessagePublished(key, callback) {
            this.mqttPublishedRegistration = {key, callback};
        },
        onStateChange(key, callback) {
            this.stateChangeRegistration = {key, callback};
        },
        removeListeners(key) {
            this.removedListeners.push(key);
        },
    };
    const zigbee = {
        resolveEntity: (identifier) => (identifier === IEEE || identifier === entity.name ? entity : undefined),
    };
    const state = {get: () => cachedState};
    const mqtt = {publish: async () => {}};
    const extension = new NetworkMap3D(
        zigbee,
        mqtt,
        state,
        () => {},
        eventBus,
        () => {},
        () => {},
        () => {},
        settings,
        logger,
    );

    extension.config.host = "127.0.0.1";
    extension.config.port = 0;
    extension.config.token = "";
    extension.cache = {
        scannedAt: new Date().toISOString(),
        routes: false,
        topology: {nodes: [{ieeeAddr: IEEE, type: "Router"}], links: []},
    };

    return {extension, entity, eventBus};
}

test("serves live state over SSE and cleans up on stop", {timeout: 10000}, async () => {
    const {extension, entity, eventBus} = createExtension();
    let stream;
    let stopped = false;

    try {
        extension.start();
        await once(extension.server, "listening");
        const port = extension.server.address().port;

        assert.ok(port > 0);

        const registration = eventBus.stateChangeRegistration;

        assert.ok(registration);
        assert.equal(registration.key, extension);
        assert.equal(registration.callback, extension.onStateChange);

        stream = new EventStream(port);
        const response = await stream.responsePromise;

        assert.equal(response.statusCode, 200);
        assert.match(response.headers["content-type"], /^text\/event-stream/);
        assert.match(String(response.headers["cache-control"]), /no-cache/);
        assert.equal(response.headers["x-accel-buffering"], "no");

        const snapshot = await stream.waitForEvent("snapshot");

        assert.ok(stream.frames.some((frame) => frame.retry === 3000));
        assert.deepEqual(JSON.parse(snapshot.data).states[IEEE], {state: "ON", brightness: 50});
        assert.equal(extension.sseClients.size, 1);

        const stateEndpoint = await getJson(port, "/api/state");

        assert.equal(stateEndpoint.statusCode, 200);
        assert.deepEqual(stateEndpoint.body.states[IEEE], {state: "ON", brightness: 50});

        registration.callback.call(extension, {entity, to: {state: "OFF"}, update: {state: "OFF"}});

        const states = await stream.waitForEvent("states");

        assert.deepEqual(JSON.parse(states.data).states[IEEE], {state: "OFF"});
        assert.ok(stream.frames.indexOf(snapshot) < stream.frames.indexOf(states));

        await extension.stop();
        stopped = true;

        assert.equal(extension.sseClients.size, 0);
        assert.equal(extension.stateFlushTimer, undefined);
        assert.equal(extension.sseHeartbeat, undefined);
        assert.ok(eventBus.removedListeners.includes(extension));
    } finally {
        if (!stopped) {
            await extension.stop();
        }

        stream?.destroy();
    }
});

test("seeds a stale device as off when availability is enabled", {timeout: 10000}, async () => {
    const {extension} = createExtension({
        availabilityEnabled: true,
        lastSeen: Date.now() - 60 * 60 * 1000,
        cachedState: {state: "ON", brightness: 200},
    });
    let stream;

    try {
        extension.start();
        await once(extension.server, "listening");
        const port = extension.server.address().port;

        stream = new EventStream(port);
        await stream.responsePromise;

        const snapshot = await stream.waitForEvent("snapshot");

        assert.deepEqual(JSON.parse(snapshot.data).states[IEEE], {state: "OFF"});

        const stateEndpoint = await getJson(port, "/api/state");

        assert.equal(stateEndpoint.statusCode, 200);
        assert.deepEqual(stateEndpoint.body.states[IEEE], {state: "OFF"});
    } finally {
        await extension.stop();
        stream?.destroy();
    }
});

test("applies live availability messages to the SSE state stream", {timeout: 10000}, async () => {
    const {extension, eventBus} = createExtension({availabilityEnabled: true});
    let stream;

    try {
        extension.start();
        await once(extension.server, "listening");
        const port = extension.server.address().port;

        const registration = eventBus.mqttPublishedRegistration;

        assert.ok(registration);
        assert.equal(registration.key, extension);

        stream = new EventStream(port);
        await stream.responsePromise;
        await stream.waitForEvent("snapshot");

        registration.callback({
            topic: "zigbee2mqtt/lamp/availability",
            payload: JSON.stringify({state: "offline"}),
        });

        const offFrame = await stream.waitForFrame(
            (frame) => frame.event === "states" && JSON.parse(frame.data).states[IEEE]?.state === "OFF",
            "offline state",
        );

        assert.deepEqual(JSON.parse(offFrame.data).states[IEEE], {state: "OFF"});

        registration.callback({
            topic: "zigbee2mqtt/lamp/availability",
            payload: JSON.stringify({state: "online"}),
        });

        const onFrame = await stream.waitForFrame(
            (frame) => frame.event === "states" && JSON.parse(frame.data).states[IEEE]?.state === "ON",
            "online state",
        );

        assert.deepEqual(JSON.parse(onFrame.data).states[IEEE], {state: "ON", brightness: 50});
    } finally {
        await extension.stop();
        stream?.destroy();
    }
});
