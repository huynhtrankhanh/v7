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
  onExecuteCommand(command: string, repeat: number): void;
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
  command: string;
  repeatable?: boolean;
}[] = [
  { label: "↑", command: "up" },
  { label: "←", command: "left" },
  { label: "→", command: "right" },
  { label: "↓", command: "down" },
  { label: "⌃←", command: "word_left" },
  { label: "⌃→", command: "word_right" },
  { label: "PgUp", command: "page_up" },
  { label: "Home", command: "home" },
  { label: "End", command: "end" },
  { label: "PgDn", command: "page_down" },
  { label: "Tab", command: "tab" },
  { label: "Esc", command: "escape" },
  { label: "Bksp", command: "backspace", repeatable: true },
  { label: "Del", command: "delete", repeatable: true },
  { label: "All", command: "select_all" },
  { label: "Cut", command: "cut" },
  { label: "Copy", command: "copy" },
  { label: "Paste", command: "paste" },
  { label: "Undo", command: "undo" },
  { label: "Redo", command: "redo" },
  { label: "Play", command: "media_play_pause" },
  { label: "Prev", command: "media_prev" },
  { label: "Next", command: "media_next" },
  { label: "Mute", command: "volume_mute" },
];

const STENO_LEFT_BANK: { key: string; label: string; tall?: boolean }[] = [
  { key: "S-", label: "S", tall: true },
  { key: "T-", label: "T" },
  { key: "P-", label: "P" },
  { key: "H-", label: "H" },
  { key: "K-", label: "K" },
  { key: "W-", label: "W" },
  { key: "R-", label: "R" },
];

const STENO_RIGHT_BANK: { key: string; label: string }[] = [
  { key: "-F", label: "F" },
  { key: "-P", label: "P" },
  { key: "-L", label: "L" },
  { key: "-T", label: "T" },
  { key: "-D", label: "D" },
  { key: "-R", label: "R" },
  { key: "-B", label: "B" },
  { key: "-G", label: "G" },
  { key: "-S", label: "S" },
  { key: "-Z", label: "Z" },
];

