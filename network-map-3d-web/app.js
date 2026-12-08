import * as THREE from "./vendor/three.module.min.js";

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const COLORS = {
    background: 0x05070d,
    coordinator: 0xffcf5c,
    router: 0x4fd1ff,
    enddevice: 0xb58cff,
    unknown: 0x6b7280,
    linkLow: new THREE.Color("#173b4c"),
    linkHigh: new THREE.Color("#9ffcff"),
    linkHighlight: new THREE.Color("#e8feff"),
};

const TYPE_LABEL = {
    Coordinator: "Coordinator",
    Router: "Router",
    EndDevice: "End device",
    Unknown: "Unknown",
};

const TYPE_CLASS = {
    Coordinator: "coordinator",
    Router: "router",
    EndDevice: "enddevice",
    Unknown: "unknown",
};

const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = (id) => document.getElementById(id);

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

const state = {
    nodes: [],
    links: [],
    nodeById: new Map(),
    coordinator: null,
    layout: undefined,
    layoutDone: false,
    pendingFit: false,
    previousPositions: new Map(),
    meta: undefined,
    hovered: null,
    selected: null,
    query: "",
    matches: new Set(),
    labelsAll: false,
    rotate: !REDUCED_MOTION,
    dragging: false,
    userInteracted: false,
    scanning: false,
    states: new Map(),
    typeVisible: {Coordinator: true, Router: true, EndDevice: true, Unknown: true},
    linkLines: undefined,
    pinch: undefined,
    downAt: undefined,
    moved: false,
};

const cam = {theta: 0.72, phi: 1.12, radius: 260, target: new THREE.Vector3()};
const goal = {theta: 0.72, phi: 1.12, radius: 260, target: new THREE.Vector3()};

let renderer;
let scene;
let camera;
let graphGroup;
let starField;
let labelsEl;
let glowTexture;
let sphereGeometry;
let nodeMaterials;
let selectionRing;
const stateMaterials = new Map();

/* -------------------------------------------------------------------------- */
/* Small utilities                                                            */
/* -------------------------------------------------------------------------- */

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function mulberry32(seed) {
    let a = seed;

    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => {
        return {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[char];
    });
}

function truncate(value, max) {
    const text = String(value);

    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function hexNwk(nwk) {
    if (nwk === undefined || nwk === null) {
        return "—";
    }

    return `0x${(Number(nwk) & 0xffff).toString(16).toUpperCase().padStart(4, "0")}`;
}

function relativeTime(value) {
    const timestamp = typeof value === "number" ? value : Date.parse(value);

    if (!timestamp || Number.isNaN(timestamp)) {
        return "unknown";
    }

    const diff = Math.round((timestamp - Date.now()) / 1000);
    const units = [
        ["year", 31536000],
        ["month", 2592000],
        ["day", 86400],
        ["hour", 3600],
        ["minute", 60],
    ];

    for (const [unit, seconds] of units) {
        if (Math.abs(diff) >= seconds) {
            return new Intl.RelativeTimeFormat(undefined, {numeric: "auto"}).format(Math.round(diff / seconds), unit);
        }
    }

    return "just now";
}

function elapsed(startedAt) {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);

    if (seconds < 60) {
        return `${seconds}s elapsed`;
    }

    return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s elapsed`;
}

function typeColorHex(type) {
    if (type === "Coordinator") {
        return COLORS.coordinator;
    }
    if (type === "Router") {
        return COLORS.router;
    }
    if (type === "EndDevice") {
        return COLORS.enddevice;
    }

    return COLORS.unknown;
}

function cssColor(hex) {
    return `#${hex.toString(16).padStart(6, "0")}`;
}

function linkColor(lqi) {
    const quality = Math.pow(clamp(lqi / 255, 0, 1), 0.8);

    return COLORS.linkLow.clone().lerp(COLORS.linkHigh, 0.12 + 0.88 * quality);
}

/* -------------------------------------------------------------------------- */
/* API                                                                        */
/* -------------------------------------------------------------------------- */

const urlParams = new URLSearchParams(location.search);
let token = urlParams.get("token") || "";

if (token) {
    try {
        sessionStorage.setItem("nm3d-token", token);
    } catch {
        // Private browsing / storage disabled.
    }
} else {
    try {
        token = sessionStorage.getItem("nm3d-token") || "";
    } catch {
        token = "";
    }
}

async function api(endpoint, options = {}) {
    const url = new URL(`api/${endpoint}`, document.baseURI);

    if (token) {
        url.searchParams.set("token", token);
    }

    const headers = {...(options.headers ?? {})};

    if (token) {
        headers["x-auth-token"] = token;
    }

    if (options.body) {
        headers["Content-Type"] = "application/json";
    }

    const response = await fetch(url, {...options, headers});
    const data = await response.json().catch(() => ({}));

    if (response.status === 401) {
        showTokenOverlay();

        const error = new Error("Unauthorized");
        error.status = 401;
        throw error;
    }

    if (!response.ok || data?.status === "error") {
        throw new Error(data?.error || `Request failed (${response.status})`);
    }

    return data;
}

let stateStream;

function parseStreamPayload(raw) {
    try {
        return JSON.parse(raw);
    } catch {
        return undefined;
    }
}

function normalizeStatePayload(value) {
    if (!value || (value.state !== "ON" && value.state !== "OFF")) {
        return undefined;
    }

    const entry = {state: value.state};

    if (value.state === "ON" && typeof value.brightness === "number" && Number.isFinite(value.brightness)) {
        entry.brightness = clamp(value.brightness, 0, 100);
    }

    return entry;
}

function connectStateStream() {
    const url = new URL("api/events", document.baseURI);

    if (token) {
        url.searchParams.set("token", token);
    }

    // EventSource cannot send headers, so the token travels in the query string.
    // It reconnects on its own; transient failures are not worth a toast.
    stateStream = new EventSource(url);

    stateStream.addEventListener("snapshot", (event) => {
        const payload = parseStreamPayload(event.data);

        if (payload) {
            applyStateSnapshot(payload);
        }
    });

    stateStream.addEventListener("states", (event) => {
        const payload = parseStreamPayload(event.data);

        if (payload) {
            applyStateUpdate(payload);
        }
    });
}

function applyStateSnapshot(payload) {
    const states = new Map();

    for (const [ieee, value] of Object.entries(payload?.states ?? {})) {
        const normalized = normalizeStatePayload(value);

        if (normalized) {
            states.set(ieee, normalized);
        }
    }

    state.states = states;
    refreshAllNodeVisuals();
    updateSelectedState();
}

function applyStateUpdate(payload) {
    if (!payload?.states || typeof payload.states !== "object") {
        return;
    }

    for (const [ieee, value] of Object.entries(payload.states)) {
        if (value === null) {
            state.states.delete(ieee);
            const node = state.nodeById.get(ieee);

            if (node) {
                refreshNodeVisual(node);
            }

            continue;
        }

        const normalized = normalizeStatePayload(value);

        if (!normalized) {
            continue;
        }

        state.states.set(ieee, normalized);
        const node = state.nodeById.get(ieee);

        if (node) {
            refreshNodeVisual(node);
        }
    }

    updateSelectedState();
}

