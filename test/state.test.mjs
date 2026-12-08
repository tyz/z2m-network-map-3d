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

function fakeEntity({type = "Router", definition = {}, exposes = []} = {}) {
    return {
        ID: "0x00158d0000000001",
        zh: {type},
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
