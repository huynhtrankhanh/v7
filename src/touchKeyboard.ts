/**
 * Multi-mode touchscreen keyboard UI for V7 Android IME.
 *
 * Shown automatically when no physical keyboard is connected; collapses to the
 * compact companion bar when a physical keyboard attaches (with a toolbar
 * toggle to return to touch at any time).
 *
 * Layouts per mode (FFitts + Marking Menu + bimanual load symmetry):
 *  - V7 Predictive: 3x3 phonetic onset flick + 5 frequency-centered vowel marking pads
 *  - 1-Syl / Piecemeal: shared 3x3 onsets + 5 vowel 4-way flick (15 vowels) + 7-key glide/coda bar
 *  - Emily Symbols: 4-variant flick matrix + explicit attachment spacing + repeat + macros
 *  - Stripped Plover & Raw Outline: 23-key steno pad (dual-thumb glide-chord + sticky-tap)
 *  - Telex: QWERTY + [->ơ / ]->ư + tone legends + raw escape
 *  - Normal: pass-through QWERTY + ?123 layer
 */

import { assembleSyllable, parseSyllableStroke } from "./syllableStroke";
import { serializeStrokeKeys } from "./editorCore";

export type TouchSubMode = "v7" | "single" | "emily";
export type TouchHapticKind = "tap" | "tick" | "release" | "long_press";

export interface TouchViewState {
  epoch: number;
  visible: boolean;
  hardwareKeyboardConnected: boolean;
  stenoMode: boolean;
  telexMode: boolean;
  telexReady: boolean;
  telexRaw: string;
  rawOutlineMode: boolean;
  ploverEnabled: boolean;
  ploverAvailable: boolean;
  ploverPaused: boolean;
  piecemealCursorIndex: number | null;
  pendingCapitalization: boolean;
  slots: (string | null)[];
  hasComposition: boolean;
}

export interface TouchKeyboardCallbacks {
  onV7Code(
    code: string,
    mode: "compositional" | "dictionary",
    capsLock: boolean,
    capitalize: boolean,
  ): void;
  onConvertLastTwoToDictionary(): void;
  onChord(stroke: string, capsLock: boolean): void;
  onOneShotPlover(stroke: string, capsLock: boolean): void;
  onAppendCapital(text: string): void;
  onSetPloverEnabled(enabled: boolean): void;
  onSetPiecemealCursor(index: number | null): void;
  onSetPendingCapitalization(pending: boolean): void;
  onSetInputMode(mode: "v7_plover" | "telex" | "normal"): void;
  onFinishPreedit(insertSpace: boolean): void;
  onEnter(): void;
  onTelexKey(key: string): void;
  onTelexBackspace(): void;
  onTelexRawEscape(): void;
  onNormalText(text: string): void;
  onNormalBackspace(): void;
  onClipboard(slot: number, copy: boolean): void;
  onOpenPloverCommand(
    command: "lookup" | "add_translation" | "configure",
  ): void;
  onCollapseToHardware(): void;
  onLayoutChanged(): void;
  onShowMessage(text: string): void;
  onHaptic?(kind: TouchHapticKind): void;
}

// ---------------------------------------------------------------------------
// Canonical Stroke Encoders (tested against syllableStroke & emilySymbols)
// ---------------------------------------------------------------------------
const ONSET_TO_STENO: Record<string, { onset: string; forceGlide?: boolean }> =
  {
    "0": { onset: "" },
    b: { onset: "PW" },
    k: { onset: "K" },
    w: { onset: "K", forceGlide: true },
    ch: { onset: "KH" },
    d: { onset: "KWR" },
    dd: { onset: "TK" },
    ph: { onset: "TP" },
    g: { onset: "TKPW" },
    h: { onset: "H" },
    z: { onset: "KWH" },
    kh: { onset: "KHR" },
    l: { onset: "HR" },
    m: { onset: "PH" },
    n: { onset: "TPH" },
    nh: { onset: "TPR" },
    ng: { onset: "TPW" },
    p: { onset: "P" },
    r: { onset: "R" },
    s: { onset: "KP" },
    t: { onset: "T" },
    th: { onset: "TH" },
    tr: { onset: "TR" },
    v: { onset: "W" },
    x: { onset: "WR" },
  };

const VOWEL_TO_STENO: Record<string, string> = {
  a: "A",
  ă: "AE",
  â: "AO",
  e: "E",
  ê: "AU",
  i: "EU",
  o: "O",
  u: "U",
  "iê/ia": "OEU",
  "ua/uô": "AEU",
  "ưa/ươ": "AOE",
  ư: "AOU",
  ơ: "OU",
  ô: "OE",
  y: "AOEU",
};

const CODA_TO_STENO: Record<string, string> = {
  "": "",
  j: "FP",
  w: "F",
  m: "P",
  n: "R",
  ng: "FR",
  nh: "RP",
};

const TONE_TO_STENO: Record<number, string> = {
  0: "",
  1: "L",
  2: "G",
  3: "B",
  4: "LG",
  5: "BG",
  6: "BL",
  7: "BLG",
};

export function buildSingleSyllableStroke(options: {
  onsetCode: string;
  onGlide?: boolean;
  vowel: string;
  coda?: string;
  tone?: number;
  capitalize?: boolean;
}): string | null {
  const vowelSteno = VOWEL_TO_STENO[options.vowel];
  if (!vowelSteno) return null;
  const onsetSpec = ONSET_TO_STENO[options.onsetCode] ?? { onset: "" };
  const coda = options.coda ?? "";
  const codaSteno = CODA_TO_STENO[coda];
  if (codaSteno === undefined) return null;
  const tone = options.tone ?? 0;
  const toneSteno = TONE_TO_STENO[tone];
  if (toneSteno === undefined) return null;
  if ((tone === 6 || tone === 7) && !["m", "n", "ng", "nh"].includes(coda)) {
    return null;
  }
  const cap = options.capitalize ? "#" : "";
  const glide = options.onGlide || onsetSpec.forceGlide ? "S" : "";
  return `${cap}${glide}${onsetSpec.onset}${vowelSteno}${codaSteno}${toneSteno}`;
}

export type EmilyAttach = "none" | "left" | "right" | "both";

export function buildEmilyStroke(options: {
  pattern: string;
  variant?: 0 | 1 | 2 | 3;
  attach?: EmilyAttach;
  repeat?: 1 | 2 | 3 | 4;
  capNext?: boolean;
}): string {
  const cap = options.capNext ? "R" : "";
  const attach = options.attach ?? "none";
  const ao =
    attach === "both"
      ? "AO"
      : attach === "left"
        ? "A"
        : attach === "right"
          ? "O"
          : "";
  const v = options.variant ?? 0;
  const eu = v === 1 ? "E" : v === 2 ? "U" : v === 3 ? "EU" : "";
  const rep = options.repeat ?? 1;
  const ts = rep === 2 ? "S" : rep === 3 ? "T" : rep === 4 ? "TS" : "";
  const right = `${options.pattern}${ts}`;
  const sep = !ao && !eu && right ? "-" : "";
  return `WH${cap}${ao}${eu}${sep}${right}`;
}

// ---------------------------------------------------------------------------
// Layout Tables (FFitts-Optimized 3x3 Onsets & Frequency-Centered Vowels)
// ---------------------------------------------------------------------------
interface OnsetCluster {
  code: string;
  label: string;
  flicks: Partial<Record<"N" | "E" | "S" | "W", [string, string]>>;
}