/* -------------------------------------------------------------------------- */
/* Scene                                                                      */
/* -------------------------------------------------------------------------- */

function setupScene() {
    renderer = new THREE.WebGLRenderer({antialias: true, alpha: true, powerPreference: "high-performance"});
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setClearColor(COLORS.background, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    $("scene").appendChild(renderer.domElement);

    scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(COLORS.background, 0.0009);

    camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.4, 8000);
    camera.position.set(0, 120, 260);

    graphGroup = new THREE.Group();
    scene.add(graphGroup);

    starField = createStarField();
    scene.add(starField);

    scene.add(new THREE.HemisphereLight(0x8fc6ff, 0x0a0a16, 1.6));

    const keyLight = new THREE.DirectionalLight(0xdcefff, 2.4);
    keyLight.position.set(1, 1.4, 0.8);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x7a5cff, 1.2);
    rimLight.position.set(-1, -0.6, -1);
    scene.add(rimLight);

    glowTexture = createGlowTexture();
    sphereGeometry = new THREE.SphereGeometry(1, 20, 14);
    nodeMaterials = {
        Coordinator: createNodeMaterial(COLORS.coordinator),
        Router: createNodeMaterial(COLORS.router),
        EndDevice: createNodeMaterial(COLORS.enddevice),
        Unknown: createNodeMaterial(COLORS.unknown),
    };

    selectionRing = new THREE.Mesh(
        new THREE.RingGeometry(1.25, 1.42, 64),
        new THREE.MeshBasicMaterial({
            color: 0xeafcff,
            transparent: true,
            opacity: 0.9,
            side: THREE.DoubleSide,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            fog: false,
        }),
    );
    selectionRing.visible = false;
    scene.add(selectionRing);

    labelsEl = $("labels");

    window.addEventListener("resize", onResize);
    renderer.domElement.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        toast("The 3D context was lost. Reload the page to restore the map.", "error");
    });
}

function createNodeMaterial(hex) {
    return new THREE.MeshStandardMaterial({
        color: new THREE.Color(hex).multiplyScalar(0.16),
        emissive: hex,
        emissiveIntensity: 1.15,
        roughness: 0.35,
        metalness: 0.25,
        fog: true,
    });
}

function stateBrightnessBand(visual) {
    if (typeof visual?.brightness !== "number") {
        return 7;
    }

    return Math.min(7, Math.floor((clamp(visual.brightness, 0, 100) / 100) * 8));
}

function nodeStateMaterial(node) {
    const visual = state.states.get(node.id);

    if (!visual) {
        return nodeMaterials[node.type];
    }

    const base = nodeMaterials[node.type];
    const off = visual.state === "OFF";
    const band = off ? undefined : stateBrightnessBand(visual);
    const key = off ? `${node.type}|off` : `${node.type}|on|${band}`;
    let material = stateMaterials.get(key);

    if (!material) {
        material = base.clone();

        if (off) {
            material.color.multiplyScalar(0.55);
            material.emissiveIntensity = base.emissiveIntensity * 0.22;
        } else {
            material.emissiveIntensity = base.emissiveIntensity * (0.55 + (band / 7) * 0.95);
        }

        stateMaterials.set(key, material);
    }

    return material;
}

function createGlowTexture() {
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, "rgba(255,255,255,1)");
    gradient.addColorStop(0.18, "rgba(255,255,255,0.72)");
    gradient.addColorStop(0.42, "rgba(255,255,255,0.2)");
    gradient.addColorStop(0.72, "rgba(255,255,255,0.04)");
    gradient.addColorStop(1, "rgba(255,255,255,0)");
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;

    return texture;
}

function createStarField() {
    const count = 1900;
    const positions = new Float32Array(count * 3);
    const random = mulberry32(0x5eed);

    for (let i = 0; i < count; i++) {
        const radius = 650 + random() * 1500;
        const theta = random() * Math.PI * 2;
        const cosPhi = random() * 2 - 1;
        const sinPhi = Math.sqrt(1 - cosPhi * cosPhi);
        positions[i * 3] = radius * sinPhi * Math.cos(theta);
        positions[i * 3 + 1] = radius * cosPhi;
        positions[i * 3 + 2] = radius * sinPhi * Math.sin(theta);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
        color: 0x9bb8e8,
        size: 2.4,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        fog: false,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;

    return points;
}

function onResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
}

/* -------------------------------------------------------------------------- */
/* Force directed 3D layout                                                   */
/* -------------------------------------------------------------------------- */

class ForceLayout {
    constructor(nodes, links, previousPositions) {
        this.nodes = nodes;
        this.links = links;
        this.n = nodes.length;
        this.pos = new Float32Array(this.n * 3);
        this.vel = new Float32Array(this.n * 3);
        this.force = new Float32Array(this.n * 3);
        this.index = new Map(nodes.map((node, index) => [node.id, index]));
        this.previousPositions = previousPositions;
        this.pinned = 0;

        const reused = nodes.filter((node) => previousPositions.has(node.id)).length;
        const isRelayout = reused > nodes.length * 0.5;
        this.alpha = isRelayout ? 0.4 : 1;
        this.maxTicks = isRelayout ? 150 : nodes.length > 300 ? 220 : nodes.length > 120 ? 280 : 340;
        this.ticks = 0;
    }

    setPosition(index, x, y, z) {
        this.pos[index * 3] = x;
        this.pos[index * 3 + 1] = y;
        this.pos[index * 3 + 2] = z;
    }

    seed() {
        const n = this.n;

        if (n === 0) {
            return;
        }

        const adjacency = Array.from({length: n}, () => []);

        for (const link of this.links) {
            const a = this.index.get(link.aNode.id);
            const b = this.index.get(link.bNode.id);

            if (a !== undefined && b !== undefined) {
                adjacency[a].push(b);
                adjacency[b].push(a);
            }
        }

        let root = this.nodes.findIndex((node) => node.type === "Coordinator");

        if (root < 0) {
            root = 0;
        }

        this.pinned = root;

        const depth = new Int32Array(n).fill(-1);
        depth[root] = 0;
        const queue = [root];

        for (let qi = 0; qi < queue.length; qi++) {
            const current = queue[qi];

            for (const neighbour of adjacency[current]) {
                if (depth[neighbour] < 0) {
                    depth[neighbour] = depth[current] + 1;
                    queue.push(neighbour);
                }
            }
        }

        const random = mulberry32(0x51ed);
        const golden = Math.PI * (3 - Math.sqrt(5));
        let sphereIndex = 0;

        for (let i = 0; i < n; i++) {
            if (i === root) {
                this.setPosition(i, 0, 0, 0);
                continue;
            }

            const previous = this.previousPositions.get(this.nodes[i].id);

            if (previous && previous.length === 3 && previous.every(Number.isFinite)) {
                this.setPosition(i, previous[0], previous[1], previous[2]);
                continue;
            }

            const level = depth[i] < 0 ? 2 + Math.floor(random() * 3) : depth[i];
            const radius = 26 + level * 25 + random() * 10;
            const y = 1 - 2 * ((sphereIndex + 0.5) / Math.max(n - 1, 1));
            const ring = Math.sqrt(Math.max(0, 1 - y * y));
            const phi = sphereIndex * golden;
            this.setPosition(i, Math.cos(phi) * ring * radius, y * radius * 0.85, Math.sin(phi) * ring * radius);
            sphereIndex++;
        }
    }

