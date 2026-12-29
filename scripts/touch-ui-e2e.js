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
    normalBackspaces: 0,
    telexBackspaces: 0,
    executedCommands: [],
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
      else if (kind === "telexBackspace") events.telexBackspaces += 1;
      else if (kind === "normalText") events.normalTexts.push(payload);
      else if (kind === "normalBackspace") events.normalBackspaces += 1;
      else if (kind === "execCmd") events.executedCommands.push(payload);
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
      window.__sessionId = 1;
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
        getEditorSessionId: () => window.__sessionId,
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
        sendTouchTelexBackspace: (_epoch) =>
          void window.__hostEvent("telexBackspace", 1),
        sendTouchTelexRawEscape: (_epoch) => {},
        getTelexRawText: () => "",
        sendTouchNormalText: (t, _epoch) =>
          void window.__hostEvent("normalText", t),
        sendTouchNormalBackspace: (_epoch) =>
          void window.__hostEvent("normalBackspace", 1),
        executeTouchCommand: (cmd, rep, _epoch) =>
          void window.__hostEvent("execCmd", { cmd, rep }),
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

    // 2. V7 Predictive: simultaneous dual-thumb overlap ('h' + 'o' down together!)
    // Left thumb presses 'h', right thumb presses 'o' BEFORE left lifts, left lifts
    // (must NOT tear down DOM under right thumb!), right lifts -> emits ho0 ("hôm")!
    await page.evaluate(() => {
      const findPad = (sel, txt) =>
        [...document.querySelectorAll(sel)].find(
          (e) =>
            e.querySelector(".touch-pad-main")?.textContent?.trim() === txt,
        );
      const hPad = findPad(".touch-onset-pad", "h");
      const oPad = findPad(".touch-vowel-pad", "o");
      const hr = hPad.getBoundingClientRect();
      const or = oPad.getBoundingClientRect();
      hPad.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 11,
          clientX: hr.left + hr.width / 2,
          clientY: hr.top + hr.height / 2,
        }),
      );
      oPad.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 12,
          clientX: or.left + or.width / 2,
          clientY: or.top + or.height / 2,
        }),
      );
      hPad.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 11,
          clientX: hr.left + hr.width / 2,
          clientY: hr.top + hr.height / 2,
        }),
      );
      oPad.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 12,
          clientX: or.left + or.width / 2,
          clientY: or.top + or.height / 2,
        }),
      );
    });
    await page.waitForFunction(() =>
      document.getElementById("text-display").textContent.includes("hôm"),
    );

    // 2b. Zero-pointermove ballistic flick under CPU stall: pointerdown + immediate displaced pointerup
    const cmdCountBeforeStallFlick = events.commands.length;
    await page.evaluate(() => {
      const aPad = [...document.querySelectorAll(".touch-vowel-pad")].find(
        (e) => e.querySelector(".touch-pad-main")?.textContent?.trim() === "a",
      );
      const r = aPad.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      aPad.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 21,
          clientX: cx,
          clientY: cy,
        }),
      );
      // Zero pointermove events! Release NE (+26, -26) -> Tone 1 (Sắc) = 0a1
      aPad.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 21,
          clientX: cx + 26,
          clientY: cy - 26,
        }),
      );
    });
    await page.waitForFunction(() => true);
    assert(
      events.commands
        .slice(cmdCountBeforeStallFlick)
        .some((c) => c.type === "v7Code" && c.code === "0a1"),
      `Expected zero-pointermove ballistic flick to resolve 0a1, got ${JSON.stringify(events.commands.slice(cmdCountBeforeStallFlick))}`,
    );
    // Undo the 0a1 test syllable
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-bottom-key")]
        .find((b) => b.textContent.includes("Undo"))
        .click();
    });

    // 2c. Gutter-snap test: tap exact CSS gap between two adjacent onset pads -> must still arm an onset!
    const armedFromGutter = await page.evaluate(() => {
      const grid = document.querySelector(".touch-onset-3x3");
      const pads = [...grid.querySelectorAll(".touch-onset-pad")];
      const r0 = pads[0].getBoundingClientRect();
      const r1 = pads[1].getBoundingClientRect();
      const gx = (r0.right + r1.left) / 2;
      const gy = r0.top + r0.height / 2;
      grid.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 22,
          clientX: gx,
          clientY: gy,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 22,
          clientX: gx,
          clientY: gy,
        }),
      );
      const armedPad = pads.find((p) => p.classList.contains("armed"));
      return armedPad ? armedPad.dataset.onset : null;
    });
    assert(
      armedFromGutter && armedFromGutter !== "0",
      `Expected gutter tap to snap and arm an onset, got ${armedFromGutter}`,
    );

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

    // 4. Emily Symbols mode -> attach both, repeat 2x, tap '+' -> emits WHAOGS,
    //    AND Emily Nav computer shortcuts execute natively via executeTouchCommand (NOT text chords)!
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
    // Switch to Nav tab and execute native computer shortcuts with 2x repeat!
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-mini-btn")]
        .find((b) => b.textContent === "Nav")
        .click();
    });
    await page.waitForFunction(
      () => document.querySelectorAll("[data-emily-cmd]").length === 24,
    );
    const cmdsBeforeNav = events.commands.length;
    await page.evaluate(() => {
      document.querySelector('[data-emily-cmd="left"]').click();
      document.querySelector('[data-emily-cmd="copy"]').click();
      document.querySelector('[data-emily-cmd="media_play_pause"]').click();
      [...document.querySelectorAll(".touch-mini-btn")]
        .find((b) => b.textContent === "Sym")
        .click();
    });
    await page.waitForFunction(() => true);
    assert(
      events.commands.length === cmdsBeforeNav,
      "Emily Nav computer shortcuts must execute natively, not emit text chords!",
    );
    assert(
      events.executedCommands.some((e) => e.cmd === "left" && e.rep === 2) &&
        events.executedCommands.some((e) => e.cmd === "copy") &&
        events.executedCommands.some((e) => e.cmd === "media_play_pause"),
      `Expected native executeTouchCommand calls, got ${JSON.stringify(events.executedCommands)}`,
    );

    await tapPad(".touch-emily-tile", "+");
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-onset-pad").length === 9,
    );
    assert(
      events.commands.some((c) => c.type === "chord" && c.stroke === "WHAOGS"),
      "Expected Emily stroke WHAOGS",
    );

    // Verify #text-display is NEVER crushed to 0px in touch V7 mode!
    const v7Layout = await page.evaluate(() => ({
      tdH: document.getElementById("text-display").offsetHeight,
      wbH: document.getElementById("workbench").offsetHeight,
      modeBarOverflow:
        document.querySelector(".touch-mode-bar").scrollWidth -
        document.querySelector(".touch-mode-bar").clientWidth,
    }));
    assert(
      v7Layout.tdH >= 24 && v7Layout.wbH >= 50,
      `Expected uncrushed #text-display (>=24px) & #workbench (>=50px), got ${JSON.stringify(v7Layout)}`,
    );
    assert(
      v7Layout.modeBarOverflow <= 2,
      `Expected mode bar to fit 390px without clipping, overflow=${v7Layout.modeBarOverflow}px`,
    );

    // 5. Stripped Plover: verify generous center separation (no finger collision!),
    // dual-thumb bank isolation, dropped-frame interpolation, Lookup, & Raw Outline
    await page.click('.touch-mode-pill[data-mode="plover"]');
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-steno-key").length > 15,
    );
    const stenoSpacing = await page.evaluate(() => {
      const rect = (k) =>
        document.querySelector(`[data-steno="${k}"]`).getBoundingClientRect();
      return {
        vowelGap: rect("E").left - rect("O").right,
        bankGap: rect("-F").left - rect("H-").right,
      };
    });
    assert(
      stenoSpacing.vowelGap >= 48,
      `Expected wide O-E vowel valley (>=48px) to avoid thumb collision, got ${stenoSpacing.vowelGap}px`,
    );
    assert(
      stenoSpacing.bankGap >= 28,
      `Expected wide H--F bank divider (>=28px) to avoid thumb collision, got ${stenoSpacing.bankGap}px`,
    );

    // Dual-thumb non-collision & bank isolation:
    // (a) Left thumb on H- brushes 3px into the center valley while right thumb is on -F -> clean H-F (no accidental '*')!
    const cmdBeforeValley = events.commands.length;
    await page.evaluate(() => {
      const surface = document.querySelector(".touch-steno-surface");
      const rect = (k) =>
        surface.querySelector(`[data-steno="${k}"]`).getBoundingClientRect();
      const hr = rect("H-");
      const fr = rect("-F");
      surface.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 30,
          clientX: hr.left + hr.width / 2,
          clientY: hr.top + hr.height / 2,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 31,
          clientX: fr.left + fr.width / 2,
          clientY: fr.top + fr.height / 2,
        }),
      );
      // Brush into the 8px divider valley without touching '*' directly
      surface.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 30,
          clientX: hr.right + 3,
          clientY: hr.top + hr.height / 2,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 30,
          clientX: hr.right + 3,
          clientY: hr.top + hr.height / 2,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 31,
          clientX: fr.left + fr.width / 2,
          clientY: fr.top + fr.height / 2,
        }),
      );
    });
    await page.waitForFunction(() => true);
    const valleyChord = events.commands
      .slice(cmdBeforeValley)
      .find((c) => c.type === "chord");
    assert(
      valleyChord && valleyChord.stroke === "H-F",
      `Expected valley brush to emit clean H-F without accidental '*', got ${JSON.stringify(valleyChord)}`,
    );

    // (b) Left thumb on H-, right thumb on -F; left drifts across onto right-bank -P -> bank isolation MUST block -P!
    const cmdBeforeIsolation = events.commands.length;
    await page.evaluate(() => {
      const surface = document.querySelector(".touch-steno-surface");
      const mid = (k) => {
        const r = surface
          .querySelector(`[data-steno="${k}"]`)
          .getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      };
      const h = mid("H-");
      const f = mid("-F");
      const p = mid("-P");
      surface.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 31,
          clientX: h.x,
          clientY: h.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 32,
          clientX: f.x,
          clientY: f.y,
        }),
      );
      // Left thumb accidentally brushes onto right-bank -P while right thumb is down!
      surface.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 31,
          clientX: p.x,
          clientY: p.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 31,
          clientX: p.x,
          clientY: p.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 32,
          clientX: f.x,
          clientY: f.y,
        }),
      );
    });
    await page.waitForFunction(() => true);
    const isoChord = events.commands
      .slice(cmdBeforeIsolation)
      .find((c) => c.type === "chord");
    assert(
      isoChord &&
        !isoChord.stroke.includes("P") &&
        isoChord.stroke.includes("H") &&
        isoChord.stroke.includes("F"),
      `Expected dual-thumb bank isolation to block right-bank -P, got ${JSON.stringify(isoChord)}`,
    );

    // Dropped-frame interpolation: jump from T- directly to H- in 1 pointermove -> must interpolate P- in between -> TPH!
    const cmdBeforeInterp = events.commands.length;
    await page.evaluate(() => {
      const surface = document.querySelector(".touch-steno-surface");
      const mid = (k) => {
        const r = surface
          .querySelector(`[data-steno="${k}"]`)
          .getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      };
      const t = mid("T-");
      const h = mid("H-");
      surface.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 33,
          clientX: t.x,
          clientY: t.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 33,
          clientX: h.x,
          clientY: h.y,
        }),
      );
      surface.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 33,
          clientX: h.x,
          clientY: h.y,
        }),
      );
    });
    await page.waitForFunction(() => true);
    const interpChord = events.commands
      .slice(cmdBeforeInterp)
      .find((c) => c.type === "chord");
    assert(
      interpChord && interpChord.stroke === "TPH",
      `Expected 8px interpolation to recover skipped P- key (TPH), got ${JSON.stringify(interpChord)}`,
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

    // 6. Telex & Normal modes: verify ZERO DOM teardown on Telex typing/Shift + double-tap click immunity!
    await page.click('.touch-mode-pill[data-mode="telex"]');
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".touch-telex-extras button").length === 4,
    );
    await page.evaluate(() => {
      [...document.querySelectorAll(".touch-telex-extras button")][0].click();
    });
    assert(events.telexKeys.includes("["), "Expected Telex '[' shortcut key");

    // Fast double-tap 'o' ('oo' -> 'ô') with interleaved delayed Android WebView click events +
    // handleAndroidTelexRawChanged arriving mid-word -> MUST emit exactly 2 'o's (NEVER 3!) and 0 DOM rebuilds!
    const telexLenBeforeDouble = events.telexKeys.length;
    const telexRebuilds = await page.evaluate(() => {
      let rebuilds = 0;
      const tk = document.getElementById("touch-keyboard");
      const orig = tk.replaceChildren.bind(tk);
      tk.replaceChildren = (...a) => {
        rebuilds += 1;
        return orig(...a);
      };
      const oBtn = document.querySelector('.touch-q-key[data-q-key="o"]');
      const r = oBtn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      // Tap 1 down & up
      oBtn.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 61,
          clientX: cx,
          clientY: cy,
        }),
      );
      oBtn.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 61,
          clientX: cx,
          clientY: cy,
        }),
      );
      // Native raw update arrives between tap 1 and tap 2!
      window.handleAndroidTelexRawChanged("o");
      // Tap 2 down BEFORE delayed Android WebView click #1 arrives!
      oBtn.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 62,
          clientX: cx,
          clientY: cy,
        }),
      );
      oBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      oBtn.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 62,
          clientX: cx,
          clientY: cy,
        }),
      );
      oBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      window.handleAndroidTelexRawChanged("oo");
      tk.replaceChildren = orig;
      return {
        rebuilds,
        rawText: document.querySelector("[data-telex-raw]")?.textContent || "",
      };
    });
    await page.waitForFunction(() => true);
    const doubleOKeys = events.telexKeys.slice(telexLenBeforeDouble);
    assert(
      doubleOKeys.length === 2 &&
        doubleOKeys[0] === "o" &&
        doubleOKeys[1] === "o",
      `Expected exact double-tap ['o','o'] without click replay, got ${JSON.stringify(doubleOKeys)}`,
    );
    assert(
      telexRebuilds.rebuilds === 0,
      `Expected 0 DOM rebuilds during Telex typing, got ${telexRebuilds.rebuilds}`,
    );
    assert(
      telexRebuilds.rawText.includes("oo"),
      `Expected in-place [data-telex-raw] update to show 'oo', got ${telexRebuilds.rawText}`,
    );

    await page.click('.touch-mode-pill[data-mode="normal"]');
    await page.waitForFunction(
      () => document.querySelectorAll(".touch-q-key").length > 25,
    );
    // Test pointerdown-only fast tap (simulating Android WebView cancelling synthetic click on fast drift!)
    await page.evaluate(() => {
      const aBtn = [...document.querySelectorAll(".touch-q-key")].find(
        (b) => b.textContent === "a",
      );
      const r = aBtn.getBoundingClientRect();
      aBtn.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 41,
          clientX: r.left + 4,
          clientY: r.top + 4,
        }),
      );
      aBtn.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 41,
          clientX: r.right + 12,
          clientY: r.bottom + 12,
        }),
      );
    });
    await page.waitForFunction(() => true);
    assert(
      events.normalTexts.includes("a"),
      "Expected Normal 'a' commit on pointerdown even without synthetic click",
    );

    // Standard keyboard feature: double-tap Space in Normal mode -> '. '
    const bsBeforeDoubleSpace = events.normalBackspaces;
    await page.evaluate(() => {
      const spBtn = [...document.querySelectorAll(".touch-q-key")].find(
        (b) => b.textContent === "Space",
      );
      const r = spBtn.getBoundingClientRect();
      for (const pid of [42, 43]) {
        spBtn.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            pointerId: pid,
            clientX: r.left + 10,
            clientY: r.top + 10,
          }),
        );
        spBtn.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            pointerId: pid,
            clientX: r.left + 10,
            clientY: r.top + 10,
          }),
        );
      }
    });
    await page.waitForFunction(() => true);
    assert(
      events.normalBackspaces > bsBeforeDoubleSpace &&
        events.normalTexts.includes(". "),
      "Expected double-tap Space in Normal mode to emit '. '",
    );

    // Two-level Shift (0 -> 1 temp -> 2 sticky -> 0, NO timing window required!):
    const normalLenBeforeShift = events.normalTexts.length;
    await page.evaluate(() => {
      const tapKey = (qKey, pid) => {
        const el = document.querySelector(`.touch-q-key[data-q-key="${qKey}"]`);
        const r = el.getBoundingClientRect();
        el.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            pointerId: pid,
            clientX: r.left + 5,
            clientY: r.top + 5,
          }),
        );
        el.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            pointerId: pid,
            clientX: r.left + 5,
            clientY: r.top + 5,
          }),
        );
      };
      // Level 1 (temp cap): 1 tap -> 'D' uppercase, auto-resets -> 'e' lowercase!
      tapKey("⇧", 44);
      tapKey("d", 45);
      tapKey("e", 46);
      // Level 2 (sticky cap): 2 taps (even without hurry) -> 'B', 'C' both uppercase, 3rd tap -> 'f' lowercase!
      tapKey("⇧", 47);
      tapKey("⇧", 48);
      tapKey("b", 49);
      tapKey("c", 50);
      tapKey("⇧", 51);
      tapKey("f", 52);
    });
    await page.waitForFunction(() => true);
    const shiftSeq = events.normalTexts.slice(normalLenBeforeShift);
    assert(
      JSON.stringify(shiftSeq) === JSON.stringify(["D", "e", "B", "C", "f"]),
      `Expected 2-level Shift sequence ["D","e","B","C","f"], got ${JSON.stringify(shiftSeq)}`,
    );

    // Enter key visual contrast check: .touch-q-key.wide must NOT override .enter-key background!
    const enterStyle = await page.evaluate(() => {
      const enter = document.querySelector(".touch-q-key.enter-key");
      const cs = getComputedStyle(enter);
      return {
        text: enter.textContent.trim(),
        bg: cs.backgroundColor,
        color: cs.color,
      };
    });
    assert(
      enterStyle.text === "↵" &&
        enterStyle.bg === "rgb(201, 245, 111)" &&
        enterStyle.color === "rgb(23, 33, 7)",
      `Expected Enter key with visible '↵' on accent green, got ${JSON.stringify(enterStyle)}`,
    );

    // One-tap ?123 -> switches IMMEDIATELY on pointerdown and stays in ?123 even
    // when Android WebView fires a delayed synthetic click at the exact same (x,y)
    // onto the newly mounted ABC button!
    const symState = await page.evaluate(() => {
      const symBtn = [...document.querySelectorAll(".touch-q-key")].find(
        (b) => b.textContent === "?123",
      );
      const r = symBtn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      symBtn.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 70,
          clientX: cx,
          clientY: cy,
        }),
      );
      const immediateHasDigit1 = Boolean(
        document.querySelector('.touch-q-key[data-q-key="1"]'),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 70,
          clientX: cx,
          clientY: cy,
        }),
      );
      // Simulate Android WebView firing delayed synthetic click at (cx, cy) -> hits new ABC button!
      const hitAtSamePt = document.elementFromPoint(cx, cy);
      hitAtSamePt?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      const stayedInSymbols = Boolean(
        document.querySelector('.touch-q-key[data-q-key="1"]'),
      );
      // Now a real one-tap on ABC switches back immediately to alpha!
      const abcBtn = [...document.querySelectorAll(".touch-q-key")].find(
        (b) => b.textContent === "ABC",
      );
      const ar = abcBtn.getBoundingClientRect();
      abcBtn.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 71,
          clientX: ar.left + 5,
          clientY: ar.top + 5,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 71,
          clientX: ar.left + 5,
          clientY: ar.top + 5,
        }),
      );
      const returnedToAlpha = Boolean(
        document.querySelector('.touch-q-key[data-q-key="q"]'),
      );
      return { immediateHasDigit1, stayedInSymbols, returnedToAlpha };
    });
    assert(
      symState.immediateHasDigit1 &&
        symState.stayedInSymbols &&
        symState.returnedToAlpha,
      `Expected instant one-tap ?123/ABC toggle immune to delayed click replay, got ${JSON.stringify(symState)}`,
    );

    // Standard keyboard feature: hold Backspace (⌫) repeats delete and stops cleanly on lift!
    const bsBeforeHold = events.normalBackspaces;
    await page.evaluate(() => {
      const delBtn = [...document.querySelectorAll(".touch-q-key")].find(
        (b) => b.textContent === "⌫",
      );
      const r = delBtn.getBoundingClientRect();
      delBtn.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 48,
          clientX: r.left + 5,
          clientY: r.top + 5,
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 620));
    await page.evaluate(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerId: 48 }),
      );
    });
    const bsAfterLift = events.normalBackspaces;
    await new Promise((r) => setTimeout(r, 180));
    assert(
      bsAfterLift - bsBeforeHold >= 3,
      `Expected holding ⌫ for 620ms to repeat >=3 deletes, got ${bsAfterLift - bsBeforeHold}`,
    );
    assert(
      events.normalBackspaces === bsAfterLift,
      `Expected ⌫ repeat to stop immediately on pointerup (${bsAfterLift} -> ${events.normalBackspaces})`,
    );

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
