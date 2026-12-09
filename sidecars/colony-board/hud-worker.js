"use strict";

// Zero-dependency 1s timer Web Worker so unfocused Chromium popout HUDs
// never throttle live worker elapsed timers or reconnect heartbeats.
let timerId = null;
let intervalMs = 1000;

function startTicker(nextMs) {
  if (Number.isFinite(Number(nextMs)) && Number(nextMs) >= 250) {
    intervalMs = Math.min(60000, Math.round(Number(nextMs)));
  }
  if (timerId !== null) clearInterval(timerId);
  timerId = setInterval(() => {
    self.postMessage({ type: "tick", now: Date.now() });
  }, intervalMs);
}

self.addEventListener("message", (ev) => {
  const msg = ev?.data || {};
  if (msg.type === "stop") {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
    return;
  }
  if (msg.type === "start") {
    startTicker(msg.intervalMs);
  }
});

startTicker(1000);