    tick() {
        const {n, pos, vel, force} = this;
        force.fill(0);

        // Repulsion between all pairs. Small networks only, so O(n²) is fine.
        const repulsion = 2400;

        for (let i = 0; i < n; i++) {
            const ix = pos[i * 3];
            const iy = pos[i * 3 + 1];
            const iz = pos[i * 3 + 2];

            for (let j = i + 1; j < n; j++) {
                let dx = ix - pos[j * 3];
                let dy = iy - pos[j * 3 + 1];
                let dz = iz - pos[j * 3 + 2];
                let distanceSq = dx * dx + dy * dy + dz * dz;

                if (distanceSq < 4) {
                    distanceSq = 4;
                    dx += 0.01;
                    dy += 0.01;
                    dz += 0.01;
                }

                const inverse = 1 / Math.sqrt(distanceSq);
                const magnitude = Math.min(repulsion / distanceSq, 14);
                dx *= inverse * magnitude;
                dy *= inverse * magnitude;
                dz *= inverse * magnitude;

                force[i * 3] += dx;
                force[i * 3 + 1] += dy;
                force[i * 3 + 2] += dz;
                force[j * 3] -= dx;
                force[j * 3 + 1] -= dy;
                force[j * 3 + 2] -= dz;
            }
        }

        // Springs for the actual Zigbee links.
        for (const link of this.links) {
            const a = this.index.get(link.aNode.id);
            const b = this.index.get(link.bNode.id);

            if (a === undefined || b === undefined) {
                continue;
            }

            let dx = pos[b * 3] - pos[a * 3];
            let dy = pos[b * 3 + 1] - pos[a * 3 + 1];
            let dz = pos[b * 3 + 2] - pos[a * 3 + 2];
            const distance = Math.sqrt(dx * dx + dy * dy + dz * dz) || 0.001;
            const magnitude = (distance - link.length) * link.strength;
            dx /= distance;
            dy /= distance;
            dz /= distance;

            force[a * 3] += dx * magnitude;
            force[a * 3 + 1] += dy * magnitude;
            force[a * 3 + 2] += dz * magnitude;
            force[b * 3] -= dx * magnitude;
            force[b * 3 + 1] -= dy * magnitude;
            force[b * 3 + 2] -= dz * magnitude;
        }

        const gravity = 0.012;

        for (let i = 0; i < n; i++) {
            if (i === this.pinned) {
                this.setPosition(i, 0, 0, 0);
                vel[i * 3] = 0;
                vel[i * 3 + 1] = 0;
                vel[i * 3 + 2] = 0;
                continue;
            }

            let fx = force[i * 3] - pos[i * 3] * gravity;
            let fy = force[i * 3 + 1] - pos[i * 3 + 1] * gravity;
            let fz = force[i * 3 + 2] - pos[i * 3 + 2] * gravity;
            const forceMagnitude = Math.sqrt(fx * fx + fy * fy + fz * fz);

            if (forceMagnitude > 22) {
                const scale = 22 / forceMagnitude;
                fx *= scale;
                fy *= scale;
                fz *= scale;
            }

            vel[i * 3] = (vel[i * 3] + fx * this.alpha) * 0.7;
            vel[i * 3 + 1] = (vel[i * 3 + 1] + fy * this.alpha) * 0.7;
            vel[i * 3 + 2] = (vel[i * 3 + 2] + fz * this.alpha) * 0.7;

            const speed = Math.sqrt(vel[i * 3] ** 2 + vel[i * 3 + 1] ** 2 + vel[i * 3 + 2] ** 2);

            if (speed > 12) {
                const scale = 12 / speed;
                vel[i * 3] *= scale;
                vel[i * 3 + 1] *= scale;
                vel[i * 3 + 2] *= scale;
            }

            pos[i * 3] += vel[i * 3];
            pos[i * 3 + 1] += vel[i * 3 + 1];
            pos[i * 3 + 2] += vel[i * 3 + 2];

            if (!Number.isFinite(pos[i * 3]) || Math.abs(pos[i * 3]) > 4000) {
                pos[i * 3] = (Math.random() - 0.5) * 40;
                pos[i * 3 + 1] = (Math.random() - 0.5) * 40;
                pos[i * 3 + 2] = (Math.random() - 0.5) * 40;
            }
        }

        this.ticks++;
        this.alpha *= 0.983;

        return this.ticks < this.maxTicks;
    }

