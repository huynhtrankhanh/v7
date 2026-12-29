import {
  createImeEngine,
  type ImeInputContext,
  type ImeSnapshot,
  type ImeKey,
} from "./imeEngine";
import { type Island } from "./textBuffer";
import {
  clipboardShortcut,
  createSlottedClipboard,
  mountClipboardSlots,
  SLOT_STORAGE_KEY,
} from "./slottedClipboard";
import {
  buildCandidateDiffPlan,
  type CandidateDiffPlan,
  type VisibleTextSegment,
  groupVisibleTextSegmentsByCandidateSection,
  mapKeyUnique,
  renderVisibleText,
  renderVisibleTextSegments,
  stripVisibleTextSegments,
} from "./editorCore";
import { mountPloverDictionaryUi } from "./ploverDictionaryUi";
import { ploverProtocolErrorMessage } from "./ploverProtocol";
import { mountTouchKeyboard } from "./touchKeyboard";

interface PloverDictionary {
  name?: string;
  identifier: string;
  path?: string;
  entries?: number;
  type: "json" | "python";
  enabled: boolean;
}

interface PloverEntry {
  dictionary?: string;
  stroke: string;
  translation: string;
}

interface PloverOutputItem {
  type: "committed" | "preedit";
  text?: string;
}

interface PloverRpcResult {
  dictionaries?: PloverDictionary[];
  solo?: boolean;
  output?: PloverOutputItem[];
  type?: "json" | "python";
  pythonCode?: string;
  data?: unknown;
  page?: number;
  entries?: PloverEntry[];
  has_more?: boolean;
  total?: number;
  translation?: string;
  stroke?: string;
  strokes?: string[];
}

type LoadingControl = HTMLButtonElement | HTMLSelectElement;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

// --- App State ---

const clipboardSlots = createSlottedClipboard({
  load: () => {
    const bridge = window.AndroidIme;
    if (!bridge?.getClipboardSlots)
      throw new Error("Native clipboard storage unavailable");
    return JSON.parse(bridge.getClipboardSlots());
  },
  save: (slot, text) =>
    window.AndroidIme?.setClipboardSlot?.(slot, text) ?? false,
  clear: () => false, // Management and clearing belong to native Settings.
});
let clipboardUi: ReturnType<typeof mountClipboardSlots> | null = null;
const state: { islands: Island[]; candidates: string[][] } = {
  islands: [{ type: "vietnamese", value: "" }],
  candidates: [],
};
let inferenceErrorMessage = "";
interface PloverSuggestion {
  translation: string;
  strokes: string[];
}

interface AndroidImeBridge {
  isSandboxInputEnabled?(): boolean;
  getInputSnapshot?(): string;
  getPloverSuggestion?(): string;
  isPloverEnabled?(): boolean;
  getDisplayRevision?(): number;
  submitInputCommand?(command: string): void;
  getClipboardSlots?(): string;
  setClipboardSlot?(slot: number, text: string | null): boolean;
  migrateClipboardSlots?(json: string): boolean;
  showClipboardMessage?(message: string): void;
  getInferenceModelError(): string;
  getInferenceModelState(): string;
  hasPloverConfiguration(): boolean;
  isPloverPaused?(): boolean;
  isPlainTextMode?(): boolean;
  isRawOutlineMode?(): boolean;
  isStenoModeEnabled?(): boolean;
  isTelexModeEnabled?(): boolean;
  isTelexReady?(): boolean;
  changeInputMethod(): void;
  requestInferenceSync?(body: string, requestId: number): string;
  requestPlover(body: string, requestId: number): void;
  getInputGeneration?(): number;
  getEditorSessionId?(): number;
  setPreeditText?(
    text: string,
    grammarSectionsJson: string,
    epoch: number,
  ): void;
  setKeyboardHeight(heightDp: number): void;
  undoRawOutlineStroke?(): void;
  isHardwareKeyboardConnected?(): boolean;
  isTouchUiVisible?(): boolean;
  setTouchUiVisible?(visible: boolean): void;
  setInputMode?(mode: string, epoch: number): void;
  finishPreedit?(insertSpace: boolean, epoch: number): void;
  sendTouchEnter?(epoch: number): void;
  sendTouchTelexKey?(key: string, epoch: number): void;
  sendTouchTelexBackspace?(epoch: number): void;
  sendTouchTelexRawEscape?(epoch: number): void;
  getTelexRawText?(): string;
  sendTouchNormalText?(text: string, epoch: number): void;
  sendTouchNormalBackspace?(epoch: number): void;
  executeTouchCommand?(
    command: string,
    repeatCount: number,
    epoch: number,
  ): void;
  openPloverCommand?(command: string): void;
  performTouchHaptic?(kind: string): void;
}

interface AndroidDictionaryBridge {
  hasPloverConfiguration(): boolean;
  requestPlover(body: string, requestId: number): void;
  saveDictionaryFile(filename: string, content: string, mimeType: string): void;
  enqueueSelectedDictionaryImport?(
    name: string,
    type: string,
    merge: boolean,
  ): string;
  getDictionaryImportState?(taskId: string): string;
  close(): void;
}

const androidIme = window.AndroidIme;
const androidDictionary = window.AndroidDictionary;
const androidPloverBridge = androidDictionary ?? androidIme;
if (!androidPloverBridge) {
  throw new Error(
    "The V7 editor requires an Android IME or dictionary bridge.",
  );
}
const isDictionaryManagementPage = Boolean(androidDictionary);
let inferenceModelState = androidIme?.getInferenceModelState() ?? "ready";
let androidStenoModeEnabled = androidIme?.isStenoModeEnabled?.() ?? true;
let androidTelexModeEnabled = androidIme?.isTelexModeEnabled?.() ?? false;
let androidTelexReady = androidIme?.isTelexReady?.() ?? false;
let androidInputEpoch = androidIme?.getInputGeneration?.() ?? 0;
let androidEditorSessionId = androidIme?.getEditorSessionId?.() ?? 0;
let androidRawOutlineMode = androidIme?.isRawOutlineMode?.() ?? false;
let androidPlainTextMode = androidIme?.isPlainTextMode?.() ?? false;
let androidPloverPaused = androidIme?.isPloverPaused?.() ?? false;
let androidHardwareKeyboardConnected =
  androidIme?.isHardwareKeyboardConnected?.() ?? false;
let androidTouchUiVisible = androidIme?.isTouchUiVisible?.() ?? false;
let androidTelexRawText = androidIme?.getTelexRawText?.() ?? "";
let pendingCapitalizationState = false;
let touchKeyboardUi: ReturnType<typeof mountTouchKeyboard> | null = null;
let keyboardCapsLockActive = false;

function currentTouchSessionId(): number {
  if (typeof androidIme?.getEditorSessionId === "function") {
    androidEditorSessionId = androidIme.getEditorSessionId();
  }
  return androidEditorSessionId > 0
    ? androidEditorSessionId
    : androidInputEpoch;
}

function isAndroidEffectiveTelexMode(): boolean {
  return (
    Boolean(androidIme) && androidTelexModeEnabled && !androidRawOutlineMode
  );
}

if (androidIme) {
  inferenceErrorMessage = androidIme.getInferenceModelError();
}
let androidInferenceRequestId = 1;
let lastRequestedAndroidKeyboardHeight = 0;
let pendingHeightSyncFrame: number | null = null;
let lastAppliedDisplayRevision = -1;
let sandboxClipboardSlots: (string | null)[] | null = null;
let androidPloverRequestId = 1;
const ANDROID_PLOVER_REQUEST_TIMEOUT_MS = 180_000;
const androidPloverPending = new Map<
  number,
  {
    resolve: (value: PloverRpcResult) => void;
    reject: (reason: Error) => void;
    timeoutId: number;
  }
>();

let piecemealCursorIndex: number | null = null;
const strippedPlover: {
  available: boolean;
  enabled: boolean;
  solo: boolean;
} = {
  available: false,
  enabled: false,
  solo: false,
};
let ploverDictionaries: PloverDictionary[] = [];
const dictionaryInputIds = new Set([
  "plover-dict-name",
  "plover-new-dictionary-name",
  "plover-entry-search-stroke",
  "plover-entry-search-output",
  "plover-entry-stroke",
  "plover-entry-translation",
  "plover-lookup-stroke",
  "plover-lookup-translation",
]);
let ploverDictionarySignature = "";
let ploverEntrySearchPage = 1;
let ploverEntrySearchHasMore = false;
const PLOVER_ENTRY_PAGE_SIZE = 25;
const PLOVER_STATUS_RETRY_MS = 2000;
let ploverStatusTimer: number | null = null;
let ploverStatusCheckInFlight = false;
let androidDictionaryImportTaskId = "";
let androidDictionaryImportTimer: number | null = null;

function isDictionaryTextInputFocused(
  target: Element | null = document.activeElement,
): boolean {
  if (!target) return false;
  if (dictionaryInputIds.has(target.id)) return true;
  if (
    typeof target.closest === "function" &&
    target.closest("#plover-dictionary-dialog")
  ) {
    return true;
  }
  return false;
}

function isClipboardMode(): boolean {
  return (
    !isDictionaryManagementPage &&
    !androidPlainTextMode &&
    !androidRawOutlineMode &&
    !isAndroidEffectiveTelexMode() &&
    androidStenoModeEnabled
  );
}

function clipboardMessage(message: string): void {
  clipboardUi?.update(isClipboardMode(), clipboardSlots.snapshot());
  const candidateArea = document.getElementById("candidate-area");
  if (candidateArea) syncAndroidKeyboardHeight(candidateArea);
  clipboardUi?.message(
    message +
      (clipboardSlots.isPersistent()
        ? ""
        : " Saving failed; this change is kept only for this session."),
  );
}

function setPloverMessage(message: string): void {
  const messageEl = document.getElementById("plover-message");
  if (messageEl) {
    messageEl.textContent = message || "";
  }
}

function setEntryMessage(message: string): void {
  const messageEl = document.getElementById("plover-entry-message");
  if (messageEl) {
    messageEl.textContent = message || "";
  }
}

function setLookupMessage(message: string): void {
  const messageEl = document.getElementById("plover-lookup-message");
  if (messageEl) {
    messageEl.textContent = message || "";
  }
}

