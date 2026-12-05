import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

import { COMMAND_SUBSCRIPTIONS, REMOTE_KEYS, createTvBridge } from "./tv-bridge.js";

function createHarness(t, wakeTimeoutMs = 45_000) {
  let tvOn = false;
  let now = 0;
  let nextId = 1;
  const activeTimers = new Map();
  const calls = [];
  const published = [];

  const timers = {
    setTimeout(fn, delay) {
      const id = nextId++;
      activeTimers.set(id, { fn, due: now + delay });
      return id;
    },
    clearTimeout: (id) => activeTimers.delete(id),
    activeCount: () => activeTimers.size,
    tick(ms) {
      const target = now + ms;
      while (true) {
        const next = [...activeTimers].reduce(
          (best, cur) => (cur[1].due <= target && (!best || cur[1].due < best[1].due) ? cur : best),
          null
        );
        if (!next) break;
        activeTimers.delete(next[0]);
        now = next[1].due;
        next[1].fn();
      }
      now = target;
    },
  };

  const lg = {
    isTvOn: () => tvOn,
    setTvOn: (v) => { tvOn = v; },
    turnOn: () => calls.push(["turnOn"]),
    turnOff: () => calls.push(["turnOff"]),
    setVolumeLevel: (level) => calls.push(["setVolumeLevel", level]),
    setBacklight: (level) => calls.push(["setBacklight", level]),
    turnOnTvScreen: () => calls.push(["turnOnTvScreen"]),
    turnOffTvScreen: () => calls.push(["turnOffTvScreen"]),
    launchApp: (appId) => calls.push(["launchApp", appId]),
  };

  const bridge = createTvBridge({
    lg,
    publish: (topic, value) => published.push([topic, value]),
    pressRemoteKeys: (keys) => calls.push(["pressRemoteKeys", keys]),
    wakeTimeoutMs,
    timers,
    log: { log() {}, warn() {}, error() {} },
  });
  t.after(() => bridge.dispose());

  const clear = () => { calls.length = 0; published.length = 0; };
  const boot = ({ input = "com.webos.app.hdmi1", volume = 8, backlight = 100 } = {}) => {
    bridge.onForegroundAppChanged({ appId: input });
    lg.setTvOn(true);
    bridge.onTvTurnedOn();
    bridge.onAudioStatusChanged({ volume });
    bridge.onPictureSettingsChanged({ backlight });
    bridge.onSetupFinished();
  };

  return { lg, bridge, calls, published, timers, clear, boot };
}