    apply() {
        for (let i = 0; i < this.n; i++) {
            this.nodes[i].position.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Topology                                                                   */
/* -------------------------------------------------------------------------- */

function normalizeTopology(raw) {
    const nodes = [];
    const nodeById = new Map();

    for (const entry of raw?.nodes ?? []) {
        if (!entry?.ieeeAddr) {
            continue;
        }

        const type = ["Coordinator", "Router", "EndDevice"].includes(entry.type) ? entry.type : "Unknown";
        const node = {
            id: entry.ieeeAddr,
            name: entry.friendlyName || entry.ieeeAddr,
            type,
            nwk: entry.networkAddress,
            manufacturer: entry.manufacturerName || "",
            model: entry.modelID || "",
            vendor: entry.definition?.vendor || "",
            description: entry.definition?.description || "",
            modelDescription: entry.definition?.model || "",
            supports: entry.definition?.supports || "",
            failed: Array.isArray(entry.failed) ? entry.failed : [],
            lastSeen: entry.lastSeen,
            degree: 0,
            radius: 2,
            color: typeColorHex(type),
            position: new THREE.Vector3(),
            mesh: null,
            sprite: null,
            labelEl: null,
        };

        nodes.push(node);
        nodeById.set(node.id, node);
    }

    const linkMap = new Map();

    for (const entry of raw?.links ?? []) {
        const a = entry.source?.ieeeAddr ?? entry.sourceIeeeAddr;
        const b = entry.target?.ieeeAddr ?? entry.targetIeeeAddr;

        if (!a || !b || a === b) {
            continue;
        }

        const aNode = nodeById.get(a);
        const bNode = nodeById.get(b);

        if (!aNode || !bNode) {
            continue;
        }

        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        const lqi = Number.isFinite(entry.lqi) ? entry.lqi : Number(entry.linkquality) || 0;
        const routes = Array.isArray(entry.routes) ? entry.routes : [];
        const existing = linkMap.get(key);

        if (!existing) {
            linkMap.set(key, {key, aNode, bNode, lqi, routes});
        } else {
            existing.lqi = Math.max(existing.lqi, lqi);

            if (routes.length > existing.routes.length) {
                existing.routes = routes;
            }
        }
    }

    const links = [...linkMap.values()];

    for (const link of links) {
        link.aNode.degree++;
        link.bNode.degree++;
        link.baseColor = linkColor(link.lqi);
        link.length = linkTargetLength(link);
        link.strength = 0.5 + 0.2 * clamp(link.lqi / 255, 0, 1);
    }

    for (const node of nodes) {
        node.radius = baseRadius(node.type) + Math.min(node.degree, 10) * 0.13;
    }

    return {nodes, links, nodeById};
}

function baseRadius(type) {
    if (type === "Coordinator") {
        return 4.8;
    }
    if (type === "Router") {
        return 2.7;
    }
    if (type === "EndDevice") {
        return 1.9;
    }

    return 1.7;
}

function linkTargetLength(link) {
    const types = new Set([link.aNode.type, link.bNode.type]);
    let base = types.has("Coordinator") ? 34 : types.has("Router") ? 27 : 19;

    if (types.has("EndDevice")) {
        base *= 0.84;
    }

    const quality = clamp(link.lqi / 255, 0, 1);

    return base * (1.12 - 0.35 * quality);
}

/* -------------------------------------------------------------------------- */
/* Graph building                                                             */
/* -------------------------------------------------------------------------- */

function clearGraph() {
    for (const child of graphGroup.children) {
        if (child.isSprite) {
            child.material.dispose();
        }
    }

    if (state.linkLines) {
        state.linkLines.geometry.dispose();
        state.linkLines.material.dispose();
        state.linkLines = undefined;
    }

    graphGroup.clear();
    labelsEl.replaceChildren();
}

function buildGraph() {
    clearGraph();

    for (const node of state.nodes) {
        const mesh = new THREE.Mesh(sphereGeometry, nodeMaterials[node.type]);
        mesh.userData.node = node;
        mesh.scale.setScalar(node.radius);
        node.mesh = mesh;
        graphGroup.add(mesh);

        const sprite = new THREE.Sprite(
            new THREE.SpriteMaterial({
                map: glowTexture,
                color: node.color,
                transparent: true,
                opacity: 0.5,
                blending: THREE.AdditiveBlending,
                depthWrite: false,
                depthTest: true,
                fog: false,
            }),
        );
        sprite.scale.setScalar(node.radius * 9);
        node.sprite = sprite;
        graphGroup.add(sprite);

        const label = document.createElement("span");
        label.className = "node-label";
        label.textContent = truncate(node.name, 30);
        labelsEl.appendChild(label);
        node.labelEl = label;
    }

    const positions = new Float32Array(state.links.length * 6);
    const colors = new Float32Array(state.links.length * 6);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));

    const material = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
    });

    state.linkLines = new THREE.LineSegments(geometry, material);
    state.linkLines.frustumCulled = false;
    graphGroup.add(state.linkLines);

    state.coordinator = state.nodes.find((node) => node.type === "Coordinator") ?? state.nodes[0] ?? null;
    state.layout = new ForceLayout(state.nodes, state.links, state.previousPositions);
    state.layout.seed();
    state.layout.apply();
    state.layoutDone = state.nodes.length === 0;

    syncNodePositions();
    syncLinkPositions();
    refreshAllNodeVisuals();
    updateLinkStyles();
}

function syncNodePositions() {
    for (const node of state.nodes) {
        if (!node.mesh) {
            continue;
        }

        node.mesh.position.copy(node.position);
        node.sprite.position.copy(node.position);
    }
}

function syncLinkPositions() {
    if (!state.linkLines) {
        return;
    }

    const positions = state.linkLines.geometry.attributes.position.array;

    for (let i = 0; i < state.links.length; i++) {
        const link = state.links[i];
        positions[i * 6] = link.aNode.position.x;
        positions[i * 6 + 1] = link.aNode.position.y;
        positions[i * 6 + 2] = link.aNode.position.z;
        positions[i * 6 + 3] = link.bNode.position.x;
        positions[i * 6 + 4] = link.bNode.position.y;
        positions[i * 6 + 5] = link.bNode.position.z;
    }

    state.linkLines.geometry.attributes.position.needsUpdate = true;
}

function updateLinkStyles() {
    if (!state.linkLines) {
        return;
    }

    const focus = state.hovered ?? state.selected;
    const colors = state.linkLines.geometry.attributes.color.array;

    for (let i = 0; i < state.links.length; i++) {
        const link = state.links[i];
        let color = link.baseColor;
        let multiplier = 1;

        if (!isLinkVisible(link)) {
            multiplier = 0;
        } else if (focus) {
            if (link.aNode === focus || link.bNode === focus) {
                color = COLORS.linkHighlight;
                multiplier = 1.15;
            } else {
                multiplier = 0.14;
            }
        }

        for (let k = 0; k < 2; k++) {
            const offset = (i * 2 + k) * 3;
            colors[offset] = color.r * multiplier;
            colors[offset + 1] = color.g * multiplier;
            colors[offset + 2] = color.b * multiplier;
        }
    }

    state.linkLines.geometry.attributes.color.needsUpdate = true;
}

function isLinkVisible(link) {
    const aVisible = link.aNode.mesh ? link.aNode.mesh.visible : true;
    const bVisible = link.bNode.mesh ? link.bNode.mesh.visible : true;

    return aVisible && bVisible;
}

function stateSpriteOpacity(node) {
    const visual = state.states.get(node.id);

    if (!visual) {
        return 0.5;
    }

    if (visual.state === "OFF") {
        return 0.18;
    }

    return 0.35 + (stateBrightnessBand(visual) / 7) * 0.5;
}

function refreshNodeVisual(node) {
    if (!node.mesh) {
        return;
    }

    const hovered = state.hovered === node;
    const selected = state.selected === node;
    const matched = state.matches.has(node.id);
    const dimmed = Boolean(state.query) && !matched && !hovered && !selected;
    const emphasis = hovered || selected ? 1.3 : matched ? 1.16 : 1;
    const material = nodeStateMaterial(node);

    if (node.mesh.material !== material) {
        node.mesh.material = material;
    }

    node.mesh.scale.setScalar(node.radius * emphasis);
    node.sprite.scale.setScalar(node.radius * 9 * (hovered || selected ? 1.55 : matched ? 1.3 : 1));
    node.sprite.material.opacity = dimmed ? 0.12 : hovered || selected ? 0.95 : matched ? 0.8 : stateSpriteOpacity(node);
}

function refreshAllNodeVisuals() {
    for (const node of state.nodes) {
        refreshNodeVisual(node);
    }
}

function applyFilters() {
    for (const node of state.nodes) {
        const visible = state.typeVisible[node.type] !== false;

        if (node.mesh) {
            node.mesh.visible = visible;
        }

        if (node.sprite) {
            node.sprite.visible = visible;
        }

        if (!visible && node.labelEl) {
            node.labelEl.classList.remove("visible", "strong", "dim");
            node.labelEl.dataset.visible = "0";
        }
    }

    if (state.hovered && !state.hovered.mesh?.visible) {
        setHovered(null);
    }

    if (state.selected && !state.selected.mesh?.visible) {
        hideDetails();
    }

    updateLinkStyles();
}

