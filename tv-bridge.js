// key names accepted by sendRemoteInputSocketCommand in vendor/LgTvController.js
// (its REMOTE_COMMANDS list)
export const REMOTE_KEYS = [
  "1", "2", "3", "4", "5", "6", "7", "8", "9", "0",
  "LIST", "AD", "DASH", "MUTE", "VOLUMEUP", "VOLUMEDOWN", "CHANNELUP", "CHANNELDOWN",
  "HOME", "MENU", "UP", "DOWN", "LEFT", "RIGHT", "CLICK", "BACK", "EXIT",
  "PROGRAM", "ENTER", "INFO", "RED", "GREEN", "YELLOW", "BLUE",
  "LIVE_ZOOM", "CC", "PLAY", "PAUSE", "REWIND", "FASTFORWARD", "POWER",
  "FAVORITES", "RECORD", "FLASHBACK", "QMENU", "GOTOPREV", "GOTONEXT",
  "3D_MODE", "SAP", "ASPECT_RATIO", "EJECT", "MYAPPS", "RECENT",
  "BS", "BS_NUM_1", "BS_NUM_2", "BS_NUM_3", "BS_NUM_4", "BS_NUM_5", "BS_NUM_6",
  "BS_NUM_7", "BS_NUM_8", "BS_NUM_9", "BS_NUM_10", "BS_NUM_11", "BS_NUM_12",
  "CS1", "CS1_NUM_1", "CS1_NUM_2", "CS1_NUM_3", "CS1_NUM_4", "CS1_NUM_5", "CS1_NUM_6",
  "CS1_NUM_7", "CS1_NUM_8", "CS1_NUM_9", "CS1_NUM_10", "CS1_NUM_11", "CS1_NUM_12",
  "CS2", "CS2_NUM_1", "CS2_NUM_2", "CS2_NUM_3", "CS2_NUM_4", "CS2_NUM_5", "CS2_NUM_6",
  "CS2_NUM_7", "CS2_NUM_8", "CS2_NUM_9", "CS2_NUM_10", "CS2_NUM_11", "CS2_NUM_12",
  "TER", "TER_NUM_1", "TER_NUM_2", "TER_NUM_3", "TER_NUM_4", "TER_NUM_5", "TER_NUM_6",
  "TER_NUM_7", "TER_NUM_8", "TER_NUM_9", "TER_NUM_10", "TER_NUM_11", "TER_NUM_12",
  "3DIGIT_INPUT", "BML_DATA", "JAPAN_DISPLAY", "TELETEXT", "TEXTOPTION",
  "MAGNIFIER_ZOOM", "SCREEN_REMOT",
];

const REMOTE_KEY_SET = new Set(REMOTE_KEYS);

const parseOnOff = (raw) => (raw === "on" || raw === "off" ? raw : null);
const parseInput = (raw) => raw.trim() || null;
const parsePercent = (raw) => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value <= 100 ? value : null;
};

// Keys follow wake flush order: input first so per-input picture settings apply
// to the target input, and screen last so launching an input cannot re-wake it.
const STATEFUL_ACTIONS = {
  input: {
    parse: parseInput,
    apply: (lg, value) => lg.launchApp(value),
    offValue: (reported) => reported.input,
  },
  volume: {
    parse: parsePercent,
    apply: (lg, value) => lg.setVolumeLevel(value),
    offValue: () => "0",
  },
  backlight: {
    parse: parsePercent,
    apply: (lg, value) => lg.setBacklight(value),
    offValue: () => "0",
  },
  screen: {
    parse: parseOnOff,
    apply: (lg, value) =>
      value === "on" ? lg.turnOnTvScreen() : lg.turnOffTvScreen(),
    offValue: () => "off",
  },
};

export const WAKE_FLUSH_ORDER = Object.keys(STATEFUL_ACTIONS);
export const STATEFUL_TOPICS = ["power", ...WAKE_FLUSH_ORDER];
export const COMMAND_SUBSCRIPTIONS = [
  ...STATEFUL_TOPICS.map((topic) => `${topic}/set`),
  "button",
];
export const DEFAULT_WAKE_TIMEOUT_MS = 45_000;