const STENO_LEFT_KEYS = new Set([
  "#",
  "S-",
  "T-",
  "K-",
  "P-",
  "W-",
  "H-",
  "R-",
  "A",
  "O",
  "*",
]);
const STENO_RIGHT_KEYS = new Set([
  "#",
  "*",
  "E",
  "U",
  "-F",
  "-R",
  "-P",
  "-B",
  "-L",
  "-G",
  "-T",
  "-S",
  "-D",
  "-Z",
]);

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
  const activeStenoPointers = new Map<
    number,
    {
      keys: Set<string>;
      bank: "left" | "right" | "both";
      lastX: number;
      lastY: number;
    }
  >();
  let activeGlideChord = new Set<string>();
  // 2-level Shift for QWERTY (Telex & ABC): 0=off, 1=temp capitalize, 2=sticky capitalize
  let qwertyShiftLevel: 0 | 1 | 2 = 0;
  let lastNormalChar = "";
  let lastNormalSpaceMs = 0;
  let qwertySymbols = false;
  let drawer: "none" | "clips" | "caps" = "none";
  const activeTouchPointers = new Map<number, number>();
  let touchPointerSeq = 0;
  const activeGestureCleanups = new Set<() => void>();
  const pointerStarters = new WeakMap<HTMLElement, (e: PointerEvent) => void>();
  let pendingRender = false;
  let lastRenderedMode: string | null = null;
  let lastRenderedStructureKey: string | null = null;
  // Container-wide click suppression window: prevents Android WebView's
  // delayed synthetic `click` after `pointerup` from hitting a newly rendered
  // replacement button at the same (x, y) (e.g. tapping ?123 -> immediate click
  // hitting the new ABC button and toggling right back!).
  let globalSuppressClicksUntilMs = 0;

  function structureKey(mode: string): string {
    return [
      mode,
      view.rawOutlineMode ? "1" : "0",
      view.hardwareKeyboardConnected ? "1" : "0",
      view.telexReady ? "1" : "0",
      oneShotPlover ? "1" : "0",
      qwertySymbols ? "1" : "0",
      stenoStickyMode ? "1" : "0",
      emilyNavTab ? "1" : "0",
      emilyLocked ? "1" : "0",
      emilyAttach,
      String(emilyRepeat),
      view.piecemealCursorIndex !== null ? "pm" : "no-pm",
      drawer,
      drawer === "clips" ? JSON.stringify(view.slots) : "",
    ].join("|");
  }

  function markTouchPointerDown(pointerId: number) {
    activeTouchPointers.set(pointerId, ++touchPointerSeq);
  }

  function clearActiveGestureCleanups() {
    for (const cleanup of activeGestureCleanups) cleanup();
    activeGestureCleanups.clear();
  }

  const onWindowPointerEnd = (e: PointerEvent) => {
    const id = e.pointerId;
    const seq = activeTouchPointers.get(id);
    if (seq === undefined) return;
    // Macrotask (not microtask!) so Blink's per-listener microtask checkpoint
    // cannot flush render() and detach active pad pointerup listeners mid-dispatch.
    window.setTimeout(() => {
      if (activeTouchPointers.get(id) === seq) {
        activeTouchPointers.delete(id);
        flushPendingRender();
      }
    }, 0);
  };
  const onWindowBlur = () => {
    if (activeTouchPointers.size > 0 || activeGestureCleanups.size > 0) {
      clearActiveGestureCleanups();
      activeTouchPointers.clear();
      activeStenoPointers.clear();
      activeGlideChord = new Set();
      hideHalo();
      flushPendingRender();
    }
  };
  window.addEventListener("pointerup", onWindowPointerEnd);
  window.addEventListener("pointercancel", onWindowPointerEnd);
  window.addEventListener("blur", onWindowBlur);

  function syncInPlaceVisuals() {
    // Update lightweight armed/status/case highlights in-place so rapid typing
    // (especially Telex double-taps & V7 dual-thumb overlap) NEVER destroys
    // the keyboard DOM.
    const mode = activeMajorMode();

    const telexRawEl = container.querySelector<HTMLElement>("[data-telex-raw]");
    if (telexRawEl) {
      telexRawEl.textContent = view.telexReady
        ? `Telex raw: ${view.telexRaw || '""'}`
        : "Telex unavailable — Latin fallback";
    }

    if (mode === "telex" || mode === "normal") {
      const upper = qwertyShiftLevel > 0;
      const sticky = qwertyShiftLevel === 2;
      container
        .querySelectorAll<HTMLButtonElement>(".touch-q-key[data-q-key]")
        .forEach((btn) => {
          const k = btn.dataset.qKey || "";
          if (k === "⇧") {
            btn.classList.toggle("active", qwertyShiftLevel === 1);
            btn.classList.toggle("active-sticky", sticky);
            btn.textContent = sticky ? "⇪" : "⇧";
          } else if (/^[a-z]$/.test(k)) {
            const label = upper ? k.toUpperCase() : k;
            const first = btn.firstChild;
            if (first && first.nodeType === Node.TEXT_NODE) {
              first.textContent = label;
            } else {
              btn.textContent = label;
            }
          }
        });
    }

    const v7Status = container.querySelector<HTMLElement>("[data-v7-status]");
    if (v7Status) {
      const dictTag =
        dictArmCount === 1
          ? " · [D: _ _]"
          : dictArmCount === 2 && dictFirstCode
            ? ` · [D: ${dictFirstCode} _]`
            : "";
      v7Status.textContent = `Onset: ${armedOnsetLabel}${dictTag}`;
    }
    const v7Dict = container.querySelector<HTMLButtonElement>("[data-v7-dict]");
    if (v7Dict) {
      v7Dict.classList.toggle("active-dict", dictArmCount > 0);
      v7Dict.textContent = dictLocked ? "D🔒" : "D";
    }
    container
      .querySelectorAll<HTMLButtonElement>("[data-v7-cap]")
      .forEach((capEl) => {
        capEl.classList.toggle(
          "active-cap",
          capsLock || view.pendingCapitalization,
        );
        capEl.classList.toggle("sticky", capsLock);
        capEl.textContent = capsLock ? "⇪" : "⇧";
      });

    if (mode === "v7" || mode === "single") {
      const targetOnset = mode === "single" ? syl1.onset : armedOnset;
      container
        .querySelectorAll<HTMLElement>(".touch-onset-pad[data-onset]")
        .forEach((pad) => {
          pad.classList.toggle("armed", pad.dataset.onset === targetOnset);
        });
    }
    if (mode === "single") {
      const sylPreview =
        container.querySelector<HTMLElement>("[data-syl1-status]");
      if (sylPreview) {
        const previewStroke = buildSingleSyllableStroke({
          onsetCode: syl1.onset,
          onGlide: syl1.onGlide,
          vowel: syl1.vowel,
          coda: syl1.coda,
          tone: 0,
          capitalize: view.pendingCapitalization,
        });
        const parsed = previewStroke
          ? parseSyllableStroke(previewStroke)
          : null;
        const previewWord = parsed ? assembleSyllable(parsed) : "(pick vowel)";
        const prefix =
          view.piecemealCursorIndex !== null
            ? `Piecemeal #${view.piecemealCursorIndex + 1} · `
            : "1-Syl · ";
        sylPreview.textContent = `${prefix}${previewWord}`;
      }
      container
        .querySelectorAll<HTMLElement>(".touch-vowel-pad[data-vowel]")
        .forEach((pad) => {
          const spec = VOWEL_PADS.find((v) => v.code === pad.dataset.vowel);
          const active = spec
            ? Object.values(spec.syl1).includes(syl1.vowel)
            : false;
          pad.classList.toggle("armed", active);
        });
      const stopOk = ["m", "n", "ng", "nh"].includes(syl1.coda);
      container
        .querySelectorAll<HTMLButtonElement>(".touch-coda-key[data-coda]")
        .forEach((btn) => {
          const cid = btn.dataset.coda || "";
          const active = cid === "glide" ? syl1.onGlide : syl1.coda === cid;
          btn.classList.toggle("active", active);
        });
      container
        .querySelectorAll<HTMLButtonElement>(".touch-tone-btn[data-stop-only]")
        .forEach((btn) => {
          btn.disabled = !stopOk;
        });
    }
  }

  function scheduleRender() {
    if (activeTouchPointers.size > 0) {
      pendingRender = true;
      syncInPlaceVisuals();
      return;
    }
    pendingRender = false;
    render();
  }

  function flushPendingRender() {
    if (pendingRender && activeTouchPointers.size === 0) {
      pendingRender = false;
      render();
    }
  }

  // Match Gboard backspace repeat behavior: ~400ms hold delay, ~55ms repeat interval,
  // enabled strictly on Backspace/Delete/Undo keys (never Space or nav keys).
  const REPEAT_INITIAL_DELAY_MS = 400;
  const REPEAT_INTERVAL_MS = 55;

  // Bind immediate touch response on pointerdown (no synthetic click loss on
  // fast/drifting mobile taps) while remaining clickable in desktop/E2E tests.
  // Optional `repeat: true` implements standard Android hold-to-repeat (e.g. Backspace/Undo).
  function bindFastTap(
    el: HTMLElement,
    onActivate: (isRepeat?: boolean) => void,
    options?: { repeat?: boolean },
  ) {
    let activePointerId: number | null = null;
    let repeatTimer: number | null = null;
    let repeatCount = 0;

    const stopRepeat = () => {
      if (repeatTimer !== null) {
        window.clearTimeout(repeatTimer);
        repeatTimer = null;
      }
      repeatCount = 0;
      activePointerId = null;
      el.classList.remove("pressed");
      window.removeEventListener("pointerup", onWinEnd);
      window.removeEventListener("pointercancel", onWinEnd);
      activeGestureCleanups.delete(stopRepeat);
    };

    const scheduleRepeat = () => {
      const delay =
        repeatCount === 0 ? REPEAT_INITIAL_DELAY_MS : REPEAT_INTERVAL_MS;
      repeatTimer = window.setTimeout(() => {
        repeatTimer = null;
        if (activePointerId === null || (el as HTMLButtonElement).disabled) {
          stopRepeat();
          return;
        }
        repeatCount += 1;
        haptic("tick");
        onActivate(true);
        scheduleRepeat();
      }, delay);
    };

    const onWinEnd = (e: PointerEvent) => {
      if (e.pointerId !== activePointerId) return;
      globalSuppressClicksUntilMs = Math.max(
        globalSuppressClicksUntilMs,
        performance.now() + 700,
      );
      stopRepeat();
      activeTouchPointers.delete(e.pointerId);
      flushPendingRender();
    };

    const startTap = (e: PointerEvent) => {
      if ((el as HTMLButtonElement).disabled) return;
      e.preventDefault();
      globalSuppressClicksUntilMs = Math.max(
        globalSuppressClicksUntilMs,
        performance.now() + 700,
      );
      if (activePointerId !== null) {
        activeTouchPointers.delete(activePointerId);
        stopRepeat();
      }
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer events */
      }
      activePointerId = e.pointerId;
      el.classList.add("pressed");
      markTouchPointerDown(e.pointerId);
      window.addEventListener("pointerup", onWinEnd);
      window.addEventListener("pointercancel", onWinEnd);
      activeGestureCleanups.add(stopRepeat);
      onActivate(false);
      if (options?.repeat) {
        scheduleRepeat();
      }
    };
    pointerStarters.set(el, startTap);
    el.addEventListener("pointerdown", startTap);
    el.addEventListener("lostpointercapture", (e) => {
      if (e.pointerId === activePointerId) onWinEnd(e);
    });
    el.addEventListener("click", (e) => {
      if (performance.now() < globalSuppressClicksUntilMs) {
        e.preventDefault();
        return;
      }
      if ((el as HTMLButtonElement).disabled) return;
      onActivate(false);
    });
  }

  // Snap touches landing on 3-4px CSS grid gutters to the closest key (<=14px)
  function findNearestTarget(
    parent: HTMLElement,
    selector: string,
    x: number,
    y: number,
    maxDistPx = 14,
  ): HTMLElement | null {
    const direct = document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>(selector);
    if (
      direct &&
      parent.contains(direct) &&
      !(direct as HTMLButtonElement).disabled
    ) {
      return direct;
    }
    let best: HTMLElement | null = null;
    let bestDist = maxDistPx;
    parent.querySelectorAll<HTMLElement>(selector).forEach((el) => {
      if ((el as HTMLButtonElement).disabled) return;
      const r = el.getBoundingClientRect();
      const cx = Math.max(r.left, Math.min(x, r.right));
      const cy = Math.max(r.top, Math.min(y, r.bottom));
      const d = Math.hypot(x - cx, y - cy);
      if (d <= bestDist) {
        bestDist = d;
        best = el;
      }
    });
    return best;
  }

  function attachGutterSnap(
    parent: HTMLElement,
    selector: string,
    maxDistPx = 14,
  ) {
    parent.addEventListener("pointerdown", (e) => {
      if ((e.target as Element | null)?.closest(selector)) return;
      const nearest = findNearestTarget(
        parent,
        selector,
        e.clientX,
        e.clientY,
        maxDistPx,
      );
      if (nearest) {
        pointerStarters.get(nearest)?.(e);
      }
    });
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

    const updateFromCoords = (x: number, y: number) => {
      const nextDir = computeFlickDir(x - startX, y - startY, allowed);
      if (nextDir !== curDir) {
        curDir = nextDir;
        haptic("tick");
        if (haloShown) showHalo(startX, startY, haloItems, curDir);
      }
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const samples =
        typeof e.getCoalescedEvents === "function"
          ? e.getCoalescedEvents()
          : [];
      if (samples.length > 0) {
        for (const sample of samples) {
          updateFromCoords(sample.clientX, sample.clientY);
        }
      } else {
        updateFromCoords(e.clientX, e.clientY);
      }
    };

    const onUp = (e: PointerEvent) => finish(e, false);
    const onCancel = (e: PointerEvent) => finish(e, true);

    const detachWindow = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      activeGestureCleanups.delete(detachWindow);
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      pointerId = null;
    };

    const startPad = (e: PointerEvent) => {
      e.preventDefault();
      if (pointerId !== null) {
        // Release any stale capture before starting a fresh press on this pad
        activeTouchPointers.delete(pointerId);
        detachWindow();
      }
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer events */
      }
      pointerId = e.pointerId;
      markTouchPointerDown(e.pointerId);
      startX = e.clientX;
      startY = e.clientY;
      curDir = "C";
      haloShown = false;
      el.classList.add("pressed");
      haptic("tap");
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      activeGestureCleanups.add(detachWindow);
      timer = window.setTimeout(() => {
        haloShown = true;
        showHalo(startX, startY, haloItems, curDir);
      }, HALO_DELAY_MS);
    };
    pointerStarters.set(el, startPad);
    el.addEventListener("pointerdown", startPad);

    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (e.pointerId !== pointerId) return;
      detachWindow();
      if (!cancelled) {
        // Under CPU load, fast ballistic flicks may arrive with 0 pointermove
        // events; evaluate final release coordinates directly!
        const finalDir = computeFlickDir(
          e.clientX - startX,
          e.clientY - startY,
          allowed,
        );
        if (finalDir !== "C") curDir = finalDir;
      }
      activeTouchPointers.delete(e.pointerId);
      el.classList.remove("pressed");
      if (haloShown) hideHalo();
      const committedDir = curDir;
      curDir = "C";
      if (!cancelled) onCommit(committedDir);
      flushPendingRender();
    };

    el.addEventListener("lostpointercapture", (e) => {
      if (e.pointerId === pointerId) finish(e, true);
    });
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

  // 2-level Shift cycle for V7 & 1-Syl: 0 (off) -> 1 (temp cap) -> 2 (sticky cap) -> 0
  function cycleV7Shift() {
    if (capsLock) {
      capsLock = false;
      if (view.pendingCapitalization) {
        view = { ...view, pendingCapitalization: false };
        callbacks.onSetPendingCapitalization(false);
      }
    } else if (view.pendingCapitalization) {
      capsLock = true;
      view = { ...view, pendingCapitalization: false };
      callbacks.onSetPendingCapitalization(false);
    } else {
      view = { ...view, pendingCapitalization: true };
      callbacks.onSetPendingCapitalization(true);
    }
    syncInPlaceVisuals();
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
        syncInPlaceVisuals();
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
      syncInPlaceVisuals();
      return;
    }
    callbacks.onV7Code(
      code,
      "compositional",
      capsLock,
      view.pendingCapitalization,
    );
    syncInPlaceVisuals();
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
    syncInPlaceVisuals();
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
      clipBtn.textContent = "Clip";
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
      pad.dataset.onset = item.code;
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
    attachGutterSnap(grid, ".touch-pad");
    return grid;
  }

  function renderV7Layout(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "touch-pane";

    const status = document.createElement("div");
    status.className = "touch-sub-status";
    status.dataset.v7Status = "1";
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
        syncInPlaceVisuals();
      }),
    );

    const vowels = document.createElement("div");
    vowels.className = "touch-vowel-2x3";
    for (const v of VOWEL_PADS) {
      const pad = document.createElement("div");
      pad.className = "touch-pad touch-vowel-pad";
      pad.dataset.vowel = v.code;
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
    dictBtn.dataset.v7Dict = "1";
    dictBtn.className = dictArmCount > 0 ? "active-dict" : "";
    dictBtn.textContent = dictLocked ? "D🔒" : "D";
    dictBtn.title = "Arm 2-syllable Dictionary Mode (tap twice to lock)";
    bindFastTap(dictBtn, () => {
      haptic("tap");
      if (dictArmCount === 0) dictArmCount = 1;
      else if (!dictLocked) dictLocked = true;
      else {
        dictLocked = false;
        dictArmCount = 0;
        dictFirstCode = null;
      }
      syncInPlaceVisuals();
    });

    const capBtn = document.createElement("button");
    capBtn.type = "button";
    capBtn.dataset.v7Cap = "1";
    capBtn.className =
      `${capsLock || view.pendingCapitalization ? "active-cap" : ""}${capsLock ? " sticky" : ""}`.trim();
    capBtn.textContent = capsLock ? "⇪" : "⇧";
    capBtn.title = "Shift: tap once = temp cap, tap twice = sticky cap";
    bindFastTap(capBtn, () => {
      haptic("tap");
      cycleV7Shift();
    });

    const retroDictBtn = document.createElement("button");
    retroDictBtn.type = "button";
    retroDictBtn.textContent = "D←2";
    retroDictBtn.title = "Convert last 2 V7 syllables to Dictionary Mode";
    bindFastTap(retroDictBtn, () => {
      haptic("tap");
      callbacks.onConvertLastTwoToDictionary();
    });

    const commitSpaceBtn = document.createElement("button");
    commitSpaceBtn.type = "button";
    commitSpaceBtn.textContent = "✓␣";
    commitSpaceBtn.title = "Finalize PREEDIT + Space (')";
    bindFastTap(commitSpaceBtn, () => {
      haptic("tap");
      callbacks.onFinishPreedit(true);
    });

    util.append(dictBtn, capBtn, retroDictBtn, commitSpaceBtn);
    vowels.appendChild(util);
    attachGutterSnap(vowels, ".touch-pad, button");
    split.appendChild(vowels);
    wrap.appendChild(split);

    const bottom = document.createElement("div");
    bottom.className = "touch-bottom-row";
    const mkUtil = (
      label: string,
      onClick: () => void,
      extraClass = "",
      repeat = false,
    ): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `touch-bottom-key ${extraClass}`.trim();
      b.textContent = label;
      bindFastTap(
        b,
        (isRepeat) => {
          if (!isRepeat) haptic("tap");
          onClick();
        },
        { repeat },
      );
      return b;
    };
    bottom.append(
      mkUtil("123/A", () => {
        drawer = drawer === "caps" ? "none" : "caps";
        activeTouchPointers.clear();
        render();
      }),
      mkUtil(",", () => callbacks.onChord("KW-BG", capsLock)),
      mkUtil(".", () => callbacks.onChord("TP-PL", capsLock)),
      mkUtil("Space", () => callbacks.onChord("S-P", capsLock)),
      mkUtil("?", () => callbacks.onChord("KW-PL", capsLock)),
      mkUtil(
        "* Undo",
        () => {
          if (dictArmCount === 2 && dictFirstCode) {
            dictFirstCode = null;
            dictArmCount = dictLocked ? 1 : 0;
            syncInPlaceVisuals();
            return;
          }
          callbacks.onChord("*", capsLock);
        },
        "",
        true,
      ),
      mkUtil("↵", () => callbacks.onEnter(), "enter-key"),
    );
    attachGutterSnap(bottom, ".touch-bottom-key");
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
    left.dataset.syl1Status = "1";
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
      b.dataset.coda = c.id;
      const active = c.id === "glide" ? syl1.onGlide : syl1.coda === c.id;
      b.className = `touch-coda-key${active ? " active" : ""}`;
      b.textContent = c.label;
      bindFastTap(b, () => {
        haptic("tap");
        if (c.id === "glide") syl1.onGlide = !syl1.onGlide;
        else syl1.coda = syl1.coda === c.id ? "" : c.id;
        syncInPlaceVisuals();
      });
      codaBar.appendChild(b);
    }
    attachGutterSnap(codaBar, ".touch-coda-key");
    wrap.appendChild(codaBar);

    // Same 3x3 onsets + 5 vowel positions (with 4-way flick for 15 vowels)
    const split = document.createElement("div");
    split.className = "touch-v7-split";
    split.appendChild(
      renderOnset3x3(syl1.onset, (code) => {
        syl1.onset = code;
        if (code === "w") syl1.onGlide = true;
        syncInPlaceVisuals();
      }),
    );

    const vowels = document.createElement("div");
    vowels.className = "touch-vowel-2x3";
    for (const v of VOWEL_PADS) {
      const pad = document.createElement("div");
      const active = Object.values(v.syl1).includes(syl1.vowel);
      pad.className = `touch-pad touch-vowel-pad${active ? " armed" : ""}`;
      pad.dataset.vowel = v.code;
      const hints = document.createElement("div");
      hints.className = "touch-pad-hints";
      if (v.syl1.N)
        hints.innerHTML += `<span class="hint-n">↑${v.syl1.N.split("/")[0]}</span>`;
      if (v.syl1.W)
        hints.innerHTML += `<span class="hint-w">←${v.syl1.W.split("/")[0]}</span>`;
      if (v.syl1.E)
        hints.innerHTML += `<span class="hint-e">${v.syl1.E.split("/")[0]}→</span>`;
      if (v.syl1.S)
        hints.innerHTML += `<span class="hint-s">↓${v.syl1.S.split("/")[0]}</span>`;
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
        syncInPlaceVisuals();
      });
      vowels.appendChild(pad);
    }

    const util = document.createElement("div");
    util.className = "touch-util-2x2";
    const mkSmall = (
      label: string,
      fn: () => void,
      cls = "",
      repeat = false,
    ) => {
      const b = document.createElement("button");
      b.type = "button";
      if (cls) b.className = cls;
      b.textContent = label;
      bindFastTap(
        b,
        (isRepeat) => {
          if (!isRepeat) haptic("tap");
          fn();
        },
        { repeat },
      );
      return b;
    };
    const sylCapBtn = mkSmall(
      capsLock ? "⇪" : "⇧",
      () => cycleV7Shift(),
      `${capsLock || view.pendingCapitalization ? "active-cap" : ""}${capsLock ? " sticky" : ""}`.trim(),
    );
    sylCapBtn.dataset.v7Cap = "1";
    util.append(
      sylCapBtn,
      mkSmall("*", () => callbacks.onChord("*", capsLock), "", true),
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
    attachGutterSnap(vowels, ".touch-pad, button");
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
      if (item.stopOnly) {
        b.dataset.stopOnly = "1";
        if (!stopOk) b.disabled = true;
      }
      bindFastTap(b, () => commitSingleSyllable(item.t));
      toneStrip.appendChild(b);
    }
    attachGutterSnap(toneStrip, ".touch-tone-btn");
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
        b.dataset.emilyCmd = cmd.command;
        b.textContent = cmd.label;
        bindFastTap(
          b,
          (isRepeat) => {
            if (!isRepeat) haptic("tap");
            callbacks.onExecuteCommand(cmd.command, isRepeat ? 1 : emilyRepeat);
          },
          { repeat: Boolean(cmd.repeatable) },
        );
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
      bindFastTap(
        undoBtn,
        (isRepeat) => {
          if (!isRepeat) haptic("tap");
          callbacks.onChord("*", false);
        },
        { repeat: true },
      );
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

    // Ergonomic split steno banks: generous center divider + wide recessed '*'
    // valley prevents left-thumb (H/R/O) and right-thumb (F/R/E) collisions!
    const banks = document.createElement("div");
    banks.className = "touch-steno-banks";

    const leftBank = document.createElement("div");
    leftBank.className = "touch-steno-left";
    for (const item of STENO_LEFT_BANK) {
      const k = document.createElement("div");
      k.className = `touch-steno-key${item.tall ? " tall" : ""}`;
      k.dataset.steno = item.key;
      k.textContent = item.label;
      leftBank.appendChild(k);
    }

    const starCenter = document.createElement("div");
    starCenter.className = "touch-steno-key star touch-steno-star-col";
    starCenter.dataset.steno = "*";
    starCenter.textContent = "*";

    const rightBank = document.createElement("div");
    rightBank.className = "touch-steno-right";
    for (const item of STENO_RIGHT_BANK) {
      const k = document.createElement("div");
      k.className = "touch-steno-key";
      k.dataset.steno = item.key;
      k.textContent = item.label;
      rightBank.appendChild(k);
    }

    banks.append(leftBank, starCenter, rightBank);
    surface.appendChild(banks);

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
      k.className = `touch-steno-key${isStar ? " star touch-steno-star-vowel" : ""}`;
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

    const keyAllowedForPointer = (
      key: string,
      bank: "left" | "right" | "both",
    ): boolean => {
      // When 2+ thumbs are down simultaneously, lock each thumb to its own
      // steno half (+ # and *) so thumbs brushing near the center cannot
      // accidentally latch keys from the opposite hand!
      if (activeStenoPointers.size < 2 || bank === "both") return true;
      return bank === "left"
        ? STENO_LEFT_KEYS.has(key)
        : STENO_RIGHT_KEYS.has(key);
    };

    const latchStenoAt = (
      x: number,
      y: number,
      entry: {
        keys: Set<string>;
        bank: "left" | "right" | "both";
        lastX: number;
        lastY: number;
      },
    ) => {
      const directEl = document
        .elementFromPoint(x, y)
        ?.closest<HTMLElement>("[data-steno]");
      const target =
        directEl && surface.contains(directEl)
          ? directEl
          : findNearestTarget(surface, "[data-steno]", x, y, 10);
      const key = target?.dataset.steno;
      if (!key || !keyAllowedForPointer(key, entry.bank)) return;
      // Never gutter-snap onto '*' across the center valley; require a direct hit
      // so thumbs brushing the divider never accidentally inject an asterisk.
      if (key === "*" && target !== directEl) return;
      if (!activeGlideChord.has(key)) haptic("tick");
      entry.keys.add(key);
      activeGlideChord.add(key);
    };

    let starRepeatTimer: number | null = null;
    let starRepeatCount = 0;
    let starDidRepeat = false;

    const stopStarRepeat = () => {
      if (starRepeatTimer !== null) {
        window.clearTimeout(starRepeatTimer);
        starRepeatTimer = null;
      }
      starRepeatCount = 0;
      activeGestureCleanups.delete(stopStarRepeat);
    };

    const scheduleStarRepeat = () => {
      const delay =
        starRepeatCount === 0 ? REPEAT_INITIAL_DELAY_MS : REPEAT_INTERVAL_MS;
      starRepeatTimer = window.setTimeout(() => {
        starRepeatTimer = null;
        if (
          activeStenoPointers.size !== 1 ||
          activeGlideChord.size !== 1 ||
          !activeGlideChord.has("*")
        ) {
          stopStarRepeat();
          return;
        }
        starDidRepeat = true;
        starRepeatCount += 1;
        haptic("tick");
        callbacks.onChord("*", capsLock);
        scheduleStarRepeat();
      }, delay);
    };

    surface.addEventListener("pointerdown", (e) => {
      const target = findNearestTarget(
        surface,
        "[data-steno]",
        e.clientX,
        e.clientY,
        12,
      );
      const key = target?.dataset.steno;
      if (!key) return;
      e.preventDefault();
      try {
        surface.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer events */
      }
      if (stenoStickyMode) {
        haptic("tap");
        if (stenoStickyKeys.has(key)) stenoStickyKeys.delete(key);
        else stenoStickyKeys.add(key);
        syncLights();
        return;
      }
      haptic("tap");
      const bank: "left" | "right" | "both" =
        key === "*" || key === "#"
          ? "both"
          : STENO_LEFT_KEYS.has(key)
            ? "left"
            : "right";
      activeStenoPointers.set(e.pointerId, {
        keys: new Set([key]),
        bank,
        lastX: e.clientX,
        lastY: e.clientY,
      });
      markTouchPointerDown(e.pointerId);
      activeGlideChord.add(key);
      if (
        key === "*" &&
        activeStenoPointers.size === 1 &&
        activeGlideChord.size === 1
      ) {
        starDidRepeat = false;
        activeGestureCleanups.add(stopStarRepeat);
        scheduleStarRepeat();
      } else {
        stopStarRepeat();
      }
      syncLights();
    });

    surface.addEventListener("pointermove", (e) => {
      if (stenoStickyMode) return;
      const entry = activeStenoPointers.get(e.pointerId);
      if (!entry) return;
      const samples =
        typeof e.getCoalescedEvents === "function"
          ? e.getCoalescedEvents()
          : [];
      const points = samples.length > 0 ? samples : [e];
      for (const pt of points) {
        // Interpolate every 8px so dropped frames under CPU stress never skip keys!
        const dx = pt.clientX - entry.lastX;
        const dy = pt.clientY - entry.lastY;
        const dist = Math.hypot(dx, dy);
        const steps = Math.max(1, Math.ceil(dist / 8));
        for (let s = 1; s <= steps; s++) {
          const sx = entry.lastX + (dx * s) / steps;
          const sy = entry.lastY + (dy * s) / steps;
          latchStenoAt(sx, sy, entry);
        }
        entry.lastX = pt.clientX;
        entry.lastY = pt.clientY;
      }
      if (activeGlideChord.size > 1) stopStarRepeat();
      syncLights();
    });

    const endGlide = (e: PointerEvent) => {
      if (!activeStenoPointers.has(e.pointerId)) return;
      activeStenoPointers.delete(e.pointerId);
      activeTouchPointers.delete(e.pointerId);
      if (activeStenoPointers.size === 0) {
        stopStarRepeat();
        if (starDidRepeat) {
          starDidRepeat = false;
          activeGlideChord = new Set();
          syncLights();
        } else if (activeGlideChord.size > 0) {
          const chord = new Set(activeGlideChord);
          activeGlideChord = new Set();
          syncLights();
          fireStenoStroke(chord);
        }
      }
      flushPendingRender();
    };
    surface.addEventListener("pointerup", endGlide);
    surface.addEventListener("pointercancel", endGlide);
    surface.addEventListener("lostpointercapture", endGlide);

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
      lbl.dataset.telexRaw = "1";
      lbl.textContent = view.telexReady
        ? `Telex raw: ${view.telexRaw || '""'}`
        : "Telex unavailable — Latin fallback";
      const escBtn = document.createElement("button");
      escBtn.type = "button";
      escBtn.className = "touch-mini-btn";
      escBtn.textContent = "Raw Esc";
      bindFastTap(escBtn, () => {
        haptic("tap");
        callbacks.onTelexRawEscape();
      });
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
        bindFastTap(b, () => {
          haptic("tap");
          callbacks.onTelexKey(key);
        });
        extras.appendChild(b);
      }
      wrap.appendChild(extras);
    }

    const sendKey = (key: string, isRepeat = false) => {
      if (!isRepeat) haptic("tap");
      if (key === "⇧") {
        // 2-level Shift: 0 (off) -> 1 (temp capitalize) -> 2 (sticky capitalize) -> 0
        qwertyShiftLevel =
          qwertyShiftLevel === 0 ? 1 : qwertyShiftLevel === 1 ? 2 : 0;
        syncInPlaceVisuals();
        return;
      }
      if (key === "?123" || key === "ABC") {
        // Switch symbol/alpha layer immediately on one tap (don't defer to
        // pointerup); globalSuppressClicksUntilMs prevents delayed WebView
        // clicks from hitting the replacement button at the same coordinates.
        qwertySymbols = !qwertySymbols;
        activeTouchPointers.clear();
        render();
        return;
      }
      if (key === "⌫") {
        lastNormalChar = "";
        if (isTelex) callbacks.onTelexBackspace();
        else callbacks.onNormalBackspace();
        return;
      }
      if (key === "↵") {
        lastNormalChar = "";
        callbacks.onEnter();
        return;
      }
      if (!isTelex && key === " ") {
        const now = performance.now();
        if (
          !isRepeat &&
          lastNormalChar === " " &&
          now - lastNormalSpaceMs < 320
        ) {
          lastNormalChar = "";
          lastNormalSpaceMs = 0;
          callbacks.onNormalBackspace();
          callbacks.onNormalText(". ");
          return;
        }
        lastNormalChar = /[a-zA-Z0-9]/.test(lastNormalChar) ? " " : "";
        lastNormalSpaceMs = now;
        callbacks.onNormalText(" ");
        return;
      }
      const upper = qwertyShiftLevel > 0;
      const ch = upper && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
      if (qwertyShiftLevel === 1) {
        qwertyShiftLevel = 0;
        syncInPlaceVisuals();
      }
      if (isTelex) {
        callbacks.onTelexKey(ch);
      } else {
        lastNormalChar = ch;
        callbacks.onNormalText(ch);
      }
    };

    const rows = qwertySymbols ? QWERTY_SYMBOLS : QWERTY_ALPHA;
    for (const row of rows) {
      const rEl = document.createElement("div");
      rEl.className = "touch-q-row";
      for (const k of row) {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.qKey = k;
        const wide = k === "⇧" || k === "⌫" || k === "ABC";
        const shiftClass =
          k === "⇧"
            ? qwertyShiftLevel === 2
              ? " active-sticky"
              : qwertyShiftLevel === 1
                ? " active"
                : ""
            : "";
        b.className = `touch-q-key${wide ? " wide" : ""}${shiftClass}`;
        b.appendChild(
          document.createTextNode(
            k === "⇧" && qwertyShiftLevel === 2
              ? "⇪"
              : qwertyShiftLevel > 0 && /^[a-z]$/.test(k)
                ? k.toUpperCase()
                : k,
          ),
        );
        if (isTelex && !qwertySymbols && TELEX_SUBS[k]) {
          const sub = document.createElement("span");
          sub.className = "touch-q-sub";
          sub.textContent = TELEX_SUBS[k];
          b.appendChild(sub);
        }
        bindFastTap(b, (isRepeat) => sendKey(k, isRepeat), {
          repeat: k === "⌫",
        });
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
      bindFastTap(b, (isRepeat) => sendKey(k, isRepeat));
      bottom.appendChild(b);
    }
    wrap.appendChild(bottom);
    attachGutterSnap(wrap, ".touch-q-key", 12);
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
        bindFastTap(b, () => {
          haptic("tap");
          callbacks.onAppendCapital(ch);
        });
        grid.appendChild(b);
      }
      panel.appendChild(grid);
    }

    return panel;
  }

  function render() {
    clearActiveGestureCleanups();
    container.hidden = !view.visible;
    if (!view.visible) {
      hideHalo();
      lastRenderedMode = null;
      lastRenderedStructureKey = null;
      return;
    }
    const mode = activeMajorMode();
    lastRenderedMode = mode;
    lastRenderedStructureKey = structureKey(mode);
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
        qwertyShiftLevel = 0;
        lastNormalChar = "";
        drawer = "none";
        activeStenoPointers.clear();
        activeGlideChord = new Set();
        stenoStickyKeys.clear();
        activeTouchPointers.clear();
        pendingRender = false;
        hideHalo();
      }
      if (!view.visible) {
        drawer = "none";
        activeStenoPointers.clear();
        activeGlideChord = new Set();
        activeTouchPointers.clear();
        pendingRender = false;
        if (prevVisible) render();
        return;
      }
      const nextMode = activeMajorMode();
      const nextStructureKey = structureKey(nextMode);
      // If the structural layout is unchanged (e.g. Telex raw text, V7 snapshot,
      // pending capitalization, or composition change in the same mode), update
      // in place with ZERO container.replaceChildren() DOM teardown!
      if (
        prevVisible &&
        !epochChanged &&
        nextStructureKey === lastRenderedStructureKey
      ) {
        syncInPlaceVisuals();
        return;
      }
      // Do not tear down the DOM under an active thumb flick or steno glide
      // when a delayed async Plover/inference snapshot arrives in the same mode.
      if (
        activeTouchPointers.size > 0 &&
        prevVisible &&
        !epochChanged &&
        nextMode === lastRenderedMode
      ) {
        pendingRender = true;
        syncInPlaceVisuals();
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
      clearActiveGestureCleanups();
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
      window.removeEventListener("blur", onWindowBlur);
      haloEl.remove();
    },
  };
}