describe("tv-bridge", () => {
  it("exposes /set command topics and keeps REMOTE_KEYS synced with vendor", () => {
    assert.deepEqual(COMMAND_SUBSCRIPTIONS, [
      "power/set", "input/set", "volume/set", "backlight/set", "screen/set", "button",
    ]);
    const vendor = fs.readFileSync(new URL("./vendor/LgTvController.js", import.meta.url), "utf8");
    const match = vendor.match(/const REMOTE_COMMANDS = (\[[^\]]+\]);/);
    assert.deepEqual(REMOTE_KEYS, JSON.parse(match[1]));
  });

  it("coalesces stateful commands, queues buttons FIFO, suppresses boot flicker, and flushes in order", (t) => {
    const { bridge, calls, published, boot } = createHarness(t);

    bridge.onMqttCommand("power/set", "on");
    for (const [topic, val] of [
      ["volume/set", "12"], ["volume/set", "20"],
      ["backlight/set", "40"], ["backlight/set", "65"],
      ["button", "DOWN DOWN"],
      ["input/set", "com.webos.app.hdmi1"], ["input/set", "com.webos.app.hdmi2"],
      ["screen/set", "on"], ["screen/set", "off"],
      ["button", "ENTER"],
    ]) bridge.onMqttCommand(topic, val);

    assert.equal(bridge.getState(), "waking");
    assert.deepEqual(calls, [["turnOn"]]);
    assert.deepEqual(published, []);

    boot({ input: "com.webos.app.hdmi1", volume: 8, backlight: 100 });

    assert.equal(bridge.getState(), "ready");
    assert.deepEqual(calls, [
      ["turnOn"],
      ["launchApp", "com.webos.app.hdmi2"],
      ["setVolumeLevel", 20],
      ["setBacklight", 65],
      ["turnOffTvScreen"],
      ["pressRemoteKeys", ["DOWN", "DOWN"]],
      ["pressRemoteKeys", ["ENTER"]],
    ]);
    assert.deepEqual(published, [["power", "on"]]);
  });

  it("publishes non-queued boot state and retained state when queued value already matches boot", (t) => {
    const { lg, bridge, calls, published, clear, boot } = createHarness(t);

    boot({ input: "com.webos.app.hdmi1", volume: 8, backlight: 100 });
    lg.setTvOn(false);
    bridge.onDisconnected();
    clear();

    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("input/set", "com.webos.app.hdmi2");
    bridge.onMqttCommand("volume/set", "8");
    boot({ input: "com.webos.app.hdmi1", volume: 8, backlight: 90 });

    assert.deepEqual(calls, [["turnOn"], ["launchApp", "com.webos.app.hdmi2"], ["setVolumeLevel", 8]]);
    assert.deepEqual(published, [
      ["power", "on"], ["backlight", "90"], ["screen", "on"], ["volume", "8"],
    ]);

    bridge.onForegroundAppChanged({ appId: "com.webos.app.hdmi2" });
    assert.deepEqual(published.at(-1), ["input", "com.webos.app.hdmi2"]);
  });

  it("ignores retained messages on all command topics", (t) => {
    const { bridge, calls, published } = createHarness(t);
    for (const [topic, val] of [
      ["power/set", "on"], ["input/set", "com.webos.app.hdmi2"], ["volume/set", "20"],
      ["backlight/set", "50"], ["screen/set", "on"], ["button", "ENTER"],
    ]) bridge.onMqttCommand(topic, val, { retain: true });

    assert.equal(bridge.getState(), "off");
    assert.deepEqual(calls, []);
    assert.deepEqual(published, []);
  });

  it("drops non-power commands when off without waking and reverts Homebridge state", (t) => {
    const { lg, bridge, calls, published, clear, boot } = createHarness(t);

    boot({ input: "com.webos.app.hdmi1" });
    lg.setTvOn(false);
    bridge.onDisconnected();
    clear();

    for (const [topic, val] of [
      ["input/set", "com.webos.app.hdmi2"], ["volume/set", "25"],
      ["backlight/set", "50"], ["screen/set", "on"], ["button", "UP"],
    ]) bridge.onMqttCommand(topic, val);

    assert.equal(bridge.getState(), "off");
    assert.deepEqual(calls, []);
    assert.deepEqual(published, [
      ["input", "com.webos.app.hdmi1"], ["volume", "0"], ["backlight", "0"], ["screen", "off"],
    ]);
  });

  it("cancels wake on mid-wake power/set = off, turns TV off if WoL wakes it, and supports resuming", (t) => {
    const { lg, bridge, calls, published, clear, boot } = createHarness(t);

    boot({ input: "com.webos.app.hdmi1" });
    lg.setTvOn(false);
    bridge.onDisconnected();
    clear();

    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("input/set", "com.webos.app.hdmi2");
    bridge.onMqttCommand("button", "ENTER");
    bridge.onMqttCommand("power/set", "off");
    assert.equal(bridge.getState(), "cancelling_wake");
    assert.deepEqual(published, [
      ["power", "off"], ["backlight", "0"], ["volume", "0"], ["screen", "off"],
      ["input", "com.webos.app.hdmi1"],
    ]);

    // Non-power commands while cancelling_wake revert like off
    bridge.onMqttCommand("volume/set", "20");
    assert.deepEqual(published.at(-1), ["volume", "0"]);

    clear();
    boot({ input: "com.webos.app.hdmi1", volume: 8, backlight: 100 });
    assert.equal(bridge.getState(), "off");
    assert.deepEqual(calls, [["turnOff"]]);
    assert.deepEqual(published, [
      ["power", "off"], ["backlight", "0"], ["volume", "0"], ["screen", "off"],
    ]);

    // Resuming power/set = on from cancelling_wake stays on
    lg.setTvOn(false);
    bridge.onDisconnected();
    clear();
    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("power/set", "off");
    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("volume/set", "14");
    boot();
    assert.equal(bridge.getState(), "ready");
    assert.deepEqual(calls, [["turnOn"], ["turnOn"], ["setVolumeLevel", 14]]);
  });

  it("expires wake and cancel-wake timers cleanly and refreshes timer on repeat power/set = on", (t) => {
    const { lg, bridge, calls, published, timers, clear, boot } = createHarness(t, 10_000);

    boot({ input: "com.webos.app.hdmi1" });
    lg.setTvOn(false);
    bridge.onDisconnected();
    clear();

    // Repeat power/set = on extends deadline and preserves queue
    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("input/set", "com.webos.app.hdmi2");
    bridge.onMqttCommand("button", "HOME");
    timers.tick(8_000);
    bridge.onMqttCommand("power/set", "on");
    timers.tick(5_000);
    assert.equal(bridge.getState(), "waking");
    assert.equal(timers.activeCount(), 1);

    // Remaining 5s expires wake queue and reverts off state + input
    timers.tick(5_000);
    assert.equal(bridge.getState(), "off");
    assert.equal(timers.activeCount(), 0);
    assert.deepEqual(published, [
      ["power", "off"], ["backlight", "0"], ["volume", "0"], ["screen", "off"],
      ["input", "com.webos.app.hdmi1"],
    ]);

    // Cancelled wake window also expires so a later manual boot stays on
    clear();
    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("power/set", "off");
    timers.tick(10_000);
    assert.equal(bridge.getState(), "off");
    assert.equal(timers.activeCount(), 0);

    clear();
    boot({ input: "com.webos.app.hdmi2", volume: 12, backlight: 80 });
    assert.equal(bridge.getState(), "ready");
    assert.deepEqual(calls, []);
    assert.deepEqual(published, [
      ["power", "on"], ["input", "com.webos.app.hdmi2"],
      ["volume", "12"], ["backlight", "80"], ["screen", "on"],
    ]);
  });

  it("handles Active Standby, setupFinished ordering, mid-wake disconnect, and external wake", (t) => {
    const { lg, bridge, calls, published, clear } = createHarness(t);

    // Connect while in Active Standby: setupFinished without isTvOn stays off
    bridge.onAudioStatusChanged({ volume: 10 });
    bridge.onSetupFinished();
    assert.equal(bridge.getState(), "off");
    assert.deepEqual(published, []);

    // Wake from Active Standby completes on TV_TURNED_ON (no second SETUP_FINISHED)
    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("input/set", "com.webos.app.hdmi2");
    lg.setTvOn(true);
    bridge.onTvTurnedOn();
    assert.equal(bridge.getState(), "ready");
    assert.deepEqual(calls, [["turnOn"], ["launchApp", "com.webos.app.hdmi2"]]);

    // Pixel Refresher keeps socket open (setupFinished = true), mid-wake disconnect resets it
    clear();
    lg.setTvOn(false);
    bridge.onPixelRefresherStarted();
    assert.equal(bridge.getState(), "off");

    clear();
    bridge.onMqttCommand("power/set", "on");
    bridge.onMqttCommand("backlight/set", "70");
    bridge.onDisconnected();
    assert.equal(bridge.getState(), "waking");
    assert.deepEqual(published, []);

    // On new socket, TV_TURNED_ON alone is not ready until SETUP_FINISHED
    lg.setTvOn(true);
    bridge.onTvTurnedOn();
    assert.equal(bridge.getState(), "waking");
    assert.deepEqual(calls, [["turnOn"]]);
    bridge.onSetupFinished();
    assert.equal(bridge.getState(), "ready");
    assert.deepEqual(calls, [["turnOn"], ["setBacklight", 70]]);

    // External wake (physical remote) holds commands between TV_TURNED_ON and SETUP_FINISHED
    lg.setTvOn(false);
    bridge.onDisconnected();
    clear();
    lg.setTvOn(true);
    bridge.onTvTurnedOn();
    bridge.onMqttCommand("volume/set", "16");
    bridge.onSetupFinished();
    assert.equal(bridge.getState(), "ready");
    assert.deepEqual(calls, [["setVolumeLevel", 16]]);
  });

  it("dispatches immediately when ready, ignores invalid payloads and non-hdmi apps, and tracks screen", (t) => {
    const { bridge, calls, published, clear, boot } = createHarness(t);
    boot({ input: "com.webos.app.hdmi1" });
    clear();

    for (const [topic, val] of [
      ["power/set", "toggle"], ["volume/set", "abc"], ["volume/set", "-1"],
      ["volume/set", "101"], ["backlight/set", ""], ["screen/set", "dim"],
      ["input/set", "   "], ["button", "   "], ["button", "UP BAD_KEY"],
    ]) bridge.onMqttCommand(topic, val);
    bridge.onForegroundAppChanged({ appId: "netflix" });
    assert.deepEqual(calls, []);
    assert.deepEqual(published, []);

    for (const [topic, val] of [
      ["input/set", "com.webos.app.hdmi2"], ["volume/set", "15"], ["backlight/set", "80"],
      ["screen/set", "off"], ["screen/set", "on"], ["button", "LEFT ENTER"], ["power/set", "off"],
    ]) bridge.onMqttCommand(topic, val);
    assert.deepEqual(calls, [
      ["launchApp", "com.webos.app.hdmi2"], ["setVolumeLevel", 15], ["setBacklight", 80],
      ["turnOffTvScreen"], ["turnOnTvScreen"], ["pressRemoteKeys", ["LEFT", "ENTER"]], ["turnOff"],
    ]);

    bridge.onScreenStateChanged({ state: "Screen Off" });
    bridge.onScreenStateChanged({ state: "Screen Off", processing: "Screen On" });
    bridge.onScreenStateChanged({ state: "Screen On" });
    assert.deepEqual(published, [["screen", "off"], ["screen", "on"]]);
  });
});