/* -------------------------------------------------------------------------- */
/* Layout animation                                                           */
/* -------------------------------------------------------------------------- */

function updateLayout() {
    const layout = state.layout;

    if (!layout || state.layoutDone) {
        return;
    }

    const budget = layout.n > 260 ? 3 : layout.n > 100 ? 5 : 8;
    let running = true;

    for (let i = 0; i < budget && running; i++) {
        running = layout.tick();
    }

    if (!running) {
        state.layoutDone = true;
        state.previousPositions = new Map(
            state.nodes.map((node) => [node.id, [node.position.x, node.position.y, node.position.z]]),
        );
    }

    layout.apply();
    syncNodePositions();
    syncLinkPositions();

    if (state.layoutDone && state.pendingFit) {
        state.pendingFit = false;
        fitView();
    }
}

/* -------------------------------------------------------------------------- */
/* Camera                                                                     */
/* -------------------------------------------------------------------------- */

function updateCamera(dt) {
    const smoothing = 1 - Math.exp(-8 * dt);

    if (state.rotate && !state.dragging) {
        goal.theta += dt * 0.055;
    }

    cam.theta += (goal.theta - cam.theta) * smoothing;
    cam.phi += (goal.phi - cam.phi) * smoothing;
    cam.radius += (goal.radius - cam.radius) * smoothing;
    cam.target.lerp(goal.target, smoothing);

    const sinPhi = Math.sin(cam.phi);
    camera.position.set(
        cam.target.x + cam.radius * sinPhi * Math.sin(cam.theta),
        cam.target.y + cam.radius * Math.cos(cam.phi),
        cam.target.z + cam.radius * sinPhi * Math.cos(cam.theta),
    );
    camera.lookAt(cam.target);
    camera.updateMatrixWorld();

    if (state.selected && selectionRing.visible) {
        selectionRing.position.copy(state.selected.position);
        selectionRing.quaternion.copy(camera.quaternion);
        selectionRing.scale.setScalar(state.selected.radius * 1.62);
    }
}

function fitView(instant = false) {
    const visible = state.nodes.filter((node) => node.mesh?.visible !== false);

    if (visible.length === 0) {
        goal.target.set(0, 0, 0);
        goal.radius = 260;
    } else {
        const center = new THREE.Vector3();

        for (const node of visible) {
            center.add(node.position);
        }

        center.divideScalar(visible.length);

        // The outer 5% is ignored so one far away device does not zoom the whole
        // constellation out; those nodes stay near the edge of the viewport.
        const distances = visible.map((node) => node.position.distanceTo(center)).sort((a, b) => a - b);
        const radius = Math.max(distances[Math.min(distances.length - 1, Math.floor(distances.length * 0.95))] * 1.18, 24);

        goal.target.copy(center);
        goal.radius = clamp((radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2))) * 1.08, 34, 2000);
    }

    if (instant) {
        cam.theta = goal.theta;
        cam.phi = goal.phi;
        cam.radius = goal.radius;
        cam.target.copy(goal.target);
    }
}

function resetView() {
    state.userInteracted = true;
    goal.theta = 0.72;
    goal.phi = 1.12;
    fitView();
}

function focusNode(node) {
    if (!node) {
        return;
    }

    state.userInteracted = true;
    goal.target.copy(node.position);
    goal.radius = clamp(node.radius * 30, 44, 260);
}

function panBy(dx, dy) {
    const height = renderer.domElement.clientHeight || window.innerHeight;
    const scale = (2 * goal.radius * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / height;
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();
    const forward = new THREE.Vector3();
    camera.matrixWorld.extractBasis(right, up, forward);
    goal.target.addScaledVector(right, -dx * scale).addScaledVector(up, dy * scale);
    state.userInteracted = true;
}

/* -------------------------------------------------------------------------- */
/* Pointer controls                                                           */
/* -------------------------------------------------------------------------- */

const pointers = new Map();
let dragMode = null;

function setupControls() {
    const element = renderer.domElement;

    element.addEventListener("contextmenu", (event) => event.preventDefault());
    element.addEventListener("pointerdown", onPointerDown);
    element.addEventListener("pointermove", onPointerMove);
    element.addEventListener("pointerup", onPointerUp);
    element.addEventListener("pointercancel", onPointerUp);
    element.addEventListener("pointerleave", onPointerLeave);
    element.addEventListener("wheel", onWheel, {passive: false});
    element.addEventListener("dblclick", () => resetView());
}

function pinchInfo() {
    const [a, b] = [...pointers.values()];

    return {
        distance: Math.hypot(a.x - b.x, a.y - b.y),
        cx: (a.x + b.x) / 2,
        cy: (a.y + b.y) / 2,
    };
}

function onPointerDown(event) {
    if (event.button !== 0 && event.button !== 1 && event.button !== 2) {
        return;
    }

    pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});

    try {
        renderer.domElement.setPointerCapture(event.pointerId);
    } catch {
        // Pointer capture may not be available.
    }

    if (pointers.size === 1) {
        state.dragging = true;
        state.downAt = {x: event.clientX, y: event.clientY, time: performance.now()};
        state.moved = false;
        dragMode = event.button === 2 || event.button === 1 || event.shiftKey ? "pan" : "rotate";
        renderer.domElement.classList.add("dragging");
    } else if (pointers.size === 2) {
        dragMode = "pinch";
    }

    state.userInteracted = true;
    setHovered(null);
}

function onPointerMove(event) {
    const previous = pointers.get(event.pointerId);

    if (!previous) {
        if (event.pointerType !== "touch" && !state.dragging) {
            updateHover(event.clientX, event.clientY);
        }
        return;
    }

    pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});

    if (pointers.size === 1) {
        const dx = event.clientX - previous.x;
        const dy = event.clientY - previous.y;

        if (state.downAt && Math.hypot(event.clientX - state.downAt.x, event.clientY - state.downAt.y) > 5) {
            state.moved = true;
        }

        if (dragMode === "pan") {
            panBy(dx, dy);
        } else {
            goal.theta -= dx * 0.0052;
            goal.phi = clamp(goal.phi - dy * 0.0052, 0.12, Math.PI - 0.12);
        }
    } else if (pointers.size === 2) {
        const info = pinchInfo();
        const last = state.pinch;

        if (last) {
            goal.radius = clamp(goal.radius * (last.distance / Math.max(info.distance, 1)), 18, 2400);
            panBy(info.cx - last.cx, info.cy - last.cy);
        }

        state.pinch = info;
    }
}

function onPointerUp(event) {
    const isTap =
        event.type === "pointerup" &&
        pointers.size === 1 &&
        !state.moved &&
        state.downAt &&
        performance.now() - state.downAt.time < 650;

    pointers.delete(event.pointerId);

    if (pointers.size < 2) {
        state.pinch = undefined;
    }

    if (pointers.size === 0) {
        state.dragging = false;
        dragMode = null;
        renderer.domElement.classList.remove("dragging");

        if (isTap && Number.isFinite(event.clientX)) {
            const node = pickNode(event.clientX, event.clientY);

            if (node) {
                selectNode(node);
            } else if (state.selected) {
                hideDetails();
            }
        }

        state.downAt = undefined;
        state.moved = false;
    } else if (pointers.size === 1) {
        dragMode = "rotate";
        state.moved = true;
    }
}