const ONSET_3X3: OnsetCluster[] = [
  { code: "dd", label: "đ", flicks: { N: ["d", "d"], E: ["z", "gi"] } },
  {
    code: "b",
    label: "b",
    flicks: { N: ["p", "p"], E: ["ph", "ph"], S: ["v", "v"] },
  },
  { code: "h", label: "h", flicks: { N: ["w", "qu"], S: ["0", "∅"] } },
  { code: "t", label: "t", flicks: { N: ["th", "th"], E: ["tr", "tr"] } },
  {
    code: "k",
    label: "c/k",
    flicks: { N: ["kh", "kh"], E: ["g", "g"], S: ["ng", "ng"] },
  },
  { code: "n", label: "n", flicks: { N: ["nh", "nh"] } },
  { code: "l", label: "l", flicks: {} },
  {
    code: "ch",
    label: "ch",
    flicks: { N: ["s", "s"], E: ["x", "x"], S: ["r", "r"] },
  },
  { code: "m", label: "m", flicks: {} },
];

interface VowelPadSpec {
  code: string;
  label: string;
  syl1: Partial<Record<"C" | "N" | "E" | "S" | "W", string>>;
}

const VOWEL_PADS: VowelPadSpec[] = [
  { code: "i", label: "i", syl1: { C: "i", N: "iê/ia", S: "y" } },
  { code: "u", label: "u", syl1: { C: "u", N: "ư", W: "ua/uô", E: "ưa/ươ" } },
  { code: "a", label: "a", syl1: { C: "a", W: "ă", E: "â" } },
  { code: "o", label: "o", syl1: { C: "o", N: "ô", S: "ơ" } },
  { code: "e", label: "e", syl1: { C: "e", N: "ê" } },
];

const TONE_FLICK_MAP: Record<string, number> = {
  C: 0,
  NE: 1,
  NW: 2,
  N: 3,
  W: 4,
  S: 5,
  E: 6,
  SE: 6,
  SW: 7,
};

const VOWEL_TONE_HALO: Record<string, string> = {
  C: "0 —",
  N: "3 ?",
  NE: "1 ´",
  E: "6 ´▪",
  SE: "6 ´▪",
  S: "5 .",
  SW: "7 .▪",
  W: "4 ~",
  NW: "2 `",
};

const CODA_BAR_ITEMS = [
  { id: "glide", label: "o/u" },
  { id: "m", label: "-m/p" },
  { id: "n", label: "-n/t" },
  { id: "ng", label: "-ng/c" },
  { id: "nh", label: "-nh/ch" },
  { id: "j", label: "-i/y" },
  { id: "w", label: "-u/o" },
];

const TONE_STRIP_ITEMS: { t: number; label: string; stopOnly?: boolean }[] = [
  { t: 0, label: "✓" },
  { t: 1, label: "´" },
  { t: 2, label: "`" },
  { t: 3, label: "?" },
  { t: 4, label: "~" },
  { t: 5, label: "." },
  { t: 6, label: "´▪", stopOnly: true },
  { t: 7, label: ".▪", stopOnly: true },
];

const EMILY_TILES: {
  pattern: string;
  variants: [string, string, string, string];
}[] = [
  { pattern: "FR", variants: ["!", "¬", "↦", "¡"] },
  { pattern: "FP", variants: ['"', "“", "”", "„"] },
  { pattern: "FRLG", variants: ["#", "©", "®", "™"] },
  { pattern: "RPBL", variants: ["$", "¥", "€", "£"] },
  { pattern: "FRPB", variants: ["%", "‰", "‱", "φ"] },
  { pattern: "FBG", variants: ["&", "∩", "∧", "∈"] },
  { pattern: "F", variants: ["'", "‘", "’", "‚"] },
  { pattern: "FPL", variants: ["(", "[", "<", "{"] },
  { pattern: "RBG", variants: [")", "]", ">", "}"] },
  { pattern: "L", variants: ["*", "∏", "§", "×"] },
  { pattern: "G", variants: ["+", "∑", "¶", "±"] },
  { pattern: "B", variants: [",", "∪", "∨", "∉"] },
  { pattern: "PL", variants: ["-", "−", "–", "—"] },
  { pattern: "R", variants: [".", "•", "·", "…"] },
  { pattern: "RP", variants: ["/", "⇒", "⇔", "÷"] },
  { pattern: "LG", variants: [":", "∋", "∵", "∴"] },
  { pattern: "RB", variants: [";", "∀", "∃", "∄"] },
  { pattern: "PBLG", variants: ["=", "≡", "≈", "≠"] },
  { pattern: "FPB", variants: ["?", "¿", "∝", "‽"] },
  { pattern: "FRPBLG", variants: ["@", "⊕", "⊗", "∅"] },
  { pattern: "FB", variants: ["\\", "Δ", "√", "∞"] },
  { pattern: "RPG", variants: ["^", "«", "»", "°"] },
  { pattern: "BG", variants: ["_", "≤", "≥", "µ"] },
  { pattern: "P", variants: ["`", "⊂", "⊃", "π"] },
  { pattern: "PB", variants: ["|", "⊤", "⊥", "¦"] },
  { pattern: "FPBG", variants: ["~", "⊆", "⊇", "˜"] },
  { pattern: "FPBL", variants: ["↑", "←", "→", "↓"] },
];

const EMILY_NAV_TILES: {
  label: string;
  pattern: string;
  variant: 0 | 1 | 2 | 3;
}[] = [
  { label: "↑", pattern: "RPBG", variant: 0 },
  { label: "←", pattern: "RPBG", variant: 1 },
  { label: "→", pattern: "RPBG", variant: 2 },
  { label: "↓", pattern: "RPBG", variant: 3 },
  { label: "PgUp", pattern: "FRPBG", variant: 0 },
  { label: "Home", pattern: "FRPBG", variant: 1 },
  { label: "End", pattern: "FRPBG", variant: 2 },
  { label: "PgDn", pattern: "FRPBG", variant: 3 },
  { label: "Tab", pattern: "FG", variant: 0 },
  { label: "Bksp", pattern: "FG", variant: 1 },
  { label: "Del", pattern: "FG", variant: 2 },
  { label: "Esc", pattern: "FG", variant: 3 },
  { label: "⏯", pattern: "FRBG", variant: 0 },
  { label: "⏮", pattern: "FRBG", variant: 1 },
  { label: "⏭", pattern: "FRBG", variant: 2 },
  { label: "🔇", pattern: "FRB", variant: 0 },
];

const STENO_BANK: {
  key: string;
  label: string;
  tall?: boolean;
  star?: boolean;
}[] = [
  { key: "S-", label: "S", tall: true },
  { key: "T-", label: "T" },
  { key: "P-", label: "P" },
  { key: "H-", label: "H" },
  { key: "*", label: "*", tall: true, star: true },
  { key: "-F", label: "F" },
  { key: "-P", label: "P" },
  { key: "-L", label: "L" },
  { key: "-T", label: "T" },
  { key: "-D", label: "D" },
  { key: "K-", label: "K" },
  { key: "W-", label: "W" },
  { key: "R-", label: "R" },
  { key: "-R", label: "R" },
  { key: "-B", label: "B" },
  { key: "-G", label: "G" },
  { key: "-S", label: "S" },
  { key: "-Z", label: "Z" },
];

