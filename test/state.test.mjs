import assert from "node:assert/strict";
import test from "node:test";

import NetworkMap3D, {capabilitiesFor, extractState} from "../network-map-3d.mjs";

const LIGHT_EXPOSE = {
    type: "light",
    features: [
        {name: "state", property: "state"},
        {name: "brightness", property: "brightness", value_max: 254},
    ],
};

const SWITCH_EXPOSE = {type: "switch", features: [{name: "state", property: "state"}]};
const FAN_EXPOSE = {type: "fan", features: [{name: "state", property: "state"}]};
const LIGHT_CAPABILITIES = [{stateProperty: "state", brightnessProperty: "brightness", brightnessMax: 254}];

function fakeEntity({id = "0x00158d0000000001", type = "Router", definition = {}, exposes = [LIGHT_EXPOSE], name = "lamp", options = {}, zh = {}} = {}) {
    return {
        ID: id,
        name,
        options,
        zh: {type, ...zh},
        definition,
        isDevice() {
            return true;
        },
        exposes() {
            return exposes;
        },
    };
}

test("extractState reports on with brightness as a percentage", () => {
    assert.deepEqual(extractState({state: "ON", brightness: 183}, LIGHT_CAPABILITIES), {state: "ON", brightness: 72});
});

test("extractState normalizes lower-case state values", () => {
    assert.deepEqual(extractState({state: "on"}, [{stateProperty: "state"}]), {state: "ON"});
});

test("extractState ignores brightness when the device is off", () => {
    assert.deepEqual(extractState({state: "OFF", brightness: 200}, LIGHT_CAPABILITIES), {state: "OFF"});
});

test("extractState treats an unknown state value as unknown", () => {
    assert.equal(extractState({state: "TOGGLE"}, [{stateProperty: "state"}]), undefined);
});

test("extractState keeps a zero brightness while on", () => {
    assert.deepEqual(extractState({state: "ON", brightness: 0}, LIGHT_CAPABILITIES), {state: "ON", brightness: 0});
});

test("extractState scales brightness by a custom value_max", () => {
    const capabilities = [{stateProperty: "state", brightnessProperty: "brightness", brightnessMax: 100}];

    assert.deepEqual(extractState({state: "ON", brightness: 50}, capabilities), {state: "ON", brightness: 50});
});

test("extractState clamps brightness above value_max", () => {
    const capabilities = [{stateProperty: "state", brightnessProperty: "brightness", brightnessMax: 100}];

    assert.deepEqual(extractState({state: "ON", brightness: 150}, capabilities), {state: "ON", brightness: 100});
});

test("extractState clamps negative brightness", () => {
    assert.deepEqual(extractState({state: "ON", brightness: -20}, LIGHT_CAPABILITIES), {state: "ON", brightness: 0});
});

test("extractState returns undefined when no state property is present", () => {
    assert.equal(extractState({brightness: 120}, LIGHT_CAPABILITIES), undefined);
    assert.equal(extractState({}, [{stateProperty: "state"}]), undefined);
    assert.equal(extractState(undefined, LIGHT_CAPABILITIES), undefined);
});

test("extractState reports on if any endpoint is on", () => {
    const capabilities = [
        {stateProperty: "state_left", brightnessProperty: "brightness_left", brightnessMax: 254},
        {stateProperty: "state_right", brightnessProperty: "brightness_right", brightnessMax: 254},
    ];
    const state = extractState(
        {state_left: "OFF", brightness_left: 200, state_right: "ON", brightness_right: 127},
        capabilities,
    );

    assert.deepEqual(state, {state: "ON", brightness: 50});
});

test("extractState uses the brightest endpoint that is on", () => {
    const capabilities = [
        {stateProperty: "state_a", brightnessProperty: "brightness_a", brightnessMax: 254},
        {stateProperty: "state_b", brightnessProperty: "brightness_b", brightnessMax: 254},
    ];
    const state = extractState({state_a: "ON", brightness_a: 40, state_b: "ON", brightness_b: 200}, capabilities);

    assert.deepEqual(state, {state: "ON", brightness: 79});
});

test("extractState keeps an on endpoint without brightness", () => {
    const capabilities = [
        {stateProperty: "state_a", brightnessProperty: "brightness_a", brightnessMax: 254},
        {stateProperty: "state_b", brightnessProperty: "brightness_b", brightnessMax: 254},
    ];

    assert.deepEqual(extractState({state_a: "OFF", brightness_a: 100, state_b: "ON"}, capabilities), {state: "ON"});
});

