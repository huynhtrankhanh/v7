#!/usr/bin/env node
const fs = require("fs");
const http = require("http");
const path = require("path");
const { buildSync } = require("esbuild");
const { runInNewContext } = require("node:vm");
const puppeteer = require("puppeteer");

const ROOT = path.resolve(__dirname, "..");
const STATIC_DIR = path.join(ROOT, "static");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    const requested = pathname === "/" ? "/ime.html" : pathname;
    const file = path.normalize(path.join(STATIC_DIR, requested));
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
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function run() {
  const bundle = buildSync({
    entryPoints: [path.join(ROOT, "src/ime-sandbox.ts")],
    bundle: true,
    write: false,
    platform: "neutral",
    format: "iife",
  }).outputFiles[0].text;

  const isolate = {};
  runInNewContext(bundle, isolate);

  const ctx = {
    epoch: 1,
    steno: true,
    telex: false,
    telexReady: true,
    rawOutline: false,
    ploverPaused: false,
    ploverAvailable: true,
    modelState: "ready",
    modelError: "",
    slots: ["xin chào", ...Array(9).fill(null)],
    hardwareKeyboardConnected: false,
    touchUiVisible: true,
  };

  let latestSnapshot = JSON.parse(
    await isolate.v7Input.dispatch({ type: "refresh", context: ctx }),
  ).snapshot;

  const { server, url } = await startStaticServer();
  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const events = {
    commands: [],
    telexKeys: [],
    normalTexts: [],
    ploverCommands: [],
    touchToggles: [],
    heights: [],
    finishedPreedits: [],
    haptics: [],
  };

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 420, deviceScaleFactor: 2 });

    await page.exposeFunction("__hostDispatch", async (json) => {
      const cmd = JSON.parse(json);
      events.commands.push(cmd);
      let packet = JSON.parse(
        await isolate.v7Input.dispatch({ ...cmd, context: ctx }),
      );
      for (const eff of packet.effects) {
        if (eff.type === "infer") {
          const req = JSON.parse(eff.body);
          const v7s = req.islands.filter((i) => i.kind === "v7");
          const map = {
            ho0: "hôm",
            na0: "nay",
            ho0na0: "hôm nay",
            tro2: "trời",
          };
          const top = v7s.map((i) => map[i.code] || `[${i.code}]`);
          const alt = v7s.map((i) =>
            i.code === "ho0" ? "hơi" : map[i.code] || `[${i.code}]`,
          );
          packet = JSON.parse(
            await isolate.v7Input.reply(eff.id, { candidates: [top, alt] }, ""),
          );
        } else if (eff.type === "plover") {
          const out =
            eff.method === "translate"
              ? { output: [{ type: "committed", text: "hello" }] }
              : { output: [] };
          packet = JSON.parse(await isolate.v7Input.reply(eff.id, out, ""));
        }
      }
      latestSnapshot = packet.snapshot;
      await page.evaluate((snap) => {
        window.__snapshot = snap;
        window.handleAndroidInputSnapshot(snap);
      }, latestSnapshot);
    });

    await page.exposeFunction("__hostEvent", (kind, payload) => {
      if (kind === "telexKey") events.telexKeys.push(payload);
      else if (kind === "normalText") events.normalTexts.push(payload);
      else if (kind === "ploverCmd") events.ploverCommands.push(payload);
      else if (kind === "height") events.heights.push(payload);
      else if (kind === "haptic") events.haptics.push(payload);
      else if (kind === "finishPreedit") events.finishedPreedits.push(payload);
      else if (kind === "setTouch") {
        events.touchToggles.push(payload);
        ctx.touchUiVisible = ctx.hardwareKeyboardConnected
          ? Boolean(payload)
          : true;
        return {
          hw: ctx.hardwareKeyboardConnected,
          touch: ctx.touchUiVisible,
        };
      } else if (kind === "setMode") {
        ctx.steno = payload === "v7_plover";
        ctx.telex = payload === "telex";
        return { steno: ctx.steno, telex: ctx.telex };
      }
      return null;
    });

    await page.evaluateOnNewDocument((initial) => {
      window.__snapshot = initial;
      window.__hwConnected = false;
      window.__touchVisible = true;
      window.__steno = true;
      window.__telex = false;
      window.__rawOutline = false;
      window.__ploverEnabled = false;
      window.AndroidIme = {
        isSandboxInputEnabled: () => true,
        getInputSnapshot: () => JSON.stringify(window.__snapshot),
        getPloverSuggestion: () => "null",
        isPloverEnabled: () => Boolean(window.__snapshot?.ploverEnabled),
        getDisplayRevision: () => 0,
        submitInputCommand: (json) => void window.__hostDispatch(json),
        getClipboardSlots: () => JSON.stringify(initial.slots),
        setClipboardSlot: () => true,
        migrateClipboardSlots: () => false,
        showClipboardMessage: () => {},
        hasPloverConfiguration: () => true,
        isPloverPaused: () => false,
        getInferenceModelState: () => "ready",
        getInferenceModelError: () => "",
        isStenoModeEnabled: () => window.__steno,
        isTelexModeEnabled: () => window.__telex,
        isTelexReady: () => true,
        getInputGeneration: () => 1,
        isRawOutlineMode: () => window.__rawOutline,
        isPlainTextMode: () => false,
        isHardwareKeyboardConnected: () => window.__hwConnected,
        isTouchUiVisible: () => window.__touchVisible,
        setTouchUiVisible: (visible) => {
          window.__touchVisible = window.__hwConnected ? visible : true;
          void window.__hostEvent("setTouch", visible);
          window.handleAndroidTouchUiChanged(
            window.__hwConnected,
            window.__touchVisible,
          );
        },
        setInputMode: (mode, _epoch) => {
          window.__steno = mode === "v7_plover";
          window.__telex = mode === "telex";
          void window.__hostEvent("setMode", mode);
          window.handleAndroidStenoModeChanged(
            window.__steno,
            window.__telex,
            1,
          );
        },
        finishPreedit: (space, _epoch) =>
          void window.__hostEvent("finishPreedit", space),
        sendTouchEnter: (_epoch) => {},
        sendTouchTelexKey: (k, _epoch) =>
          void window.__hostEvent("telexKey", k),
        sendTouchTelexBackspace: (_epoch) => {},
        sendTouchTelexRawEscape: (_epoch) => {},
        getTelexRawText: () => "",
        sendTouchNormalText: (t, _epoch) =>
          void window.__hostEvent("normalText", t),
        sendTouchNormalBackspace: (_epoch) => {},
        openPloverCommand: (c) => void window.__hostEvent("ploverCmd", c),
        performTouchHaptic: (k) => void window.__hostEvent("haptic", k),
        setKeyboardHeight: (h) => void window.__hostEvent("height", h),
        requestPlover: () => {},
        changeInputMethod: () => {},
      };
    }, latestSnapshot);

    await page.goto(`${url}/ime.html`, { waitUntil: "networkidle0" });

    // 1. Detached hardware keyboard -> Touch UI visible automatically, #ime-toggle-touch hidden
    const initState = await page.evaluate(() => ({
      touchActive: document.body.classList.contains("touch-ui-active"),
      touchHidden: document.getElementById("touch-keyboard").hidden,
      toggleDisplay: getComputedStyle(
        document.getElementById("ime-toggle-touch"),
      ).display,
      onsetCount: document.querySelectorAll(".touch-onset-pad").length,
      vowelCount: document.querySelectorAll(".touch-vowel-pad").length,
    }));
    assert(
      initState.touchActive && !initState.touchHidden,
      "Touch UI should auto-show when HW keyboard detached",
    );
    assert(
      initState.toggleDisplay === "none",
      "Touch toggle should be hidden when HW keyboard detached",
    );
    assert(
      initState.onsetCount === 9,
      `Expected 3x3=9 onset pads, got ${initState.onsetCount}`,
    );
    assert(
      initState.vowelCount === 5,
      `Expected 5 vowel pads, got ${initState.vowelCount}`,
    );

    // 2. V7 Predictive: tap 'h' + tap 'o' -> ho0 ("hôm"), tap 'n' + flick 'a' NE (sắc) -> verifies tap/tick/release haptics!
    const tapPad = async (selector, text, dx = 0, dy = 0) => {
      const box = await page.evaluate(
        (sel, txt) => {
          const el = [...document.querySelectorAll(sel)].find(
            (e) =>
              e.querySelector(".touch-pad-main")?.textContent?.trim() === txt,
          );
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        },
        selector,
        text,
      );
      assert(box, `Pad not found: ${selector} "${text}"`);
      await page.mouse.move(box.x, box.y);
      await page.mouse.down();
      if (dx || dy) await page.mouse.move(box.x + dx, box.y + dy);
      await page.mouse.up();
    };

    await tapPad(".touch-onset-pad", "h");
    await tapPad(".touch-vowel-pad", "o");
    await page.waitForFunction(() =>
      document.getElementById("text-display").textContent.includes("hôm"),
    );

    await tapPad(".touch-onset-pad", "n");
    await tapPad(".touch-vowel-pad", "a");
    await page.waitForFunction(() =>
      document.getElementById("text-display").textContent.includes("nay"),
    );

    // Verify sector-crossing tick haptic via a real diagonal flick on 'o' (NW = huyền -> 0o2) then undo
    await tapPad(".touch-vowel-pad", "o", -22, -22);
    assert(events.haptics.includes("tap"), "Expected tap haptic");
    assert(
      events.haptics.includes("tick"),
      "Expected sector-crossing tick haptic",
    );
    assert(
      events.haptics.includes("release"),
      "Expected commit release haptic",
    );
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-bottom-key")]
        .find((b) => b.textContent.includes("Undo"))
        .click();
    });

    // Click D<-2 retroactive dictionary merge
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll(".touch-util-2x2 button")].find(
        (b) => b.textContent === "D←2",
      );
      btn.click();
    });
    await page.waitForFunction(() => true);
    assert(
      events.commands.some((c) => c.type === "convertLastTwoToDictionary"),
      "Expected retroactive D<-2 command",
    );

    // 3. Direct-tap piecemeal edit on a numbered syllable -> auto-switches to 1-Syl layout
    await page.evaluate(() => {
      document.querySelector(".piecemeal-token").click();
    });
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-coda-key").length === 7,
    );

    // 4. Emily Symbols mode -> attach both, repeat 2x, tap '+' -> emits WHAOGS
    await page.click('.touch-mode-pill[data-mode="emily"]');
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-emily-tile").length >= 27,
    );
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-seg button")]
        .find((b) => b.textContent === "␣X␣")
        .click();
      [...document.querySelectorAll(".touch-seg button")]
        .find((b) => b.textContent === "2×")
        .click();
    });
    await tapPad(".touch-emily-tile", "+");
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-onset-pad").length === 9,
    );
    assert(
      events.commands.some((c) => c.type === "chord" && c.stroke === "WHAOGS"),
      "Expected Emily stroke WHAOGS",
    );

    // 5. Stripped Plover + Lookup button + Raw Outline mode
    await page.click('.touch-mode-pill[data-mode="plover"]');
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-steno-key").length > 15,
    );
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-mini-btn")]
        .find((b) => b.textContent === "Lookup")
        .click();
    });
    assert(
      events.ploverCommands.includes("lookup"),
      "Expected native lookup command",
    );

    await page.evaluate(() => {
      window.__rawOutline = true;
      window.handleAndroidEditorModeChanged(true, false);
    });
    await page.waitForFunction(
      () =>
        document.body.classList.contains("android-raw-outline") &&
        document.querySelector(".touch-mode-bar") === null &&
        document.querySelectorAll(".touch-steno-key").length > 15,
    );
    await page.evaluate(() => {
      window.__rawOutline = false;
      window.handleAndroidEditorModeChanged(false, false);
    });

    // 6. Telex & Normal modes
    await page.click('.touch-mode-pill[data-mode="telex"]');
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".touch-telex-extras button").length === 4,
    );
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-telex-extras button")][0].click();
    });
    assert(events.telexKeys.includes("["), "Expected Telex '[' shortcut key");

    await page.click('.touch-mode-pill[data-mode="normal"]');
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-q-key").length > 25,
    );
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-q-key")]
        .find((b) => b.textContent === "a")
        .click();
    });
    assert(events.normalTexts.includes("a"), "Expected Normal 'a' commit");

    // 7. Hardware keyboard attaches -> auto-switches to companion UI + shows Touch toggle!
    await page.evaluate(() => {
      window.__hwConnected = true;
      window.__touchVisible = false;
      window.handleAndroidTouchUiChanged(true, false);
    });
    const hwState = await page.evaluate(() => ({
      hwClass: document.body.classList.contains("hw-keyboard-connected"),
      touchClass: document.body.classList.contains("touch-ui-active"),
      touchHidden: document.getElementById("touch-keyboard").hidden,
      toggleDisplay: getComputedStyle(
        document.getElementById("ime-toggle-touch"),
      ).display,
    }));
    assert(
      hwState.hwClass && !hwState.touchClass && hwState.touchHidden,
      "HW attach should hide touch UI",
    );
    assert(
      hwState.toggleDisplay !== "none",
      "HW attach must show Touch toggle button",
    );

    // 8. Click Touch toggle while HW keyboard connected -> reopens touch UI with HW collapse button!
    await page.click("#ime-toggle-touch");
    const reopened = await page.evaluate(() => ({
      touchClass: document.body.classList.contains("touch-ui-active"),
      touchHidden: document.getElementById("touch-keyboard").hidden,
      hasHwCollapse: Boolean(document.querySelector(".touch-hw-collapse")),
    }));
    assert(
      reopened.touchClass && !reopened.touchHidden && reopened.hasHwCollapse,
      "Touch toggle should reopen touch UI with HW collapse button",
    );

    // 9. Click HW collapse button -> returns to companion UI!
    await page.click(".touch-hw-collapse");
    const collapsedAgain = await page.evaluate(() => ({
      touchClass: document.body.classList.contains("touch-ui-active"),
      touchHidden: document.getElementById("touch-keyboard").hidden,
      toggleDisplay: getComputedStyle(
        document.getElementById("ime-toggle-touch"),
      ).display,
    }));
    assert(
      !collapsedAgain.touchClass &&
        collapsedAgain.touchHidden &&
        collapsedAgain.toggleDisplay !== "none",
      "HW button should collapse back to companion mode",
    );

    console.log("Touch UI multi-mode & HW attach/toggle E2E passed!");
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