function onPointerLeave(event) {
    if (pointers.size === 0) {
        setHovered(null);
    }

    onPointerUp(event);
}

function onWheel(event) {
    event.preventDefault();
    state.userInteracted = true;
    goal.radius = clamp(goal.radius * Math.exp(event.deltaY * 0.0012), 18, 2400);
}

/* -------------------------------------------------------------------------- */
/* Hover & picking                                                            */
/* -------------------------------------------------------------------------- */

const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();
let tooltipX = 0;
let tooltipY = 0;

function pickNode(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);

    const meshes = [];

    for (const node of state.nodes) {
        if (node.mesh?.visible) {
            meshes.push(node.mesh);
        }
    }

    const hits = raycaster.intersectObjects(meshes, false);

    return hits.length > 0 ? hits[0].object.userData.node : null;
}

function updateHover(clientX, clientY) {
    tooltipX = clientX;
    tooltipY = clientY;
    setHovered(pickNode(clientX, clientY));

    if (state.hovered) {
        positionTooltip(clientX, clientY);
    }
}

function setHovered(node) {
    if (state.hovered === node) {
        return;
    }

    const previous = state.hovered;
    state.hovered = node;

    if (previous) {
        refreshNodeVisual(previous);
    }

    if (node) {
        refreshNodeVisual(node);
    }

    updateLinkStyles();
    updateTooltip(node);
    renderer.domElement.style.cursor = node ? "pointer" : "";
}

function updateTooltip(node) {
    const tooltip = $("tooltip");

    if (!node) {
        tooltip.classList.add("hidden");
        return;
    }

    const neighbours = state.links.filter((link) => link.aNode === node || link.bNode === node);
    const bestLqi = neighbours.reduce((best, link) => Math.max(best, link.lqi), 0);
    const device = [node.manufacturer, node.model].filter(Boolean).join(" ");
    const linkLabel = `${neighbours.length} ${neighbours.length === 1 ? "link" : "links"}`;
    const chips = [linkLabel];

    if (bestLqi > 0) {
        chips.push(`best LQI ${bestLqi}`);
    }

    if (node.failed.length > 0) {
        chips.push(`failed: ${node.failed.join(", ")}`);
    }

    tooltip.innerHTML = `
        <strong>${escapeHtml(node.name)}</strong>
        <div class="muted">${TYPE_LABEL[node.type]} · ${hexNwk(node.nwk)}</div>
        ${device ? `<div class="muted">${escapeHtml(device)}</div>` : ""}
        <div class="mono">${escapeHtml(node.id)}</div>
        <div class="chips">${chips.map((chip) => `<span class="chip">${escapeHtml(chip)}</span>`).join("")}</div>
    `;
    tooltip.classList.remove("hidden");
    positionTooltip(tooltipX, tooltipY);
}

function positionTooltip(x, y) {
    const tooltip = $("tooltip");
    const padding = 14;
    const width = tooltip.offsetWidth;
    const height = tooltip.offsetHeight;
    let left = x + 18;
    let top = y + 18;

    if (left + width > window.innerWidth - padding) {
        left = x - width - 18;
    }

    if (top + height > window.innerHeight - padding) {
        top = y - height - 18;
    }

    tooltip.style.left = `${Math.max(padding, left)}px`;
    tooltip.style.top = `${Math.max(padding, top)}px`;
}

/* -------------------------------------------------------------------------- */
/* Selection & details                                                        */
/* -------------------------------------------------------------------------- */

function selectNode(node) {
    state.selected = node;
    selectionRing.visible = Boolean(node);
    refreshAllNodeVisuals();
    updateLinkStyles();

    if (node) {
        showDetails(node);
    } else {
        hideDetails();
    }
}

function hideDetails() {
    state.selected = null;
    selectionRing.visible = false;
    $("details").classList.add("hidden");
    refreshAllNodeVisuals();
    updateLinkStyles();
}

function stateHtml(value) {
    if (!value) {
        return '<span class="state-pill unknown">Unknown</span>';
    }

    if (value.state === "OFF") {
        return '<span class="state-pill off">Off</span>';
    }

    const brightness = typeof value.brightness === "number" ? ` · ${Math.round(value.brightness)}%` : "";

    return `<span class="state-pill on">On${brightness}</span>`;
}

function updateSelectedState() {
    const element = $("details-state-value");
    const node = state.selected;

    if (!element || !node) {
        return;
    }

    element.innerHTML = stateHtml(state.states.get(node.id));
}

function showDetails(node) {
    const panel = $("details");
    const neighbours = state.links
        .filter((link) => link.aNode === node || link.bNode === node)
        .map((link) => ({
            node: link.aNode === node ? link.bNode : link.aNode,
            lqi: link.lqi,
            routes: link.routes.length,
        }))
        .sort((a, b) => b.lqi - a.lqi);

    const rows = [
        ["Type", TYPE_LABEL[node.type]],
        ["Network address", `<span class="mono">${hexNwk(node.nwk)}</span>`],
        ["IEEE address", `<span class="mono">${escapeHtml(node.id)}</span>`],
    ];

    if (node.type !== "Coordinator") {
        rows.push(["State", `<span id="details-state-value">${stateHtml(state.states.get(node.id))}</span>`]);
    }

    if (node.manufacturer) {
        rows.push(["Manufacturer", escapeHtml(node.manufacturer)]);
    }

    if (node.model) {
        rows.push(["Model", escapeHtml(node.model)]);
    }

    const definition = [node.vendor, node.description].filter(Boolean).join(" ");

    if (definition) {
        rows.push(["Definition", escapeHtml(definition)]);
    }

    if (node.modelDescription && node.modelDescription !== node.model) {
        rows.push(["Model ID", escapeHtml(node.modelDescription)]);
    }

    if (node.lastSeen) {
        rows.push(["Last seen", escapeHtml(relativeTime(node.lastSeen))]);
    }

    if (node.failed.length > 0) {
        rows.push(["Failed scans", escapeHtml(node.failed.join(", "))]);
    }

    const routeCount = neighbours.reduce((total, neighbour) => total + neighbour.routes, 0);
    rows.push(["Links", String(neighbours.length)]);

    if (routeCount > 0) {
        rows.push(["Routes", String(routeCount)]);
    }

    const neighbourList = neighbours
        .slice(0, 60)
        .map(
            (neighbour) => `
                <button class="neighbour" type="button" data-ieee="${escapeHtml(neighbour.node.id)}">
                    <span class="name">${escapeHtml(neighbour.node.name)}</span>
                    <progress class="lqi-bar" max="255" value="${clamp(neighbour.lqi, 0, 255)}"></progress>
                    <span class="lqi" title="${neighbour.routes} route(s) through this neighbour">${neighbour.lqi}${
                        neighbour.routes > 0 ? ` · ↻${neighbour.routes}` : ""
                    }</span>
                </button>
            `,
        )
        .join("");

    panel.innerHTML = `
        <div class="details-head">
            <span class="type-dot"></span>
            <div>
                <h2>${escapeHtml(node.name)}</h2>
                <div class="type">${TYPE_LABEL[node.type]} · ${neighbours.length} ${neighbours.length === 1 ? "link" : "links"}</div>
            </div>
            <div class="details-actions">
                <button class="details-focus" type="button" title="Center on this device">⌖</button>
                <button class="details-close" type="button" title="Close">×</button>
            </div>
        </div>
        <dl class="details-grid">
            ${rows.map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join("")}
        </dl>
        <div class="details-section">
            <h3>Neighbours</h3>
            ${neighbourList || '<p class="empty-note">No links reported for this device.</p>'}
        </div>
    `;
    const dot = panel.querySelector(".type-dot");

    if (dot) {
        dot.style.background = cssColor(node.color);
    }

    panel.classList.remove("hidden");
}