test("capabilitiesFor reads light, switch and fan exposes", () => {
    assert.deepEqual(capabilitiesFor(fakeEntity({exposes: [LIGHT_EXPOSE]})), [
        {stateProperty: "state", brightnessProperty: "brightness", brightnessMax: 254},
    ]);
    assert.deepEqual(capabilitiesFor(fakeEntity({exposes: [SWITCH_EXPOSE]})), [{stateProperty: "state"}]);
    assert.deepEqual(capabilitiesFor(fakeEntity({exposes: [FAN_EXPOSE]})), [{stateProperty: "state"}]);
});

test("capabilitiesFor creates one capability per endpoint expose", () => {
    const exposes = [
        {
            type: "light",
            endpoint: "left",
            features: [
                {name: "state", property: "state_left"},
                {name: "brightness", property: "brightness_left"},
            ],
        },
        {
            type: "light",
            endpoint: "right",
            features: [
                {name: "state", property: "state_right"},
                {name: "brightness", property: "brightness_right"},
            ],
        },
    ];

    assert.deepEqual(capabilitiesFor(fakeEntity({exposes})), [
        {stateProperty: "state_left", brightnessProperty: "brightness_left"},
        {stateProperty: "state_right", brightnessProperty: "brightness_right"},
    ]);
});

test("capabilitiesFor rejects covers, the coordinator and devices without a definition", () => {
    const cover = {type: "cover", features: [{name: "state", property: "state"}]};

    assert.equal(capabilitiesFor(fakeEntity({exposes: [cover]})), undefined);
    assert.equal(capabilitiesFor(fakeEntity({type: "Coordinator", exposes: [SWITCH_EXPOSE]})), undefined);
    assert.equal(capabilitiesFor(fakeEntity({definition: null, exposes: [SWITCH_EXPOSE]})), undefined);
});

test("capabilitiesFor rejects groups and devices whose exposes throw", () => {
    assert.equal(capabilitiesFor({isDevice: () => false}), undefined);
    assert.equal(
        capabilitiesFor({
            ID: "0x00158d0000000002",
            zh: {type: "Router"},
            definition: {},
            isDevice: () => true,
            exposes() {
                throw new Error("definition not resolved");
            },
        }),
        undefined,
    );
});

test("onStateChange reads the event payload instead of the filtered cache", () => {
    const ieee = "0x00158d0000000001";
    const entity = {ID: ieee, isDevice: () => true};
    const extension = new NetworkMap3D(
        {resolveEntity: () => undefined},
        {publish: async () => {}},
        {get: () => ({state: "OFF"})},
        () => {},
        {onMQTTMessagePublished() {}, onStateChange() {}, removeListeners() {}},
        () => {},
        () => {},
        () => {},
        {get: () => ({mqtt: {base_topic: "zigbee2mqtt"}})},
        {info() {}, debug() {}, warn() {}, error() {}},
    );

    extension.devicesByIeee.set(ieee, {
        entity,
        capabilities: [{stateProperty: "state", brightnessProperty: "brightness", brightnessMax: 254}],
    });

    try {
        extension.onStateChange({entity, to: {state: "ON", brightness: 127}, update: {state: "ON"}});
        assert.deepEqual(extension.pendingStates.get(ieee), {state: "ON", brightness: 50});
    } finally {
        clearTimeout(extension.stateFlushTimer);
        extension.stateFlushTimer = undefined;
        extension.pendingStates.clear();
    }
});

const CACHED_ON = {state: "ON", brightness: 200};

function createUnitExtension({entities, availability = {enabled: false}, cachedState = CACHED_ON}) {
    const resolveEntity = (identifier) =>
        entities.find((entity) => entity.ID === identifier || entity.name === identifier);
    const extension = new NetworkMap3D(
        {resolveEntity},
        {publish: async () => {}},
        {get: () => cachedState},
        () => {},
        {onMQTTMessagePublished() {}, onStateChange() {}, removeListeners() {}},
        () => {},
        () => {},
        () => {},
        {get: () => ({mqtt: {base_topic: "zigbee2mqtt"}, availability})},
        {info() {}, debug() {}, warn() {}, error() {}},
    );

    extension.cache = {
        scannedAt: new Date().toISOString(),
        routes: false,
        topology: {nodes: entities.map((entity) => ({ieeeAddr: entity.ID, type: entity.zh.type})), links: []},
    };
    extension.rebuildDeviceMap();

    return extension;
}

function dispose(extension) {
    clearTimeout(extension.stateFlushTimer);
    extension.stateFlushTimer = undefined;
    extension.pendingStates.clear();
}

function publishAvailability(extension, name, state) {
    extension.onMQTTMessagePublished({topic: `zigbee2mqtt/${name}/availability`, payload: JSON.stringify({state})});
}

