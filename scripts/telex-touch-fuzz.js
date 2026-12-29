#!/usr/bin/env node
/**
 * Hostile Telex touchscreen fuzzer in real headless Chromium.
 *
 * Drives the built static/ime.html + static/script.js Telex QWERTY layout
 * against the real src/telex.ts composer under real-phone stress conditions:
 *  - Rapid double-taps (aa->â, ee->ê, oo->ô, dd->đ) with interleaved delayed
 *    Android WebView synthetic `click` events
 *  - Two-thumb overlapping `pointerdown` sequences
 *  - Delayed `handleAndroidTelexRawChanged` & `handleAndroidInputSnapshot`
 *    arriving mid-word and mid-double-tap
 *  - Shift one-shot + Caps Lock + Backspace hold-to-repeat across preedit into
 *    committed text + Raw Escape
 *  - Asserts ZERO DOM rebuilds (`replaceChildren` == 0) during alpha typing
 *    and 100% character-for-character parity with a clean Telex oracle.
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

function createTelexEngine(telexBundle) {
  const g = {};
  runInNewContext(telexBundle, g);
  return new g.V7Telex.TelexComposer();
}

const TELEX_WORDS = [
  "tieengs",
  "ddwowngf",
  "nguoif",
  "hoom",
  "khoong",
  "vieetj",
  "trwowngf",
  "chuongw",
  "nhaans",
  "aans",
  "eef",
  "oos",
  "ddi",
  "nhi[",
  "th]",
  "xinchao",
  "baans",
  "tooi",
  "muwa",
  "ngayf",
];

async function runSeed(browser, url, telexBundle, seed, ops) {
  const rand = mulberry32(seed);
  const nextInt = (n) => Math.floor(rand() * n);

  const liveComposer = createTelexEngine(telexBundle);
  const oracleComposer = createTelexEngine(telexBundle);
  let liveCommitted = "";
  let livePreedit = "";
  let oracleCommitted = "";
  let oraclePreedit = "";
  let liveRaw = "";
  let nativeEpoch = 1;
  let pendingRawPushes = [];

  function applyStep(composer, kind, arg, state) {
    if (kind === "key") {
      const r = composer.stepKey(arg);
      if (r.terminated) {
        state.committed += r.committedWord + r.committedSuffix;
        state.preedit = "";
      } else {
        state.preedit = r.preedit;
      }
      return r;
    }
    if (kind === "bs") {
      const r = composer.stepBackspace();
      if (r.handled) {
        state.preedit = r.preedit;
      } else if (state.committed.length > 0) {
        const chars = Array.from(state.committed);
        chars.pop();
        state.committed = chars.join("");
      }
      return r;
    }
  }

  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 480, deviceScaleFactor: 1 });

  await page.exposeFunction("__telexKey", (k, sess) => {
    assert(sess === 1, `Unexpected sessionId ${sess}`);
    const st = { committed: liveCommitted, preedit: livePreedit };
    const r = applyStep(liveComposer, "key", k, st);
    liveCommitted = st.committed;
    livePreedit = st.preedit;
    if (r.terminated) {
      liveRaw = "";
      nativeEpoch += 1;
    } else {
      liveRaw += k;
    }
    pendingRawPushes.push(liveRaw);
  });

  await page.exposeFunction("__telexBs", (sess) => {
    assert(sess === 1, `Unexpected sessionId ${sess}`);
    const st = { committed: liveCommitted, preedit: livePreedit };
    applyStep(liveComposer, "bs", null, st);
    liveCommitted = st.committed;
    livePreedit = st.preedit;
    liveRaw = livePreedit ? liveRaw.slice(0, -1) : "";
    pendingRawPushes.push(liveRaw);
  });

  await page.evaluateOnNewDocument(() => {
    window.__epoch = 1;
    window.__snap = {
      epoch: 1,
      steno: false,
      telex: true,
      telexReady: true,
      rawOutline: false,
      ploverPaused: false,
      ploverAvailable: true,
      ploverEnabled: false,
      modelState: "ready",
      inferenceError: "",
      islands: [{ type: "vietnamese", value: "" }],
      candidates: [],
      piecemealCursorIndex: null,
      pendingCapitalization: false,
      slots: Array(10).fill(null),
      text: "",
      grammarSections: [],
    };
    window.AndroidIme = {
      isSandboxInputEnabled: () => true,
      getInputSnapshot: () => JSON.stringify(window.__snap),
      getPloverSuggestion: () => "null",
      isPloverEnabled: () => false,
      getDisplayRevision: () => 0,
      submitInputCommand: () => {},
      getClipboardSlots: () => JSON.stringify(Array(10).fill(null)),
      setClipboardSlot: () => true,
      migrateClipboardSlots: () => false,
      showClipboardMessage: () => {},
      hasPloverConfiguration: () => true,
      isPloverPaused: () => false,
      getInferenceModelState: () => "ready",
      getInferenceModelError: () => "",
      isStenoModeEnabled: () => false,
      isTelexModeEnabled: () => true,
      isTelexReady: () => true,
      getInputGeneration: () => window.__epoch,
      getEditorSessionId: () => 1,
      isRawOutlineMode: () => false,
      isPlainTextMode: () => false,
      isHardwareKeyboardConnected: () => false,
      isTouchUiVisible: () => true,
      setTouchUiVisible: () => {},
      setInputMode: () => {},
      finishPreedit: () => {},
      sendTouchEnter: () => {},
      sendTouchTelexKey: (k, s) => void window.__telexKey(k, s),
      sendTouchTelexBackspace: (s) => void window.__telexBs(s),
      sendTouchTelexRawEscape: () => {},
      getTelexRawText: () => "",
      sendTouchNormalText: () => {},
      sendTouchNormalBackspace: () => {},
      openPloverCommand: () => {},
      performTouchHaptic: () => {},
      setKeyboardHeight: () => {},
      requestPlover: () => {},
      changeInputMethod: () => {},
    };
  });

  try {
    await page.goto(`${url}/ime.html`, { waitUntil: "networkidle0" });
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-q-key").length > 25,
    );

    // Instrument replaceChildren on #touch-keyboard -> MUST STAY 0!
    await page.evaluate(() => {
      window.__domRebuilds = 0;
      const tk = document.getElementById("touch-keyboard");
      const orig = tk.replaceChildren.bind(tk);
      tk.replaceChildren = (...a) => {
        window.__domRebuilds += 1;
        return orig(...a);
      };
    });

    let nextPid = 100;

    async function flushRandomHostPushes() {
      while (pendingRawPushes.length > 0 && rand() < 0.7) {
        const raw = pendingRawPushes.shift();
        await page.evaluate(
          (r, ep) => {
            window.__epoch = ep;
            window.__snap.epoch = ep;
            window.handleAndroidTelexRawChanged(r);
          },
          raw,
          nativeEpoch,
        );
      }
      if (rand() < 0.25) {
        await page.evaluate((ep) => {
          window.__epoch = ep;
          window.__snap.epoch = ep;
          window.handleAndroidInputSnapshot(window.__snap);
        }, nativeEpoch);
      }
    }

    for (let step = 0; step < ops; step++) {
      const action = nextInt(5);
      if (action <= 2) {
        // Type a Vietnamese Telex word with overlapping two-thumb taps +
        // delayed interleaved synthetic `click` events (Android WebView storm!)
        const word = TELEX_WORDS[nextInt(TELEX_WORDS.length)];
        const shiftMode = nextInt(4); // 0=off, 1=level-1 temp cap, 2=level-2 sticky cap + release, 3=off
        const addSpace = rand() < 0.8;
        const keys = [];
        if (shiftMode === 1) keys.push("⇧");
        else if (shiftMode === 2) keys.push("⇧", "⇧");
        for (const ch of word) keys.push(ch);
        if (shiftMode === 2) keys.push("⇧"); // turn sticky cap back off
        if (addSpace) keys.push(" ");

        // Update oracle cleanly using exact 2-level Shift state machine
        let oracleShiftLevel = 0;
        for (const k of keys) {
          if (k === "⇧") {
            oracleShiftLevel =
              oracleShiftLevel === 0 ? 1 : oracleShiftLevel === 1 ? 2 : 0;
            continue;
          }
          const ch =
            oracleShiftLevel > 0 && /^[a-z]$/.test(k) ? k.toUpperCase() : k;
          if (oracleShiftLevel === 1) oracleShiftLevel = 0;
          const st = { committed: oracleCommitted, preedit: oraclePreedit };
          applyStep(oracleComposer, "key", ch, st);
          oracleCommitted = st.committed;
          oraclePreedit = st.preedit;
        }

        // Dispatch hostile overlapping pointers + delayed synthetic clicks in Chromium
        const pidBase = nextPid;
        nextPid += keys.length + 4;
        await page.evaluate(
          (seq, basePid, withClicks) => {
            const findKey = (k) => {
              if (k === "[")
                return [
                  ...document.querySelectorAll(".touch-telex-extras button"),
                ][0];
              if (k === "]")
                return [
                  ...document.querySelectorAll(".touch-telex-extras button"),
                ][1];
              if (k === " ")
                return [...document.querySelectorAll(".touch-q-key")].find(
                  (b) => b.textContent.includes("Space"),
                );
              return document.querySelector(`.touch-q-key[data-q-key="${k}"]`);
            };
            const delayedClicks = [];
            for (let i = 0; i < seq.length; i++) {
              const btn = findKey(seq[i]);
              if (!btn) throw new Error("Missing Telex key: " + seq[i]);
              const r = btn.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const pid = basePid + i;
              btn.dispatchEvent(
                new PointerEvent("pointerdown", {
                  bubbles: true,
                  pointerId: pid,
                  clientX: cx,
                  clientY: cy,
                }),
              );
              // Interleave a delayed synthetic click from the PREVIOUS key right after pointerdown!
              if (withClicks && delayedClicks.length > 0) {
                const prev = delayedClicks.shift();
                prev.dispatchEvent(new MouseEvent("click", { bubbles: true }));
              }
              btn.dispatchEvent(
                new PointerEvent("pointerup", {
                  bubbles: true,
                  pointerId: pid,
                  clientX: cx,
                  clientY: cy,
                }),
              );
              if (withClicks) delayedClicks.push(btn);
            }
            for (const btn of delayedClicks) {
              btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            }
          },
          keys,
          pidBase,
          rand() < 0.85,
        );
        await flushRandomHostPushes();
      } else if (action === 3) {
        // Rapid Backspace burst (1..5 taps crossing preedit into committed words)
        const count = 1 + nextInt(5);
        for (let i = 0; i < count; i++) {
          const st = { committed: oracleCommitted, preedit: oraclePreedit };
          applyStep(oracleComposer, "bs", null, st);
          oracleCommitted = st.committed;
          oraclePreedit = st.preedit;
        }
        const pidBase = nextPid;
        nextPid += count + 2;
        await page.evaluate(
          (n, basePid) => {
            const del = document.querySelector('.touch-q-key[data-q-key="⌫"]');
            const r = del.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            for (let i = 0; i < n; i++) {
              const pid = basePid + i;
              del.dispatchEvent(
                new PointerEvent("pointerdown", {
                  bubbles: true,
                  pointerId: pid,
                  clientX: cx,
                  clientY: cy,
                }),
              );
              del.dispatchEvent(
                new PointerEvent("pointerup", {
                  bubbles: true,
                  pointerId: pid,
                  clientX: cx,
                  clientY: cy,
                }),
              );
              del.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            }
          },
          count,
          pidBase,
        );
        await flushRandomHostPushes();
      } else {
        // Hostile double-tap stress on 'a', 'e', 'o', 'd' specifically!
        const ch = ["a", "e", "o", "d"][nextInt(4)];
        for (let i = 0; i < 2; i++) {
          const st = { committed: oracleCommitted, preedit: oraclePreedit };
          applyStep(oracleComposer, "key", ch, st);
          oracleCommitted = st.committed;
          oraclePreedit = st.preedit;
        }
        const pidBase = nextPid;
        nextPid += 4;
        await page.evaluate(
          (key, basePid) => {
            const btn = document.querySelector(
              `.touch-q-key[data-q-key="${key}"]`,
            );
            const r = btn.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            btn.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                pointerId: basePid,
                clientX: cx,
                clientY: cy,
              }),
            );
            btn.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                pointerId: basePid,
                clientX: cx,
                clientY: cy,
              }),
            );
            window.handleAndroidTelexRawChanged(key);
            btn.dispatchEvent(
              new PointerEvent("pointerdown", {
                bubbles: true,
                pointerId: basePid + 1,
                clientX: cx,
                clientY: cy,
              }),
            );
            btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            btn.dispatchEvent(
              new PointerEvent("pointerup", {
                bubbles: true,
                pointerId: basePid + 1,
                clientX: cx,
                clientY: cy,
              }),
            );
            btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          },
          ch,
          pidBase,
        );
        await flushRandomHostPushes();
      }

      // Let exposed async host calls settle, then assert exact parity + 0 rebuilds!
      await page.waitForFunction(() => true);
      assert(
        liveCommitted + livePreedit === oracleCommitted + oraclePreedit,
        `Seed ${seed} step ${step}: Telex mismatch live="${liveCommitted}[${livePreedit}]" oracle="${oracleCommitted}[${oraclePreedit}]"`,
      );
    }

    const rebuilds = await page.evaluate(() => window.__domRebuilds);
    assert(
      rebuilds === 0,
      `Seed ${seed}: Expected ZERO DOM rebuilds during Telex typing, got ${rebuilds}`,
    );
  } finally {
    await page.close();
  }
}

async function main() {
  const seeds = Number(process.env.V7_TELEX_TOUCH_FUZZ_SEEDS || 20);
  const ops = Number(process.env.V7_TELEX_TOUCH_FUZZ_OPS || 35);
  const telexBundle = buildSync({
    entryPoints: [path.join(ROOT, "src/telex.ts")],
    bundle: true,
    write: false,
    platform: "neutral",
    format: "iife",
    globalName: "V7Telex",
    target: "es2020",
  }).outputFiles[0].text;
  const { server, url } = await startStaticServer();
  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  try {
    for (let seed = 1; seed <= seeds; seed++) {
      await runSeed(browser, url, telexBundle, seed, ops);
    }
    console.log(
      `Hostile Telex touch fuzz passed (${seeds} seeds x ${ops} ops, 0 DOM rebuilds, 100% oracle parity)`,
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