function setButtonLoading(
  button: LoadingControl | null,
  isLoading: boolean,
  loadingText = "",
): void {
  if (!button) return;
  if (button.tagName === "SELECT") {
    button.disabled = isLoading;
    button.setAttribute("aria-busy", isLoading ? "true" : "false");
    if (!isLoading) {
      button.removeAttribute("aria-busy");
      button.value = "";
    }
    return;
  }
  if (isLoading) {
    if (!button.dataset.label) {
      button.dataset.label = button.textContent || "";
    }
    button.textContent = loadingText;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
  } else {
    if (button.dataset.label) {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
    }
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}

function getDictionarySignature(dictionaries: PloverDictionary[]): string {
  return JSON.stringify(
    dictionaries.map((dict) => ({
      name: dict.name || "",
      identifier: dict.identifier || "",
      path: dict.path || "",
      entries: dict.entries ?? 0,
      type: dict.type,
      enabled: !!dict.enabled,
    })),
  );
}

function updatePloverDictionaries(
  nextDictionaries: PloverDictionary[],
  { force = false }: { force?: boolean } = {},
): boolean {
  const signature = getDictionarySignature(nextDictionaries);
  if (!force && signature === ploverDictionarySignature) {
    updatePloverSoloUI();
    return false;
  }
  ploverDictionarySignature = signature;
  ploverDictionaries = nextDictionaries;
  renderPloverDictionaries();
  return true;
}

function updatePloverSoloUI(): void {
  const statusEl = document.getElementById("plover-solo-status");
  const endSoloButton = document.getElementById(
    "plover-end-solo",
  ) as HTMLButtonElement | null;
  if (statusEl) {
    statusEl.textContent = strippedPlover.solo ? "Solo" : "Normal";
  }
  if (endSoloButton) {
    endSoloButton.disabled = !strippedPlover.available || !strippedPlover.solo;
  }
}

function updatePloverStatusUI(): void {
  const statusEl = document.getElementById("plover-status");
  if (statusEl) {
    if (androidPloverPaused) {
      statusEl.textContent = "PAUSED";
      statusEl.classList.remove("unavailable");
      statusEl.classList.add("available", "paused");
    } else if (strippedPlover.available) {
      statusEl.textContent = strippedPlover.enabled ? "Enabled" : "Available";
      statusEl.classList.remove("unavailable");
      statusEl.classList.remove("paused");
      statusEl.classList.add("available");
    } else {
      statusEl.textContent = "Unavailable";
      statusEl.classList.remove("available");
      statusEl.classList.remove("paused");
      statusEl.classList.add("unavailable");
    }
  }
  const banner = document.querySelector<HTMLElement>(
    ".ime-plover-banner strong",
  );
  if (banner) {
    banner.textContent = androidPloverPaused
      ? "Stripped Plover (PAUSED)"
      : "Stripped Plover";
  }
  document.body.classList.toggle("stripped-plover-paused", androidPloverPaused);
  updatePloverSoloUI();
}

async function fetchPloverStatus(): Promise<void> {
  try {
    if (androidPloverBridge!.hasPloverConfiguration()) {
      await requestAndroidPlover("get_starting_stroke_state", {});
      strippedPlover.available = true;
      inputEngine.configure(inputContext());
    } else {
      strippedPlover.available = false;
    }
    if (!strippedPlover.available) {
      strippedPlover.enabled = false;
      strippedPlover.solo = false;
    }
  } catch (e) {
    strippedPlover.available = false;
    strippedPlover.enabled = false;
    strippedPlover.solo = false;
  }
  updatePloverStatusUI();
}

function clearPloverStatusTimer(): void {
  if (ploverStatusTimer) {
    clearTimeout(ploverStatusTimer);
    ploverStatusTimer = null;
  }
}

function schedulePloverStatusRetry(): void {
  clearPloverStatusTimer();
  if (androidPloverBridge && !androidPloverBridge.hasPloverConfiguration()) {
    return;
  }
  ploverStatusTimer = window.setTimeout(() => {
    ensurePloverAvailability().catch((err) =>
      console.error("Plover status retry failed:", err),
    );
  }, PLOVER_STATUS_RETRY_MS);
}

async function ensurePloverAvailability(): Promise<void> {
  if (ploverStatusCheckInFlight) {
    return;
  }
  ploverStatusCheckInFlight = true;
  const wasAvailable = strippedPlover.available;
  try {
    await fetchPloverStatus();
    if (strippedPlover.available) {
      clearPloverStatusTimer();
      if (!wasAvailable) {
        await refreshPloverDictionaries({ force: true });
      }
    } else {
      schedulePloverStatusRetry();
    }
  } catch (e) {
    console.error("Failed to check Stripped Plover availability:", e);
    strippedPlover.available = false;
    updatePloverStatusUI();
    schedulePloverStatusRetry();
  } finally {
    ploverStatusCheckInFlight = false;
  }
}

async function refreshPloverDictionaries({
  force = false,
}: { force?: boolean } = {}): Promise<void> {
  if (!strippedPlover.available) return;
  try {
    const result = await requestAndroidPlover("get_dictionary_state", {});
    strippedPlover.solo = !!result.solo;
    const dictionaries = result.dictionaries || [];
    updatePloverDictionaries(dictionaries, { force });
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to load dictionaries."));
  }
}

async function createBlankJsonDictionary(
  button: HTMLButtonElement,
): Promise<void> {
  if (!strippedPlover.available) {
    setPloverMessage("Stripped Plover is unavailable.");
    return;
  }
  const nameInput = document.getElementById(
    "plover-new-dictionary-name",
  ) as HTMLInputElement | null;
  let name = (nameInput?.value || "").trim();
  if (!name) {
    setPloverMessage("Enter a name for the blank dictionary.");
    nameInput?.focus();
    return;
  }
  if (!name.toLowerCase().endsWith(".json")) {
    name += ".json";
  }
  if (
    ploverDictionaries.some(
      (dictionary) =>
        dictionary.identifier.toLowerCase() === name.toLowerCase(),
    )
  ) {
    setPloverMessage(`Dictionary "${name}" already exists.`);
    return;
  }

  setButtonLoading(button, true, "Creating...");
  try {
    await requestAndroidPlover("import_dictionary", {
      name,
      type: "json",
      data: {},
      merge: false,
    });
    if (nameInput) nameInput.value = "";
    await refreshPloverDictionaries({ force: true });
    setPloverMessage("");
  } catch (error) {
    console.error(error);
    setPloverMessage(
      error instanceof Error
        ? error.message
        : "Failed to create the blank dictionary.",
    );
  } finally {
    setButtonLoading(button, false, "");
  }
}

function updatePloverDictionarySelects() {
  const editSelectEl = document.getElementById(
    "plover-entry-dict",
  ) as HTMLSelectElement | null;
  const searchSelectEl = document.getElementById(
    "plover-entry-search-dict",
  ) as HTMLSelectElement | null;
  const availableDictionaries = ploverDictionaries.filter(
    (dict) => dict.type === "json",
  );

  if (editSelectEl) {
    const previousValue = editSelectEl.value || "";
    editSelectEl.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    if (availableDictionaries.length === 0) {
      placeholder.textContent = "No dictionaries available";
    } else {
      placeholder.textContent = "Select a dictionary";
    }
    placeholder.disabled = true;
    editSelectEl.appendChild(placeholder);
    let selectedValueFound = false;
    for (const dict of availableDictionaries) {
      const option = document.createElement("option");
      option.value = dict.identifier;
      option.textContent = dict.identifier;
      if (dict.identifier === previousValue) {
        option.selected = true;
        selectedValueFound = true;
      }
      editSelectEl.appendChild(option);
    }
    placeholder.selected = !selectedValueFound;
    editSelectEl.disabled = availableDictionaries.length === 0;
  }

  if (searchSelectEl) {
    const previousValue = searchSelectEl.value || "";
    searchSelectEl.replaceChildren();
    const allOption = document.createElement("option");
    allOption.value = "";
    allOption.textContent = "All dictionaries";
    allOption.selected = previousValue === "";
    searchSelectEl.appendChild(allOption);
    for (const dict of availableDictionaries) {
      const option = document.createElement("option");
      option.value = dict.identifier;
      option.textContent = dict.identifier;
      if (dict.identifier === previousValue) {
        option.selected = true;
      }
      searchSelectEl.appendChild(option);
    }
    searchSelectEl.disabled = !strippedPlover.available;
  }
  updateEntryControls();
}

function updateEntryControls() {
  const selectEl = document.getElementById(
    "plover-entry-dict",
  ) as HTMLSelectElement | null;
  const addButton = document.getElementById(
    "plover-entry-add",
  ) as HTMLButtonElement | null;
  const updateButton = document.getElementById(
    "plover-entry-update",
  ) as HTMLButtonElement | null;
  const removeButton = document.getElementById(
    "plover-entry-remove",
  ) as HTMLButtonElement | null;
  if (!selectEl || !addButton || !updateButton || !removeButton) return;
  const selectedId = selectEl.value || "";
  const selectedDict = selectedId
    ? ploverDictionaries.find((dict) => dict.identifier === selectedId)
    : null;
  const canEdit = selectedDict?.type === "json";
  const shouldEnable = strippedPlover.available && canEdit;
  addButton.disabled = !shouldEnable;
  updateButton.disabled = !shouldEnable;
  removeButton.disabled = !shouldEnable;
  if (!strippedPlover.available) {
    setEntryMessage("Stripped Plover is unavailable.");
  } else if (!selectedDict) {
    setEntryMessage(
      selectEl.disabled
        ? "No dictionaries available."
        : "Select a dictionary to edit entries.",
    );
  } else if (selectedDict.type !== "json") {
    setEntryMessage("Python dictionaries do not expose concrete entries.");
  } else {
    setEntryMessage("");
  }
}

function getDictionaryFilename(
  dict: PloverDictionary,
  extension: string,
): string {
  const rawName = dict.identifier;
  const base = rawName.split("/").pop() || "dictionary";
  const safeBase = base.replace(/[\\/:*?"<>|]+/g, "-");
  return extension ? `${safeBase}.${extension}` : safeBase;
}

function inferDictionaryImportType(
  file: File | null | undefined,
): "json" | "python" | null {
  if (!file) return null;
  const filename = file.name.toLowerCase();
  if (filename.endsWith(".py")) return "python";
  if (filename.endsWith(".json")) return "json";

  const mimeType = file.type.toLowerCase().split(";", 1)[0].trim();
  if (
    mimeType === "application/x-python" ||
    mimeType === "application/python" ||
    mimeType === "text/x-python" ||
    mimeType === "text/python"
  ) {
    return "python";
  }
  if (
    mimeType === "application/json" ||
    mimeType === "application/x-json" ||
    mimeType === "text/json"
  ) {
    return "json";
  }
  return null;
}

interface AndroidDictionaryImportState {
  id: string;
  name: string;
  status: "queued" | "running" | "succeeded" | "failed";
  message: string;
  phase?: string;
  current?: number;
  total?: number;
  percent?: number;
}

function renderAndroidDictionaryImportState(
  state: AndroidDictionaryImportState,
): void {
  const status = document.getElementById("plover-import-status");
  if (!status) return;
  status.hidden = false;
  status.className = `plover-import-status ${
    state.status === "queued" ? "running" : state.status
  }`;
  const copy = status.querySelector<HTMLElement>(".plover-import-status-copy");
  const progress = status.querySelector<HTMLProgressElement>(
    "#plover-import-progress",
  );
  const prefix =
    state.status === "succeeded"
      ? "Imported"
      : state.status === "failed"
        ? "Import failed"
        : "Importing";
  const text = `${prefix} ${state.name}. ${state.message}${
    state.status === "queued" || state.status === "running"
      ? " You can close this screen; import will continue in the background."
      : ""
  }`;
  if (copy) copy.textContent = text;
  if (progress) {
    const percent = Math.max(0, Math.min(100, state.percent ?? 0));
    progress.value = percent;
    progress.hidden = state.status === "failed";
    progress.setAttribute(
      "aria-valuetext",
      `${percent}% · ${state.phase || prefix}`,
    );
  }
}

function pollAndroidDictionaryImport(
  taskId = androidDictionaryImportTaskId,
): void {
  if (!androidDictionary?.getDictionaryImportState) return;
  if (androidDictionaryImportTimer) {
    window.clearTimeout(androidDictionaryImportTimer);
    androidDictionaryImportTimer = null;
  }
  try {
    const raw = androidDictionary.getDictionaryImportState(taskId);
    if (!raw) return;
    const state = JSON.parse(raw) as AndroidDictionaryImportState;
    androidDictionaryImportTaskId = state.id;
    renderAndroidDictionaryImportState(state);
    if (state.status === "queued" || state.status === "running") {
      androidDictionaryImportTimer = window.setTimeout(
        () => pollAndroidDictionaryImport(state.id),
        1000,
      );
    } else if (state.status === "succeeded") {
      void refreshPloverDictionaries({ force: true }).then(() =>
        runEntrySearch({ page: 1 }),
      );
    }
  } catch (error) {
    setPloverMessage(
      error instanceof Error ? error.message : "Could not read import status.",
    );
  }
}

function enqueueAndroidDictionaryImport(
  name: string,
  type: string,
  merge: boolean,
): void {
  if (!androidDictionary?.enqueueSelectedDictionaryImport) {
    throw new Error("The Android dictionary import bridge is unavailable.");
  }
  const result = JSON.parse(
    androidDictionary.enqueueSelectedDictionaryImport(name, type, merge),
  ) as { id?: string; error?: string };
  if (result.error || !result.id) {
    throw new Error(
      result.error || "Could not schedule the dictionary import.",
    );
  }
  androidDictionaryImportTaskId = result.id;
  pollAndroidDictionaryImport(result.id);
}

function downloadDictionaryFile(
  filename: string,
  content: string,
  mimeType: string,
): void {
  androidDictionary?.saveDictionaryFile(filename, content, mimeType);
}

async function exportDictionary(
  dict: PloverDictionary,
  button: LoadingControl,
): Promise<void> {
  const name = dict.identifier;
  if (!name) return;
  setButtonLoading(button, true, "Exporting...");
  try {
    const result = await requestAndroidPlover("export_dictionary", { name });
    const type = result.type ?? "json";
    if (type === "python") {
      const filename = getDictionaryFilename(dict, "py");
      downloadDictionaryFile(
        filename,
        result.pythonCode ?? "",
        "text/x-python",
      );
    } else {
      const filename = getDictionaryFilename(dict, "json");
      const data = JSON.stringify(result.data || {}, null, 2);
      downloadDictionaryFile(filename, data, "application/json");
    }
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to export dictionary."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

async function renameDictionary(
  dict: PloverDictionary,
  button: LoadingControl,
): Promise<void> {
  const name = dict.identifier;
  const currentLabel = dict.identifier;
  if (!name) return;
  const nextName = window.prompt("Rename dictionary", currentLabel);
  if (!nextName || nextName.trim() === "" || nextName.trim() === currentLabel)
    return;
  setButtonLoading(button, true, "Renaming...");
  try {
    const renamed = nextName.trim();
    const exported = await requestAndroidPlover("export_dictionary", { name });
    if (exported.type === "python") {
      await requestAndroidPlover("import_dictionary", {
        name: renamed,
        type: "python",
        pythonCode: exported.pythonCode || "",
      });
    } else {
      await requestAndroidPlover("import_dictionary", {
        name: renamed,
        type: "json",
        data: exported.data || {},
        merge: false,
      });
    }
    if (!dict.enabled) {
      await requestAndroidPlover("set_dictionary_enabled", {
        identifier: renamed,
        enabled: false,
      });
    }
    await requestAndroidPlover("remove_dictionary", { name });
    await refreshPloverDictionaries({ force: true });
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to rename dictionary."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

async function deleteDictionary(
  dict: PloverDictionary,
  button: LoadingControl,
): Promise<void> {
  const name = dict.identifier;
  if (!name) return;
  if (!window.confirm(`Delete dictionary "${dict.identifier}"?`)) return;
  setButtonLoading(button, true, "Deleting...");
  try {
    await requestAndroidPlover("remove_dictionary", { name });
    await refreshPloverDictionaries({ force: true });
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to delete dictionary."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

async function setDictionaryEnabled(
  dict: PloverDictionary,
  enabled: boolean,
  button: LoadingControl,
): Promise<void> {
  const identifier = dict.identifier;
  if (!identifier) return;
  setButtonLoading(button, true, enabled ? "Enabling..." : "Disabling...");
  try {
    const result = await requestAndroidPlover("set_dictionary_enabled", {
      identifier,
      enabled,
    });
    const dictionaries = result.dictionaries || null;
    if (Array.isArray(dictionaries)) {
      updatePloverDictionaries(dictionaries, { force: true });
    } else {
      await refreshPloverDictionaries({ force: true });
    }
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to update dictionary state."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

async function prioritizeDictionaryOrder(
  identifiers: string[],
  button: LoadingControl,
): Promise<void> {
  if (identifiers.length === 0) return;
  setButtonLoading(button, true, "Moving...");
  try {
    const result = await requestAndroidPlover("prioritize_dictionaries", {
      identifiers,
    });
    updatePloverDictionaries(result.dictionaries || [], { force: true });
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to reorder dictionaries."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

function getMovedDictionaryOrder(
  index: number,
  direction: -1 | 1,
): string[] | null {
  const nextIndex = index + direction;
  if (nextIndex < 0 || nextIndex >= ploverDictionaries.length) return null;
  const identifiers = ploverDictionaries.map((dict) => dict.identifier);
  const [identifier] = identifiers.splice(index, 1);
  identifiers.splice(nextIndex, 0, identifier);
  return identifiers;
}

async function soloDictionary(
  dict: PloverDictionary,
  button: LoadingControl,
): Promise<void> {
  const identifier = dict.identifier;
  if (!identifier) return;
  setButtonLoading(button, true, "Solo...");
  try {
    const result = await requestAndroidPlover("solo_dictionaries", {
      toggles: [`+${identifier}`],
    });
    strippedPlover.solo = !!result.solo;
    updatePloverDictionaries(result.dictionaries || [], { force: true });
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to solo dictionary."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

async function endSoloDictionaries(button: LoadingControl): Promise<void> {
  setButtonLoading(button, true, "Ending...");
  try {
    const result = await requestAndroidPlover("end_solo_dictionaries", {});
    strippedPlover.solo = !!result.solo;
    updatePloverDictionaries(result.dictionaries || [], { force: true });
    setPloverMessage("");
  } catch (e) {
    console.log(e);
    setPloverMessage(errorMessage(e, "Failed to end solo mode."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

function createDictionaryActionOption(
  value: string,
  label: string,
  disabled = false,
): HTMLOptionElement {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  option.disabled = disabled;
  return option;
}

type DictionaryAction =
  | "enable"
  | "disable"
  | "up"
  | "down"
  | "solo"
  | "export"
  | "rename"
  | "delete";

async function runDictionaryAction(
  dict: PloverDictionary,
  index: number,
  action: DictionaryAction,
  control: LoadingControl,
): Promise<void> {
  if (action === "enable") {
    await setDictionaryEnabled(dict, true, control);
  } else if (action === "disable") {
    await setDictionaryEnabled(dict, false, control);
  } else if (action === "up") {
    const order = getMovedDictionaryOrder(index, -1);
    if (order) await prioritizeDictionaryOrder(order, control);
  } else if (action === "down") {
    const order = getMovedDictionaryOrder(index, 1);
    if (order) await prioritizeDictionaryOrder(order, control);
  } else if (action === "solo") {
    await soloDictionary(dict, control);
  } else if (action === "export") {
    await exportDictionary(dict, control);
  } else if (action === "rename") {
    await renameDictionary(dict, control);
  } else if (action === "delete") {
    await deleteDictionary(dict, control);
  }
}

function openDictionaryEntries(dict: PloverDictionary): void {
  const identifier = dict.identifier;
  if (!identifier) return;

  const searchSelect = document.getElementById(
    "plover-entry-search-dict",
  ) as HTMLSelectElement | null;
  const editSelect = document.getElementById(
    "plover-entry-dict",
  ) as HTMLSelectElement | null;
  const strokeSearch = document.getElementById(
    "plover-entry-search-stroke",
  ) as HTMLInputElement | null;
  const outputSearch = document.getElementById(
    "plover-entry-search-output",
  ) as HTMLInputElement | null;

  if (searchSelect) searchSelect.value = identifier;
  if (editSelect) editSelect.value = identifier;
  if (strokeSearch) strokeSearch.value = "";
  if (outputSearch) outputSearch.value = "";
  updateEntryControls();

  document.getElementById("plover-tab-entries")?.click();
  const content = document.querySelector<HTMLElement>(".plover-dialog-content");
  if (content) content.scrollTop = 0;
}

function renderPloverDictionaries() {
  const listEl = document.getElementById("plover-dictionary-list");
  if (!listEl) return;
  updatePloverSoloUI();
  listEl.replaceChildren();
  if (!strippedPlover.available) {
    const div = document.createElement("div");
    div.textContent = "Stripped Plover is unavailable.";
    listEl.appendChild(div);
    updatePloverDictionarySelects();
    return;
  }
  if (ploverDictionaries.length === 0) {
    const div = document.createElement("div");
    div.textContent = "No dictionaries loaded.";
    listEl.appendChild(div);
    updatePloverDictionarySelects();
    return;
  }
  ploverDictionaries.forEach((dict, index) => {
    const row = document.createElement("div");
    row.className = "plover-dictionary-item";
    const info = document.createElement("div");
    info.className = "plover-dictionary-info";
    const name = dict.identifier;
    const title = document.createElement("div");
    title.className = "plover-dictionary-title";
    const nameEl = document.createElement("div");
    nameEl.className = "plover-dictionary-name";
    nameEl.textContent = name;
    title.appendChild(nameEl);
    const enabledBadge = document.createElement("span");
    enabledBadge.className = dict.enabled
      ? "plover-badge enabled"
      : "plover-badge disabled";
    enabledBadge.textContent = dict.enabled ? "enabled" : "disabled";
    title.appendChild(enabledBadge);
    info.appendChild(title);

    const meta = document.createElement("div");
    meta.className = "plover-dictionary-meta";
    meta.textContent = `${dict.entries ?? 0} entries · priority ${index + 1}`;
    info.appendChild(meta);
    row.appendChild(info);
    const actions = document.createElement("div");
    actions.className = "plover-dictionary-actions";
    const entriesButton = document.createElement("button");
    entriesButton.type = "button";
    entriesButton.className = "plover-dictionary-entries";
    entriesButton.textContent =
      dict.type === "json" ? "View / edit entries" : "Code-backed dictionary";
    entriesButton.disabled = dict.type !== "json";
    if (dict.type === "json") {
      entriesButton.addEventListener("click", () =>
        openDictionaryEntries(dict),
      );
    }
    const actionSelect = document.createElement("select");
    actionSelect.setAttribute("aria-label", `Actions for ${dict.identifier}`);
    actionSelect.appendChild(createDictionaryActionOption("", "Actions"));
    actionSelect.appendChild(
      createDictionaryActionOption(
        dict.enabled ? "disable" : "enable",
        dict.enabled ? "Disable" : "Enable",
      ),
    );
    actionSelect.appendChild(createDictionaryActionOption("solo", "Solo"));
    actionSelect.appendChild(
      createDictionaryActionOption("up", "Move up", index === 0),
    );
    actionSelect.appendChild(
      createDictionaryActionOption(
        "down",
        "Move down",
        index === ploverDictionaries.length - 1,
      ),
    );
    actionSelect.appendChild(createDictionaryActionOption("export", "Export"));
    actionSelect.appendChild(createDictionaryActionOption("rename", "Rename"));
    actionSelect.appendChild(createDictionaryActionOption("delete", "Delete"));
    actionSelect.addEventListener("change", () => {
      const action = actionSelect.value as DictionaryAction | "";
      if (!action) return;
      void runDictionaryAction(dict, index, action, actionSelect);
    });
    actions.appendChild(entriesButton);
    actions.appendChild(actionSelect);
    row.appendChild(actions);
    listEl.appendChild(row);
  });
  updatePloverDictionarySelects();
}

function fillEntryEditor(entry: PloverEntry): void {
  const dictSelect = document.getElementById(
    "plover-entry-dict",
  ) as HTMLSelectElement | null;
  const strokeInput = document.getElementById(
    "plover-entry-stroke",
  ) as HTMLInputElement | null;
  const translationInput = document.getElementById(
    "plover-entry-translation",
  ) as HTMLInputElement | null;
  if (dictSelect && entry.dictionary) {
    dictSelect.value = entry.dictionary;
  }
  if (strokeInput) {
    strokeInput.value = entry.stroke || "";
  }
  if (translationInput) {
    translationInput.value = entry.translation || "";
  }
  updateEntryControls();
}

function renderEntryRows(container: HTMLElement, entries: PloverEntry[]): void {
  container.replaceChildren();
  if (!entries || entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "plover-muted";
    empty.textContent = "No entries found.";
    container.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "plover-entry-result";
    const stroke = document.createElement("span");
    stroke.textContent = entry.stroke || "";
    const translation = document.createElement("span");
    translation.textContent = entry.translation || "";
    const dictionary = document.createElement("span");
    dictionary.className = "muted";
    dictionary.textContent = entry.dictionary || "";
    row.appendChild(stroke);
    row.appendChild(translation);
    row.appendChild(dictionary);
    row.addEventListener("click", () => fillEntryEditor(entry));
    container.appendChild(row);
  }
}

function updateEntryPagination(result: PloverRpcResult): void {
  const prevButton = document.getElementById(
    "plover-entry-prev",
  ) as HTMLButtonElement | null;
  const nextButton = document.getElementById(
    "plover-entry-next",
  ) as HTMLButtonElement | null;
  const pageEl = document.getElementById("plover-entry-page");
  ploverEntrySearchHasMore = !!result?.has_more;
  if (prevButton) {
    prevButton.disabled = ploverEntrySearchPage <= 1;
  }
  if (nextButton) {
    nextButton.disabled = !ploverEntrySearchHasMore;
  }
  if (pageEl) {
    const total = result?.total ?? 0;
    pageEl.textContent = `Page ${ploverEntrySearchPage} · ${total} entries`;
  }
}

interface EntrySearchParams extends Record<string, unknown> {
  page: number;
  page_size: number;
  sort: string;
  dictionary?: string;
  stroke?: string;
  output?: string;
  match?: string;
}

function getEntrySearchParams(page: number): {
  params: EntrySearchParams;
  hasSearchQuery: boolean;
} {
  const dictSelect = document.getElementById(
    "plover-entry-search-dict",
  ) as HTMLSelectElement | null;
  const strokeInput = document.getElementById(
    "plover-entry-search-stroke",
  ) as HTMLInputElement | null;
  const outputInput = document.getElementById(
    "plover-entry-search-output",
  ) as HTMLInputElement | null;
  const matchSelect = document.getElementById(
    "plover-entry-search-match",
  ) as HTMLSelectElement | null;
  const sortSelect = document.getElementById(
    "plover-entry-sort",
  ) as HTMLSelectElement | null;
  const dictionary = (dictSelect?.value || "").trim();
  const stroke = (strokeInput?.value || "").trim();
  const output = (outputInput?.value || "").trim();
  const params: EntrySearchParams = {
    page,
    page_size: PLOVER_ENTRY_PAGE_SIZE,
    sort: sortSelect?.value || "alphabetic",
  };
  if (dictionary) params.dictionary = dictionary;
  if (stroke) params.stroke = stroke;
  if (output) params.output = output;
  if (stroke || output) {
    params.match = matchSelect?.value || "substring";
  }
  return { params, hasSearchQuery: !!(stroke || output) };
}

async function runEntrySearch({
  page = 1,
  button = null,
}: { page?: number; button?: LoadingControl | null } = {}): Promise<void> {
  if (!strippedPlover.available) {
    setEntryMessage("Stripped Plover is unavailable.");
    return;
  }
  const resultsEl = document.getElementById("plover-entry-results");
  if (!resultsEl) return;
  if (button) {
    setButtonLoading(button, true, "Searching...");
  }
  try {
    const { params, hasSearchQuery } = getEntrySearchParams(page);
    const method = hasSearchQuery ? "search_entries" : "enumerate_entries";
    const result = await requestAndroidPlover(method, params);
    ploverEntrySearchPage = result.page || page;
    renderEntryRows(resultsEl, result.entries ?? []);
    updateEntryPagination(result);
    setEntryMessage("");
  } catch (e) {
    console.log(e);
    setEntryMessage(errorMessage(e, "Entry search failed."));
  } finally {
    if (button) {
      setButtonLoading(button, false, "");
    }
  }
}

function renderLookupRows(entries: PloverEntry[]): void {
  const resultsEl = document.getElementById("plover-lookup-results");
  if (!resultsEl) return;
  renderEntryRows(resultsEl, entries);
}

async function runStrokeLookup(button: LoadingControl): Promise<void> {
  if (!strippedPlover.available) {
    setLookupMessage("Stripped Plover is unavailable.");
    return;
  }
  const strokeInput = document.getElementById(
    "plover-lookup-stroke",
  ) as HTMLInputElement | null;
  const stroke = (strokeInput?.value || "").trim();
  if (!stroke) {
    setLookupMessage("Provide a stroke to look up.");
    return;
  }
  setButtonLoading(button, true, "Looking...");
  try {
    const result = await requestAndroidPlover("lookup", { stroke });
    renderLookupRows(
      result.translation
        ? [
            {
              stroke: result.stroke || stroke,
              translation: result.translation,
              dictionary: "active dictionaries",
            },
          ]
        : [],
    );
    setLookupMessage(result.translation ? "" : "No translation found.");
  } catch (e) {
    console.log(e);
    setLookupMessage(errorMessage(e, "Stroke lookup failed."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

async function runReverseLookup(button: LoadingControl): Promise<void> {
  if (!strippedPlover.available) {
    setLookupMessage("Stripped Plover is unavailable.");
    return;
  }
  const translationInput = document.getElementById(
    "plover-lookup-translation",
  ) as HTMLInputElement | null;
  const translation = (translationInput?.value || "").trim();
  if (!translation) {
    setLookupMessage("Provide a translation to look up.");
    return;
  }
  setButtonLoading(button, true, "Looking...");
  try {
    const result = await requestAndroidPlover("reverse_lookup", {
      translation,
    });
    const entries: PloverEntry[] = (result.strokes ?? []).map((stroke) => ({
      stroke,
      translation: result.translation || translation,
      dictionary: "active dictionaries",
    }));
    renderLookupRows(entries);
    setLookupMessage(entries.length > 0 ? "" : "No strokes found.");
  } catch (e) {
    console.log(e);
    setLookupMessage(errorMessage(e, "Reverse lookup failed."));
  } finally {
    setButtonLoading(button, false, "");
  }
}

function hasOsPassthroughModifier(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.altKey || event.metaKey;
}

function scrollToBottom(element: HTMLElement): void {
  element.scrollTop = element.scrollHeight;
  requestAnimationFrame(() => {
    element.scrollTop = element.scrollHeight;
  });
}

function renderVisibleSegmentFragment(
  segment: VisibleTextSegment,
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  if (segment.piecemealNumber === undefined) {
    fragment.appendChild(document.createTextNode(segment.text));
    return fragment;
  }

  const span = document.createElement("span");
  span.className = segment.piecemealCursor
    ? "piecemeal-syllable active"
    : "piecemeal-syllable";
  span.textContent = segment.text;

  const token = document.createElement("span");
  token.className = "piecemeal-token";
  token.appendChild(span);

  if (androidTouchUiVisible && segment.piecemealNumber !== undefined) {
    const targetIdx = segment.piecemealNumber - 1;
    token.addEventListener("click", () => {
      void inputEngine.setPiecemealCursor(targetIdx);
      touchKeyboardUi?.enterPiecemealMode();
    });
  }

  if (!segment.piecemealCursor) {
    const sup = document.createElement("sup");
    sup.className = "piecemeal-number";
    sup.textContent = String(segment.piecemealNumber);
    token.appendChild(sup);
  }

  fragment.appendChild(token);
  return fragment;
}

function updateInferenceErrorUI(): void {
  const inferenceError = document.getElementById("inference-error");
  if (!inferenceError) return;
  inferenceError.hidden = inferenceErrorMessage === "";
  inferenceError.textContent = inferenceErrorMessage
    ? `Inference error: ${inferenceErrorMessage}`
    : "";
}

function setupImeControls(): void {
  const switchKeyboard = document.getElementById("ime-switch-keyboard");
  if (switchKeyboard) {
    if (androidIme) {
      switchKeyboard.addEventListener("click", () => {
        androidIme.changeInputMethod();
      });
    } else {
      switchKeyboard.setAttribute("hidden", "");
    }
  }
  const toggleTouch = document.getElementById("ime-toggle-touch");
  if (toggleTouch && androidIme) {
    toggleTouch.addEventListener("click", () => {
      if (typeof androidIme.setTouchUiVisible === "function") {
        androidIme.setTouchUiVisible(true);
      } else {
        androidTouchUiVisible = true;
        updateDisplay();
      }
    });
  }
}

function updateInferenceStatusUI(): void {
  const status = document.getElementById("inference-status");
  if (!status || !androidIme) return;
  updateInferenceErrorUI();
  const labels: Record<string, string> = {
    missing: "Model missing",
    not_loaded: "Model not loaded",
    loading: "Loading model… · raw buffer",
    ready: "Model ready",
    error: "Model error",
  };
  status.textContent =
    labels[inferenceModelState] ?? `Model ${inferenceModelState}`;
  status.className = `ime-mode-detail ${inferenceModelState}`;
  status.title = "";
}

function updateDisplay(): void {
  const currentSlots =
    sandboxInputEnabled && sandboxClipboardSlots !== null
      ? sandboxClipboardSlots
      : clipboardSlots.snapshot();
  clipboardUi?.update(isClipboardMode(), currentSlots);
  if (androidIme) {
    updateInferenceStatusUI();
  }
  const display = document.getElementById("text-display") as HTMLElement | null;
  const candArea = document.getElementById(
    "candidate-area",
  ) as HTMLElement | null;
  if (!display || !candArea) return;

  const text = renderVisibleText(state.islands, state.candidates);
  const candidateDiffPlan =
    state.candidates.length > 0
      ? buildCandidateDiffPlan(state.islands, state.candidates)
      : null;

  document.body.classList.add("stripped-display");
  document.body.classList.toggle(
    "hw-keyboard-connected",
    androidHardwareKeyboardConnected,
  );
  document.body.classList.toggle("touch-ui-active", androidTouchUiVisible);
  document.body.classList.toggle(
    "android-normal-typing",
    (!androidStenoModeEnabled || androidPlainTextMode) &&
      !androidTelexModeEnabled &&
      !androidRawOutlineMode,
  );
  document.body.classList.toggle(
    "android-telex",
    androidTelexModeEnabled && !androidRawOutlineMode,
  );
  document.body.classList.toggle(
    "android-telex-degraded",
    androidTelexModeEnabled && !androidRawOutlineMode && !androidTelexReady,
  );
  const telexBannerLabel = document.querySelector<HTMLElement>(
    ".ime-telex-banner strong",
  );
  if (telexBannerLabel) {
    telexBannerLabel.textContent = androidTelexReady
      ? "Telex"
      : "Telex unavailable — Latin fallback";
  }
  document.body.classList.toggle("android-raw-outline", androidRawOutlineMode);
  const modeTitle = document.querySelector<HTMLElement>(".ime-mode-title");
  if (modeTitle) {
    modeTitle.textContent = androidRawOutlineMode
      ? "Raw outline mode"
      : androidTelexModeEnabled
        ? "Telex"
        : androidStenoModeEnabled && !androidPlainTextMode
          ? "Compose"
          : "Normal typing";
  }
  const ploverSurfaceActive =
    androidStenoModeEnabled &&
    !androidTelexModeEnabled &&
    !androidRawOutlineMode &&
    !androidPlainTextMode &&
    strippedPlover.enabled;
  document.body.classList.toggle("stripped-plover-active", ploverSurfaceActive);
  if (!ploverSurfaceActive) {
    const suggestionRow = document.getElementById("plover-suggestion");
    if (suggestionRow?.classList.contains("loading")) {
      suggestionRow.hidden = true;
      suggestionRow.classList.remove("loading");
    }
  }
  updateInferenceErrorUI();
  if (candidateDiffPlan?.sections.length) {
    console.info(
      "Candidate diff regions:",
      candidateDiffPlan.sections.map(({ role, start, end }) => ({
        role,
        start,
        end,
      })),
    );
  }

  display.style.display = "block";
  candArea.style.display = state.candidates.length > 1 ? "flex" : "none";

  // Check if empty (single empty Viet island)
  const isEmpty =
    state.islands.length === 1 &&
    state.islands[0].value === "" &&
    state.islands[0].type !== "v7";

  display.replaceChildren();
  // Keep the compact buffer in a single inline context so literal spaces
  // do not become individual flex items.
  const textFlow = document.createElement("div");
  textFlow.className = isEmpty
    ? "text-display-flow empty-text-display-flow"
    : "text-display-flow";
  display.appendChild(textFlow);

  // Fix: Cursor should be at the start if placeholder is present
  const cursor = document.createElement("span");
  cursor.id = "cursor";
  textFlow.appendChild(cursor);

  if (text === "" && isEmpty) {
    const placeholder = document.createElement("span");
    placeholder.textContent = "👋";
    placeholder.className = "empty-wave";
    textFlow.appendChild(placeholder);
  } else {
    let visibleSegments = renderVisibleTextSegments(
      state.islands,
      state.candidates,
      piecemealCursorIndex,
      candidateDiffPlan?.sections ?? [],
    );
    visibleSegments = stripVisibleTextSegments(visibleSegments);
    for (const group of groupVisibleTextSegmentsByCandidateSection(
      visibleSegments,
    )) {
      if (group.candidateSection) {
        const sectionSpan = document.createElement("span");
        sectionSpan.className = `candidate-section candidate-section-${group.candidateSection}`;
        for (const segment of group.segments) {
          sectionSpan.appendChild(renderVisibleSegmentFragment(segment));
        }
        textFlow.insertBefore(sectionSpan, cursor);
      } else {
        for (const segment of group.segments) {
          textFlow.insertBefore(renderVisibleSegmentFragment(segment), cursor);
        }
      }
    }
    display.style.color = "#000";
  }
  // Render Candidates
  candArea.replaceChildren();
  if (candidateDiffPlan && state.candidates.length > 0) {
    const visibleCandidates = candidateDiffPlan.candidates.slice(0, 5);
    const maxSummaryLength = Math.max(
      ...visibleCandidates.map((candidate) => {
        const changedSections = candidate.sections.filter(
          (section) => section.changes,
        );
        if (candidateDiffPlan.sections.length === 0)
          return candidate.text.length;
        if (changedSections.length === 0) return "current".length;
        return changedSections.reduce(
          (sum, section) => sum + Math.max(section.text.length, 7),
          0,
        );
      }),
    );

    const useCompactCandidates =
      candidateDiffPlan.sections.length > 0 && maxSummaryLength < 24;
    candArea.classList.toggle("horizontal", useCompactCandidates);
    candArea.classList.toggle("compact", useCompactCandidates);

    const firstVisibleCandidate = 1;
    for (let i = firstVisibleCandidate; i < visibleCandidates.length; i++) {
      const candidate = visibleCandidates[i];
      const div = document.createElement("div");
      div.className = "candidate";

      const sup = document.createElement("sup");
      sup.textContent = String(i + 1);
      div.appendChild(sup);

      div.appendChild(document.createTextNode(" "));

      const span = document.createElement("span");
      span.className = "candidate-text candidate-diff-summary";
      const changedSections = candidate.sections.filter(
        (section) => section.changes,
      );

      if (candidateDiffPlan.sections.length === 0) {
        span.textContent = candidate.text;
      } else if (changedSections.length === 0) {
        const unchanged = document.createElement("span");
        unchanged.className = "candidate-unchanged";
        unchanged.textContent = "current";
        span.appendChild(unchanged);
      } else {
        for (const section of changedSections) {
          const sectionSpan = document.createElement("span");
          sectionSpan.className = `candidate-section candidate-section-${section.role}`;
          sectionSpan.textContent = section.text || "(empty)";
          span.appendChild(sectionSpan);
        }
      }

      div.appendChild(span);
      div.onclick = () => {
        void inputEngine.select(i);
      };
      candArea.appendChild(div);
    }
  } else {
    candArea.classList.remove("horizontal");
    candArea.classList.remove("compact");
    const div = document.createElement("div");
    div.className = "candidate";
    div.style.cursor = "default";

    const span = document.createElement("span");
    span.className = "candidate-text";
    span.style.color = "#999";
    span.style.textAlign = "center";
    span.textContent = "No candidates";

    div.appendChild(span);
    candArea.appendChild(div);
  }
  scrollToBottom(display);
  touchKeyboardUi?.update({
    epoch: currentTouchSessionId(),
    visible: androidTouchUiVisible,
    hardwareKeyboardConnected: androidHardwareKeyboardConnected,
    stenoMode: androidStenoModeEnabled,
    telexMode: androidTelexModeEnabled,
    telexReady: androidTelexReady,
    telexRaw: androidTelexRawText,
    rawOutlineMode: androidRawOutlineMode,
    ploverEnabled: strippedPlover.enabled,
    ploverAvailable: strippedPlover.available,
    ploverPaused: androidPloverPaused,
    piecemealCursorIndex,
    pendingCapitalization: pendingCapitalizationState,
    slots: currentSlots,
    hasComposition: !isEmpty,
  });
  syncAndroidKeyboardHeight(candArea);
  if (!sandboxInputEnabled) syncAndroidPreedit(candidateDiffPlan);
  window.dispatchEvent(
    new CustomEvent("v7-editor-state", {
      detail: {
        text,
        candidates: state.candidates
          .slice(0, 5)
          .map((candidate) => candidate.join("")),
        piecemealCursorIndex,
        inferencePending: false,
        inferenceError: inferenceErrorMessage,
        v7Modes: state.islands
          .filter((island) => island.type === "v7")
          .map((island) => island.mode),
      },
    }),
  );
}

// --- Input Handling ---

const sandboxInputEnabled = androidIme?.isSandboxInputEnabled?.() ?? false;
function inputContext(): ImeInputContext {
  return {
    epoch: androidInputEpoch,
    editorSessionId: currentTouchSessionId(),
    steno: androidStenoModeEnabled,
    telex: androidTelexModeEnabled,
    telexReady: androidTelexReady,
    rawOutline: androidRawOutlineMode,
    ploverPaused: androidPloverPaused,
    ploverAvailable: strippedPlover.available,
    modelState: inferenceModelState,
    modelError: inferenceErrorMessage,
    slots: clipboardSlots.snapshot(),
    hardwareKeyboardConnected: androidHardwareKeyboardConnected,
    touchUiVisible: androidTouchUiVisible,
  };
}
function acceptDisplayRevision(revision?: number): boolean {
  if (revision === undefined) return true;
  if (revision < lastAppliedDisplayRevision) return false;
  lastAppliedDisplayRevision = revision;
  return true;
}

function applyInputSnapshotFields(snapshot: ImeSnapshot): void {
  androidInputEpoch = snapshot.epoch;
  if (typeof androidIme?.getEditorSessionId === "function") {
    androidEditorSessionId = androidIme.getEditorSessionId();
  }
  // In sandbox mode, overlay live native bridge flags so a delayed async
  // Plover reply can never revert a newer mode, raw-outline, or touch toggle.
  androidStenoModeEnabled = sandboxInputEnabled
    ? (androidIme?.isStenoModeEnabled?.() ?? snapshot.steno)
    : snapshot.steno;
  androidTelexModeEnabled = sandboxInputEnabled
    ? (androidIme?.isTelexModeEnabled?.() ?? snapshot.telex)
    : snapshot.telex;
  androidTelexReady = sandboxInputEnabled
    ? (androidIme?.isTelexReady?.() ?? snapshot.telexReady)
    : snapshot.telexReady;
  androidRawOutlineMode = sandboxInputEnabled
    ? (androidIme?.isRawOutlineMode?.() ?? snapshot.rawOutline)
    : snapshot.rawOutline;
  androidPloverPaused = sandboxInputEnabled
    ? (androidIme?.isPloverPaused?.() ?? snapshot.ploverPaused)
    : snapshot.ploverPaused;
  inferenceModelState = snapshot.modelState;
  inferenceErrorMessage = snapshot.inferenceError;
  state.islands = snapshot.islands;
  state.candidates = snapshot.candidates;
  piecemealCursorIndex = snapshot.piecemealCursorIndex;
  strippedPlover.enabled = snapshot.ploverEnabled;
  strippedPlover.available = snapshot.ploverAvailable;
  if (typeof snapshot.pendingCapitalization === "boolean") {
    pendingCapitalizationState = snapshot.pendingCapitalization;
  }
  if (typeof androidIme?.isHardwareKeyboardConnected === "function") {
    androidHardwareKeyboardConnected = androidIme.isHardwareKeyboardConnected();
  }
  if (typeof androidIme?.isTouchUiVisible === "function") {
    androidTouchUiVisible = androidIme.isTouchUiVisible();
  }
  if (Array.isArray(snapshot.slots)) {
    sandboxClipboardSlots = snapshot.slots.slice();
  }
}

function renderInputSnapshot(snapshot: ImeSnapshot, revision?: number) {
  if (!acceptDisplayRevision(revision)) return;
  if (
    snapshot.epoch !== (androidIme?.getInputGeneration?.() ?? androidInputEpoch)
  )
    return;
  applyInputSnapshotFields(snapshot);
  updatePloverStatusUI();
  updateDisplay();
}
function submitInputCommand(command: Record<string, unknown>) {
  const payload: Record<string, unknown> = {
    ...command,
    epoch: androidInputEpoch,
  };
  if (typeof androidIme?.getEditorSessionId === "function") {
    androidEditorSessionId = androidIme.getEditorSessionId();
    payload.sessionId = androidEditorSessionId;
  }
  androidIme?.submitInputCommand?.(JSON.stringify(payload));
  return Promise.resolve();
}
// Android owns input in the sandbox. Browser bridge tests and older hosts
// use the same DOM-free engine directly through their supplied bridge ports.
const inputEngine = sandboxInputEnabled
  ? {
      key: (event: ImeKey) => submitInputCommand({ type: "key", event }),
      chord: (stroke: string, capsLock = false) =>
        submitInputCommand({ type: "chord", stroke, capsLock }),
      appendV7Code: (
        code: string,
        options: {
          mode?: "compositional" | "dictionary";
          capsLock?: boolean;
          capitalize?: boolean;
        } = {},
      ) =>
        submitInputCommand({
          type: "v7Code",
          code,
          mode: options.mode ?? "compositional",
          capsLock: Boolean(options.capsLock),
          capitalize: Boolean(options.capitalize),
        }),
      convertLastTwoV7ToDictionary: () =>
        submitInputCommand({ type: "convertLastTwoToDictionary" }),
      setPiecemealCursor: (index: number | null) =>
        submitInputCommand({ type: "piecemealSelect", index }),
      appendCapital: (text: string) =>
        submitInputCommand({ type: "capital", text }),
      setPloverEnabled: (enabled: boolean) =>
        submitInputCommand({ type: "setPloverEnabled", enabled }),
      oneShotPlover: (stroke: string, capsLock = false) =>
        submitInputCommand({ type: "oneShotPlover", stroke, capsLock }),
      setPendingCapitalization: (pending: boolean) =>
        submitInputCommand({ type: "setPendingCapitalization", pending }),
      clipboard: (slot: number, copy: boolean, selected?: string | null) =>
        submitInputCommand({ type: "clipboard", slot, copy, selected }),
      select: (index: number) => submitInputCommand({ type: "select", index }),
      reset: () => {},
      clear: (_epoch?: number) => {},
      configure: (_context: ImeInputContext) => {},
      refresh: () => {},
      infer: () => Promise.resolve(),
    }
  : createImeEngine(
      {
        infer: requestAndroidInference,
        plover: requestAndroidPlover,
        snapshot: renderInputSnapshot,
        setClipboardSlot: (slot, text) => {
          clipboardSlots.set(slot, text);
        },
        message: clipboardMessage,
        changeInputMethod: () => androidIme?.changeInputMethod(),
        undoRawOutlineStroke: () => androidIme?.undoRawOutlineStroke?.(),
        event: (name, detail) =>
          window.dispatchEvent(new CustomEvent(name, { detail })),
      },
      inputContext(),
    );
function resetHardwareKeyboardState() {
  inputEngine.reset();
}
function copyClipboardSlot(slot: number, selected?: string | null) {
  if (!sandboxInputEnabled) inputEngine.configure(inputContext());
  const selection = window.getSelection();
  const display = document.getElementById("text-display");
  const text =
    selected ||
    (selection &&
    display?.contains(selection.anchorNode) &&
    display.contains(selection.focusNode)
      ? selection.toString()
      : null);
  return inputEngine.clipboard(slot, true, text);
}
function pasteClipboardSlot(slot: number) {
  if (!sandboxInputEnabled) inputEngine.configure(inputContext());
  return inputEngine.clipboard(slot, false);
}
function enqueueCompositionOperation(operation: () => void | Promise<void>) {
  void operation();
}
function forwardKeyboardEvent(e: KeyboardEvent, action: "keydown" | "keyup") {
  const target = e.target instanceof Element ? e.target : null;
  if (clipboardUi?.contains(target) || isDictionaryTextInputFocused(target))
    return;
  const shortcut = clipboardShortcut(e);
  if (
    shortcut &&
    isClipboardMode() &&
    !target?.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false'])",
    )
  ) {
    e.preventDefault();
    if (action === "keydown" && !e.repeat) {
      if (shortcut.copy) void copyClipboardSlot(shortcut.slot);
      else void pasteClipboardSlot(shortcut.slot);
    }
    return;
  }
  if (hasOsPassthroughModifier(e)) {
    resetHardwareKeyboardState();
    return;
  }
  if (isDictionaryManagementPage || sandboxInputEnabled) return;
  inputEngine.configure(inputContext());
  void inputEngine.key({
    action,
    key: e.key,
    code: e.code,
    repeat: e.repeat,
    shiftKey: e.shiftKey,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    metaKey: e.metaKey,
    capsLock: androidIme
      ? keyboardCapsLockActive
      : e.getModifierState("CapsLock"),
    epoch: androidInputEpoch,
  });
  if (mapKeyUnique(e.key) || e.key === "Enter") e.preventDefault();
}
document.addEventListener("keydown", (e) => forwardKeyboardEvent(e, "keydown"));
document.addEventListener("keyup", (e) => forwardKeyboardEvent(e, "keyup"));
window.addEventListener("blur", resetHardwareKeyboardState);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) resetHardwareKeyboardState();
});

function setupPloverControls(): void {
  const dictionaryDialog = document.getElementById(
    "plover-dictionary-dialog",
  ) as HTMLDialogElement | null;
  const dictionaryCloseButton = document.getElementById(
    "plover-dictionary-close",
  ) as HTMLButtonElement | null;
  const refreshButton = document.getElementById(
    "plover-refresh",
  ) as HTMLButtonElement | null;
  const endSoloButton = document.getElementById(
    "plover-end-solo",
  ) as HTMLButtonElement | null;
  const createDictionaryButton = document.getElementById(
    "plover-new-dictionary-create",
  ) as HTMLButtonElement | null;
  const uploadButton = document.getElementById(
    "plover-dict-upload",
  ) as HTMLButtonElement | null;
  const dictionaryFileInput = document.getElementById(
    "plover-dict-file",
  ) as HTMLInputElement | null;
  const dictionaryTypeSelect = document.getElementById(
    "plover-dict-type",
  ) as HTMLSelectElement | null;
  const entrySearchButton = document.getElementById(
    "plover-entry-search",
  ) as HTMLButtonElement | null;
  const entryPrevButton = document.getElementById(
    "plover-entry-prev",
  ) as HTMLButtonElement | null;
  const entryNextButton = document.getElementById(
    "plover-entry-next",
  ) as HTMLButtonElement | null;
  const lookupStrokeButton = document.getElementById(
    "plover-lookup-stroke-run",
  ) as HTMLButtonElement | null;
  const lookupTranslationButton = document.getElementById(
    "plover-lookup-translation-run",
  ) as HTMLButtonElement | null;
  const addButton = document.getElementById(
    "plover-entry-add",
  ) as HTMLButtonElement | null;
  const updateButton = document.getElementById(
    "plover-entry-update",
  ) as HTMLButtonElement | null;
  const removeButton = document.getElementById(
    "plover-entry-remove",
  ) as HTMLButtonElement | null;
  const dictSelect = document.getElementById(
    "plover-entry-dict",
  ) as HTMLSelectElement | null;

  for (const tab of document.querySelectorAll<HTMLElement>(".plover-tab")) {
    tab.addEventListener("click", () => {
      const panelId = tab.dataset.panel;
      if (!panelId) return;
      for (const candidate of document.querySelectorAll<HTMLElement>(
        ".plover-tab",
      )) {
        candidate.classList.toggle("active", candidate === tab);
      }
      for (const panel of document.querySelectorAll<HTMLElement>(
        ".plover-panel",
      )) {
        panel.classList.toggle("active", panel.id === panelId);
      }
      const content = dictionaryDialog?.querySelector<HTMLElement>(
        ".plover-dialog-content",
      );
      if (content) content.scrollTop = 0;
      if (panelId === "plover-panel-entries") {
        void runEntrySearch({ page: ploverEntrySearchPage });
      }
    });
  }

  dictionaryCloseButton?.addEventListener("click", () =>
    androidDictionary?.close(),
  );
  dictionaryDialog?.addEventListener("cancel", (event) => {
    event.preventDefault();
    androidDictionary?.close();
  });
  if (refreshButton) {
    refreshButton.addEventListener("click", async () => {
      if (!strippedPlover.available) {
        setPloverMessage("Stripped Plover is unavailable.");
        return;
      }
      setButtonLoading(refreshButton, true, "Refreshing...");
      try {
        await refreshPloverDictionaries({ force: true });
      } finally {
        setButtonLoading(refreshButton, false, "");
      }
    });
  }
  if (endSoloButton) {
    endSoloButton.addEventListener("click", () => {
      void endSoloDictionaries(endSoloButton);
    });
  }
  if (createDictionaryButton) {
    createDictionaryButton.addEventListener("click", () => {
      void createBlankJsonDictionary(createDictionaryButton);
    });
  }
  if (dictionaryFileInput && dictionaryTypeSelect) {
    dictionaryFileInput.addEventListener("change", () => {
      const inferredType = inferDictionaryImportType(
        dictionaryFileInput.files?.[0],
      );
      if (inferredType) {
        dictionaryTypeSelect.value = inferredType;
      }
    });
  }
  if (uploadButton) {
    uploadButton.addEventListener("click", async () => {
      if (!strippedPlover.available) {
        setPloverMessage("Stripped Plover is unavailable.");
        return;
      }
      const nameInput = document.getElementById(
        "plover-dict-name",
      ) as HTMLInputElement | null;
      const mergeToggle = document.getElementById(
        "plover-dict-merge",
      ) as HTMLInputElement | null;
      const file = dictionaryFileInput?.files?.[0];
      if (!file) {
        setPloverMessage("Select a dictionary file to upload.");
        return;
      }
      const name = (nameInput?.value || "").trim() || file.name;
      const type =
        inferDictionaryImportType(file) ||
        dictionaryTypeSelect?.value ||
        "json";
      setButtonLoading(uploadButton, true, "Uploading...");
      try {
        enqueueAndroidDictionaryImport(name, type, !!mergeToggle?.checked);
        if (dictionaryFileInput) dictionaryFileInput.value = "";
        setPloverMessage("");
      } catch (e) {
        console.log(e);
        setPloverMessage(errorMessage(e, "Failed to upload dictionary."));
      } finally {
        setButtonLoading(uploadButton, false, "");
      }
    });
  }
  if (isDictionaryManagementPage) {
    pollAndroidDictionaryImport("");
  }
  if (entrySearchButton) {
    entrySearchButton.addEventListener("click", () => {
      void runEntrySearch({ page: 1, button: entrySearchButton });
    });
  }
  if (entryPrevButton) {
    entryPrevButton.addEventListener("click", () => {
      if (ploverEntrySearchPage > 1) {
        void runEntrySearch({
          page: ploverEntrySearchPage - 1,
          button: entryPrevButton,
        });
      }
    });
  }
  if (entryNextButton) {
    entryNextButton.addEventListener("click", () => {
      if (ploverEntrySearchHasMore) {
        void runEntrySearch({
          page: ploverEntrySearchPage + 1,
          button: entryNextButton,
        });
      }
    });
  }
  if (lookupStrokeButton) {
    lookupStrokeButton.addEventListener("click", () => {
      void runStrokeLookup(lookupStrokeButton);
    });
  }
  if (lookupTranslationButton) {
    lookupTranslationButton.addEventListener("click", () => {
      void runReverseLookup(lookupTranslationButton);
    });
  }

  const entryHandler = async (
    action: "add" | "update" | "remove",
  ): Promise<void> => {
    if (!strippedPlover.available) {
      setEntryMessage("Stripped Plover is unavailable.");
      return;
    }
    const dictSelect = document.getElementById(
      "plover-entry-dict",
    ) as HTMLSelectElement | null;
    const strokeInput = document.getElementById(
      "plover-entry-stroke",
    ) as HTMLInputElement | null;
    const translationInput = document.getElementById(
      "plover-entry-translation",
    ) as HTMLInputElement | null;
    const stroke = (strokeInput?.value || "").trim();
    const translation = (translationInput?.value || "").trim();
    const name = (dictSelect?.value || "").trim();
    if (!name) {
      setEntryMessage("Select a dictionary to edit entries.");
      return;
    }
    const selectedDict = ploverDictionaries.find(
      (dict) => dict.identifier === name,
    );
    if (selectedDict?.type !== "json") {
      setEntryMessage("Python dictionaries do not expose concrete entries.");
      return;
    }
    if (!stroke) {
      setEntryMessage("Provide a stroke for entry management.");
      return;
    }
    try {
      const params = { name, stroke };
      if (action === "add") {
        if (!translation) {
          setEntryMessage("Provide a translation to add an entry.");
          return;
        }
        const result = await requestAndroidPlover("add_entry_safely", {
          ...params,
          translation,
        });
        if (
          result &&
          typeof result === "object" &&
          "conflict" in result &&
          result.conflict === true
        ) {
          const existing =
            "existing_translation" in result &&
            typeof result.existing_translation === "string"
              ? ` Existing translation: ${result.existing_translation}`
              : "";
          setEntryMessage(`Entry already exists.${existing}`);
          return;
        }
      } else if (action === "update") {
        if (!translation) {
          setEntryMessage("Provide a translation to update an entry.");
          return;
        }
        const lookup = await requestAndroidPlover("search_entries", {
          dictionary: name,
          stroke,
          match: "exact",
          page: 1,
          page_size: 1,
          sort: "alphabetic",
        });
        const expectedTranslation =
          typeof lookup.entries?.[0]?.translation === "string"
            ? lookup.entries[0].translation
            : null;
        if (expectedTranslation === null) {
          setEntryMessage(`Entry not found: ${stroke}`);
          return;
        }
        const result = await requestAndroidPlover("replace_entry", {
          ...params,
          translation,
          expected_translation: expectedTranslation,
        });
        if (
          result &&
          typeof result === "object" &&
          "conflict" in result &&
          result.conflict === true
        ) {
          setEntryMessage(
            "Entry changed before it could be replaced. Refresh and try again.",
          );
          return;
        }
      } else if (action === "remove") {
        await requestAndroidPlover("remove_entry", params);
      }
      setEntryMessage("");
      await refreshPloverDictionaries();
      await runEntrySearch({ page: ploverEntrySearchPage });
    } catch (e) {
      console.log(e);
      setEntryMessage(errorMessage(e, "Entry update failed."));
    }
  };

  if (addButton) {
    addButton.addEventListener("click", () => {
      void entryHandler("add");
    });
  }
  if (updateButton) {
    updateButton.addEventListener("click", () => {
      void entryHandler("update");
    });
  }
  if (removeButton) {
    removeButton.addEventListener("click", () => {
      void entryHandler("remove");
    });
  }
  if (dictSelect) {
    dictSelect.addEventListener("change", () => {
      updateEntryControls();
    });
  }

  void ensurePloverAvailability().then(() => {
    if (!strippedPlover.available) {
      renderPloverDictionaries();
    }
  });

  if (isDictionaryManagementPage && dictionaryDialog) {
    document.body.classList.add(
      "dictionary-management-page",
      "plover-dictionary-open",
    );
    if (typeof dictionaryDialog.show === "function") {
      dictionaryDialog.show();
    } else {
      dictionaryDialog.setAttribute("open", "");
    }
  }
}

if (isDictionaryManagementPage) {
  mountPloverDictionaryUi();
  setupPloverControls();
} else {
  setupImeControls();
  if (!sandboxInputEnabled) {
    setupPloverControls();
  }
}

declare global {
  interface Window {
    handleAndroidInputSnapshot?: (
      snapshot: ImeSnapshot,
      revision?: number,
    ) => void;
    handleAndroidPloverSuggestion?: (
      suggestion: PloverSuggestion | null,
      pending?: boolean,
      revision?: number,
    ) => void;
    syncAndroidDisplayState?: () => void;
    AndroidIme?: AndroidImeBridge;
    AndroidDictionary?: AndroidDictionaryBridge;
    clearPreeditFromAndroid?: (epoch?: number, revision?: number) => void;
    resetHardwareKeyboardStateFromAndroid?: () => void;
    handleAndroidInferenceState?: (state: string, revision?: number) => void;
    handleAndroidInferenceWarmupError?: (
      errorMessage: string,
      revision?: number,
    ) => void;
    handleAndroidPloverResponse?: (
      requestId: number,
      responseBody: string,
      errorMessage: string,
    ) => void;
    handleAndroidPloverPaused?: (paused: boolean, revision?: number) => void;
    handleAndroidEditorModeChanged?: (
      rawOutline: boolean,
      plainText: boolean,
      revision?: number,
    ) => void;
    handleAndroidStenoModeChanged?: (
      enabled: boolean,
      telex: boolean,
      epoch: number,
      revision?: number,
    ) => void;
    handleAndroidTelexAvailability?: (
      ready: boolean,
      revision?: number,
    ) => void;
    handleAndroidTouchUiChanged?: (
      hardwareKeyboardConnected: boolean,
      touchUiVisible: boolean,
      revision?: number,
    ) => void;
    handleAndroidTelexRawChanged?: (rawText: string) => void;
    refreshClipboardSlotsFromAndroid?: () => void;
    handleAndroidClipboardSlot?: (
      slot: number,
      copy: boolean,
      epoch: number,
      selectedText?: string | null,
    ) => void;
    handleAndroidKeyEvent?: (
      action: "keydown" | "keyup",
      key: string,
      code: string,
      repeat: boolean,
      shiftKey: boolean,
      ctrlKey: boolean,
      altKey: boolean,
      metaKey: boolean,
      capsLockActive: boolean,
      epoch: number,
    ) => void;
  }
}

function requestAndroidInference(
  body: string,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!androidIme?.requestInferenceSync) {
    return Promise.reject(new Error("Android IME bridge is unavailable"));
  }
  if (signal?.aborted) {
    return Promise.reject(
      new DOMException("Inference request was aborted", "AbortError"),
    );
  }

  try {
    const requestId = androidInferenceRequestId++;
    const response = JSON.parse(
      androidIme.requestInferenceSync(body, requestId),
    );
    if (response.errorMessage) {
      return Promise.reject(new Error(String(response.errorMessage)));
    }
    const statusCode = Number(response.statusCode ?? 0);
    if (statusCode < 200 || statusCode >= 300) {
      return Promise.reject(
        new Error(
          `Local inference returned status ${statusCode}${
            response.responseBody ? `: ${response.responseBody}` : ""
          }`,
        ),
      );
    }
    return Promise.resolve(JSON.parse(String(response.responseBody ?? "")));
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

function requestAndroidPlover(
  method: string,
  params: unknown,
): Promise<PloverRpcResult> {
  return new Promise<PloverRpcResult>((resolve, reject) => {
    if (!androidPloverBridge) {
      reject(new Error("Android Plover bridge is unavailable"));
      return;
    }
    const requestId = androidPloverRequestId++;
    const timeoutId = window.setTimeout(() => {
      if (!androidPloverPending.delete(requestId)) return;
      reject(new Error("Stripped Plover timed out after 180 seconds."));
    }, ANDROID_PLOVER_REQUEST_TIMEOUT_MS);
    androidPloverPending.set(requestId, { resolve, reject, timeoutId });
    try {
      androidPloverBridge.requestPlover(
        JSON.stringify({ id: requestId, method, params }),
        requestId,
      );
    } catch (error) {
      androidPloverPending.delete(requestId);
      window.clearTimeout(timeoutId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

window.handleAndroidInferenceState = (modelState, revision) => {
  if (!acceptDisplayRevision(revision)) return;
  inferenceModelState = modelState;
  inputEngine.configure(inputContext());
  if (modelState !== "error") {
    inferenceErrorMessage = "";
  }
  updateInferenceStatusUI();
  updateDisplay();
};

window.handleAndroidInferenceWarmupError = (errorMessage, revision) => {
  if (!acceptDisplayRevision(revision)) return;
  inferenceErrorMessage = errorMessage;
  updateDisplay();
};

window.handleAndroidPloverResponse = (
  requestId,
  responseBody,
  errorMessage,
) => {
  const pending = androidPloverPending.get(requestId);
  if (!pending) return;
  androidPloverPending.delete(requestId);
  window.clearTimeout(pending.timeoutId);
  if (errorMessage) {
    pending.reject(new Error(errorMessage));
    return;
  }
  try {
    const response = JSON.parse(responseBody);
    if (response.error) {
      pending.reject(new Error(ploverProtocolErrorMessage(response.error)));
    } else {
      pending.resolve(response.result);
    }
  } catch {
    pending.reject(new Error("Stripped Plover returned invalid JSON"));
  }
};

window.handleAndroidPloverPaused = (paused, revision) => {
  if (!acceptDisplayRevision(revision)) return;
  androidPloverPaused = paused;
  inputEngine.configure(inputContext());
  updatePloverStatusUI();
  updateDisplay();
};

window.handleAndroidStenoModeChanged = (enabled, telex, epoch, revision) => {
  if (!acceptDisplayRevision(revision)) return;
  if (
    sandboxInputEnabled &&
    androidIme?.getInputGeneration &&
    epoch !== androidIme.getInputGeneration()
  )
    return;
  androidStenoModeEnabled = enabled;
  androidTelexModeEnabled = telex;
  androidInputEpoch = epoch;
  inputEngine.configure(inputContext());
  resetHardwareKeyboardState();
  updateDisplay();
};

window.handleAndroidTelexAvailability = (ready, revision) => {
  if (!acceptDisplayRevision(revision)) return;
  androidTelexReady = ready;
  inputEngine.configure(inputContext());
  updateDisplay();
};

window.handleAndroidTouchUiChanged = (
  hardwareKeyboardConnected,
  touchUiVisible,
  revision,
) => {
  if (!acceptDisplayRevision(revision)) return;
  androidHardwareKeyboardConnected = hardwareKeyboardConnected;
  androidTouchUiVisible = touchUiVisible;
  inputEngine.configure(inputContext());
  updateDisplay();
};

window.handleAndroidTelexRawChanged = (rawText) => {
  androidTelexRawText = rawText || "";
  if (androidTouchUiVisible && androidTelexModeEnabled) {
    // Update the Telex raw indicator in place without rebuilding the DOM or
    // re-running keyboard height IPC on every single keystroke.
    touchKeyboardUi?.update({ telexRaw: androidTelexRawText });
  }
};

window.handleAndroidEditorModeChanged = (rawOutline, plainText, revision) => {
  if (!acceptDisplayRevision(revision)) return;
  androidRawOutlineMode = rawOutline;
  androidPlainTextMode = plainText;
  inputEngine.configure(inputContext());
  resetHardwareKeyboardState();
  updateDisplay();
};

function syncAndroidPreedit(candidateDiffPlan: CandidateDiffPlan | null) {
  if (!androidIme?.setPreeditText) return;
  const grammarSections = (candidateDiffPlan?.sections ?? [])
    .slice(0, 2)
    .filter((section) => section.end > section.start)
    .map((section) => {
      const suggestions: string[] = [];
      for (const candidate of candidateDiffPlan?.candidates.slice(1) ?? []) {
        const alternative = candidate.sections.find(
          ({ role }) => role === section.role,
        );
        if (
          alternative?.changes &&
          alternative.text !== section.text &&
          !suggestions.includes(alternative.text)
        ) {
          suggestions.push(alternative.text);
        }
      }
      return {
        start: section.start,
        end: section.end,
        suggestions: suggestions.slice(0, 5),
      };
    });
  androidIme.setPreeditText(
    renderVisibleText(state.islands, state.candidates),
    JSON.stringify(grammarSections),
    androidInputEpoch,
  );
}

function isCompactAndroidSurface(): boolean {
  return (
    document.body.classList.contains("stripped-plover-active") ||
    document.body.classList.contains("android-normal-typing") ||
    document.body.classList.contains("android-telex") ||
    document.body.classList.contains("android-raw-outline")
  );
}

function measureExpandedAndroidKeyboardHeight(
  candidateArea: HTMLElement,
): number | null {
  const toolbar = document.querySelector<HTMLElement>(".ime-toolbar");
  const workbench = document.getElementById("workbench");
  const label = document.querySelector<HTMLElement>(".ime-composition-label");
  const display = document.getElementById("text-display");
  const flow = display?.querySelector<HTMLElement>(".text-display-flow");
  const inferenceError = document.getElementById(
    "inference-error",
  ) as HTMLElement | null;
  if (!toolbar || !workbench || !display || !flow) return null;

  const temporarilyExpand = window.innerHeight <= 110;
  if (temporarilyExpand) document.body.classList.add("measuring-expanded");
  try {
    const candidatesVisible =
      getComputedStyle(candidateArea).display !== "none";
    const workbenchStyle = getComputedStyle(workbench);
    const displayStyle = getComputedStyle(display);
    const verticalPadding =
      parseFloat(workbenchStyle.paddingTop) +
      parseFloat(workbenchStyle.paddingBottom);
    const displayPadding =
      parseFloat(displayStyle.paddingTop) +
      parseFloat(displayStyle.paddingBottom);
    const labelHeight =
      label && getComputedStyle(label).display !== "none"
        ? label.offsetHeight + 4
        : 0;
    const bufferContentHeight = Math.max(32, flow.scrollHeight);
    const inferenceErrorHeight =
      inferenceError && !inferenceError.hidden
        ? inferenceError.offsetHeight + 6
        : 0;
    const candidateHeight = candidatesVisible ? candidateArea.scrollHeight : 0;
    return Math.max(
      112,
      Math.ceil(
        toolbar.offsetHeight +
          (document.getElementById("clipboard-slots")?.offsetHeight ?? 0) +
          verticalPadding +
          labelHeight +
          displayPadding +
          bufferContentHeight +
          inferenceErrorHeight +
          candidateHeight,
      ),
    );
  } finally {
    if (temporarilyExpand) document.body.classList.remove("measuring-expanded");
  }
}

function requestAndroidKeyboardHeight(height: number): void {
  if (!androidIme || height === lastRequestedAndroidKeyboardHeight) return;
  lastRequestedAndroidKeyboardHeight = height;
  androidIme.setKeyboardHeight(height);
}

function syncAndroidKeyboardHeight(candidateArea: HTMLElement) {
  if (!androidIme) return;
  if (pendingHeightSyncFrame !== null) {
    window.cancelAnimationFrame(pendingHeightSyncFrame);
    pendingHeightSyncFrame = null;
  }
  if (androidTouchUiVisible) {
    const measureTouchHeight = () => {
      const toolbar = document.querySelector<HTMLElement>(".ime-toolbar");
      const clip = document.getElementById("clipboard-slots");
      const suggestion = document.getElementById("plover-suggestion");
      const workbench = document.getElementById("workbench");
      const touchEl = document.getElementById("touch-keyboard");
      const clipVisible = clip && getComputedStyle(clip).display !== "none";
      const sugVisible =
        suggestion && getComputedStyle(suggestion).display !== "none";
      let wbHeight = 0;
      if (workbench && getComputedStyle(workbench).display !== "none") {
        // Measure natural content height so a small initial WebView window
        // never crushes #text-display or clips candidate pills.
        const wbStyle = getComputedStyle(workbench);
        const wbPad =
          parseFloat(wbStyle.paddingTop) + parseFloat(wbStyle.paddingBottom);
        const display = document.getElementById("text-display");
        const flow = display?.querySelector<HTMLElement>(".text-display-flow");
        const displayH = display
          ? Math.min(46, Math.max(28, (flow?.scrollHeight ?? 26) + 8))
          : 0;
        const candVisible = getComputedStyle(candidateArea).display !== "none";
        const candH = candVisible ? candidateArea.scrollHeight : 0;
        const errEl = document.getElementById("inference-error");
        const errH = errEl && !errEl.hidden ? errEl.offsetHeight + 4 : 0;
        const naturalWb = wbPad + displayH + candH + errH + 6;
        wbHeight = Math.min(118, Math.max(48, naturalWb));
      }
      const touchHeight =
        touchEl && !touchEl.hidden
          ? Math.max(200, touchEl.scrollHeight, touchEl.offsetHeight)
          : 0;
      return Math.ceil(
        (toolbar?.offsetHeight ?? 34) +
          (clipVisible ? clip.offsetHeight : 0) +
          (sugVisible ? suggestion.offsetHeight : 0) +
          wbHeight +
          touchHeight,
      );
    };
    requestAndroidKeyboardHeight(measureTouchHeight());
    pendingHeightSyncFrame = window.requestAnimationFrame(() => {
      pendingHeightSyncFrame = null;
      if (!androidTouchUiVisible) return;
      requestAndroidKeyboardHeight(measureTouchHeight());
    });
    return;
  }
  if (isCompactAndroidSurface()) {
    const compactHeight =
      48 +
      (document.getElementById("clipboard-slots")?.offsetHeight ?? 0) +
      (document.getElementById("plover-suggestion")?.offsetHeight ?? 0);
    requestAndroidKeyboardHeight(compactHeight);
    return;
  }

  const immediateHeight = measureExpandedAndroidKeyboardHeight(candidateArea);
  if (immediateHeight !== null) {
    requestAndroidKeyboardHeight(immediateHeight);
  }

  pendingHeightSyncFrame = window.requestAnimationFrame(() => {
    pendingHeightSyncFrame = null;
    if (isCompactAndroidSurface()) return;
    const desiredHeight = measureExpandedAndroidKeyboardHeight(candidateArea);
    if (desiredHeight !== null) {
      requestAndroidKeyboardHeight(desiredHeight);
    }
  });
}

window.addEventListener("resize", () => {
  const candidateArea = document.getElementById("candidate-area");
  if (candidateArea) {
    syncAndroidKeyboardHeight(candidateArea);
  }
});

window.clearPreeditFromAndroid = (epoch, revision) => {
  if (!acceptDisplayRevision(revision)) return;
  if (
    sandboxInputEnabled &&
    epoch !== undefined &&
    androidIme?.getInputGeneration &&
    epoch !== androidIme.getInputGeneration()
  )
    return;
  if (epoch !== undefined) androidInputEpoch = epoch;
  if (!sandboxInputEnabled) {
    inputEngine.clear(androidInputEpoch);
    if (strippedPlover.available)
      void requestAndroidPlover("reset_state", {}).catch(console.error);
  } else {
    syncAndroidDisplayState();
  }
};
window.handleAndroidInputSnapshot = renderInputSnapshot;

function renderPloverSuggestionRow(
  suggestion: PloverSuggestion | null,
  pending = false,
): boolean {
  const row = document.getElementById("plover-suggestion");
  if (!row) return false;
  const wasVisible = !row.hidden;
  row.replaceChildren();
  const keepHeightWhileLoading =
    !suggestion &&
    pending &&
    wasVisible &&
    document.body.classList.contains("stripped-plover-active");
  row.hidden = !suggestion && !keepHeightWhileLoading;
  row.classList.toggle("loading", keepHeightWhileLoading);
  if (suggestion) {
    const translation = document.createElement("span");
    translation.className = "plover-suggestion-text";
    translation.textContent = suggestion.translation;
    row.append(translation);
    for (const stroke of suggestion.strokes) {
      const outline = document.createElement("code");
      outline.textContent = stroke;
      row.append(outline);
    }
    row.scrollLeft = 0;
  }
  return true;
}

window.handleAndroidPloverSuggestion = (
  suggestion,
  pending = false,
  revision,
) => {
  if (!acceptDisplayRevision(revision)) return;
  const candidateArea = document.getElementById("candidate-area");
  if (!candidateArea || !renderPloverSuggestionRow(suggestion, pending)) return;
  syncAndroidKeyboardHeight(candidateArea);
};

function syncAndroidDisplayState(): void {
  if (!androidIme || !sandboxInputEnabled) return;
  const liveRevision = androidIme.getDisplayRevision?.();
  if (liveRevision !== undefined && liveRevision > lastAppliedDisplayRevision) {
    lastAppliedDisplayRevision = liveRevision;
  }
  const liveEpoch = androidIme.getInputGeneration?.() ?? androidInputEpoch;
  const rawSnapshot = androidIme.getInputSnapshot?.();
  let parsedSnapshot: ImeSnapshot | null = null;
  if (rawSnapshot) {
    try {
      const candidate = JSON.parse(rawSnapshot) as ImeSnapshot;
      if (candidate.epoch === liveEpoch) {
        parsedSnapshot = candidate;
      }
    } catch {
      parsedSnapshot = null;
    }
  }
  if (parsedSnapshot) {
    applyInputSnapshotFields(parsedSnapshot);
  } else {
    state.islands = [{ type: "vietnamese", value: "" }];
    state.candidates = [];
    piecemealCursorIndex = null;
    sandboxClipboardSlots = null;
  }
  // Always overlay live native flags so a cold or not-yet-refreshed snapshot
  // can never revert mode, pause, or readiness state.
  androidInputEpoch = liveEpoch;
  if (typeof androidIme.getEditorSessionId === "function") {
    androidEditorSessionId = androidIme.getEditorSessionId();
  }
  androidStenoModeEnabled =
    androidIme.isStenoModeEnabled?.() ?? androidStenoModeEnabled;
  androidTelexModeEnabled =
    androidIme.isTelexModeEnabled?.() ?? androidTelexModeEnabled;
  androidTelexReady = androidIme.isTelexReady?.() ?? androidTelexReady;
  androidRawOutlineMode =
    androidIme.isRawOutlineMode?.() ?? androidRawOutlineMode;
  androidPlainTextMode = androidIme.isPlainTextMode?.() ?? androidPlainTextMode;
  androidPloverPaused = androidIme.isPloverPaused?.() ?? androidPloverPaused;
  if (typeof androidIme.isHardwareKeyboardConnected === "function") {
    androidHardwareKeyboardConnected = androidIme.isHardwareKeyboardConnected();
  }
  if (typeof androidIme.isTouchUiVisible === "function") {
    androidTouchUiVisible = androidIme.isTouchUiVisible();
  }
  if (typeof androidIme.getTelexRawText === "function") {
    androidTelexRawText = androidIme.getTelexRawText();
  }
  inferenceModelState = androidIme.getInferenceModelState();
  if (!parsedSnapshot) {
    inferenceErrorMessage = androidIme.getInferenceModelError();
  }
  if (typeof androidIme.isPloverEnabled === "function") {
    strippedPlover.enabled = androidIme.isPloverEnabled();
  }
  strippedPlover.available = androidIme.hasPloverConfiguration();

  const rawSuggestion = androidIme.getPloverSuggestion?.();
  let parsedSuggestion: PloverSuggestion | null = null;
  if (rawSuggestion) {
    try {
      parsedSuggestion = JSON.parse(rawSuggestion) as PloverSuggestion | null;
    } catch {
      parsedSuggestion = null;
    }
  }
  renderPloverSuggestionRow(parsedSuggestion, false);
  updatePloverStatusUI();
  updateDisplay();
}

window.syncAndroidDisplayState = syncAndroidDisplayState;

window.resetHardwareKeyboardStateFromAndroid = resetHardwareKeyboardState;

window.refreshClipboardSlotsFromAndroid = () => {
  sandboxClipboardSlots = null;
  updateDisplay();
};

window.handleAndroidClipboardSlot = (slot, copy, epoch, selectedText) => {
  if (
    epoch !== androidInputEpoch ||
    !isClipboardMode() ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot > 9
  )
    return;
  resetHardwareKeyboardState();
  enqueueCompositionOperation(() =>
    copy ? copyClipboardSlot(slot, selectedText) : pasteClipboardSlot(slot),
  );
};

window.handleAndroidKeyEvent = (
  action,
  key,
  code,
  repeat,
  shiftKey,
  ctrlKey,
  altKey,
  metaKey,
  capsLockActive,
  epoch,
) => {
  if (epoch !== androidInputEpoch) return;
  keyboardCapsLockActive = capsLockActive;
  document.dispatchEvent(
    new KeyboardEvent(action, {
      key,
      code,
      repeat,
      shiftKey,
      ctrlKey,
      altKey,
      metaKey,
      bubbles: true,
      cancelable: true,
    }),
  );
};

if (!isDictionaryManagementPage) {
  try {
    const legacy = window.localStorage.getItem(SLOT_STORAGE_KEY);
    if (legacy && androidIme?.migrateClipboardSlots?.(legacy)) {
      window.localStorage.removeItem(SLOT_STORAGE_KEY);
    }
  } catch {
    /* Native slots still work when WebView storage is unavailable. */
  }
  clipboardUi = mountClipboardSlots({
    paste: (slot) =>
      enqueueCompositionOperation(() => pasteClipboardSlot(slot)),
    message: (text) => androidIme?.showClipboardMessage?.(text),
  });
  const touchContainer = document.getElementById("touch-keyboard");
  if (touchContainer) {
    touchKeyboardUi = mountTouchKeyboard(touchContainer, {
      onV7Code: (code, mode, capsLock, capitalize) => {
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.appendV7Code(code, { mode, capsLock, capitalize });
      },
      onConvertLastTwoToDictionary: () => {
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.convertLastTwoV7ToDictionary();
      },
      onChord: (stroke, capsLock) => {
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.chord(stroke, capsLock);
      },
      onOneShotPlover: (stroke, capsLock) => {
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.oneShotPlover(stroke, capsLock);
      },
      onAppendCapital: (text) => {
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.appendCapital(text);
      },
      onSetPloverEnabled: (enabled) => {
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.setPloverEnabled(enabled);
      },
      onSetPiecemealCursor: (index) => {
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.setPiecemealCursor(index);
      },
      onSetPendingCapitalization: (pending) => {
        pendingCapitalizationState = pending;
        if (!sandboxInputEnabled) inputEngine.configure(inputContext());
        void inputEngine.setPendingCapitalization(pending);
      },
      onSetInputMode: (mode) => {
        if (typeof androidIme?.setInputMode === "function") {
          androidIme.setInputMode(mode, currentTouchSessionId());
        } else {
          androidStenoModeEnabled = mode === "v7_plover";
          androidTelexModeEnabled = mode === "telex";
          inputEngine.configure(inputContext());
          updateDisplay();
        }
      },
      onFinishPreedit: (insertSpace) => {
        androidIme?.finishPreedit?.(insertSpace, currentTouchSessionId());
      },
      onEnter: () => {
        if (typeof androidIme?.sendTouchEnter === "function") {
          androidIme.sendTouchEnter(currentTouchSessionId());
        } else {
          void inputEngine.key({
            action: "keydown",
            key: "Enter",
            code: "Enter",
            repeat: false,
            shiftKey: false,
            ctrlKey: false,
            altKey: false,
            metaKey: false,
            capsLock: false,
            epoch: androidInputEpoch,
          });
        }
      },
      onTelexKey: (key) =>
        androidIme?.sendTouchTelexKey?.(key, currentTouchSessionId()),
      onTelexBackspace: () =>
        androidIme?.sendTouchTelexBackspace?.(currentTouchSessionId()),
      onTelexRawEscape: () =>
        androidIme?.sendTouchTelexRawEscape?.(currentTouchSessionId()),
      onNormalText: (text) =>
        androidIme?.sendTouchNormalText?.(text, currentTouchSessionId()),
      onNormalBackspace: () =>
        androidIme?.sendTouchNormalBackspace?.(currentTouchSessionId()),
      onExecuteCommand: (command, repeat) =>
        androidIme?.executeTouchCommand?.(
          command,
          repeat,
          currentTouchSessionId(),
        ),
      onClipboard: (slot, copy) => {
        if (copy) void copyClipboardSlot(slot);
        else void pasteClipboardSlot(slot);
      },
      onOpenPloverCommand: (command) =>
        androidIme?.openPloverCommand?.(command),
      onCollapseToHardware: () => {
        if (typeof androidIme?.setTouchUiVisible === "function") {
          androidIme.setTouchUiVisible(false);
        } else {
          androidTouchUiVisible = false;
          updateDisplay();
        }
      },
      onLayoutChanged: () => {
        const candidateArea = document.getElementById("candidate-area");
        if (candidateArea) syncAndroidKeyboardHeight(candidateArea);
      },
      onShowMessage: (text) => androidIme?.showClipboardMessage?.(text),
      onHaptic: (kind) => androidIme?.performTouchHaptic?.(kind),
    });
  }
  if (sandboxInputEnabled) {
    syncAndroidDisplayState();
  } else {
    if (androidIme) {
      updateInferenceStatusUI();
    }
    updateDisplay();
  }
}
