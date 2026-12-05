#!/usr/bin/env node

import mqtt from "mqtt";
import fs from "fs";
import http from "http";
import path from "path";
import yargs from "yargs";
import { homedir } from "os";
import { setTimeout as sleep } from "timers/promises";

import LgTvController from "./vendor/LgTvController.js";
import Events from "./vendor/Events.js";

import getConfig from "./get-config.js";
import paths from "./paths.js";
import { openPointerSocket } from "./pointer-socket.js";
import { COMMAND_SUBSCRIPTIONS, createTvBridge } from "./tv-bridge.js";

function migrateKeyfile() {
  const oldPath = path.join(homedir(), ".lgtv-keyfile");
  const newPath = path.join(paths.data, "keyfile");

  if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
    fs.mkdirSync(paths.data, { recursive: true });
    fs.renameSync(oldPath, newPath);
    console.log(`Migrated ${oldPath} -> ${newPath}`);
  }
}

migrateKeyfile();
fs.mkdirSync(paths.data, { recursive: true });

const argv = yargs(process.argv)
  .option("keyfile", {
    describe: "Path to the keyfile",
    type: "string",
    default: path.join(paths.data, "keyfile"),
  })
  .option("log-level", {
    describe: "Set the log level",
    choices: ["debug", "info", "warn", "error"],
    default: "info",
  })
  .parse();

const MQTT_CONFIG = getConfig(
  "mqtt.json",
  {
    host: "MQTT_BROKER_ADDRESS",
    username: "MQTT_BROKER_USERNAME",
    password: "MQTT_BROKER_PASSWORD",
  },
  ".mqtt-config.json"
);

const LGTV_CONFIG = getConfig(
  "lgtv.json",
  {
    ip: "LGTV_IP",
    mac: "LGTV_MAC",
    mqttBase: "MQTT_BASE_PATH",
    httpPort: "HTTP_PORT",
  },
  ".lgtv-config.json"
);

const topicPrefix = LGTV_CONFIG.mqttBase + "/";
const statusTopic = topicPrefix + "lwt";

const client = mqtt.connect({
  ...MQTT_CONFIG,
  will: {
    topic: statusTopic,
    payload: "Offline",
    retain: true,
  },
});

const loggerPrecedence = {
  debug: ["debug", "info", "warn", "error"],
  info: ["info", "warn", "error"],
  warn: ["warn", "error"],
  error: ["error"],
};

const allowedLoggers = loggerPrecedence[argv["log-level"]];

function NOP() {}

const lg = new LgTvController(
  LGTV_CONFIG.ip,
  LGTV_CONFIG.mac,
  "LG TV",
  argv.keyfile,
  undefined,
  undefined,
  {
    info: allowedLoggers.includes("info") ? console.info : NOP,
    warn: allowedLoggers.includes("warn") ? console.warn : NOP,
    debug: allowedLoggers.includes("debug") ? console.debug : NOP,
    error: allowedLoggers.includes("error") ? console.error : NOP,
  }
);

// the TV drops remote keys that arrive back to back
const REMOTE_KEY_DELAY_MS = 600;

// keys from all button messages go out one at a time, REMOTE_KEY_DELAY_MS apart
let remoteKeyQueue = Promise.resolve();

function pressRemoteKeys(keys) {
  remoteKeyQueue = remoteKeyQueue
    .then(async () => {
      const socket = await openPointerSocket((uri) => lg.tvRequest(uri));

      try {
        for (const key of keys) {
          console.log("sending remote key:", key);
          socket.press(key);
          await sleep(REMOTE_KEY_DELAY_MS);
        }
      } finally {
        socket.close();
      }
    })
    .catch((error) => console.error("sending remote keys failed:", error));
}

const bridge = createTvBridge({
  lg,
  publish(topic, value) {
    client.publishAsync(topicPrefix + topic, value, { retain: true });
  },
  pressRemoteKeys,
});

const originalDisconnect = lg.disconnect.bind(lg);
lg.disconnect = function () {
  originalDisconnect();
  bridge.onDisconnected();
};

const lgEventHandlers = {
  [Events.TV_TURNED_ON]: () => bridge.onTvTurnedOn(),
  [Events.TV_TURNED_OFF]: () => bridge.onTvTurnedOff(),
  [Events.PIXEL_REFRESHER_STARTED]: () => bridge.onPixelRefresherStarted(),
  [Events.AUDIO_STATUS_CHANGED]: (value) => bridge.onAudioStatusChanged(value),
  [Events.PICTURE_SETTINGS_CHANGED]: (value) =>
    bridge.onPictureSettingsChanged(value),
  [Events.SCREEN_STATE_CHANGED]: (value) => bridge.onScreenStateChanged(value),
  [Events.FOREGROUND_APP_CHANGED]: (value) =>
    bridge.onForegroundAppChanged(value),
  [Events.SETUP_FINISHED]: () => {
    console.log("setup finished!\nlist of external inputs:");
    console.log(lg.getExternalInputList());
    bridge.onSetupFinished();
  },
};

Object.entries(lgEventHandlers).forEach(([event, handler]) => {
  lg.on(event, (value) => {
    console.log("got lg event:", event, "with value:", value);
    handler(value);
  });
});

lg.connect();

client.on("message", (topic, message, packet) => {
  if (!topic.startsWith(topicPrefix)) {
    console.log("ignoring message outside mqttBase:", topic);
    return;
  }

  const subtopic = topic.slice(topicPrefix.length);
  const mqttValue = message.toString();
  bridge.onMqttCommand(subtopic, mqttValue, { retain: packet.retain });
});

client.on("connect", () => {
  client.publishAsync(statusTopic, "Online", { retain: true });
  COMMAND_SUBSCRIPTIONS.forEach((subtopic) => {
    console.log("subscribing to topic:", subtopic);
    client.subscribe(topicPrefix + subtopic);
  });
});

const SCREENSHOT_FETCH_TIMEOUT_MS = 5000;

// the TV stores each capture on its own web server and returns the image URL.
// That URL is sometimes https with a self-signed certificate, and the same
// path is also served over plain http on port 3000
async function captureScreenshot() {
  const response = await lg.tvRequest("ssap://tv/executeOneShot");

  if (!response?.imageUri) {
    return null;
  }

  const imageUrl = new URL(response.imageUri);
  imageUrl.protocol = "http:";
  imageUrl.port = "3000";

  const image = await fetch(imageUrl, {
    signal: AbortSignal.timeout(SCREENSHOT_FETCH_TIMEOUT_MS),
  });

  if (!image.ok) {
    throw new Error(`fetching ${imageUrl} failed with ${image.status}`);
  }

  return Buffer.from(await image.arrayBuffer());
}

const server = http.createServer(async (req, res) => {
  const [pathname] = req.url.split("?");

  if (req.method !== "GET" || pathname !== "/screenshot.jpg") {
    res.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
    return;
  }

  if (!bridge.isReady()) {
    res.writeHead(503, { "content-type": "text/plain" }).end("tv is off\n");
    return;
  }

  try {
    const image = await captureScreenshot();

    if (!image) {
      res
        .writeHead(502, { "content-type": "text/plain" })
        .end("tv returned no capture\n");
      return;
    }

    res
      .writeHead(200, {
        "content-type": "image/jpeg",
        "cache-control": "no-store",
      })
      .end(image);
  } catch (error) {
    console.error("screenshot failed:", error);
    res
      .writeHead(502, { "content-type": "text/plain" })
      .end("screenshot failed\n");
  }
});

server.listen(LGTV_CONFIG.httpPort, () => {
  console.log("http server listening on port:", LGTV_CONFIG.httpPort);
});