test("availability seed marks stale devices offline and recent devices online", () => {
    const stale = fakeEntity({id: "0x00158d0000000001", zh: {lastSeen: Date.now() - 60 * 60 * 1000}});
    const recent = fakeEntity({id: "0x00158d0000000002", zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [stale, recent], availability: {enabled: true}});

    assert.equal(extension.availabilityByIeee.get(stale.ID), "offline");
    assert.equal(extension.availabilityByIeee.get(recent.ID), "online");
    assert.deepEqual(extension.buildStateSnapshot().states, {
        [stale.ID]: {state: "OFF"},
        [recent.ID]: {state: "ON", brightness: 79},
    });
});

test("availability seed honours active, passive and per-device timeouts", () => {
    const active = fakeEntity({id: "0x00158d0000000001", zh: {lastSeen: Date.now() - 20 * 60_000}});
    const mainsPowered = fakeEntity({
        id: "0x00158d0000000002",
        zh: {type: "EndDevice", powerSource: "Mains", lastSeen: Date.now() - 5 * 60_000},
    });
    const passive = fakeEntity({
        id: "0x00158d0000000003",
        zh: {type: "EndDevice", powerSource: "Battery", lastSeen: Date.now() - 20 * 60_000},
    });
    const shortOverride = fakeEntity({
        id: "0x00158d0000000004",
        zh: {type: "EndDevice", powerSource: "Battery", lastSeen: Date.now() - 20 * 60_000},
        options: {availability: {timeout: 5}},
    });
    const longOverride = fakeEntity({
        id: "0x00158d0000000005",
        zh: {type: "EndDevice", powerSource: "Battery", lastSeen: Date.now() - 1600 * 60_000},
        options: {availability: {timeout: 2000}},
    });
    const extension = createUnitExtension({
        entities: [active, mainsPowered, passive, shortOverride, longOverride],
        availability: {enabled: true, active: {timeout: 10}, passive: {timeout: 1500}},
    });

    assert.equal(extension.availabilityByIeee.get(active.ID), "offline");
    assert.equal(extension.availabilityByIeee.get(mainsPowered.ID), "online");
    assert.equal(extension.availabilityByIeee.get(passive.ID), "online");
    assert.equal(extension.availabilityByIeee.get(shortOverride.ID), "offline");
    assert.equal(extension.availabilityByIeee.get(longOverride.ID), "online");
});

test("availability seed uses the built-in timeouts when settings omit them", () => {
    const active = fakeEntity({id: "0x00158d0000000001", zh: {lastSeen: Date.now() - 11 * 60_000}});
    const passive = fakeEntity({
        id: "0x00158d0000000002",
        zh: {type: "EndDevice", powerSource: "Battery", lastSeen: Date.now() - 11 * 60_000},
    });
    const extension = createUnitExtension({entities: [active, passive], availability: {enabled: true}});

    assert.equal(extension.availabilityByIeee.get(active.ID), "offline");
    assert.equal(extension.availabilityByIeee.get(passive.ID), "online");
});

test("live availability offline forces off and online republishes the cached state", () => {
    const entity = fakeEntity({zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}});

    try {
        publishAvailability(extension, "lamp", "offline");
        assert.equal(extension.availabilityByIeee.get(entity.ID), "offline");
        assert.deepEqual(extension.pendingStates.get(entity.ID), {state: "OFF"});

        publishAvailability(extension, "lamp", "online");
        assert.equal(extension.availabilityByIeee.get(entity.ID), "online");
        assert.deepEqual(extension.pendingStates.get(entity.ID), {state: "ON", brightness: 79});
    } finally {
        dispose(extension);
    }
});

test("live availability online without a cached state clears the client entry", () => {
    const entity = fakeEntity({zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}, cachedState: {}});
    const frames = [];

    extension.broadcastSse = (event, data) => frames.push({event, data});

    try {
        publishAvailability(extension, "lamp", "offline");
        publishAvailability(extension, "lamp", "online");

        assert.equal(extension.pendingStates.get(entity.ID), null);
        assert.equal(extension.buildStateSnapshot().states[entity.ID], undefined);

        extension.flushPendingStates();

        assert.equal(frames.length, 1);
        assert.equal(frames[0].event, "states");
        assert.equal(frames[0].data.states[entity.ID], null);
    } finally {
        dispose(extension);
    }
});

test("live availability matches friendly names containing a slash", () => {
    const entity = fakeEntity({name: "kitchen/lamp", zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}});

    try {
        publishAvailability(extension, "kitchen/lamp", "offline");

        assert.equal(extension.availabilityByIeee.get(entity.ID), "offline");
    } finally {
        dispose(extension);
    }
});