/* -------------------------------------------------------------------------- */
/* Labels                                                                     */
/* -------------------------------------------------------------------------- */

const projected = new THREE.Vector3();

function updateLabels() {
    const width = window.innerWidth;
    const height = window.innerHeight;

    for (const node of state.nodes) {
        const element = node.labelEl;

        if (!element) {
            continue;
        }

        let show =
            state.labelsAll ||
            node === state.coordinator ||
            node === state.hovered ||
            node === state.selected ||
            state.matches.has(node.id);

        if (show && !node.mesh?.visible) {
            show = false;
        }

        if (!show) {
            if (element.dataset.visible === "1") {
                element.dataset.visible = "0";
                element.classList.remove("visible", "strong", "dim");
            }
            continue;
        }

        projected.copy(node.position).project(camera);

        if (projected.z > 1 || projected.z < -1) {
            element.dataset.visible = "0";
            element.classList.remove("visible", "strong", "dim");
            continue;
        }

        const x = (projected.x * 0.5 + 0.5) * width;
        const y = (-projected.y * 0.5 + 0.5) * height;

        if (x < -120 || x > width + 120 || y < -40 || y > height + 40) {
            element.dataset.visible = "0";
            element.classList.remove("visible", "strong", "dim");
            continue;
        }

        element.dataset.visible = "1";
        element.classList.add("visible");
        element.classList.toggle(
            "strong",
            node === state.hovered || node === state.selected || state.matches.has(node.id),
        );
        element.classList.toggle(
            "dim",
            Boolean(state.query) &&
                !state.matches.has(node.id) &&
                node !== state.hovered &&
                node !== state.selected &&
                node !== state.coordinator,
        );
        element.style.transform = `translate(-50%, -50%) translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    }
}

/* -------------------------------------------------------------------------- */
/* Stats, legend, UI                                                          */
/* -------------------------------------------------------------------------- */

function countTypes() {
    const counts = {Coordinator: 0, Router: 0, EndDevice: 0, Unknown: 0};

    for (const node of state.nodes) {
        counts[node.type] = (counts[node.type] ?? 0) + 1;
    }

    return counts;
}

function updateStats() {
    const counts = countTypes();
    const links = state.links.length;
    const weak = state.links.filter((link) => link.lqi < 50).length;
    const totalLqi = state.links.reduce((total, link) => total + link.lqi, 0);
    const average = links > 0 ? Math.round(totalLqi / links) : 0;

    $("stats").innerHTML = `
        <span><b>${state.nodes.length}</b> devices</span>
        <span><b>${links}</b> links</span>
        <span><b>${average}</b> avg LQI</span>
        ${weak > 0 ? `<span class="warn"><b>${weak}</b> weak</span>` : ""}
    `;

    updateSubtitle(counts);
    updateLegendCounts(counts);
}

function updateSubtitle(counts = countTypes()) {
    const subtitle = $("subtitle");
    const parts = [`${counts.Router} routers`, `${counts.EndDevice} end devices`];

    if (state.meta?.scannedAt) {
        parts.push(`scanned ${relativeTime(state.meta.scannedAt)}`);
    }

    if (state.scanning) {
        parts.unshift("scanning");
    }

    subtitle.textContent = state.nodes.length > 0 ? parts.join(" · ") : "No topology loaded yet";
}

function updateLegendCounts(counts = countTypes()) {
    for (const type of ["Coordinator", "Router", "EndDevice"]) {
        const element = $("legend").querySelector(`[data-count="${type}"]`);

        if (element) {
            element.textContent = String(counts[type] ?? 0);
        }
    }
}

function renderLegend() {
    const entries = [
        ["Coordinator", "Coordinator", "coordinator"],
        ["Router", "Routers", "router"],
        ["EndDevice", "End devices", "enddevice"],
    ];

    $("legend").innerHTML = `
        ${entries
            .map(([type, label, className]) => {
                const visible = state.typeVisible[type] !== false;

                return `
                <button class="legend-row ${visible ? "" : "off"}" type="button" data-type="${type}" aria-pressed="${visible}" title="Toggle ${label.toLowerCase()}">
                    <span class="swatch ${className}"></span>
                    <span>${label}</span>
                    <b data-count="${type}">0</b>
                </button>
            `;
            })
            .join("")}
        <div class="legend-row"><span class="swatch link"></span><span>link quality</span></div>
    `;
}

function setQuery(value) {
    state.query = value.trim().toLowerCase();
    state.matches = new Set();

    if (state.query) {
        for (const node of state.nodes) {
            const haystack = `${node.name} ${node.model} ${node.vendor} ${node.manufacturer} ${node.id}`.toLowerCase();

            if (haystack.includes(state.query)) {
                state.matches.add(node.id);
            }
        }
    }

    refreshAllNodeVisuals();
    updateLinkStyles();
    updateTooltip(state.hovered);
}

function toast(message, kind = "info") {
    const element = $("toast");
    element.textContent = message;
    element.classList.toggle("error", kind === "error");
    element.classList.remove("hidden");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => element.classList.add("hidden"), kind === "error" ? 7000 : 3500);
}

/* -------------------------------------------------------------------------- */
/* Overlays                                                                   */
/* -------------------------------------------------------------------------- */

function showOverlay(title, text) {
    $("overlayTitle").textContent = title;
    $("overlayText").textContent = text || "";
    const extra = $("overlayExtra");
    extra.replaceChildren();
    $("overlay").classList.remove("hidden");

    return extra;
}

function hideOverlay() {
    $("overlay").classList.add("hidden");
}

function showTokenOverlay() {
    hideOverlay();
    $("tokenOverlay").classList.remove("hidden");
}

function showEmptyState(message) {
    const extra = showOverlay("No topology yet", message || "Scan the Zigbee network to draw the 3D map.");

    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn primary";
    button.textContent = "Scan network";
    button.addEventListener("click", () => scan({initial: true}));
    extra.appendChild(button);
}

/* -------------------------------------------------------------------------- */
/* Topology loading & scanning                                                */
/* -------------------------------------------------------------------------- */

function applyTopology(response, {fit = false} = {}) {
    const normalized = normalizeTopology(response.topology);

    state.previousPositions = new Map(
        state.nodes.map((node) => [node.id, [node.position.x, node.position.y, node.position.z]]),
    );
    state.nodes = normalized.nodes;
    state.links = normalized.links;
    state.nodeById = normalized.nodeById;
    state.meta = {scannedAt: response.scannedAt, routes: response.routes};
    state.hovered = null;
    state.selected = null;
    state.matches = new Set();
    state.query = "";
    state.pendingFit = fit;

    $("search").value = "";
    $("routesChk").checked = Boolean(response.routes);
    hideDetails();
    buildGraph();
    renderLegend();
    updateStats();
    updateSubtitle();

    if (fit) {
        fitView(true);
    }

    hideOverlay();
    setOverlayReady();
}

function setOverlayReady() {
    $("scanBtn").disabled = false;
    $("scanBtn").classList.remove("scan-btn-spin");
}

async function scan({initial = false} = {}) {
    if (state.scanning) {
        return;
    }

    state.scanning = true;
    $("scanBtn").disabled = true;
    $("scanBtn").classList.add("scan-btn-spin");

    const extra = showOverlay(
        initial ? "Scanning your Zigbee network" : "Refreshing the network map",
        "Zigbee2MQTT is collecting link quality data from the coordinator and every router.",
    );

    const elapsedElement = document.createElement("div");
    elapsedElement.className = "elapsed";
    const tip = document.createElement("div");
    tip.className = "tip";
    tip.textContent =
        "The scan takes roughly one second per router, so large networks can take a few minutes. The map appears when it is done.";
    extra.append(elapsedElement, tip);

    const startedAt = Date.now();
    elapsedElement.textContent = elapsed(startedAt);
    const timer = setInterval(() => {
        elapsedElement.textContent = elapsed(startedAt);
    }, 500);

    try {
        const response = await api("scan", {
            method: "POST",
            body: JSON.stringify({routes: $("routesChk").checked}),
        });
        applyTopology(response, {fit: state.nodes.length === 0});
        toast(`Network map updated · ${response.topology.nodes.length} devices`);
    } catch (error) {
        if (error.status !== 401) {
            console.error(error);

            if (state.nodes.length === 0) {
                const extra = showOverlay("Could not scan the network", error.message);
                const button = document.createElement("button");
                button.type = "button";
                button.className = "btn primary";
                button.textContent = "Try again";
                button.addEventListener("click", () => scan({initial: true}));
                extra.appendChild(button);
            } else {
                hideOverlay();
                toast(error.message, "error");
            }
        }
    } finally {
        clearInterval(timer);
        state.scanning = false;
        setOverlayReady();
        updateSubtitle();
    }
}

/* -------------------------------------------------------------------------- */
/* Event wiring                                                               */
/* -------------------------------------------------------------------------- */

function setupUi() {
    $("search").addEventListener("input", (event) => setQuery(event.target.value));
    $("search").addEventListener("keydown", (event) => {
        if (event.key === "Enter" && state.matches.size > 0) {
            const first = state.nodes.find((node) => state.matches.has(node.id));

            if (first) {
                selectNode(first);
                focusNode(first);
            }

            event.target.blur();
        }
    });

    $("scanBtn").addEventListener("click", () => scan());
    $("labelsBtn").addEventListener("click", toggleLabels);
    $("rotateBtn").addEventListener("click", toggleRotate);
    $("resetBtn").addEventListener("click", resetView);
    $("routesChk").checked = false;

    $("legend").addEventListener("click", (event) => {
        const button = event.target.closest("button[data-type]");

        if (!button) {
            return;
        }

        const type = button.dataset.type;
        state.typeVisible[type] = !state.typeVisible[type];
        button.classList.toggle("off", !state.typeVisible[type]);
        button.setAttribute("aria-pressed", String(state.typeVisible[type]));
        applyFilters();
    });

    $("details").addEventListener("click", (event) => {
        if (event.target.closest(".details-close")) {
            hideDetails();
            return;
        }

        if (event.target.closest(".details-focus")) {
            focusNode(state.selected);
            return;
        }

        const neighbour = event.target.closest(".neighbour[data-ieee]");

        if (neighbour) {
            const node = state.nodeById.get(neighbour.dataset.ieee);

            if (node) {
                selectNode(node);
                focusNode(node);
            }
        }
    });

    $("tokenForm").addEventListener("submit", (event) => {
        event.preventDefault();
        const value = $("tokenInput").value.trim();

        if (!value) {
            return;
        }

        try {
            sessionStorage.setItem("nm3d-token", value);
        } catch {
            // Ignore.
        }

        const url = new URL(location.href);
        url.searchParams.set("token", value);
        location.href = url.toString();
    });

    const rotateButton = $("rotateBtn");
    rotateButton.classList.toggle("active", state.rotate);
    rotateButton.setAttribute("aria-pressed", String(state.rotate));

    window.addEventListener("keydown", (event) => {
        if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) {
            return;
        }

        if (event.key === "Escape") {
            if (state.selected) {
                hideDetails();
            } else if (state.query) {
                $("search").value = "";
                setQuery("");
            }
        } else if (event.key === "l" || event.key === "L") {
            toggleLabels();
        } else if (event.key === "r" || event.key === "R") {
            toggleRotate();
        } else if (event.key === "f" || event.key === "F") {
            resetView();
        }
    });
}

function toggleLabels() {
    state.labelsAll = !state.labelsAll;
    const button = $("labelsBtn");
    button.classList.toggle("active", state.labelsAll);
    button.setAttribute("aria-pressed", String(state.labelsAll));
}

function toggleRotate() {
    state.rotate = !state.rotate;
    const button = $("rotateBtn");
    button.classList.toggle("active", state.rotate);
    button.setAttribute("aria-pressed", String(state.rotate));
}

/* -------------------------------------------------------------------------- */
/* Animation loop                                                             */
/* -------------------------------------------------------------------------- */

let lastFrame = performance.now();

function animate(now) {
    requestAnimationFrame(animate);

    const dt = Math.min((now - lastFrame) / 1000, 0.05);
    lastFrame = now;

    updateLayout();
    updateCamera(dt);
    updateLabels();
    starField.rotation.y += dt * 0.004;
    renderer.render(scene, camera);
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

async function boot() {
    setupScene();
    setupControls();
    setupUi();

    requestAnimationFrame(animate);

    const config = await api("config");
    connectStateStream();
    $("routesChk").checked = Boolean(config.routesDefault);

    if (config.hasTopology) {
        const response = await api("topology");
        applyTopology(response, {fit: true});
    } else if (config.autoScan) {
        await scan({initial: true});
    } else {
        showEmptyState();
    }
}

boot().catch((error) => {
    console.error(error);

    if (error.status === 401) {
        return;
    }

    const extra = showOverlay("Could not load the network map", error.message);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn primary";
    button.textContent = "Retry";
    button.addEventListener("click", () => location.reload());
    extra.appendChild(button);
});