export function createTvBridge({
  lg,
  publish,
  pressRemoteKeys,
  wakeTimeoutMs = DEFAULT_WAKE_TIMEOUT_MS,
  timers = globalThis,
  log = console,
}) {
  // Discriminated union:
  // { kind: "off" }
  // { kind: "waking", pending: Map<string, string|number>, buttonQueue: string[][], timer }
  // { kind: "cancelling_wake", timer }
  // { kind: "ready" }
  let lifecycle = { kind: "off" };
  let setupFinished = false;
  const reported = {};
  let tvState = {};

  function forcePublish(topic, value) {
    publish(topic, value);
    reported[topic] = value;
  }

  function publishIfDiffers(topic, value) {
    if (reported[topic] !== value) forcePublish(topic, value);
  }

  function publishOffState({ revertInput = false } = {}) {
    forcePublish("power", "off");
    forcePublish("backlight", "0");
    forcePublish("volume", "0");
    forcePublish("screen", "off");
    if (revertInput && reported.input !== undefined) {
      forcePublish("input", reported.input);
    }
  }

  function clearTimer() {
    if (lifecycle.kind === "waking" || lifecycle.kind === "cancelling_wake") {
      timers.clearTimeout(lifecycle.timer);
    }
  }

  function enterWaking({ sendWake = true, pending = new Map(), buttonQueue = [] } = {}) {
    clearTimer();
    const timer = timers.setTimeout(() => {
      if (lifecycle.kind !== "waking") return;
      const hadPendingInput = lifecycle.pending.has("input");
      lifecycle = { kind: "off" };
      log.log("tv wake timed out, dropping pending commands");
      publishOffState({ revertInput: hadPendingInput });
    }, wakeTimeoutMs);
    lifecycle = { kind: "waking", pending, buttonQueue, timer };
    if (sendWake) lg.turnOn();
  }

  function enterCancellingWake() {
    clearTimer();
    const timer = timers.setTimeout(() => {
      if (lifecycle.kind !== "cancelling_wake") return;
      lifecycle = { kind: "off" };
      log.log("cancelled wake window expired");
    }, wakeTimeoutMs);
    lifecycle = { kind: "cancelling_wake", timer };
  }

  function flushAndEnterReady(pending, buttonQueue) {
    clearTimer();
    lifecycle = { kind: "ready" };
    forcePublish("power", "on");

    for (const topic of WAKE_FLUSH_ORDER) {
      if (pending.has(topic)) continue;
      if (topic === "screen") {
        forcePublish("screen", tvState.screen ?? "on");
      } else if (tvState[topic] !== undefined) {
        publishIfDiffers(topic, tvState[topic]);
      }
    }

    for (const topic of WAKE_FLUSH_ORDER) {
      if (!pending.has(topic)) continue;
      const value = pending.get(topic);
      STATEFUL_ACTIONS[topic].apply(lg, value);
      // If the TV booted already matching the queued value, webOS may not emit
      // a second change event, so publish the retained value now.
      if (tvState[topic] === String(value)) {
        publishIfDiffers(topic, String(value));
      }
    }

    for (const keys of buttonQueue) pressRemoteKeys(keys);
  }

  function checkReadyTransition() {
    if (!setupFinished || !lg.isTvOn()) return;

    if (lifecycle.kind === "waking") {
      flushAndEnterReady(lifecycle.pending, lifecycle.buttonQueue);
    } else if (lifecycle.kind === "cancelling_wake") {
      clearTimer();
      lifecycle = { kind: "off" };
      log.log("tv woke after power-off request, turning off");
      lg.turnOff();
      publishOffState();
    } else if (lifecycle.kind === "off") {
      flushAndEnterReady(new Map(), []);
    }
  }

  function handleTvStateEvent(topic, value) {
    tvState[topic] = value;
    if (lifecycle.kind === "ready") publishIfDiffers(topic, value);
  }

  function handlePowerCommand(rawValue) {
    const command = parseOnOff(rawValue);
    if (command === null) return log.log("ignoring invalid power command:", rawValue);

    if (command === "on") {
      if (lifecycle.kind === "ready") return forcePublish("power", "on");
      const preserved = lifecycle.kind === "waking"
        ? { pending: lifecycle.pending, buttonQueue: lifecycle.buttonQueue }
        : {};
      return enterWaking({ sendWake: true, ...preserved });
    }

    if (lifecycle.kind === "ready") return lg.turnOff();
    if (lifecycle.kind === "waking") {
      const hadPendingInput = lifecycle.pending.has("input");
      enterCancellingWake();
      return publishOffState({ revertInput: hadPendingInput });
    }
    publishOffState();
  }

  function handleButtonCommand(rawValue) {
    const keys = rawValue.split(/\s+/).filter(Boolean);
    if (keys.length === 0) return log.log("ignoring empty button message");
    const unknown = keys.filter((key) => !REMOTE_KEY_SET.has(key));
    if (unknown.length > 0) return log.log("ignoring button message, unknown keys:", unknown);

    if (lifecycle.kind === "ready") return pressRemoteKeys(keys);
    if (lifecycle.kind === "waking") return lifecycle.buttonQueue.push(keys);
    log.log("tv is off, ignoring button message:", rawValue);
  }

  function onMqttCommand(subtopic, rawValue, { retain = false } = {}) {
    log.log("got mqtt command for topic:", subtopic, "with value:", rawValue);
    if (retain) return log.log("ignoring retained command for topic:", subtopic);
    if (subtopic === "power/set") return handlePowerCommand(rawValue);
    if (subtopic === "button") return handleButtonCommand(rawValue);

    const topic = subtopic.endsWith("/set") ? subtopic.slice(0, -4) : null;
    const action = topic ? STATEFUL_ACTIONS[topic] : null;
    if (!action) return log.log("no handler for topic:", subtopic);

    const parsed = action.parse(rawValue);
    if (parsed === null) {
      return log.log("ignoring invalid command for topic:", topic, "with value:", rawValue);
    }

    if (lifecycle.kind === "ready") return action.apply(lg, parsed);
    if (lifecycle.kind === "waking") return lifecycle.pending.set(topic, parsed);

    log.log("tv is off, ignoring command for topic:", topic, "with value:", rawValue);
    const revertValue = action.offValue(reported);
    if (revertValue !== undefined) forcePublish(topic, revertValue);
  }

  function handleTvPoweredOff() {
    tvState = {};
    if (lifecycle.kind === "ready" || lifecycle.kind === "off") {
      lifecycle = { kind: "off" };
      publishOffState();
    }
  }

  return {
    onMqttCommand,
    onTvTurnedOn() {
      tvState.screen = "on";
      if (setupFinished && lg.isTvOn()) return checkReadyTransition();
      if (lifecycle.kind === "off") enterWaking({ sendWake: false });
    },
    onTvTurnedOff: handleTvPoweredOff,
    onPixelRefresherStarted: handleTvPoweredOff,
    onSetupFinished() {
      setupFinished = true;
      checkReadyTransition();
    },
    onDisconnected() {
      setupFinished = false;
      handleTvPoweredOff();
    },
    onAudioStatusChanged(value) {
      if (value?.volume !== undefined) handleTvStateEvent("volume", `${value.volume}`);
    },
    onPictureSettingsChanged(value) {
      if (value?.backlight !== undefined) handleTvStateEvent("backlight", `${value.backlight}`);
    },
    onForegroundAppChanged(value) {
      if (typeof value?.appId === "string" && value.appId.includes("hdmi")) {
        handleTvStateEvent("input", value.appId);
      }
    },
    onScreenStateChanged(value) {
      if (value?.state === "Screen On" || value?.processing === "Screen On") {
        handleTvStateEvent("screen", "on");
      } else if (value?.state === "Screen Off") {
        handleTvStateEvent("screen", "off");
      }
    },
    isReady: () => lifecycle.kind === "ready",
    getState: () => lifecycle.kind,
    dispose() {
      clearTimer();
      lifecycle = { kind: "off" };
    },
  };
}