const TELEX_SUBS: Record<string, string> = {
  s: "´",
  f: "`",
  r: "?",
  x: "~",
  j: ".",
  z: "∅",
  w: "˘",
  d: "đ",
};

const QWERTY_ALPHA = [
  ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
  ["a", "s", "d", "f", "g", "h", "j", "k", "l"],
  ["⇧", "z", "x", "c", "v", "b", "n", "m", "⌫"],
];

const QWERTY_SYMBOLS = [
  ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
  ["@", "#", "$", "_", "&", "-", "+", "(", ")", "/"],
  ["ABC", "*", '"', "'", ":", ";", "!", "?", "⌫"],
];

// ---------------------------------------------------------------------------
// Marking-Menu Radial Gesture Helper (<110ms ballistic, >110ms halo)
// ---------------------------------------------------------------------------
const FLICK_DEADZONE_PX = 16;
const HALO_DELAY_MS = 110;
const HALO_POS: Record<string, [number, number]> = {
  C: [50, 50],
  N: [50, 14],
  NE: [78, 22],
  E: [86, 50],
  SE: [78, 78],
  S: [50, 86],
  SW: [22, 78],
  W: [14, 50],
  NW: [22, 22],
};

function computeFlickDir(dx: number, dy: number, allowed: string[]): string {
  if (Math.hypot(dx, dy) < FLICK_DEADZONE_PX) return "C";
  const deg = (Math.atan2(-dy, dx) * 180) / Math.PI;
  if (allowed.length <= 5) {
    let dir = "E";
    if (deg >= 45 && deg < 135) dir = "N";
    else if (deg >= 135 || deg < -135) dir = "W";
    else if (deg >= -135 && deg < -45) dir = "S";
    return allowed.includes(dir) ? dir : "C";
  }
  if (deg >= -22.5 && deg < 22.5) return "E";
  if (deg >= 22.5 && deg < 67.5) return "NE";
  if (deg >= 67.5 && deg < 112.5) return "N";
  if (deg >= 112.5 && deg < 157.5) return "NW";
  if (deg >= 157.5 || deg < -157.5) return "W";
  if (deg >= -157.5 && deg < -112.5) return "SW";
  if (deg >= -112.5 && deg < -67.5) return "S";
  return "SE";
}