test("live availability ignores malformed payloads, unknown states and unknown names", () => {
    const entity = fakeEntity({zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}});

    try {
        extension.onMQTTMessagePublished({topic: "zigbee2mqtt/lamp/availability", payload: "not json"});
        publishAvailability(extension, "lamp", "maybe");
        publishAvailability(extension, "other-lamp", "offline");

        assert.equal(extension.availabilityByIeee.get(entity.ID), "online");
        assert.equal(extension.pendingStates.size, 0);
    } finally {
        dispose(extension);
    }
});

test("availability is skipped when globally or per-device disabled", () => {
    const globallyDisabled = fakeEntity({id: "0x00158d0000000001", zh: {lastSeen: 0}});
    const perDeviceDisabled = fakeEntity({
        id: "0x00158d0000000002",
        zh: {lastSeen: 0},
        options: {availability: false},
    });
    const deviceDisabled = fakeEntity({
        id: "0x00158d0000000003",
        zh: {lastSeen: 0},
        options: {disabled: true, availability: true},
    });
    const perDeviceEnabled = fakeEntity({
        id: "0x00158d0000000004",
        zh: {lastSeen: 0},
        options: {availability: true},
    });
    const global = createUnitExtension({
        entities: [globallyDisabled, perDeviceDisabled, deviceDisabled],
        availability: {enabled: false},
    });

    assert.equal(global.availabilityByIeee.size, 0);
    assert.deepEqual(global.buildStateSnapshot().states[globallyDisabled.ID], {state: "ON", brightness: 79});

    const perDevice = createUnitExtension({
        entities: [perDeviceEnabled],
        availability: {enabled: false},
    });

    assert.equal(perDevice.availabilityByIeee.get(perDeviceEnabled.ID), "offline");
    assert.deepEqual(perDevice.buildStateSnapshot().states[perDeviceEnabled.ID], {state: "OFF"});
});

test("onStateChange reports off while the device is offline", () => {
    const entity = fakeEntity({zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}});

    try {
        publishAvailability(extension, "lamp", "offline");
        extension.pendingStates.clear();

        extension.onStateChange({
            entity,
            to: {state: "ON", brightness: 254},
            update: {state: "ON", brightness: 254},
        });

        assert.deepEqual(extension.pendingStates.get(entity.ID), {state: "OFF"});
    } finally {
        dispose(extension);
    }
});

test("rebuilding the map preserves live availability and prunes removed devices", () => {
    const entity = fakeEntity({id: "0x00158d0000000001", zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}});

    try {
        publishAvailability(extension, "lamp", "offline");
        extension.rebuildDeviceMap();

        assert.equal(extension.availabilityByIeee.get(entity.ID), "offline");

        extension.cache = {topology: {nodes: [], links: []}};
        extension.rebuildDeviceMap();

        assert.equal(extension.availabilityByIeee.has(entity.ID), false);
    } finally {
        dispose(extension);
    }
});

test("an availability message under a new friendly name is applied before the next rebuild", () => {
    const entity = fakeEntity({zh: {lastSeen: Date.now()}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}});

    try {
        assert.equal(extension.availabilityByIeee.get(entity.ID), "online");
        assert.deepEqual(extension.buildStateSnapshot().states[entity.ID], {state: "ON", brightness: 79});

        entity.name = "new-lamp";
        publishAvailability(extension, "new-lamp", "offline");

        assert.equal(extension.availabilityByIeee.get(entity.ID), "offline");
        assert.deepEqual(extension.effectiveDeviceState(extension.devicesByIeee.get(entity.ID)), {state: "OFF"});
        assert.deepEqual(extension.buildStateSnapshot().states[entity.ID], {state: "OFF"});

        extension.rebuildDeviceMap();

        assert.equal(extension.availabilityByIeee.get(entity.ID), "offline");
        assert.deepEqual(extension.buildStateSnapshot().states[entity.ID], {state: "OFF"});
    } finally {
        dispose(extension);
    }
});

test("per-device availability false disables tracking while globally enabled", () => {
    const entity = fakeEntity({zh: {lastSeen: 0}, options: {availability: false}});
    const extension = createUnitExtension({entities: [entity], availability: {enabled: true}});

    try {
        assert.equal(extension.availabilityByIeee.has(entity.ID), false);
        assert.deepEqual(extension.buildStateSnapshot().states[entity.ID], {state: "ON", brightness: 79});

        publishAvailability(extension, "lamp", "offline");

        assert.equal(extension.availabilityByIeee.has(entity.ID), false);
        assert.deepEqual(extension.buildStateSnapshot().states[entity.ID], {state: "ON", brightness: 79});
    } finally {
        dispose(extension);
    }
});
