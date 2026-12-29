#!/usr/bin/env node
/**
 * Hostile concurrency fuzzer for the V7 multi-mode touchscreen interface.
 *
 * Runs the real built static/ime.html + static/ime.css + static/script.js in
 * headless Chromium against the real src/ime-sandbox.ts protocol under hostile
 * schedules:
 *  - delayed, reordered, and duplicated Plover RPC & inference replies
 *  - out-of-order displayRevision callbacks (stale touch/mode/snapshot packets)
 *  - rapid hardware keyboard attach/detach + Touch/HW toggle storms
 *  - editor epoch transitions while dictionary pairs / onsets / glides are armed
 *  - snapshots arriving MID-GESTURE (between pointerdown and pointerup)
 */
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { buildSync } = require("esbuild");
const { runInNewContext } = require("node:vm");
const puppeteer = require("puppeteer");

const ROOT = path.resolve(__dirname, "..");
const STATIC_DIR = path.join(ROOT, "static");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    const file = path.normalize(
      path.join(STATIC_DIR, pathname === "/" ? "/ime.html" : pathname),
    );
    if (!file.startsWith(`${STATIC_DIR}${path.sep}`)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": file.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : file.endsWith(".css")
            ? "text/css; charset=utf-8"
            : "text/html; charset=utf-8",
      });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` }),
    );
  });
}

function createIsolate(bundle) {
  const global = { console: { log() {}, error() {} } };
  runInNewContext(bundle, global);
  return global.v7Input;
}

async function runSeed(browser, url, bundle, seed, steps) {
  const rand = mulberry32(seed);
  const nextInt = (n) => Math.floor(rand() * n);
  const isolate = createIsolate(bundle);

  // Authoritative native service model
  const native = {
    epoch: 1,
    sessionId: 1,
    steno: true,
    telex: false,
    telexReady: true,
    rawOutline: false,
    ploverPaused: false,
    ploverAvailable: true,
    ploverEnabled: false,
    modelState: "ready",
    modelError: "",
    slots: ["slot0", null, "slot2", ...Array(7).fill(null)],
    hwConnected: false,
    touchOverride: false,
    revision: 0,
    snapshot: null,
  };

  const touchVisible = () => !native.hwConnected || native.touchOverride;
  const ctx = () => ({
    epoch: native.epoch,
    editorSessionId: native.sessionId,
    steno: native.steno,
    telex: native.telex,
    telexReady: native.telexReady,
    rawOutline: native.rawOutline,
    ploverPaused: native.ploverPaused,
    ploverAvailable: native.ploverAvailable,
    modelState: native.modelState,
    modelError: native.modelError,
    slots: native.slots.slice(),
    hardwareKeyboardConnected: native.hwConnected,
    touchUiVisible: touchVisible(),
  });

  // Pending hostile async Plover replies that we can deliver out-of-order/late
  const pendingPlover = [];
  const staleSnapshots = [];
  let acceptedTouchCalls = 0;
  let droppedStaleEpochCalls = 0;
  const recentChords = [];

  async function processPacket(packet, page) {
    if (packet.snapshot && packet.snapshot.epoch === native.epoch) {
      native.snapshot = packet.snapshot;
      native.ploverEnabled = packet.snapshot.ploverEnabled;
    }
    for (const eff of packet.effects || []) {
      if (eff.type === "infer") {
        const req = JSON.parse(eff.body);
        const v7s = req.islands.filter((i) => i.kind === "v7");
        const top = v7s.map((i) => `w_${i.code}`);
        const alt = v7s.map((i) => `a_${i.code}`);
        const next = JSON.parse(
          await isolate.reply(eff.id, { candidates: [top, alt] }, ""),
        );
        await processPacket(next, page);
      } else if (eff.type === "plover") {
        const replyValue =
          eff.method === "translate"
            ? { output: [{ type: "committed", text: `p${eff.id}` }] }
            : { output: [] };
        pendingPlover.push({ id: eff.id, value: replyValue });
      }
    }
    if (page && native.snapshot) {
      const rev = ++native.revision;
      if (staleSnapshots.length < 8) {
        staleSnapshots.push({
          snap: structuredClone(native.snapshot),
          rev,
          hw: native.hwConnected,
          touch: touchVisible(),
        });
      }
      await syncBridge(page);
      await page.evaluate(
        (snap, r) => window.handleAndroidInputSnapshot(snap, r),
        native.snapshot,
        rev,
      );
    }
  }

  async function syncBridge(page) {
    await page.evaluate(
      (s) => {
        window.__native = s;
      },
      {
        ...native,
        touchVisible: touchVisible(),
      },
    );
  }

  // Warm initial snapshot
  await processPacket(
    JSON.parse(await isolate.dispatch({ type: "refresh", context: ctx() })),
    null,
  );

  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 460, deviceScaleFactor: 1 });

  await page.exposeFunction("__fuzzDispatch", async (json) => {
    const cmd = JSON.parse(json);
    const isTouchAction = !(cmd.type === "select" || cmd.type === "clipboard");
    if (isTouchAction) {
      if (cmd.sessionId !== native.sessionId) {
        droppedStaleEpochCalls += 1;
        return;
      }
      cmd.epoch = native.epoch;
    } else if (cmd.epoch !== native.epoch) {
      droppedStaleEpochCalls += 1;
      return;
    }
    acceptedTouchCalls += 1;
    if (cmd.type === "chord") recentChords.push(cmd.stroke);
    const packet = JSON.parse(
      await isolate.dispatch({ ...cmd, context: ctx() }),
    );
    await processPacket(packet, page);
  });

  await page.exposeFunction("__fuzzBridge", async (action, arg1, arg2) => {
    if (action === "setTouch") {
      native.touchOverride = native.hwConnected && Boolean(arg1);
      const rev = ++native.revision;
      await syncBridge(page);
      await page.evaluate(
        (hw, tv, r) => window.handleAndroidTouchUiChanged(hw, tv, r),
        native.hwConnected,
        touchVisible(),
        rev,
      );
    } else if (action === "setMode") {
      if (arg2 !== native.sessionId || native.rawOutline) {
        droppedStaleEpochCalls += 1;
        return;
      }
      native.steno = arg1 === "v7_plover";
      native.telex = arg1 === "telex";
      native.epoch += 1;
      const clearPkt = JSON.parse(
        await isolate.dispatch({ type: "clear", context: ctx() }),
      );
      await processPacket(clearPkt, page);
      const rev = ++native.revision;
      await syncBridge(page);
      await page.evaluate(
        (st, tx, ep, r) => window.handleAndroidStenoModeChanged(st, tx, ep, r),
        native.steno,
        native.telex,
        native.epoch,
        rev,
      );
    } else if (action === "epochGuarded") {
      if (arg1 !== native.sessionId) droppedStaleEpochCalls += 1;
      else acceptedTouchCalls += 1;
    }
  });

  await page.evaluateOnNewDocument(
    (initial) => {
      window.__native = initial;
      window.AndroidIme = {
        isSandboxInputEnabled: () => true,
        getInputSnapshot: () => JSON.stringify(window.__native.snapshot),
        getPloverSuggestion: () => "null",
        isPloverEnabled: () => Boolean(window.__native.ploverEnabled),
        getDisplayRevision: () => window.__native.revision,
        submitInputCommand: (json) => void window.__fuzzDispatch(json),
        getClipboardSlots: () => JSON.stringify(window.__native.slots),
        setClipboardSlot: () => true,
        migrateClipboardSlots: () => false,
        showClipboardMessage: () => {},
        hasPloverConfiguration: () => true,
        isPloverPaused: () => window.__native.ploverPaused,
        getInferenceModelState: () => window.__native.modelState,
        getInferenceModelError: () => window.__native.modelError,
        isStenoModeEnabled: () => window.__native.steno,
        isTelexModeEnabled: () => window.__native.telex,
        isTelexReady: () => window.__native.telexReady,
        getInputGeneration: () => window.__native.epoch,
        getEditorSessionId: () => window.__native.sessionId,
        isRawOutlineMode: () => window.__native.rawOutline,
        isPlainTextMode: () => false,
        isHardwareKeyboardConnected: () => window.__native.hwConnected,
        isTouchUiVisible: () => window.__native.touchVisible,
        setTouchUiVisible: (v) => void window.__fuzzBridge("setTouch", v),
        setInputMode: (m, ep) => void window.__fuzzBridge("setMode", m, ep),
        finishPreedit: (_s, ep) => void window.__fuzzBridge("epochGuarded", ep),
        sendTouchEnter: (ep) => void window.__fuzzBridge("epochGuarded", ep),
        sendTouchTelexKey: (_k, ep) =>
          void window.__fuzzBridge("epochGuarded", ep),
        sendTouchTelexBackspace: (ep) =>
          void window.__fuzzBridge("epochGuarded", ep),
        sendTouchTelexRawEscape: (ep) =>
          void window.__fuzzBridge("epochGuarded", ep),
        getTelexRawText: () => "",
        sendTouchNormalText: (_t, ep) =>
          void window.__fuzzBridge("epochGuarded", ep),
        sendTouchNormalBackspace: (ep) =>
          void window.__fuzzBridge("epochGuarded", ep),
        openPloverCommand: () => {},
        performTouchHaptic: () => {},
        setKeyboardHeight: () => {},
        requestPlover: () => {},
        changeInputMethod: () => {},
      };
    },
    { ...native, touchVisible: touchVisible() },
  );

  try {
    await page.goto(`${url}/ime.html`, { waitUntil: "networkidle0" });

    for (let step = 0; step < steps; step++) {
      const op = nextInt(16);

      if (op === 0) {
        // Hardware keyboard attach / detach storm
        const nextHw = !native.hwConnected;
        native.hwConnected = nextHw;
        native.touchOverride = false;
        const rev = ++native.revision;
        await syncBridge(page);
        await page.evaluate(
          (hw, tv, r) => window.handleAndroidTouchUiChanged(hw, tv, r),
          native.hwConnected,
          touchVisible(),
          rev,
        );
      } else if (op === 1) {
        // Toggle Touch UI via toolbar / HW button when hardware is connected
        if (native.hwConnected) {
          native.touchOverride = !native.touchOverride;
          const rev = ++native.revision;
          await syncBridge(page);
          await page.evaluate(
            (hw, tv, r) => window.handleAndroidTouchUiChanged(hw, tv, r),
            native.hwConnected,
            touchVisible(),
            rev,
          );
        }
      } else if (op === 2) {
        // Inject an OUT-OF-ORDER stale revision callback — must be ignored!
        if (staleSnapshots.length > 0) {
          const old = staleSnapshots[nextInt(staleSnapshots.length)];
          if (old.rev < native.revision) {
            await page.evaluate((o) => {
              window.handleAndroidTouchUiChanged(!o.hw, !o.touch, o.rev);
              window.handleAndroidInputSnapshot(o.snap, o.rev);
            }, old);
          }
        }
      } else if (op === 3) {
        // Mid-gesture snapshot race: start pointerdown on a vowel pad, inject a
        // live snapshot mid-hold, then lift -> flick MUST still emit v7Code!
        if (
          touchVisible() &&
          native.steno &&
          !native.telex &&
          !native.rawOutline &&
          !native.ploverEnabled
        ) {
          const padCenter = await page.evaluate(() => {
            const pad = document.querySelector(".touch-vowel-pad");
            if (!pad) return null;
            const r = pad.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          });
          if (padCenter) {
            const beforeCount = acceptedTouchCalls;
            await page.mouse.move(padCenter.x, padCenter.y);
            await page.mouse.down();
            // Inject a real snapshot arrival right while the finger is down!
            const rev = ++native.revision;
            await syncBridge(page);
            await page.evaluate(
              (snap, r) => window.handleAndroidInputSnapshot(snap, r),
              native.snapshot,
              rev,
            );
            await page.mouse.move(padCenter.x + 22, padCenter.y - 22);
            await page.mouse.up();
            await page.waitForFunction(() => true);
            assert(
              acceptedTouchCalls > beforeCount,
              `Seed ${seed} step ${step}: Mid-gesture snapshot dropped the active vowel flick!`,
            );
          }
        }
      } else if (op === 4) {
        // V7 compositional or dictionary touch command
        if (
          native.steno &&
          !native.telex &&
          !native.rawOutline &&
          !native.ploverEnabled
        ) {
          const codes = ["ho0", "na0", "tro2", "dde7", "ba5"];
          const code = codes[nextInt(codes.length)];
          const pkt = JSON.parse(
            await isolate.dispatch({
              type: "v7Code",
              code,
              mode: "compositional",
              context: ctx(),
            }),
          );
          await processPacket(pkt, page);
        }
      } else if (op === 5) {
        // Retroactive dictionary pair merge
        if (
          native.steno &&
          !native.telex &&
          !native.rawOutline &&
          !native.ploverEnabled
        ) {
          const pkt = JSON.parse(
            await isolate.dispatch({
              type: "convertLastTwoToDictionary",
              context: ctx(),
            }),
          );
          await processPacket(pkt, page);
        }
      } else if (op === 6) {
        // Toggle Plover + fire a steno chord (queued async RPC!)
        if (native.steno && !native.telex && !native.rawOutline) {
          const nextPlover = !native.ploverEnabled;
          const pkt = JSON.parse(
            await isolate.dispatch({
              type: "setPloverEnabled",
              enabled: nextPlover,
              context: ctx(),
            }),
          );
          await processPacket(pkt, page);
          if (nextPlover) {
            const cPkt = JSON.parse(
              await isolate.dispatch({
                type: "chord",
                stroke: "H-L",
                context: ctx(),
              }),
            );
            await processPacket(cPkt, page);
          }
        }
      } else if (op === 7) {
        // Deliver a delayed/reordered Plover reply (and occasionally duplicate it!)
        if (pendingPlover.length > 0) {
          const idx = nextInt(pendingPlover.length);
          const item = pendingPlover.splice(idx, 1)[0];
          const pkt = JSON.parse(await isolate.reply(item.id, item.value, ""));
          await processPacket(pkt, page);
          if (rand() < 0.25) {
            // Hostile duplicate reply
            const dup = JSON.parse(
              await isolate.reply(item.id, item.value, ""),
            );
            await processPacket(dup, page);
          }
        }
      } else if (op === 8) {
        // Switch major mode (V7/Plover <-> Telex <-> Normal)
        const modes = [
          [true, false],
          [false, true],
          [false, false],
        ];
        const [st, tx] = modes[nextInt(modes.length)];
        native.steno = st;
        native.telex = tx;
        native.epoch += 1;
        const pkt = JSON.parse(
          await isolate.dispatch({ type: "clear", context: ctx() }),
        );
        await processPacket(pkt, page);
        const rev = ++native.revision;
        await syncBridge(page);
        await page.evaluate(
          (s, t, ep, r) => window.handleAndroidStenoModeChanged(s, t, ep, r),
          native.steno,
          native.telex,
          native.epoch,
          rev,
        );
      } else if (op === 9) {
        // Raw outline override enter/exit
        native.rawOutline = !native.rawOutline;
        const rev = ++native.revision;
        await syncBridge(page);
        await page.evaluate(
          (raw, r) => window.handleAndroidEditorModeChanged(raw, false, r),
          native.rawOutline,
          rev,
        );
      } else if (op === 10) {
        // Real editor change (new sessionId + epoch) while transient touch state may be armed
        native.sessionId += 1;
        native.epoch += 1;
        const pkt = JSON.parse(
          await isolate.dispatch({ type: "clear", context: ctx() }),
        );
        await processPacket(pkt, page);
      } else if (op === 11) {
        // Simulated WebView sync (as on view recreation after config change)
        await syncBridge(page);
        await page.evaluate(() => window.syncAndroidDisplayState());
      } else if (op === 12) {
        // System-stress IPC lag test: bump inputGeneration (e.g. after Space/Commit)
        // WITHOUT notifying JS yet -> next touch tap in the same editorSessionId MUST NOT drop!
        if (
          touchVisible() &&
          native.steno &&
          !native.telex &&
          !native.rawOutline &&
          !native.ploverEnabled
        ) {
          native.epoch += 1;
          await isolate.dispatch({ type: "clear", context: ctx() });
          // Intentionally DO NOT update WebView's androidInputEpoch yet!
          const beforeAccepted = acceptedTouchCalls;
          const fired = await page.evaluate(() => {
            const pad = document.querySelector(".touch-vowel-pad");
            if (!pad) return false;
            const r = pad.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            pad.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                pointerId: 77,
                clientX: cx,
                clientY: cy,
              }),
            );
            pad.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                pointerId: 77,
                clientX: cx,
                clientY: cy,
              }),
            );
            return true;
          });
          if (fired) {
            await page.waitForFunction(() => true);
            assert(
              acceptedTouchCalls > beforeAccepted,
              `Seed ${seed} step ${step}: Stress IPC lag dropped a valid same-editor touch tap!`,
            );
          }
        }
      } else if (op === 13) {
        // Simultaneous dual-thumb overlap in V7 + mid-gesture snapshot arrival!
        if (
          touchVisible() &&
          native.steno &&
          !native.telex &&
          !native.rawOutline &&
          !native.ploverEnabled
        ) {
          const onsetIdx = nextInt(9);
          const vowelIdx = nextInt(5);
          const beforeAccepted = acceptedTouchCalls;
          const started = await page.evaluate(
            (oi, vi) => {
              const onsets = document.querySelectorAll(".touch-onset-pad");
              const vowels = document.querySelectorAll(".touch-vowel-pad");
              const oPad = onsets[oi];
              const vPad = vowels[vi];
              if (!oPad || !vPad) return false;
              const or = oPad.getBoundingClientRect();
              const vr = vPad.getBoundingClientRect();
              window.__dualV = {
                x: vr.left + vr.width / 2,
                y: vr.top + vr.height / 2,
              };
              window.__dualO = {
                x: or.left + or.width / 2,
                y: or.top + or.height / 2,
              };
              oPad.dispatchEvent(
                new PointerEvent("pointerdown", {
                  bubbles: true,
                  pointerId: 81,
                  clientX: window.__dualO.x,
                  clientY: window.__dualO.y,
                }),
              );
              vPad.dispatchEvent(
                new PointerEvent("pointerdown", {
                  bubbles: true,
                  pointerId: 82,
                  clientX: window.__dualV.x,
                  clientY: window.__dualV.y,
                }),
              );
              return true;
            },
            onsetIdx,
            vowelIdx,
          );
          if (started) {
            // Inject live snapshot while BOTH thumbs are down!
            const rev = ++native.revision;
            await syncBridge(page);
            await page.evaluate(
              (snap, r) => window.handleAndroidInputSnapshot(snap, r),
              native.snapshot,
              rev,
            );
            // Lift left thumb first, then right thumb (zero-pointermove flick!)
            await page.evaluate(() => {
              window.dispatchEvent(
                new PointerEvent("pointerup", {
                  bubbles: true,
                  pointerId: 81,
                  clientX: window.__dualO.x,
                  clientY: window.__dualO.y,
                }),
              );
              window.dispatchEvent(
                new PointerEvent("pointerup", {
                  bubbles: true,
                  pointerId: 82,
                  clientX: window.__dualV.x + 24,
                  clientY: window.__dualV.y - 24,
                }),
              );
            });
            await page.waitForFunction(() => true);
            assert(
              acceptedTouchCalls > beforeAccepted,
              `Seed ${seed} step ${step}: Dual-thumb V7 overlap dropped syllable under snapshot race!`,
            );
          }
        }
      } else if (op === 14) {
        // Plover dual-thumb bank-isolation fuzz: left thumb drifts onto right bank while right thumb is down
        if (
          touchVisible() &&
          (native.rawOutline ||
            (native.steno && !native.telex && native.ploverEnabled))
        ) {
          const chordsBefore = recentChords.length;
          const ok = await page.evaluate(() => {
            const surface = document.querySelector(".touch-steno-surface");
            if (!surface) return false;
            const mid = (k) => {
              const el = surface.querySelector(`[data-steno="${k}"]`);
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            };
            const h = mid("H-");
            const f = mid("-F");
            const g = mid("-G");
            if (!h || !f || !g) return false;
            surface.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                pointerId: 91,
                clientX: h.x,
                clientY: h.y,
              }),
            );
            surface.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                pointerId: 92,
                clientX: f.x,
                clientY: f.y,
              }),
            );
            surface.dispatchEvent(
              new PointerEvent("pointermove", {
                bubbles: true,
                pointerId: 91,
                clientX: g.x,
                clientY: g.y,
              }),
            );
            surface.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                pointerId: 91,
                clientX: g.x,
                clientY: g.y,
              }),
            );
            surface.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                pointerId: 92,
                clientX: f.x,
                clientY: f.y,
              }),
            );
            return true;
          });
          if (ok) {
            await page.waitForFunction(() => true);
            const emitted = recentChords[chordsBefore];
            assert(
              emitted && !emitted.includes("G"),
              `Seed ${seed} step ${step}: Left thumb bled across into right bank (-G) in chord ${emitted}`,
            );
          }
        }
      } else if (op === 15) {
        // Interrupted hold-to-repeat Backspace / Undo fuzz: repeat timer MUST NEVER leak after cancel/blur!
        if (touchVisible()) {
          const pressed = await page.evaluate(() => {
            const del = [
              ...document.querySelectorAll(".touch-q-key, .touch-bottom-key"),
            ].find((b) => b.textContent === "⌫" || b.textContent === "* Undo");
            if (!del) return false;
            const r = del.getBoundingClientRect();
            del.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                pointerId: 95,
                clientX: r.left + r.width / 2,
                clientY: r.top + r.height / 2,
              }),
            );
            return true;
          });
          if (pressed) {
            const cancelKind = nextInt(2);
            if (cancelKind === 0) {
              await page.evaluate(() =>
                window.dispatchEvent(new Event("blur")),
              );
            } else {
              await page.evaluate(() =>
                window.dispatchEvent(
                  new PointerEvent("pointercancel", {
                    bubbles: true,
                    pointerId: 95,
                  }),
                ),
              );
            }
            const afterCancel = acceptedTouchCalls;
            // Wait slightly past 1 tick if timer had leaked (still fast enough for fuzzing)
            await new Promise((r) => setTimeout(r, 420));
            assert(
              acceptedTouchCalls === afterCancel,
              `Seed ${seed} step ${step}: Hold-to-repeat delete timer leaked after cancel/blur!`,
            );
          }
        }
      }
    }

    // Drain any remaining delayed Plover replies
    while (pendingPlover.length > 0) {
      const item = pendingPlover.shift();
      const pkt = JSON.parse(await isolate.reply(item.id, item.value, ""));
      await processPacket(pkt, page);
    }

    // Final authoritative convergence check!
    await syncBridge(page);
    const dom = await page.evaluate(() => ({
      hwClass: document.body.classList.contains("hw-keyboard-connected"),
      touchClass: document.body.classList.contains("touch-ui-active"),
      touchHidden: document.getElementById("touch-keyboard").hidden,
      toggleDisplay: getComputedStyle(
        document.getElementById("ime-toggle-touch"),
      ).display,
      rawClass: document.body.classList.contains("android-raw-outline"),
      telexClass: document.body.classList.contains("android-telex"),
      normalClass: document.body.classList.contains("android-normal-typing"),
    }));

    const expectedTouch = touchVisible();
    assert(
      dom.hwClass === native.hwConnected,
      `Seed ${seed}: hw-keyboard-connected mismatch dom=${dom.hwClass} native=${native.hwConnected}`,
    );
    assert(
      dom.touchClass === expectedTouch && dom.touchHidden === !expectedTouch,
      `Seed ${seed}: touch visibility mismatch dom=${dom.touchClass}/${dom.touchHidden} expected=${expectedTouch}`,
    );
    const expectedToggleVisible = native.hwConnected && !expectedTouch;
    assert(
      (dom.toggleDisplay !== "none") === expectedToggleVisible,
      `Seed ${seed}: #ime-toggle-touch display=${dom.toggleDisplay} expectedVisible=${expectedToggleVisible}`,
    );
    assert(
      dom.rawClass === native.rawOutline,
      `Seed ${seed}: rawOutline mismatch dom=${dom.rawClass} native=${native.rawOutline}`,
    );
    assert(
      dom.telexClass === (native.telex && !native.rawOutline),
      `Seed ${seed}: telex mismatch dom=${dom.telexClass}`,
    );
    assert(
      dom.normalClass ===
        (!native.steno && !native.telex && !native.rawOutline),
      `Seed ${seed}: normal mismatch dom=${dom.normalClass}`,
    );
  } finally {
    await page.close();
  }
}

async function main() {
  const seeds = Number(process.env.V7_TOUCH_FUZZ_SEEDS || 20);
  const steps = Number(process.env.V7_TOUCH_FUZZ_STEPS || 50);
  const bundle = buildSync({
    entryPoints: [path.join(ROOT, "src/ime-sandbox.ts")],
    bundle: true,
    write: false,
    platform: "neutral",
    format: "iife",
    target: "es2020",
  }).outputFiles[0].text;
  const { server, url } = await startStaticServer();
  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  try {
    for (let seed = 1; seed <= seeds; seed++) {
      await runSeed(browser, url, bundle, seed, steps);
    }
    console.log(
      `Touch UI hostile concurrency fuzz passed (${seeds} seeds x ${steps} steps)`,
    );
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