// ---------------------------------------------------------------------------
// Mounted Touch Keyboard Controller
// ---------------------------------------------------------------------------
export function mountTouchKeyboard(
  container: HTMLElement,
  callbacks: TouchKeyboardCallbacks,
) {
  let view: TouchViewState = {
    epoch: 0,
    visible: false,
    hardwareKeyboardConnected: false,
    stenoMode: true,
    telexMode: false,
    telexReady: false,
    telexRaw: "",
    rawOutlineMode: false,
    ploverEnabled: false,
    ploverAvailable: true,
    ploverPaused: false,
    piecemealCursorIndex: null,
    pendingCapitalization: false,
    slots: Array(10).fill(null),
    hasComposition: false,
  };

  let subMode: TouchSubMode = "v7";
  let oneShotPlover = false;
  let capsLock = false;
  let armedOnset = "0";
  let armedOnsetLabel = "∅";
  let dictArmCount = 0; // 0=off, 1=armed 0/2, 2=armed 1/2
  let dictLocked = false;
  let dictFirstCode: string | null = null;
  let syl1 = { onset: "0", onGlide: false, vowel: "", coda: "" };
  let emilyAttach: EmilyAttach = "right";
  let emilyRepeat: 1 | 2 | 3 | 4 = 1;
  let emilyNavTab = false;
  let emilyLocked = false;
  let stenoStickyMode = false;
  const stenoStickyKeys = new Set<string>();
  const activeStenoPointers = new Map<number, Set<string>>();
  let activeGlideChord = new Set<string>();
  let qwertyShift = false;
  let qwertySymbols = false;
  let drawer: "none" | "clips" | "caps" = "none";
  let lastShiftTapMs = 0;
  let activeTouchGestures = 0;
  let pendingRender = false;
  let lastRenderedMode: string | null = null;

  function flushPendingRender() {
    if (pendingRender && activeTouchGestures === 0) {
      pendingRender = false;
      render();
    }
  }

  // Shared radial Marking-Menu halo element attached to document.body
  const haloEl = document.createElement("div");
  haloEl.className = "touch-marking-halo";
  haloEl.setAttribute("aria-hidden", "true");
  document.body.appendChild(haloEl);

  function showHalo(
    cx: number,
    cy: number,
    items: Record<string, string>,
    activeDir: string,
  ) {
    const clampedX = Math.max(76, Math.min(window.innerWidth - 76, cx));
    const clampedY = Math.max(76, Math.min(window.innerHeight - 76, cy));
    haloEl.style.left = `${clampedX}px`;
    haloEl.style.top = `${clampedY}px`;
    haloEl.replaceChildren();
    for (const [dir, label] of Object.entries(items)) {
      const pos = HALO_POS[dir];
      if (!pos) continue;
      const node = document.createElement("div");
      node.className =
        dir === activeDir ? "touch-halo-node active" : "touch-halo-node";
      node.style.left = `${pos[0]}%`;
      node.style.top = `${pos[1]}%`;
      node.textContent = label;
      haloEl.appendChild(node);
    }
    haloEl.classList.add("visible");
  }

  function hideHalo() {
    haloEl.classList.remove("visible");
  }

  function haptic(kind: TouchHapticKind) {
    callbacks.onHaptic?.(kind);
  }

  function bindMarkingPad(
    el: HTMLElement,
    haloItems: Record<string, string>,
    onCommit: (dir: string) => void,
  ) {
    const allowed = Object.keys(haloItems);
    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let curDir = "C";
    let timer: number | null = null;
    let haloShown = false;

    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer events */
      }
      pointerId = e.pointerId;
      activeTouchGestures += 1;
      startX = e.clientX;
      startY = e.clientY;
      curDir = "C";
      haloShown = false;
      el.classList.add("pressed");
      haptic("tap");
      timer = window.setTimeout(() => {
        haloShown = true;
        showHalo(startX, startY, haloItems, curDir);
      }, HALO_DELAY_MS);
    });

    el.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pointerId) return;
      const nextDir = computeFlickDir(
        e.clientX - startX,
        e.clientY - startY,
        allowed,
      );
      if (nextDir !== curDir) {
        curDir = nextDir;
        haptic("tick");
        if (haloShown) showHalo(startX, startY, haloItems, curDir);
      }
    });

    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (e.pointerId !== pointerId) return;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      pointerId = null;
      activeTouchGestures = Math.max(0, activeTouchGestures - 1);
      el.classList.remove("pressed");
      if (haloShown) hideHalo();
      if (!cancelled) onCommit(curDir);
      flushPendingRender();
    };

    el.addEventListener("pointerup", (e) => finish(e, false));
    el.addEventListener("pointercancel", (e) => finish(e, true));
  }

  function activeMajorMode():
    "raw" | "telex" | "normal" | "plover" | "v7" | "single" | "emily" {
    if (view.rawOutlineMode) return "raw";
    if (view.telexMode) return "telex";
    if (!view.stenoMode) return "normal";
    if (view.ploverEnabled || oneShotPlover) return "plover";
    if (view.piecemealCursorIndex !== null) return "single";
    return subMode;
  }

  function emitV7Syllable(vowel: string, tone: number) {
    const code = `${armedOnset}${vowel}${tone}`;
    armedOnset = "0";
    armedOnsetLabel = "∅";
    haptic("release");
    if (dictArmCount > 0) {
      if (dictArmCount === 1) {
        dictFirstCode = code;
        dictArmCount = 2;
        render();
        return;
      }
      const pairCode = `${dictFirstCode}${code}`;
      dictFirstCode = null;
      dictArmCount = dictLocked ? 1 : 0;
      callbacks.onV7Code(
        pairCode,
        "dictionary",
        capsLock,
        view.pendingCapitalization,
      );
      render();
      return;
    }
    callbacks.onV7Code(
      code,
      "compositional",
      capsLock,
      view.pendingCapitalization,
    );
    render();
  }

  function commitSingleSyllable(tone: number) {
    const stroke = buildSingleSyllableStroke({
      onsetCode: syl1.onset,
      onGlide: syl1.onGlide,
      vowel: syl1.vowel,
      coda: syl1.coda,
      tone,
      capitalize: view.pendingCapitalization,
    });
    if (!stroke) {
      callbacks.onShowMessage("Select a vowel first");
      return;
    }
    syl1 = { onset: "0", onGlide: false, vowel: "", coda: "" };
    if (view.pendingCapitalization) callbacks.onSetPendingCapitalization(false);
    haptic("release");
    callbacks.onChord(stroke, capsLock);
    render();
  }

  function fireStenoStroke(keys: Set<string>) {
    if (keys.size === 0) return;
    const stroke = serializeStrokeKeys(keys);
    if (!stroke) return;
    haptic("release");
    if (oneShotPlover && !view.rawOutlineMode && !view.ploverEnabled) {
      oneShotPlover = false;
      callbacks.onOneShotPlover(stroke, capsLock);
      render();
      return;
    }
    callbacks.onChord(stroke, capsLock);
  }

  function renderModeBar(): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "touch-mode-bar";
    const current = activeMajorMode();

    const pills: {
      id: "v7" | "single" | "emily" | "plover" | "telex" | "normal";
      label: string;
    }[] = [
      { id: "v7", label: "V7" },
      { id: "single", label: "1-Syl" },
      { id: "emily", label: "Sym" },
      { id: "plover", label: "Plover" },
      { id: "telex", label: "Telex" },
      { id: "normal", label: "ABC" },
    ];

    for (const pill of pills) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `touch-mode-pill${current === pill.id ? " active" : ""}`;
      btn.dataset.mode = pill.id;
      btn.textContent = pill.label;
      if (pill.id === "plover") {
        let lpTimer: number | null = null;
        let firedLongPress = false;
        btn.addEventListener("pointerdown", () => {
          firedLongPress = false;
          lpTimer = window.setTimeout(() => {
            lpTimer = null;
            firedLongPress = true;
            oneShotPlover = true;
            haptic("long_press");
            if (!view.stenoMode) callbacks.onSetInputMode("v7_plover");
            callbacks.onShowMessage("One-Shot Plover (1 stroke → V7)");
            render();
          }, 420);
        });
        btn.addEventListener("pointerup", () => {
          if (lpTimer !== null) {
            window.clearTimeout(lpTimer);
            lpTimer = null;
          }
        });
        btn.addEventListener("click", () => {
          if (firedLongPress) return;
          oneShotPlover = false;
          drawer = "none";
          if (!view.stenoMode || view.telexMode) {
            callbacks.onSetInputMode("v7_plover");
          }
          callbacks.onSetPloverEnabled(true);
          render();
        });
      } else {
        const nextMode = pill.id;
        btn.addEventListener("click", () => {
          oneShotPlover = false;
          drawer = "none";
          if (nextMode === "telex") {
            callbacks.onSetInputMode("telex");
          } else if (nextMode === "normal") {
            callbacks.onSetInputMode("normal");
          } else {
            subMode = nextMode;
            if (!view.stenoMode || view.telexMode) {
              callbacks.onSetInputMode("v7_plover");
            }
            if (view.ploverEnabled) callbacks.onSetPloverEnabled(false);
            if (nextMode !== "single" && view.piecemealCursorIndex !== null) {
              callbacks.onSetPiecemealCursor(null);
            }
          }
          render();
        });
      }
      bar.appendChild(btn);
    }

    const tools = document.createElement("div");
    tools.className = "touch-mode-tools";

    if (view.stenoMode && !view.telexMode && !view.rawOutlineMode) {
      const clipBtn = document.createElement("button");
      clipBtn.type = "button";
      clipBtn.className = `touch-tool-chip${drawer === "clips" ? " active" : ""}`;
      clipBtn.textContent = "📋";
      clipBtn.setAttribute("aria-label", "Clipboard slots");
      clipBtn.addEventListener("click", () => {
        drawer = drawer === "clips" ? "none" : "clips";
        render();
      });
      tools.appendChild(clipBtn);

      const commitBtn = document.createElement("button");
      commitBtn.type = "button";
      commitBtn.className = "touch-tool-chip";
      commitBtn.textContent = "✓";
      commitBtn.title =
        "Finalize PREEDIT ([) · Long-press: Finalize + Space (')";
      let commitLp: number | null = null;
      let committedLp = false;
      commitBtn.addEventListener("pointerdown", () => {
        committedLp = false;
        commitLp = window.setTimeout(() => {
          commitLp = null;
          committedLp = true;
          haptic("long_press");
          callbacks.onFinishPreedit(true);
        }, 380);
      });
      commitBtn.addEventListener("pointerup", () => {
        if (commitLp !== null) {
          window.clearTimeout(commitLp);
          commitLp = null;
        }
      });
      commitBtn.addEventListener("click", () => {
        if (!committedLp) callbacks.onFinishPreedit(false);
      });
      tools.appendChild(commitBtn);
    }

    if (view.hardwareKeyboardConnected) {
      const hwBtn = document.createElement("button");
      hwBtn.type = "button";
      hwBtn.className = "touch-tool-chip touch-hw-collapse";
      hwBtn.textContent = "HW";
      hwBtn.setAttribute(
        "aria-label",
        "Switch back to hardware keyboard companion",
      );
      hwBtn.addEventListener("click", () => {
        drawer = "none";
        callbacks.onCollapseToHardware();
      });
      tools.appendChild(hwBtn);
    }

    bar.appendChild(tools);
    return bar;
  }

  function renderOnset3x3(
    activeCode: string,
    onSelect: (code: string, label: string) => void,
  ): HTMLElement {
    const grid = document.createElement("div");
    grid.className = "touch-onset-3x3";
    for (const item of ONSET_3X3) {
      const pad = document.createElement("div");
      pad.className = `touch-pad touch-onset-pad${activeCode === item.code ? " armed" : ""}`;
      const hints = document.createElement("div");
      hints.className = "touch-pad-hints";
      if (item.flicks.N) {
        const s = document.createElement("span");
        s.className = "hint-n";
        s.textContent = `↑${item.flicks.N[1]}`;
        hints.appendChild(s);
      }
      if (item.flicks.E) {
        const s = document.createElement("span");
        s.className = "hint-e";
        s.textContent = `${item.flicks.E[1]}→`;
        hints.appendChild(s);
      }
      if (item.flicks.S) {
        const s = document.createElement("span");
        s.className = "hint-s";
        s.textContent = `↓${item.flicks.S[1]}`;
        hints.appendChild(s);
      }
      const main = document.createElement("span");
      main.className = "touch-pad-main";
      main.textContent = item.label;
      pad.append(hints, main);

      const halo: Record<string, string> = { C: item.label };
      for (const [dir, [, lbl]] of Object.entries(item.flicks)) halo[dir] = lbl;

      bindMarkingPad(pad, halo, (dir) => {
        if (dir === "C") onSelect(item.code, item.label);
        else if (item.flicks[dir as "N" | "E" | "S" | "W"]) {
          const [code, lbl] = item.flicks[dir as "N" | "E" | "S" | "W"]!;
          onSelect(code, lbl);
        }
      });
      grid.appendChild(pad);
    }
    return grid;
  }

  function renderV7Layout(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "touch-pane";

    const status = document.createElement("div");
    status.className = "touch-sub-status";
    const dictTag =
      dictArmCount === 1
        ? " · [D: _ _]"
        : dictArmCount === 2 && dictFirstCode
          ? ` · [D: ${dictFirstCode} _]`
          : "";
    status.textContent = `Onset: ${armedOnsetLabel}${dictTag}`;
    wrap.appendChild(status);

    const split = document.createElement("div");
    split.className = "touch-v7-split";
    split.appendChild(
      renderOnset3x3(armedOnset, (code, label) => {
        armedOnset = code;
        armedOnsetLabel = label;
        render();
      }),
    );

    const vowels = document.createElement("div");
    vowels.className = "touch-vowel-2x3";
    for (const v of VOWEL_PADS) {
      const pad = document.createElement("div");
      pad.className = "touch-pad touch-vowel-pad";
      pad.innerHTML = `<div class="touch-pad-hints"><span class="hint-nw">\`</span><span class="hint-n">?</span><span class="hint-ne">´</span><span class="hint-w">~</span><span class="hint-e">´▪</span><span class="hint-sw">.▪</span><span class="hint-s">.</span></div><span class="touch-pad-main">${v.label}</span>`;
      bindMarkingPad(pad, VOWEL_TONE_HALO, (dir) => {
        emitV7Syllable(v.code, TONE_FLICK_MAP[dir] ?? 0);
      });
      vowels.appendChild(pad);
    }

    const util = document.createElement("div");
    util.className = "touch-util-2x2";

    const dictBtn = document.createElement("button");
    dictBtn.type = "button";
    dictBtn.className = dictArmCount > 0 ? "active-dict" : "";
    dictBtn.textContent = dictLocked ? "D🔒" : "D";
    dictBtn.title = "Arm 2-syllable Dictionary Mode (tap twice to lock)";
    dictBtn.addEventListener("click", () => {
      if (dictArmCount === 0) dictArmCount = 1;
      else if (!dictLocked) dictLocked = true;
      else {
        dictLocked = false;
        dictArmCount = 0;
        dictFirstCode = null;
      }
      render();
    });

    const capBtn = document.createElement("button");
    capBtn.type = "button";
    capBtn.className =
      capsLock || view.pendingCapitalization ? "active-cap" : "";
    capBtn.textContent = capsLock ? "CAPS" : "⇧";
    capBtn.addEventListener("click", () => {
      const now = performance.now();
      if (now - lastShiftTapMs < 320) {
        capsLock = !capsLock;
        if (view.pendingCapitalization)
          callbacks.onSetPendingCapitalization(false);
      } else if (capsLock) {
        capsLock = false;
      } else {
        callbacks.onSetPendingCapitalization(!view.pendingCapitalization);
      }
      lastShiftTapMs = now;
      render();
    });

    const retroDictBtn = document.createElement("button");
    retroDictBtn.type = "button";
    retroDictBtn.textContent = "D←2";
    retroDictBtn.title = "Convert last 2 V7 syllables to Dictionary Mode";
    retroDictBtn.addEventListener("click", () => {
      callbacks.onConvertLastTwoToDictionary();
    });

    const commitSpaceBtn = document.createElement("button");
    commitSpaceBtn.type = "button";
    commitSpaceBtn.textContent = "✓␣";
    commitSpaceBtn.title = "Finalize PREEDIT + Space (')";
    commitSpaceBtn.addEventListener("click", () => {
      callbacks.onFinishPreedit(true);
    });

    util.append(dictBtn, capBtn, retroDictBtn, commitSpaceBtn);
    vowels.appendChild(util);
    split.appendChild(vowels);
    wrap.appendChild(split);

    const bottom = document.createElement("div");
    bottom.className = "touch-bottom-row";
    const mkUtil = (
      label: string,
      onClick: () => void,
      extraClass = "",
    ): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `touch-bottom-key ${extraClass}`.trim();
      b.textContent = label;
      b.addEventListener("click", onClick);
      return b;
    };
    bottom.append(
      mkUtil("123/A", () => {
        drawer = drawer === "caps" ? "none" : "caps";
        render();
      }),
      mkUtil(",", () => callbacks.onChord("KW-BG", capsLock)),
      mkUtil(".", () => callbacks.onChord("TP-PL", capsLock)),
      mkUtil("Space", () => callbacks.onChord("S-P", capsLock)),
      mkUtil("?", () => callbacks.onChord("KW-PL", capsLock)),
      mkUtil("* Undo", () => {
        if (dictArmCount === 2 && dictFirstCode) {
          dictFirstCode = null;
          dictArmCount = dictLocked ? 1 : 0;
          render();
          return;
        }
        callbacks.onChord("*", capsLock);
      }),
      mkUtil("↵", () => callbacks.onEnter(), "enter-key"),
    );
    wrap.appendChild(bottom);
    return wrap;
  }

  function renderSingleSyllableLayout(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "touch-pane";

    const status = document.createElement("div");
    status.className = "touch-sub-status";
    const previewStroke = buildSingleSyllableStroke({
      onsetCode: syl1.onset,
      onGlide: syl1.onGlide,
      vowel: syl1.vowel,
      coda: syl1.coda,
      tone: 0,
      capitalize: view.pendingCapitalization,
    });
    const parsed = previewStroke ? parseSyllableStroke(previewStroke) : null;
    const previewWord = parsed ? assembleSyllable(parsed) : "(pick vowel)";
    const prefix =
      view.piecemealCursorIndex !== null
        ? `Piecemeal #${view.piecemealCursorIndex + 1} · `
        : "1-Syl · ";
    const left = document.createElement("span");
    left.textContent = `${prefix}${previewWord}`;
    status.appendChild(left);

    const actions = document.createElement("div");
    actions.className = "touch-inline-actions";
    if (view.piecemealCursorIndex !== null) {
      const doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.className = "touch-mini-btn";
      doneBtn.textContent = "Done";
      doneBtn.addEventListener("click", () => {
        callbacks.onSetPiecemealCursor(null);
        subMode = "v7";
        render();
      });
      actions.appendChild(doneBtn);
    }
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "touch-mini-btn";
    resetBtn.textContent = "Reset";
    resetBtn.addEventListener("click", () => {
      syl1 = { onset: "0", onGlide: false, vowel: "", coda: "" };
      render();
    });
    actions.appendChild(resetBtn);
    status.appendChild(actions);
    wrap.appendChild(status);

    // 7-key Glide + Coda bar
    const codaBar = document.createElement("div");
    codaBar.className = "touch-coda-bar";
    for (const c of CODA_BAR_ITEMS) {
      const b = document.createElement("button");
      b.type = "button";
      const active = c.id === "glide" ? syl1.onGlide : syl1.coda === c.id;
      b.className = `touch-coda-key${active ? " active" : ""}`;
      b.textContent = c.label;
      b.addEventListener("click", () => {
        if (c.id === "glide") syl1.onGlide = !syl1.onGlide;
        else syl1.coda = syl1.coda === c.id ? "" : c.id;
        render();
      });
      codaBar.appendChild(b);
    }
    wrap.appendChild(codaBar);

    // Same 3x3 onsets + 5 vowel positions (with 4-way flick for 15 vowels)
    const split = document.createElement("div");
    split.className = "touch-v7-split";
    split.appendChild(
      renderOnset3x3(syl1.onset, (code) => {
        syl1.onset = code;
        if (code === "w") syl1.onGlide = true;
        render();
      }),
    );

    const vowels = document.createElement("div");
    vowels.className = "touch-vowel-2x3";
    for (const v of VOWEL_PADS) {
      const pad = document.createElement("div");
      const active = Object.values(v.syl1).includes(syl1.vowel);
      pad.className = `touch-pad touch-vowel-pad${active ? " armed" : ""}`;
      const hints = document.createElement("div");
      hints.className = "touch-pad-hints";
      if (v.syl1.N)
        hints.innerHTML += `<span class="hint-n">↑${v.syl1.N}</span>`;
      if (v.syl1.W)
        hints.innerHTML += `<span class="hint-w">←${v.syl1.W}</span>`;
      if (v.syl1.E)
        hints.innerHTML += `<span class="hint-e">${v.syl1.E}→</span>`;
      if (v.syl1.S)
        hints.innerHTML += `<span class="hint-s">↓${v.syl1.S}</span>`;
      const main = document.createElement("span");
      main.className = "touch-pad-main";
      main.textContent = v.label;
      pad.append(hints, main);

      const halo: Record<string, string> = {};
      for (const [k, val] of Object.entries(v.syl1)) {
        if (val) halo[k] = val;
      }
      bindMarkingPad(pad, halo, (dir) => {
        syl1.vowel = halo[dir] ?? v.syl1.C ?? v.code;
        render();
      });
      vowels.appendChild(pad);
    }

    const util = document.createElement("div");
    util.className = "touch-util-2x2";
    const mkSmall = (label: string, fn: () => void, cls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      if (cls) b.className = cls;
      b.textContent = label;
      b.addEventListener("click", fn);
      return b;
    };
    util.append(
      mkSmall(
        capsLock ? "CAPS" : "⇧",
        () => callbacks.onSetPendingCapitalization(!view.pendingCapitalization),
        capsLock || view.pendingCapitalization ? "active-cap" : "",
      ),
      mkSmall("*", () => callbacks.onChord("*", capsLock)),
      mkSmall("␣", () => {
        if (syl1.vowel) commitSingleSyllable(0);
        else callbacks.onChord("S-P", capsLock);
      }),
      mkSmall("↵", () => {
        if (syl1.vowel) commitSingleSyllable(0);
        callbacks.onEnter();
      }),
    );
    vowels.appendChild(util);
    split.appendChild(vowels);
    wrap.appendChild(split);

    // 8-tone strip (stop tones disabled unless coda is m/n/ng/nh)
    const stopOk = ["m", "n", "ng", "nh"].includes(syl1.coda);
    const toneStrip = document.createElement("div");
    toneStrip.className = "touch-tone-strip";
    for (const item of TONE_STRIP_ITEMS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "touch-tone-btn";
      b.textContent = item.label;
      if (item.stopOnly && !stopOk) b.disabled = true;
      b.addEventListener("click", () => commitSingleSyllable(item.t));
      toneStrip.appendChild(b);
    }
    wrap.appendChild(toneStrip);
    return wrap;
  }

  function renderEmilyLayout(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "touch-pane";

    const ctrl = document.createElement("div");
    ctrl.className = "touch-emily-controls";

    const attachSeg = document.createElement("div");
    attachSeg.className = "touch-seg";
    for (const [val, lbl] of [
      ["none", "X"],
      ["left", "␣X"],
      ["right", "X␣"],
      ["both", "␣X␣"],
    ] as [EmilyAttach, string][]) {
      const b = document.createElement("button");
      b.type = "button";
      if (emilyAttach === val) b.className = "active";
      b.textContent = lbl;
      b.addEventListener("click", () => {
        emilyAttach = val;
        render();
      });
      attachSeg.appendChild(b);
    }

    const repSeg = document.createElement("div");
    repSeg.className = "touch-seg";
    for (const r of [1, 2, 3, 4] as const) {
      const b = document.createElement("button");
      b.type = "button";
      if (emilyRepeat === r) b.className = "active";
      b.textContent = `${r}×`;
      b.addEventListener("click", () => {
        emilyRepeat = r;
        render();
      });
      repSeg.appendChild(b);
    }

    const macros = document.createElement("div");
    macros.className = "touch-inline-actions";
    const mkMacro = (lbl: string, fn: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "touch-mini-btn";
      b.textContent = lbl;
      b.addEventListener("click", fn);
      return b;
    };
    macros.append(
      mkMacro("␣−", () =>
        callbacks.onChord(
          buildEmilyStroke({ pattern: "", variant: 1 }),
          capsLock,
        ),
      ),
      mkMacro("␣+", () =>
        callbacks.onChord(
          buildEmilyStroke({ pattern: "", variant: 2 }),
          capsLock,
        ),
      ),
      mkMacro("Aa", () => {
        callbacks.onChord("WHR", capsLock);
        if (!emilyLocked) {
          subMode = "v7";
          render();
        }
      }),
      mkMacro(emilyNavTab ? "Sym" : "Nav", () => {
        emilyNavTab = !emilyNavTab;
        render();
      }),
    );

    ctrl.append(attachSeg, repSeg, macros);
    wrap.appendChild(ctrl);

    const grid = document.createElement("div");
    grid.className = "touch-emily-grid";
    if (emilyNavTab) {
      for (const cmd of EMILY_NAV_TILES) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "touch-emily-tile";
        b.textContent = cmd.label;
        b.addEventListener("click", () => {
          callbacks.onChord(
            buildEmilyStroke({
              pattern: cmd.pattern,
              variant: cmd.variant,
              repeat: emilyRepeat,
            }),
            capsLock,
          );
        });
        grid.appendChild(b);
      }
    } else {
      for (const item of EMILY_TILES) {
        const tile = document.createElement("div");
        tile.className = "touch-emily-tile";
        tile.innerHTML = `<span class="touch-pad-main">${item.variants[0]}</span><span class="touch-em-sub">${item.variants.slice(1).join(" ")}</span>`;
        bindMarkingPad(
          tile,
          {
            C: item.variants[0],
            N: item.variants[1],
            W: item.variants[2],
            E: item.variants[3],
          },
          (dir) => {
            const variant: 0 | 1 | 2 | 3 =
              dir === "N" ? 1 : dir === "W" ? 2 : dir === "E" ? 3 : 0;
            callbacks.onChord(
              buildEmilyStroke({
                pattern: item.pattern,
                variant,
                attach: emilyAttach,
                repeat: emilyRepeat,
              }),
              capsLock,
            );
            if (!emilyLocked) {
              subMode = "v7";
              render();
            }
          },
        );
        grid.appendChild(tile);
      }

      const lockBtn = document.createElement("button");
      lockBtn.type = "button";
      lockBtn.className = `touch-emily-tile${emilyLocked ? " armed" : ""}`;
      lockBtn.textContent = emilyLocked ? "🔒" : "1-Shot";
      lockBtn.addEventListener("click", () => {
        emilyLocked = !emilyLocked;
        render();
      });
      grid.appendChild(lockBtn);
    }

    wrap.appendChild(grid);
    return wrap;
  }

  function renderStenoLayout(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "touch-pane touch-steno-pane";

    const bar = document.createElement("div");
    bar.className = "touch-sub-status";
    const title = document.createElement("span");
    title.textContent = view.rawOutlineMode
      ? "Raw Outline · glide or tap steno chords"
      : oneShotPlover
        ? "One-Shot Plover (returns to V7)"
        : "Stripped Plover · dual-thumb glide";
    bar.appendChild(title);

    const actions = document.createElement("div");
    actions.className = "touch-inline-actions";
    if (view.rawOutlineMode) {
      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "touch-mini-btn";
      undoBtn.textContent = "⌫ Stroke (*)";
      undoBtn.addEventListener("click", () => callbacks.onChord("*", false));
      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "touch-mini-btn";
      nextBtn.textContent = "↵";
      nextBtn.addEventListener("click", () => callbacks.onEnter());
      actions.append(undoBtn, nextBtn);
    } else {
      const lookupBtn = document.createElement("button");
      lookupBtn.type = "button";
      lookupBtn.className = "touch-mini-btn";
      lookupBtn.textContent = "Lookup";
      lookupBtn.addEventListener("click", () =>
        callbacks.onOpenPloverCommand("lookup"),
      );
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "touch-mini-btn";
      addBtn.textContent = "Add";
      addBtn.addEventListener("click", () =>
        callbacks.onOpenPloverCommand("add_translation"),
      );
      actions.append(lookupBtn, addBtn);
    }

    const modeBtn = document.createElement("button");
    modeBtn.type = "button";
    modeBtn.className = "touch-mini-btn";
    modeBtn.textContent = stenoStickyMode ? "Sticky" : "Glide";
    modeBtn.addEventListener("click", () => {
      stenoStickyMode = !stenoStickyMode;
      stenoStickyKeys.clear();
      render();
    });
    actions.appendChild(modeBtn);
    bar.appendChild(actions);
    wrap.appendChild(bar);

    const surface = document.createElement("div");
    surface.className = "touch-steno-surface";

    const numBar = document.createElement("div");
    numBar.className = "touch-steno-num";
    numBar.dataset.steno = "#";
    numBar.textContent = "# (Number / Plover Bar)";
    surface.appendChild(numBar);

    const bank = document.createElement("div");
    bank.className = "touch-steno-bank";
    for (const item of STENO_BANK) {
      const k = document.createElement("div");
      k.className = `touch-steno-key${item.tall ? " tall" : ""}${item.star ? " star" : ""}`;
      k.dataset.steno = item.key;
      k.textContent = item.label;
      bank.appendChild(k);
    }
    surface.appendChild(bank);

    const vowels = document.createElement("div");
    vowels.className = "touch-steno-vowels";
    for (const [key, label, isStar] of [
      ["A", "A", false],
      ["O", "O", false],
      ["*", "*", true],
      ["E", "E", false],
      ["U", "U", false],
    ] as [string, string, boolean][]) {
      const k = document.createElement("div");
      k.className = `touch-steno-key${isStar ? " star" : ""}`;
      k.dataset.steno = key;
      k.textContent = label;
      vowels.appendChild(k);
    }
    surface.appendChild(vowels);

    const syncLights = () => {
      const lit = stenoStickyMode ? stenoStickyKeys : activeGlideChord;
      surface.querySelectorAll<HTMLElement>("[data-steno]").forEach((el) => {
        el.classList.toggle("lit", lit.has(el.dataset.steno || ""));
      });
      const prev = wrap.querySelector<HTMLElement>(".touch-sticky-preview");
      if (prev) prev.textContent = lit.size ? serializeStrokeKeys(lit) : "—";
    };

    surface.addEventListener("pointerdown", (e) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>(
        "[data-steno]",
      );
      const key = target?.dataset.steno;
      if (!key) return;
      e.preventDefault();
      if (stenoStickyMode) {
        haptic("tap");
        if (stenoStickyKeys.has(key)) stenoStickyKeys.delete(key);
        else stenoStickyKeys.add(key);
        syncLights();
        return;
      }
      haptic("tap");
      activeStenoPointers.set(e.pointerId, new Set([key]));
      activeTouchGestures += 1;
      activeGlideChord.add(key);
      syncLights();
    });

    surface.addEventListener("pointermove", (e) => {
      if (stenoStickyMode || !activeStenoPointers.has(e.pointerId)) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const key = el?.closest<HTMLElement>("[data-steno]")?.dataset.steno;
      if (key) {
        if (!activeGlideChord.has(key)) haptic("tick");
        activeStenoPointers.get(e.pointerId)!.add(key);
        activeGlideChord.add(key);
        syncLights();
      }
    });

    const endGlide = (e: PointerEvent) => {
      if (!activeStenoPointers.has(e.pointerId)) return;
      activeStenoPointers.delete(e.pointerId);
      activeTouchGestures = Math.max(0, activeTouchGestures - 1);
      if (activeStenoPointers.size === 0 && activeGlideChord.size > 0) {
        const chord = new Set(activeGlideChord);
        activeGlideChord = new Set();
        syncLights();
        fireStenoStroke(chord);
      }
      flushPendingRender();
    };
    surface.addEventListener("pointerup", endGlide);
    surface.addEventListener("pointercancel", endGlide);

    wrap.appendChild(surface);

    if (stenoStickyMode) {
      const stickyBar = document.createElement("div");
      stickyBar.className = "touch-sub-status";
      stickyBar.innerHTML = `<span>Chord: <strong class="touch-sticky-preview">—</strong></span>`;
      const stickyBtns = document.createElement("div");
      stickyBtns.className = "touch-inline-actions";
      const clearB = document.createElement("button");
      clearB.type = "button";
      clearB.className = "touch-mini-btn";
      clearB.textContent = "Clear";
      clearB.addEventListener("click", () => {
        stenoStickyKeys.clear();
        syncLights();
      });
      const sendB = document.createElement("button");
      sendB.type = "button";
      sendB.className = "touch-mini-btn accent";
      sendB.textContent = "Send";
      sendB.addEventListener("click", () => {
        const chord = new Set(stenoStickyKeys);
        stenoStickyKeys.clear();
        syncLights();
        fireStenoStroke(chord);
      });
      stickyBtns.append(clearB, sendB);
      stickyBar.appendChild(stickyBtns);
      wrap.appendChild(stickyBar);
    }

    syncLights();
    return wrap;
  }

  function renderQwertyLayout(isTelex: boolean): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "touch-pane";

    if (isTelex) {
      const status = document.createElement("div");
      status.className = `touch-sub-status${view.telexReady ? "" : " degraded"}`;
      const lbl = document.createElement("span");
      lbl.textContent = view.telexReady
        ? `Telex raw: ${view.telexRaw || '""'}`
        : "Telex unavailable — Latin fallback";
      const escBtn = document.createElement("button");
      escBtn.type = "button";
      escBtn.className = "touch-mini-btn";
      escBtn.textContent = "Raw Esc";
      escBtn.addEventListener("click", () => callbacks.onTelexRawEscape());
      status.append(lbl, escBtn);
      wrap.appendChild(status);

      const extras = document.createElement("div");
      extras.className = "touch-telex-extras";
      for (const [key, label] of [
        ["[", "[ → ơ"],
        ["]", "] → ư"],
        ["w", "w (ư/ă/ơ)"],
        ["z", "z (clear)"],
      ]) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.addEventListener("click", () => callbacks.onTelexKey(key));
        extras.appendChild(b);
      }
      wrap.appendChild(extras);
    }

    const sendKey = (key: string) => {
      haptic("tap");
      if (key === "⇧") {
        qwertyShift = !qwertyShift;
        render();
        return;
      }
      if (key === "?123" || key === "ABC") {
        qwertySymbols = !qwertySymbols;
        render();
        return;
      }
      if (key === "⌫") {
        if (isTelex) callbacks.onTelexBackspace();
        else callbacks.onNormalBackspace();
        return;
      }
      if (key === "↵") {
        callbacks.onEnter();
        return;
      }
      const ch = qwertyShift && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
      if (qwertyShift) {
        qwertyShift = false;
        render();
      }
      if (isTelex) callbacks.onTelexKey(ch);
      else callbacks.onNormalText(ch);
    };

    const rows = qwertySymbols ? QWERTY_SYMBOLS : QWERTY_ALPHA;
    for (const row of rows) {
      const rEl = document.createElement("div");
      rEl.className = "touch-q-row";
      for (const k of row) {
        const b = document.createElement("button");
        b.type = "button";
        const wide = k === "⇧" || k === "⌫" || k === "ABC";
        b.className = `touch-q-key${wide ? " wide" : ""}${k === "⇧" && qwertyShift ? " active" : ""}`;
        b.textContent = qwertyShift && /^[a-z]$/.test(k) ? k.toUpperCase() : k;
        if (isTelex && !qwertySymbols && TELEX_SUBS[k]) {
          const sub = document.createElement("span");
          sub.className = "touch-q-sub";
          sub.textContent = TELEX_SUBS[k];
          b.appendChild(sub);
        }
        b.addEventListener("click", () => sendKey(k));
        rEl.appendChild(b);
      }
      wrap.appendChild(rEl);
    }

    const bottom = document.createElement("div");
    bottom.className = "touch-q-row";
    for (const [k, label, cls] of [
      [qwertySymbols ? "ABC" : "?123", qwertySymbols ? "ABC" : "?123", "wide"],
      [",", ",", ""],
      [" ", isTelex ? "Telex Space" : "Space", "space"],
      [".", ".", ""],
      ["↵", "↵", "wide enter-key"],
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `touch-q-key ${cls}`.trim();
      b.textContent = label;
      b.addEventListener("click", () => sendKey(k));
      bottom.appendChild(b);
    }
    wrap.appendChild(bottom);
    return wrap;
  }

  function renderDrawer(): HTMLElement | null {
    if (drawer === "none") return null;
    const panel = document.createElement("div");
    panel.className = "touch-drawer";

    const head = document.createElement("div");
    head.className = "touch-sub-status";
    const title = document.createElement("strong");
    title.textContent =
      drawer === "clips"
        ? "Clipboard Slots (0–9)"
        : "Literal Capitals & Digits";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "touch-mini-btn";
    close.textContent = "Done";
    close.addEventListener("click", () => {
      drawer = "none";
      render();
    });
    head.append(title, close);
    panel.appendChild(head);

    if (drawer === "clips") {
      const grid = document.createElement("div");
      grid.className = "touch-slot-grid";
      for (let slot = 0; slot < 10; slot++) {
        const val = view.slots[slot] ?? null;
        const card = document.createElement("div");
        card.className = "touch-slot-card";
        const label = document.createElement("span");
        label.textContent = `${slot}: ${val ?? "(empty)"}`;
        const btns = document.createElement("div");
        btns.className = "touch-inline-actions";
        const copyB = document.createElement("button");
        copyB.type = "button";
        copyB.className = "touch-mini-btn";
        copyB.textContent = "Copy";
        copyB.addEventListener("click", () =>
          callbacks.onClipboard(slot, true),
        );
        const pasteB = document.createElement("button");
        pasteB.type = "button";
        pasteB.className = "touch-mini-btn";
        pasteB.textContent = "Paste";
        pasteB.disabled = val === null;
        pasteB.addEventListener("click", () => {
          callbacks.onClipboard(slot, false);
          drawer = "none";
          render();
        });
        btns.append(copyB, pasteB);
        card.append(label, btns);
        grid.appendChild(card);
      }
      panel.appendChild(grid);
    } else {
      const grid = document.createElement("div");
      grid.className = "touch-cap-grid";
      for (const ch of "1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "touch-bottom-key";
        b.textContent = ch;
        b.addEventListener("click", () => callbacks.onAppendCapital(ch));
        grid.appendChild(b);
      }
      panel.appendChild(grid);
    }

    return panel;
  }

  function render() {
    container.hidden = !view.visible;
    if (!view.visible) {
      hideHalo();
      lastRenderedMode = null;
      return;
    }
    const mode = activeMajorMode();
    lastRenderedMode = mode;
    container.replaceChildren();
    if (!view.rawOutlineMode) {
      container.appendChild(renderModeBar());
    }
    if (mode === "raw" || mode === "plover") {
      container.appendChild(renderStenoLayout());
    } else if (mode === "telex") {
      container.appendChild(renderQwertyLayout(true));
    } else if (mode === "normal") {
      container.appendChild(renderQwertyLayout(false));
    } else if (mode === "single") {
      container.appendChild(renderSingleSyllableLayout());
    } else if (mode === "emily") {
      container.appendChild(renderEmilyLayout());
    } else {
      container.appendChild(renderV7Layout());
    }

    const overlay = renderDrawer();
    if (overlay) container.appendChild(overlay);
    callbacks.onLayoutChanged();
  }

  return {
    update(next: Partial<TouchViewState>) {
      const prevVisible = view.visible;
      const prevEpoch = view.epoch;
      view = { ...view, ...next };
      const epochChanged = view.epoch !== prevEpoch;
      if (epochChanged) {
        // New editor session: drop any half-staged onset, dictionary pair,
        // single-syllable fragment, or in-progress glide from the old editor.
        armedOnset = "0";
        armedOnsetLabel = "∅";
        dictFirstCode = null;
        if (!dictLocked) dictArmCount = 0;
        syl1 = { onset: "0", onGlide: false, vowel: "", coda: "" };
        oneShotPlover = false;
        drawer = "none";
        activeStenoPointers.clear();
        activeGlideChord = new Set();
        stenoStickyKeys.clear();
        activeTouchGestures = 0;
        pendingRender = false;
        hideHalo();
      }
      if (!view.visible) {
        drawer = "none";
        activeStenoPointers.clear();
        activeGlideChord = new Set();
        activeTouchGestures = 0;
        pendingRender = false;
        if (prevVisible) render();
        return;
      }
      const nextMode = activeMajorMode();
      // Do not tear down the DOM under an active thumb flick or steno glide
      // when a delayed async Plover/inference snapshot arrives in the same mode.
      if (
        activeTouchGestures > 0 &&
        prevVisible &&
        !epochChanged &&
        nextMode === lastRenderedMode
      ) {
        pendingRender = true;
        return;
      }
      render();
    },
    enterPiecemealMode() {
      subMode = "single";
      syl1 = { onset: "0", onGlide: false, vowel: "", coda: "" };
      render();
    },
    destroy() {
      haloEl.remove();
    },
  };
}
