#!/usr/bin/env bash
#
# Installs the Zigbee network 3D map as a Zigbee2MQTT external extension.
#
#   ./install.sh
#   ZIGBEE2MQTT_DATA=/opt/zigbee2mqtt/data ./install.sh
#
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${ZIGBEE2MQTT_DATA:-${SOURCE_DIR}/../../data}"

if [ ! -d "${DATA_DIR}" ]; then
    echo "Data directory '${DATA_DIR}' does not exist." >&2
    echo "Set ZIGBEE2MQTT_DATA to the data directory of your Zigbee2MQTT installation." >&2
    exit 1
fi

DATA_DIR="$(cd "${DATA_DIR}" && pwd)"
DEST_DIR="${DATA_DIR}/external_extensions"

mkdir -p "${DEST_DIR}"

cp "${SOURCE_DIR}/network-map-3d.mjs" "${DEST_DIR}/network-map-3d.mjs"
rm -rf "${DEST_DIR}/network-map-3d-web"
cp -R "${SOURCE_DIR}/network-map-3d-web" "${DEST_DIR}/network-map-3d-web"

if [ ! -f "${DEST_DIR}/network-map-3d.config.json" ]; then
    cp "${SOURCE_DIR}/config.example.json" "${DEST_DIR}/network-map-3d.config.json"
    echo "Created ${DEST_DIR}/network-map-3d.config.json"
fi

echo "Installed network-map-3d into ${DEST_DIR}"
echo
echo "Make sure 'advanced.enable_external_js' is enabled in your Zigbee2MQTT configuration,"
echo "then restart Zigbee2MQTT (or save the extension through the frontend)."
echo "Open http://localhost:8099/ once the bridge is running."
