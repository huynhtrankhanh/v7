package com.huynhtrankhanh.v7ime;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.content.pm.ApplicationInfo;
import android.inputmethodservice.InputMethodService;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.SuggestionSpan;
import android.util.Log;
import android.view.HapticFeedbackConstants;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.ExtractedText;
import android.view.inputmethod.ExtractedTextRequest;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.SurroundingText;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

public class V7ImeService extends InputMethodService {
    private static final String LOG_TAG = "V7Ime";
    private static final GenerationOwnership<V7ImeService> SERVICE_OWNERSHIP =
            new GenerationOwnership<>();
    private static final int DEFAULT_KEYBOARD_HEIGHT_DP = 160;
    private static final int MIN_KEYBOARD_HEIGHT_DP = 48;

    private final ExecutorService inferenceExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService telexExecutor = Executors.newSingleThreadExecutor();
    private final KeyboardVisibilityController keyboardVisibilityController =
            new KeyboardVisibilityController();
    private final HardwareKeyActionResolver hardwareKeyActionResolver =
            new HardwareKeyActionResolver();
    private final TelexHardwareKeyPolicy telexHardwareKeyPolicy =
            new TelexHardwareKeyPolicy();
    private final HardwareKeyCapturePolicy hardwareKeyCapturePolicy =
            new HardwareKeyCapturePolicy();
    private final HardwareKeyPressOwnership hardwareKeyPressOwnership =
            new HardwareKeyPressOwnership();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger displayRevision = new AtomicInteger();
    private volatile String ploverSuggestion = "null";
    private volatile boolean ploverSuggestionPending;
    private final PloverStrokeSuggestions ploverStrokeSuggestions = new PloverStrokeSuggestions(
            mainHandler, this::getCurrentInputConnection,
            (body, reply) -> BundledStrippedPloverRuntime.get(this).request(body, reply),
            (suggestion, pending) -> {
                ploverSuggestion = suggestion;
                ploverSuggestionPending = pending;
                int revision = displayRevision.incrementAndGet();
                evaluateJavascript("window.handleAndroidPloverSuggestion"
                        + " && window.handleAndroidPloverSuggestion("
                        + suggestion + "," + pending + "," + revision + ")");
            });
    private volatile boolean ploverEnabled;
    private volatile boolean ploverPaused;
    private boolean suggestionEditor;
    private boolean suggestionViewStarted;
    private SharedPreferences clipboardPreferences;
    private final Runnable refreshClipboardSlots = () -> dispatchInputCommand("refresh");
    private final SharedPreferences.OnSharedPreferenceChangeListener clipboardListener =
            (preferences, key) -> {
                mainHandler.removeCallbacks(refreshClipboardSlots);
                mainHandler.post(refreshClipboardSlots);
            };
    private FrameLayout inputContainer;
    private volatile WebView webView;
    private boolean inferenceWarmupScheduled = false;
    private String preeditText = "";
    private InputConnection preeditConnection;
    private int preeditRetryCount;
    private boolean pendingComposingFinish;
    private InputConnection pendingCommitConnection;
    private boolean pendingCommitNeedsFinish;
    private String pendingCommitPreedit;
    private final Deque<String> pendingCommitSuffixes = new ArrayDeque<>();
    private final Runnable retryPreedit = this::retryPendingPreedit;
    private String preeditGrammarSectionsJson = "[]";
    private final TelexPreeditState telexPreeditState = new TelexPreeditState();
    private final Deque<Integer> pendingPreeditLengths = new ArrayDeque<>();
    private int pendingPreeditBaseLength;
    // Keep distinct owned positions for this editor. A delayed notification
    // must remain recognizable even after many later composing updates.
    private final Set<Integer> preeditCaretHistory = new HashSet<>();
    private int preeditStart = -1;
    private final AtomicInteger inputGeneration = new AtomicInteger();
    private final AtomicInteger editorSessionId = new AtomicInteger(1);
    private final GenerationOwnership<WebView> inputViewOwnership =
            new GenerationOwnership<>();
    private int inputViewGeneration;
    private int serviceGeneration;
    private final AtomicInteger latestInferenceRequestId = new AtomicInteger(-1);
    // The native engine is process-wide, so retain its readiness across IME
    // service recreation and keyboard switching. Android can still reclaim
    // the process (and the memory-mapped model) when it is no longer relevant.
    private static volatile String inferenceModelId = "";
    private static volatile String inferenceModelState = "not_loaded";
    private static volatile String inferenceModelError = "";
    private String lastKeyEventSignature = "";
    private String lastNativeTelexEventSignature = "";
    private boolean enterActionDispatched = false;
    private volatile HardwareInputMode hardwareInputMode =
            HardwareInputMode.V7_PLOVER;
    private volatile boolean telexHasPreedit = false;
    private volatile boolean rawOutlineMode = false;
    private TelexJavaScriptSandbox telexSandbox;
    private ImeJavaScriptSandbox inputSandbox;
    private final ExecutorService inputSandboxExecutor = Executors.newSingleThreadExecutor();
    private final Deque<JSONObject> pendingInputCommands = new ArrayDeque<>();
    private volatile String inputSnapshot = "";
    private volatile String appliedPreeditSnapshot = "";
    private int applyPacketDepth;
    private String deferredWebViewSnapshot;
    private final Runnable refreshInputState = () -> dispatchInputCommand("refresh");
    private final TelexRawBuffer nativeTelexRaw = new TelexRawBuffer();
    private final List<String> nativeTelexActions = new ArrayList<>();
    private boolean telexSandboxSynced = true;
    private String nativeTelexRendered = "";
    private int pendingTelexDeadAccent;

    private final BundledStrippedPloverRuntime.StateListener ploverStateListener =
            paused -> {
                if (SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) {
                    ploverPaused = paused;
                    updatePloverSuggestions();
                    if (inputSandbox != null && inputSandbox.isReady()) {
                        dispatchInputCommand("refresh");
                    } else {
                        int revision = displayRevision.incrementAndGet();
                        scheduleInputStateRefresh();
                        evaluateJavascript(
                                "window.handleAndroidPloverPaused"
                                        + " && window.handleAndroidPloverPaused("
                                        + paused
                                        + ","
                                        + revision
                                        + ")"
                        );
                    }
                }
            };
    private final BundledStrippedPloverRuntime.EventListener ploverEventListener =
            event -> {
                if (SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) {
                    handlePloverEvent(event);
                }
            };

    @Override
    public void onCreate() {
        super.onCreate();
        clipboardPreferences = new ClipboardSlotStore(this).preferences();
        clipboardPreferences.registerOnSharedPreferenceChangeListener(clipboardListener);
        telexSandbox = new TelexJavaScriptSandbox(this);
        warmTelexSandbox();
        inputSandbox = new ImeJavaScriptSandbox(this);
        warmInputSandbox();
        serviceGeneration = SERVICE_OWNERSHIP.claim(this);
        rememberKeyboardConfiguration(getResources().getConfiguration());
        BundledStrippedPloverRuntime runtime =
                BundledStrippedPloverRuntime.get(this);
        runtime.addStateListener(ploverStateListener);
        runtime.addEventListener(ploverEventListener);
    }

    @Override
    public View onCreateInputView() {
        if (inputContainer != null) {
            BundledStrippedPloverRuntime.get(this).detachFrom(inputContainer);
        }
        if (webView != null) {
            inputViewOwnership.release(webView, inputViewGeneration);
            webView.stopLoading();
            webView.removeJavascriptInterface("AndroidIme");
            webView.destroy();
        }
        inputContainer = new FrameLayout(this);
        int initialHeightDp = keyboardVisibilityController.shouldShowTouchUi()
                ? 360
                : DEFAULT_KEYBOARD_HEIGHT_DP;
        int initialHeightPx = dpToPx(initialHeightDp);
        inputContainer.setLayoutParams(new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                initialHeightPx
        ));
        inputContainer.setMinimumHeight(initialHeightPx);
        webView = new ImeWebView();
        int viewGeneration = inputViewOwnership.claim(webView);
        inputViewGeneration = viewGeneration;
        inputContainer.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));
        BundledStrippedPloverRuntime.get(this).attachTo(inputContainer);
        configureWebView(webView, viewGeneration);
        webView.loadUrl("file:///android_asset/ime.html");
        warmInferenceModel();
        return inputContainer;
    }

    @Override
    public void onStartInputView(EditorInfo info, boolean restarting) {
        super.onStartInputView(info, restarting);
        suggestionViewStarted = true;
        updatePloverSuggestions();
        resetHardwareInputState();
        if (inputContainer != null) {
            BundledStrippedPloverRuntime.get(this).attachTo(inputContainer);
        }
    }

    @Override
    public void onFinishInputView(boolean finishingInput) {
        suggestionViewStarted = false;
        updatePloverSuggestions();
        resetHardwareInputState();
        if (inputContainer != null) {
            BundledStrippedPloverRuntime.get(this).detachFrom(inputContainer);
        }
        // The framework's default false case calls finishComposingText. A
        // temporary view hide/rebuild must keep the editor region and our
        // buffer together; otherwise the next preedit appends a second copy.
        // Editor completion is handled by onFinishInput/finishCurrentPreedit.
        if (finishingInput || preeditText.isEmpty()) {
            super.onFinishInputView(finishingInput);
        }
    }

    @Override
    public boolean onEvaluateInputViewShown() {
        super.onEvaluateInputViewShown();
        return true;
    }

    @Override
    public boolean onShowInputRequested(int flags, boolean configChange) {
        boolean platformDecision = super.onShowInputRequested(flags, configChange);
        return platformDecision || keyboardVisibilityController.shouldAllowInputView();
    }

    @Override
    public void onStartInput(EditorInfo attribute, boolean restarting) {
        suggestionEditor = allowsPloverSuggestions(attribute);
        if (!suggestionEditor) {
            ploverStrokeSuggestions.update(false);
        }
        PloverCommandEditorMode.Mode editorMode =
                PloverCommandEditorMode.fromPrivateImeOptions(
                        attribute == null ? null : attribute.privateImeOptions
                );
        rawOutlineMode = editorMode == PloverCommandEditorMode.Mode.RAW_OUTLINE;
        if (inputContainer != null) {
            BundledStrippedPloverRuntime.get(this).attachTo(inputContainer);
        }
        editorSessionId.incrementAndGet();
        clearPreeditSession();
        preeditCaretHistory.clear();
        preeditStart = attribute == null ? -1
                : Math.min(attribute.initialSelStart, attribute.initialSelEnd);
        resetHardwareInputState();
        keyboardVisibilityController.startInput();
        super.onStartInput(attribute, restarting);
        publishEditorModeState();
        updatePloverSuggestions();
    }

    @Override
    public void onFinishInput() {
        suggestionEditor = false;
        updatePloverSuggestions();
        rawOutlineMode = false;
        editorSessionId.incrementAndGet();
        clearPreeditSession();
        publishEditorModeState();
        resetHardwareInputState();
        keyboardVisibilityController.finishInput();
        super.onFinishInput();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        boolean wasHardwareConnected =
                keyboardVisibilityController.isHardwareKeyboardConnected();
        boolean wasTouchVisible =
                keyboardVisibilityController.shouldShowTouchUi();
        boolean recoverInputView = keyboardVisibilityController.onConfigurationChanged(
                newConfig.keyboard,
                newConfig.keyboardHidden,
                newConfig.hardKeyboardHidden
        );
        super.onConfigurationChanged(newConfig);
        if (wasHardwareConnected != keyboardVisibilityController.isHardwareKeyboardConnected()
                || wasTouchVisible != keyboardVisibilityController.shouldShowTouchUi()) {
            publishTouchUiState();
        }
        if (!recoverInputView) {
            return;
        }

        long recoveryGeneration = keyboardVisibilityController.beginRecovery();
        if (recoveryGeneration == KeyboardVisibilityController.NO_RECOVERY) {
            return;
        }
        mainHandler.post(() -> restoreInputView(recoveryGeneration));
    }

    @Override
    public void onUpdateSelection(
            int oldSelStart,
            int oldSelEnd,
            int newSelStart,
            int newSelEnd,
            int candidatesStart,
            int candidatesEnd) {
        super.onUpdateSelection(
                oldSelStart,
                oldSelEnd,
                newSelStart,
                newSelEnd,
                candidatesStart,
                candidatesEnd
        );
        updatePloverSuggestions();
        if (preeditText.isEmpty()) {
            pendingPreeditLengths.clear();
            ExtractedText live = readEditorSelection();
            preeditStart = live != null ? live.startOffset
                    + Math.min(live.selectionStart, live.selectionEnd)
                    : Math.min(newSelStart, newSelEnd);
            return;
        }

        if (isExpectedPreeditChangedSelection(
                oldSelStart,
                oldSelEnd,
                newSelStart,
                newSelEnd,
                candidatesStart,
                candidatesEnd)) {
            return;
        }
        if (oldSelStart == newSelStart
                && oldSelEnd == newSelEnd
                && !pendingPreeditLengths.isEmpty()) {
            return;
        }
        pendingPreeditLengths.clear();

        if (oldSelStart != newSelStart || oldSelEnd != newSelEnd) {
            // Discard any unwritten pending Telex text so an external cursor or
            // selection move never overwrites the editor's new selection.
            takePendingTelexText(inputGeneration.get());
            clearPreeditSession();
            preeditStart = Math.min(newSelStart, newSelEnd);
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (dispatchHardwareKeyEvent(event)) {
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (dispatchHardwareKeyEvent(event)) {
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    @Override
    public void onDestroy() {
        suggestionEditor = false;
        updatePloverSuggestions();
        if (clipboardPreferences != null) {
            clipboardPreferences.unregisterOnSharedPreferenceChangeListener(clipboardListener);
        }
        SERVICE_OWNERSHIP.release(this, serviceGeneration);
        keyboardVisibilityController.finishInput();
        mainHandler.removeCallbacksAndMessages(null);
        inferenceExecutor.shutdownNow();
        telexExecutor.shutdownNow();
        inputSandboxExecutor.shutdownNow();
        pendingInputCommands.clear();
        if (inputSandbox != null) inputSandbox.close();
        if (telexSandbox != null) telexSandbox.close();
        BundledStrippedPloverRuntime runtime =
                BundledStrippedPloverRuntime.get(this);
        runtime.removeStateListener(ploverStateListener);
        runtime.removeEventListener(ploverEventListener);
        if (inputContainer != null) {
            BundledStrippedPloverRuntime.get(this).detachFrom(inputContainer);
            inputContainer = null;
        }
        if (webView != null) {
            inputViewOwnership.release(webView, inputViewGeneration);
            webView.stopLoading();
            webView.removeJavascriptInterface("AndroidIme");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private void rememberKeyboardConfiguration(Configuration configuration) {
        keyboardVisibilityController.initializeConfiguration(
                configuration.keyboard,
                configuration.keyboardHidden,
                configuration.hardKeyboardHidden
        );
    }

    private void restoreInputView(long recoveryGeneration) {
        if (!keyboardVisibilityController.shouldRunRecovery(recoveryGeneration)) {
            return;
        }
        updateInputViewShown();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            requestShowSelf(InputMethodManager.SHOW_IMPLICIT);
        } else {
            showWindow(true);
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void configureWebView(WebView view, int viewGeneration) {
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(false);
        settings.setTextZoom(100);
        view.setVerticalScrollBarEnabled(false);
        view.setHorizontalScrollBarEnabled(false);
        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView finishedView, String url) {
                super.onPageFinished(finishedView, url);
                if (inputViewOwnership.isCurrent(finishedView, viewGeneration)) {
                    syncWebViewDisplay();
                }
            }
        });
        view.setWebChromeClient(new WebChromeClient());
        view.addJavascriptInterface(
                new AndroidBridge(view, viewGeneration),
                "AndroidIme"
        );
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);
        view.requestFocus();
        boolean debuggable = (getApplicationInfo().flags
                & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(debuggable);
    }

    private boolean dispatchHardwareKeyEvent(KeyEvent event) {
        boolean effectiveTelex = isEffectiveTelexMode();
        if (PloverCommandFocusState.shouldPassHardwareKeyToActivity(event)) {
            resetHardwareInputState();
            return false;
        }
        HardwareKeyActionResolver.Action hardwareAction =
                hardwareKeyActionResolver.resolve(
                        isV7PloverMode() || rawOutlineMode,
                        event.getKeyCode(),
                        event.getAction(),
                        event.getRepeatCount()
                );
        if (hardwareAction != HardwareKeyActionResolver.Action.PASS_THROUGH) {
            boolean handled = dispatchModeKeyAction(event, hardwareAction);
            if (HardwareEditorKeyPolicy.isModifier(event.getKeyCode())) {
                return forwardHardwareKeyToEditor(event);
            }
            return handled;
        }
        HardwareKeyPressOwnership.Claim keyClaim =
                hardwareKeyPressOwnership.get(event.getKeyCode());
        if (event.getAction() == KeyEvent.ACTION_UP && keyClaim != null) {
            hardwareKeyPressOwnership.release(event.getKeyCode());
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.FORWARDED) {
                return forwardHardwareKeyToEditor(event);
            }
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.EDITOR) {
                return false;
            }
            if (!keyClaim.belongsTo(inputGeneration.get())) return true;
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.CLIPBOARD) return true;
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.NATIVE) {
                return dispatchNativeTelexKey(event);
            }
            return dispatchPhysicalKeyToSandbox("keyup", event);
        }
        if (event.getAction() == KeyEvent.ACTION_DOWN
                && event.getRepeatCount() > 0 && keyClaim != null) {
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.FORWARDED) {
                return forwardHardwareKeyToEditor(event);
            }
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.EDITOR) {
                return false;
            }
            if (!keyClaim.belongsTo(inputGeneration.get())) return true;
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.CLIPBOARD) return true;
            if (keyClaim.owner == HardwareKeyPressOwnership.Owner.NATIVE) {
                boolean handled = dispatchNativeTelexKey(event);
                if (!handled) {
                    hardwareKeyPressOwnership.transfer(
                            event.getKeyCode(),
                            HardwareKeyPressOwnership.Owner.EDITOR,
                            inputGeneration.get());
                } else {
                    hardwareKeyPressOwnership.refresh(
                            event.getKeyCode(),
                            keyClaim,
                            inputGeneration.get());
                }
                return handled;
            }
            return dispatchPhysicalKeyToSandbox("keydown", event);
        }
        if (HardwareEditorKeyPolicy.isModifier(event.getKeyCode())
                || HardwareEditorKeyPolicy.isSelectionNavigation(event)) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                // Finish before the editor changes its selection. A later
                // composing update must never replace the selected host text.
                if (HardwareEditorKeyPolicy.isSelectionNavigation(event)) {
                    finishCurrentPreedit();
                }
                hardwareKeyPressOwnership.claim(event.getKeyCode(),
                        HardwareKeyPressOwnership.Owner.FORWARDED, inputGeneration.get());
            }
            return forwardHardwareKeyToEditor(event);
        }
        if (hardwareInputMode == HardwareInputMode.NORMAL && !rawOutlineMode) {
            if (event.getAction() == KeyEvent.ACTION_DOWN
                    && isModifierKey(event.getKeyCode())) {
                hardwareKeyPressOwnership.claim(
                        event.getKeyCode(),
                        HardwareKeyPressOwnership.Owner.EDITOR,
                        inputGeneration.get());
            }
            return false;
        }
        boolean captureModifiedPrintable =
                hardwareKeyCapturePolicy.capturesModifiedPrintable(
                        effectiveTelex,
                        event.getUnicodeChar(),
                        event.isAltPressed(),
                        event.isMetaPressed());
        boolean captureClipboardSlot = hardwareKeyCapturePolicy.capturesClipboardSlot(
                event, isV7PloverMode() && !rawOutlineMode);
        if (captureClipboardSlot) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                hardwareKeyPressOwnership.claim(event.getKeyCode(),
                        HardwareKeyPressOwnership.Owner.CLIPBOARD, inputGeneration.get());
                if (event.getRepeatCount() == 0) {
                    String signature = "clipboard-key:" + event.getKeyCode() + ":" + event.getEventTime();
                    if (signature.equals(lastKeyEventSignature)) return true;
                    lastKeyEventSignature = signature;
                    int base = event.getKeyCode() >= KeyEvent.KEYCODE_NUMPAD_0
                            ? KeyEvent.KEYCODE_NUMPAD_0 : KeyEvent.KEYCODE_0;
                    InputConnection connection = getCurrentInputConnection();
                    CharSequence selected = event.isAltPressed() && connection != null
                            ? connection.getSelectedText(0) : null;
                    try {
                        dispatchInputCommand(new JSONObject().put("type", "clipboard")
                                .put("slot", event.getKeyCode() - base)
                                .put("copy", event.isAltPressed())
                                .put("selected", selected == null ? JSONObject.NULL : selected.toString())
                                .put("epoch", inputGeneration.get()));
                    } catch (JSONException error) {
                        Log.e(LOG_TAG, "Unable to encode clipboard input", error);
                    }
                }
            }
            return true;
        }
        if (isOsPassthroughModifierKey(event.getKeyCode())
                || (!captureModifiedPrintable && !captureClipboardSlot
                        && (event.isCtrlPressed()
                                || event.isAltPressed()
                                || event.isMetaPressed()))) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                if (!isModifierKey(event.getKeyCode()) && hasActiveComposition()) {
                    finishCurrentPreedit();
                }
                hardwareKeyPressOwnership.claim(
                        event.getKeyCode(),
                        HardwareKeyPressOwnership.Owner.EDITOR,
                        inputGeneration.get());
            }
            return false;
        }
        if (HardwareEditorKeyPolicy.isNavigationOrForwardDelete(event.getKeyCode())) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                if (hasActiveComposition()) {
                    finishCurrentPreedit();
                }
                hardwareKeyPressOwnership.claim(
                        event.getKeyCode(),
                        HardwareKeyPressOwnership.Owner.EDITOR,
                        inputGeneration.get());
            }
            return false;
        }
        TelexHardwareKeyPolicy.Route telexRoute = effectiveTelex
                ? telexHardwareKeyPolicy.resolve(
                        event.getKeyCode(),
                        telexHasPreedit,
                        pendingTelexDeadAccent != 0)
                : TelexHardwareKeyPolicy.Route.WEB_PREEDIT;
        if (telexRoute == TelexHardwareKeyPolicy.Route.EDITOR) {
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                hardwareKeyPressOwnership.claim(
                        event.getKeyCode(),
                        HardwareKeyPressOwnership.Owner.EDITOR,
                        inputGeneration.get());
            }
            return false;
        }
        if (effectiveTelex) {
            boolean handled = dispatchNativeTelexKey(event);
            if (event.getAction() == KeyEvent.ACTION_DOWN) {
                hardwareKeyPressOwnership.claim(
                        event.getKeyCode(),
                        handled
                                ? HardwareKeyPressOwnership.Owner.NATIVE
                                : HardwareKeyPressOwnership.Owner.EDITOR,
                        inputGeneration.get());
            }
            return handled;
        }
        if (isEnterKey(event.getKeyCode())) {
            return dispatchEnterKey(event);
        }
        String action = event.getAction() == KeyEvent.ACTION_UP
                ? "keyup"
                : "keydown";
        boolean captured = dispatchPhysicalKeyToSandbox(action, event);
        if (captured && event.getAction() == KeyEvent.ACTION_DOWN) {
            hardwareKeyPressOwnership.claim(
                    event.getKeyCode(),
                    HardwareKeyPressOwnership.Owner.SANDBOX,
                    inputGeneration.get());
        }
        return captured;
    }

    private boolean forwardHardwareKeyToEditor(KeyEvent event) {
        String signature = "editor-key:" + event.getAction() + ":"
                + event.getKeyCode() + ":" + event.getEventTime();
        if (signature.equals(lastKeyEventSignature)) return true;
        lastKeyEventSignature = signature;
        InputConnection connection = getCurrentInputConnection();
        return connection != null && connection.sendKeyEvent(event);
    }

    private boolean dispatchNativeTelexKey(KeyEvent event) {
        String signature = "telex-key:" + event.getAction() + ":"
                + event.getKeyCode() + ":" + event.getEventTime();
        if (signature.equals(lastNativeTelexEventSignature)) return true;
        lastNativeTelexEventSignature = signature;
        if (event.getAction() == KeyEvent.ACTION_UP) {
            return telexHardwareKeyPolicy.dispatchKeyUpToEditor(
                    event.getKeyCode())
                    ? dispatchEnterKey(event)
                    : true;
        }
        int keyCode = event.getKeyCode();
        if (keyCode == KeyEvent.KEYCODE_SHIFT_LEFT
                || keyCode == KeyEvent.KEYCODE_SHIFT_RIGHT
                || keyCode == KeyEvent.KEYCODE_CAPS_LOCK) return true;
        if (isEnterKey(keyCode)) {
            flushPendingTelexDeadAccent();
            finishCurrentPreedit();
            return dispatchEnterKey(event);
        }
        if (keyCode == KeyEvent.KEYCODE_DEL) {
            if (pendingTelexDeadAccent != 0) {
                pendingTelexDeadAccent = 0;
                return true;
            }
            if (!telexHasPreedit && nativeTelexRaw.isEmpty()) return false;
            return handleNativeTelexBackspace();
        }
        int unicode = event.getUnicodeChar();
        if ((unicode & KeyCharacterMap.COMBINING_ACCENT) != 0) {
            pendingTelexDeadAccent = unicode
                    & KeyCharacterMap.COMBINING_ACCENT_MASK;
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_TAB) {
            flushPendingTelexDeadAccent();
            commitNativeTelexResult(nativeTelexRendered, "\t");
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_SPACE) {
            boolean hadDeadAccent = pendingTelexDeadAccent != 0;
            flushPendingTelexDeadAccent();
            if (hadDeadAccent) return true;
            return handleNativeTelexKey(" ");
        }
        String key = getNativeTelexKey(event, unicode);
        if (key.codePointCount(0, key.length()) == 1) {
            return handleNativeTelexKey(key);
        }
        return false;
    }

    private boolean handleNativeTelexKey(String key) {
        TelexJavaScriptSandbox.StepResult result = null;
        if (telexSandbox != null && telexSandbox.isReady()) {
            if (!telexSandboxSynced) {
                List<String> replay = new ArrayList<>(nativeTelexActions);
                replay.add(key);
                result = telexSandbox.replayActionsIfReady(encodeTelexActions(replay));
                if (result != null) telexSandboxSynced = true;
            } else {
                result = telexSandbox.stepKeyIfReady(key);
            }
        }
        if (result == null) {
            telexSandboxSynced = false;
            publishTelexAvailability();
            warmTelexSandbox();
            int cp = key.codePointAt(0);
            boolean staysInFallbackWord = Character.isLetter(cp)
                    || Character.isDigit(cp)
                    || "[".equals(key)
                    || "]".equals(key)
                    || "{".equals(key)
                    || "}".equals(key);
            if (!staysInFallbackWord) {
                commitNativeTelexResult(nativeTelexRaw.text(), key);
            } else {
                nativeTelexRaw.append(key);
                nativeTelexActions.add(key);
                applyNativeTelexPreedit(nativeTelexRaw.text());
            }
            return true;
        }
        if (result.terminated) {
            commitNativeTelexResult(result.committedWord, result.committedSuffix);
        } else {
            nativeTelexRaw.append(key);
            nativeTelexActions.add(key);
            applyNativeTelexPreedit(result.preedit);
        }
        return true;
    }

    private boolean handleNativeTelexBackspace() {
        TelexJavaScriptSandbox.StepResult result = null;
        if (telexSandbox != null && telexSandbox.isReady()) {
            if (!telexSandboxSynced) {
                List<String> replay = new ArrayList<>(nativeTelexActions);
                replay.add(null);
                result = telexSandbox.replayActionsIfReady(encodeTelexActions(replay));
                if (result != null) telexSandboxSynced = true;
            } else {
                result = telexSandbox.stepBackspaceIfReady();
            }
        }
        if (result == null) {
            telexSandboxSynced = false;
            publishTelexAvailability();
            warmTelexSandbox();
            if (!nativeTelexRaw.backspace()) return false;
            nativeTelexActions.add(null);
            applyNativeTelexPreedit(nativeTelexRaw.text());
            if (nativeTelexRaw.isEmpty()) nativeTelexActions.clear();
            return true;
        }
        if (!result.handled) {
            nativeTelexRaw.clear();
            nativeTelexActions.clear();
            nativeTelexRendered = "";
            telexHasPreedit = false;
            return false;
        }
        nativeTelexRaw.backspace();
        if (result.preedit.isEmpty()) {
            nativeTelexRaw.clear();
            nativeTelexActions.clear();
        } else {
            nativeTelexActions.add(null);
        }
        applyNativeTelexPreedit(result.preedit);
        return true;
    }

    private String encodeTelexActions(List<String> actions) {
        JSONArray array = new JSONArray();
        for (String action : actions) {
            try {
                if (action == null) {
                    array.put(new JSONObject().put("type", "backspace"));
                } else {
                    array.put(new JSONObject().put("type", "key").put("key", action));
                }
            } catch (JSONException ignored) {
            }
        }
        return array.toString();
    }

    private String getNativeTelexKey(KeyEvent event, int unicode) {
        if (pendingTelexDeadAccent == 0) return getJavascriptKey(event);
        int accent = pendingTelexDeadAccent;
        pendingTelexDeadAccent = 0;
        int combined = unicode == 0
                ? 0
                : KeyCharacterMap.getDeadChar(accent, unicode);
        if (combined != 0) return new String(Character.toChars(combined));
        commitNativeTelexResult(nativeTelexRendered, new String(Character.toChars(accent)));
        return getJavascriptKey(event);
    }

    private void flushPendingTelexDeadAccent() {
        if (pendingTelexDeadAccent == 0) return;
        int accent = pendingTelexDeadAccent;
        pendingTelexDeadAccent = 0;
        commitNativeTelexResult(nativeTelexRendered, new String(Character.toChars(accent)));
    }

    private boolean hasActiveComposition() {
        return !preeditText.isEmpty()
                || telexHasPreedit
                || pendingTelexDeadAccent != 0
                || pendingComposingFinish;
    }

    private boolean hasEditorSelection(InputConnection connection) {
        if (connection == null) return false;
        CharSequence selected = connection.getSelectedText(0);
        if (selected != null && selected.length() > 0) {
            return true;
        }
        ExtractedText extracted = connection.getExtractedText(
                new ExtractedTextRequest(),
                0
        );
        return extracted != null
                && extracted.selectionStart >= 0
                && extracted.selectionEnd >= 0
                && extracted.selectionStart != extracted.selectionEnd;
    }

    private void deleteSelectedOrBackwardChar() {
        InputConnection connection = getCurrentInputConnection();
        if (connection == null) return;
        if (hasEditorSelection(connection)) {
            connection.finishComposingText();
            boolean committed = connection.commitText("", 1);
            if (!committed || hasEditorSelection(connection)) {
                long now = SystemClock.uptimeMillis();
                connection.sendKeyEvent(
                        new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL, 0));
                connection.sendKeyEvent(
                        new KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL, 0));
            }
            return;
        }
        CharSequence before = connection.getTextBeforeCursor(2, 0);
        if (before != null && before.length() > 0) {
            boolean deleted = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N
                    ? connection.deleteSurroundingTextInCodePoints(1, 0)
                    : connection.deleteSurroundingText(1, 0);
            if (deleted) {
                return;
            }
        }
        long now = SystemClock.uptimeMillis();
        connection.sendKeyEvent(
                new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL, 0));
        connection.sendKeyEvent(
                new KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL, 0));
    }

    private void deleteSelectedOrForwardChar() {
        InputConnection connection = getCurrentInputConnection();
        if (connection == null) return;
        if (hasEditorSelection(connection)) {
            connection.finishComposingText();
            boolean committed = connection.commitText("", 1);
            if (!committed || hasEditorSelection(connection)) {
                long now = SystemClock.uptimeMillis();
                connection.sendKeyEvent(
                        new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_FORWARD_DEL, 0));
                connection.sendKeyEvent(
                        new KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_FORWARD_DEL, 0));
            }
            return;
        }
        CharSequence after = connection.getTextAfterCursor(2, 0);
        if (after != null && after.length() > 0) {
            boolean deleted = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N
                    ? connection.deleteSurroundingTextInCodePoints(0, 1)
                    : connection.deleteSurroundingText(0, 1);
            if (deleted) {
                return;
            }
        }
        long now = SystemClock.uptimeMillis();
        connection.sendKeyEvent(
                new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_FORWARD_DEL, 0));
        connection.sendKeyEvent(
                new KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_FORWARD_DEL, 0));
    }

    private void sendTouchKeyShortcut(int keyCode, int metaState) {
        if (hasActiveComposition()) finishCurrentPreedit();
        InputConnection connection = getCurrentInputConnection();
        if (connection == null) return;
        long now = SystemClock.uptimeMillis();
        connection.sendKeyEvent(
                new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0, metaState));
        connection.sendKeyEvent(
                new KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0, metaState));
    }

    private void dispatchMediaKeyShortcut(int keyCode) {
        AudioManager audio = (AudioManager) getSystemService(AUDIO_SERVICE);
        if (audio == null) return;
        long now = SystemClock.uptimeMillis();
        audio.dispatchMediaKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0));
        audio.dispatchMediaKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0));
    }

    private void executeNativeTouchCommand(String command, int repeatCount) {
        int times = Math.max(1, Math.min(8, repeatCount));
        switch (command) {
            case "up":
                for (int i = 0; i < times; i++) sendTouchKeyShortcut(KeyEvent.KEYCODE_DPAD_UP, 0);
                break;
            case "left":
                for (int i = 0; i < times; i++) sendTouchKeyShortcut(KeyEvent.KEYCODE_DPAD_LEFT, 0);
                break;
            case "right":
                for (int i = 0; i < times; i++) sendTouchKeyShortcut(KeyEvent.KEYCODE_DPAD_RIGHT, 0);
                break;
            case "down":
                for (int i = 0; i < times; i++) sendTouchKeyShortcut(KeyEvent.KEYCODE_DPAD_DOWN, 0);
                break;
            case "word_left":
                for (int i = 0; i < times; i++) {
                    sendTouchKeyShortcut(KeyEvent.KEYCODE_DPAD_LEFT,
                            KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON);
                }
                break;
            case "word_right":
                for (int i = 0; i < times; i++) {
                    sendTouchKeyShortcut(KeyEvent.KEYCODE_DPAD_RIGHT,
                            KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON);
                }
                break;
            case "page_up":
                for (int i = 0; i < times; i++) sendTouchKeyShortcut(KeyEvent.KEYCODE_PAGE_UP, 0);
                break;
            case "home":
                sendTouchKeyShortcut(KeyEvent.KEYCODE_MOVE_HOME, 0);
                break;
            case "end":
                sendTouchKeyShortcut(KeyEvent.KEYCODE_MOVE_END, 0);
                break;
            case "page_down":
                for (int i = 0; i < times; i++) sendTouchKeyShortcut(KeyEvent.KEYCODE_PAGE_DOWN, 0);
                break;
            case "tab":
                for (int i = 0; i < times; i++) sendTouchKeyShortcut(KeyEvent.KEYCODE_TAB, 0);
                break;
            case "escape":
                sendTouchKeyShortcut(KeyEvent.KEYCODE_ESCAPE, 0);
                break;
            case "backspace":
                if (hasActiveComposition()) finishCurrentPreedit();
                for (int i = 0; i < times; i++) deleteSelectedOrBackwardChar();
                break;
            case "delete":
                if (hasActiveComposition()) finishCurrentPreedit();
                for (int i = 0; i < times; i++) deleteSelectedOrForwardChar();
                break;
            case "select_all": {
                if (hasActiveComposition()) finishCurrentPreedit();
                InputConnection c = getCurrentInputConnection();
                if (c != null && !c.performContextMenuAction(android.R.id.selectAll)) {
                    ExtractedText full = c.getExtractedText(new ExtractedTextRequest(), 0);
                    if (full != null && full.text != null) {
                        c.setSelection(0, full.text.length());
                    } else {
                        sendTouchKeyShortcut(KeyEvent.KEYCODE_A,
                                KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON);
                    }
                }
                break;
            }
            case "cut": {
                if (hasActiveComposition()) finishCurrentPreedit();
                InputConnection c = getCurrentInputConnection();
                if (c != null && !c.performContextMenuAction(android.R.id.cut)) {
                    sendTouchKeyShortcut(KeyEvent.KEYCODE_X,
                            KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON);
                }
                break;
            }
            case "copy": {
                if (hasActiveComposition()) finishCurrentPreedit();
                InputConnection c = getCurrentInputConnection();
                if (c != null && !c.performContextMenuAction(android.R.id.copy)) {
                    sendTouchKeyShortcut(KeyEvent.KEYCODE_C,
                            KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON);
                }
                break;
            }
            case "paste": {
                if (hasActiveComposition()) finishCurrentPreedit();
                InputConnection c = getCurrentInputConnection();
                if (c != null && !c.performContextMenuAction(android.R.id.paste)) {
                    sendTouchKeyShortcut(KeyEvent.KEYCODE_V,
                            KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON);
                }
                break;
            }
            case "undo": {
                if (hasActiveComposition()) finishCurrentPreedit();
                InputConnection c = getCurrentInputConnection();
                if (c != null && !c.performContextMenuAction(android.R.id.undo)) {
                    sendTouchKeyShortcut(KeyEvent.KEYCODE_Z,
                            KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON);
                }
                break;
            }
            case "redo": {
                if (hasActiveComposition()) finishCurrentPreedit();
                InputConnection c = getCurrentInputConnection();
                if (c != null && !c.performContextMenuAction(android.R.id.redo)) {
                    sendTouchKeyShortcut(KeyEvent.KEYCODE_Z,
                            KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON
                                    | KeyEvent.META_SHIFT_ON | KeyEvent.META_SHIFT_LEFT_ON);
                }
                break;
            }
            case "media_play_pause":
                dispatchMediaKeyShortcut(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE);
                break;
            case "media_prev":
                dispatchMediaKeyShortcut(KeyEvent.KEYCODE_MEDIA_PREVIOUS);
                break;
            case "media_next":
                dispatchMediaKeyShortcut(KeyEvent.KEYCODE_MEDIA_NEXT);
                break;
            case "volume_mute": {
                AudioManager audio = (AudioManager) getSystemService(AUDIO_SERVICE);
                if (audio != null) {
                    audio.adjustStreamVolume(
                            AudioManager.STREAM_MUSIC,
                            AudioManager.ADJUST_TOGGLE_MUTE,
                            AudioManager.FLAG_SHOW_UI);
                }
                break;
            }
            default:
                break;
        }
    }

    private void publishTouchUiState() {
        boolean hwConnected =
                keyboardVisibilityController.isHardwareKeyboardConnected();
        boolean touchVisible =
                keyboardVisibilityController.shouldShowTouchUi();
        if (inputSandbox != null && inputSandbox.isReady()) {
            dispatchInputCommand("refresh");
        }
        int revision = displayRevision.incrementAndGet();
        evaluateJavascript(
                "window.handleAndroidTouchUiChanged"
                        + " && window.handleAndroidTouchUiChanged("
                        + hwConnected
                        + ","
                        + touchVisible
                        + ","
                        + revision
                        + ")"
        );
    }

    private void publishTelexRawState() {
        evaluateJavascript(
                "window.handleAndroidTelexRawChanged"
                        + " && window.handleAndroidTelexRawChanged("
                        + JSONObject.quote(nativeTelexRaw.text())
                        + ")"
        );
    }

    private void applyNativeTelexPreedit(String rendered) {
        nativeTelexRendered = rendered == null ? "" : rendered;
        telexHasPreedit = !nativeTelexRendered.isEmpty();
        preeditRetryCount = 0;
        if (applyPreeditText(nativeTelexRendered, "[]")) {
            takePendingTelexText(inputGeneration.get());
        } else {
            rememberPendingTelexText(nativeTelexRendered, inputGeneration.get());
            schedulePreeditRetry();
        }
        publishTelexRawState();
    }

    private void replayNativeTelexAfterWarmup() {
        if (nativeTelexActions.isEmpty() || telexSandbox == null || !telexSandbox.isReady()) return;
        TelexJavaScriptSandbox.StepResult result =
                telexSandbox.replayActionsIfReady(encodeTelexActions(nativeTelexActions));
        if (result == null) return;
        telexSandboxSynced = true;
        if (result.terminated) {
            commitNativeTelexResult(result.committedWord, result.committedSuffix);
        } else {
            applyNativeTelexPreedit(result.preedit);
        }
    }

    private void warmTelexSandbox() {
        telexSandbox.warmAsync(telexExecutor, () -> mainHandler.post(() -> {
            publishTelexAvailability();
            if (isEffectiveTelexMode()
                    && !nativeTelexActions.isEmpty()
                    && !telexSandboxSynced
                    && telexSandbox.isReady()) replayNativeTelexAfterWarmup();
        }));
    }

    private void commitNativeTelexResult(String committedWord, String separator) {
        InputConnection connection = getCurrentInputConnection();
        boolean hadPreedit = !preeditText.isEmpty() || telexHasPreedit;
        String word = committedWord == null ? "" : committedWord;
        String suffix = separator == null ? "" : separator;
        // Separator commits can synchronously notify a changed caret. Publish
        // the ended composition before finishing/inserting, so that callback
        // cannot recursively finish the same session a second time.
        preeditText = "";
        preeditStart = -1;
        preeditGrammarSectionsJson = "[]";
        pendingPreeditLengths.clear();
        preeditCaretHistory.clear();
        pendingComposingFinish = false;
        if (connection != null) {
            pendingCommitConnection = connection;
            if (hadPreedit || !word.isEmpty()) {
                pendingCommitPreedit = word;
                pendingCommitNeedsFinish = true;
            }
            if (!suffix.isEmpty()) {
                appendNativeCommitSuffix(suffix);
            } else if (hadPreedit || !word.isEmpty()) {
                if (!completePendingEditorCommit(connection)) schedulePreeditRetry();
                updatePloverSuggestions();
            }
        }
        nativeTelexRaw.clear();
        nativeTelexActions.clear();
        telexSandboxSynced = true;
        nativeTelexRendered = "";
        pendingTelexDeadAccent = 0;
        telexHasPreedit = false;
        publishTelexRawState();
        if (telexSandbox != null) telexSandbox.resetIfReady();
        takePendingTelexText(inputGeneration.get());
        int nextGeneration = inputGeneration.incrementAndGet();
        dispatchInputCommand("clear");
        BundledStrippedPloverRuntime.get(this).request(
                "{\"id\":0,\"method\":\"reset_state\",\"params\":{}}", (body, error) -> {});
        if (inputSandbox == null || !inputSandbox.isReady()) {
            int revision = displayRevision.incrementAndGet();
            evaluateJavascript(
                    "window.clearPreeditFromAndroid"
                            + " && window.clearPreeditFromAndroid("
                            + nextGeneration + "," + revision + ")");
        }
    }

    private boolean dispatchModeKeyAction(
            KeyEvent event,
            HardwareKeyActionResolver.Action action) {
        String signature = "mode-key:"
                + event.getAction() + ":"
                + event.getKeyCode() + ":"
                + event.getEventTime();
        if (signature.equals(lastKeyEventSignature)) {
            return true;
        }
        lastKeyEventSignature = signature;

        if (action == HardwareKeyActionResolver.Action.TOGGLE_STENO) {
            if (rawOutlineMode
                    && !PloverCommandFocusState.isNativeControlFocused()) {
                return true;
            }
            HardwareInputMode.Transition transition =
                    currentHardwareInputMode().onControlShift();
            HardwareKeyPressOwnership.Claim claim =
                    hardwareKeyPressOwnership.get(event.getKeyCode());
            hardwareKeyPressOwnership.remove(event.getKeyCode());
            applyHardwareInputTransition(transition);
            publishStenoModeState();
            return claim != null
                    && claim.owner == HardwareKeyPressOwnership.Owner.NATIVE;
        } else if (action == HardwareKeyActionResolver.Action.TOGGLE_TELEX) {
            if (rawOutlineMode) return true;
            HardwareInputMode.Transition transition =
                    currentHardwareInputMode().onControlTab();
            applyHardwareInputTransition(transition);
            publishStenoModeState();
            return true;
        } else if (action == HardwareKeyActionResolver.Action.FINISH_PREEDIT) {
            finishCurrentPreedit();
        } else if (action
                == HardwareKeyActionResolver.Action.FINISH_PREEDIT_AND_INSERT_SPACE) {
            finishCurrentPreedit();
            appendNativeCommitSuffix(" ");
        }
        return true;
    }

    private HardwareInputMode currentHardwareInputMode() {
        return hardwareInputMode;
    }

    private void applyHardwareInputMode(HardwareInputMode mode) {
        hardwareInputMode = mode;
        updatePloverSuggestions();
    }

    private boolean isV7PloverMode() {
        return hardwareInputMode == HardwareInputMode.V7_PLOVER;
    }

    private boolean isTelexMode() {
        return hardwareInputMode == HardwareInputMode.TELEX;
    }

    private boolean isEffectiveTelexMode() {
        return hardwareInputMode.usesNativeTelex(rawOutlineMode);
    }

    private void applyHardwareInputTransition(
            HardwareInputMode.Transition transition) {
        hardwareInputMode = transition.mode;
        if (transition.finishPreedit) finishCurrentPreedit();
        updatePloverSuggestions();
    }

    private boolean dispatchEnterKey(KeyEvent event) {
        String signature = "editor-enter:"
                + event.getAction() + ":"
                + event.getKeyCode() + ":"
                + event.getEventTime();
        if (signature.equals(lastKeyEventSignature)) {
            return true;
        }
        lastKeyEventSignature = signature;

        InputConnection connection = getCurrentInputConnection();
        if (connection == null) {
            return true;
        }

        if (event.getAction() == KeyEvent.ACTION_DOWN) {
            EditorInfo editorInfo = getCurrentInputEditorInfo();
            int editorAction = editorInfo == null
                    ? 0
                    : EditorActionResolver.resolve(
                            editorInfo.imeOptions,
                            editorInfo.actionId
                    );
            if (editorAction != 0) {
                enterActionDispatched = true;
                if (event.getRepeatCount() == 0) {
                    clearPreeditSession();
                    connection.performEditorAction(editorAction);
                }
                return true;
            }
            enterActionDispatched = false;
            connection.sendKeyEvent(event);
            return true;
        }

        if (event.getAction() == KeyEvent.ACTION_UP) {
            if (enterActionDispatched) {
                enterActionDispatched = false;
            } else {
                connection.sendKeyEvent(event);
            }
            return true;
        }
        return true;
    }

    private boolean isEnterKey(int keyCode) {
        return keyCode == KeyEvent.KEYCODE_ENTER
                || keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER;
    }

    private boolean isModifierKey(int keyCode) {
        return isModeToggleModifierKey(keyCode)
                || keyCode == KeyEvent.KEYCODE_ALT_LEFT
                || keyCode == KeyEvent.KEYCODE_ALT_RIGHT
                || keyCode == KeyEvent.KEYCODE_META_LEFT
                || keyCode == KeyEvent.KEYCODE_META_RIGHT;
    }

    private boolean isModeToggleModifierKey(int keyCode) {
        return keyCode == KeyEvent.KEYCODE_CTRL_LEFT
                || keyCode == KeyEvent.KEYCODE_CTRL_RIGHT
                || keyCode == KeyEvent.KEYCODE_SHIFT_LEFT
                || keyCode == KeyEvent.KEYCODE_SHIFT_RIGHT;
    }

    private boolean isOsPassthroughModifierKey(int keyCode) {
        return keyCode == KeyEvent.KEYCODE_CTRL_LEFT
                || keyCode == KeyEvent.KEYCODE_CTRL_RIGHT
                || keyCode == KeyEvent.KEYCODE_ALT_LEFT
                || keyCode == KeyEvent.KEYCODE_ALT_RIGHT
                || keyCode == KeyEvent.KEYCODE_META_LEFT
                || keyCode == KeyEvent.KEYCODE_META_RIGHT;
    }

    private boolean dispatchPhysicalKeyToSandbox(String action, KeyEvent event) {
        if (!hardwareKeyCapturePolicy.isCaptured(
                event.getKeyCode(),
                event.getUnicodeChar(),
                isEffectiveTelexMode())) {
            return false;
        }

        String signature = action + ":" + event.getKeyCode() + ":" + event.getEventTime();
        if (signature.equals(lastKeyEventSignature)) {
            return true;
        }
        lastKeyEventSignature = signature;

        try {
            JSONObject key = new JSONObject().put("action", action)
                    .put("key", getJavascriptKey(event))
                    .put("code", getJavascriptCode(event.getKeyCode()))
                    .put("repeat", event.getRepeatCount() > 0)
                    .put("shiftKey", event.isShiftPressed()).put("ctrlKey", event.isCtrlPressed())
                    .put("altKey", event.isAltPressed()).put("metaKey", event.isMetaPressed())
                    .put("capsLock", event.isCapsLockOn()).put("epoch", inputGeneration.get());
            dispatchInputCommand(new JSONObject().put("type", "key").put("event", key)
                    .put("epoch", inputGeneration.get()));
        } catch (JSONException error) {
            Log.e(LOG_TAG, "Unable to encode hardware input", error);
        }
        return true;
    }

    private String getJavascriptKey(KeyEvent event) {
        switch (event.getKeyCode()) {
            case KeyEvent.KEYCODE_SPACE:
                return " ";
            case KeyEvent.KEYCODE_TAB:
                return "Tab";
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
                return "Enter";
            case KeyEvent.KEYCODE_DEL:
                return "Backspace";
            case KeyEvent.KEYCODE_SHIFT_LEFT:
            case KeyEvent.KEYCODE_SHIFT_RIGHT:
                return "Shift";
            case KeyEvent.KEYCODE_CTRL_LEFT:
            case KeyEvent.KEYCODE_CTRL_RIGHT:
                return "Control";
            case KeyEvent.KEYCODE_ALT_LEFT:
            case KeyEvent.KEYCODE_ALT_RIGHT:
                return "Alt";
            case KeyEvent.KEYCODE_META_LEFT:
            case KeyEvent.KEYCODE_META_RIGHT:
                return "Meta";
            case KeyEvent.KEYCODE_CAPS_LOCK:
                return "CapsLock";
            case KeyEvent.KEYCODE_ESCAPE:
                return "Escape";
            default:
                int unicode = event.getUnicodeChar();
                if ((unicode & KeyCharacterMap.COMBINING_ACCENT) != 0) {
                    unicode &= KeyCharacterMap.COMBINING_ACCENT_MASK;
                }
                if (unicode != 0 && Character.isValidCodePoint(unicode)) {
                    return new String(Character.toChars(unicode));
                }
                return "";
        }
    }

    private String getJavascriptCode(int keyCode) {
        if (keyCode >= KeyEvent.KEYCODE_A && keyCode <= KeyEvent.KEYCODE_Z) {
            return "Key" + (char) ('A' + keyCode - KeyEvent.KEYCODE_A);
        }
        if (keyCode >= KeyEvent.KEYCODE_0 && keyCode <= KeyEvent.KEYCODE_9) {
            return "Digit" + (keyCode - KeyEvent.KEYCODE_0);
        }
        if (keyCode >= KeyEvent.KEYCODE_NUMPAD_0 && keyCode <= KeyEvent.KEYCODE_NUMPAD_9) {
            return "Numpad" + (keyCode - KeyEvent.KEYCODE_NUMPAD_0);
        }
        switch (keyCode) {
            case KeyEvent.KEYCODE_SEMICOLON:
                return "Semicolon";
            case KeyEvent.KEYCODE_SPACE:
                return "Space";
            case KeyEvent.KEYCODE_TAB:
                return "Tab";
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_NUMPAD_ENTER:
                return "Enter";
            case KeyEvent.KEYCODE_DEL:
                return "Backspace";
            case KeyEvent.KEYCODE_SHIFT_LEFT:
                return "ShiftLeft";
            case KeyEvent.KEYCODE_SHIFT_RIGHT:
                return "ShiftRight";
            case KeyEvent.KEYCODE_CTRL_LEFT:
                return "ControlLeft";
            case KeyEvent.KEYCODE_CTRL_RIGHT:
                return "ControlRight";
            case KeyEvent.KEYCODE_ALT_LEFT:
                return "AltLeft";
            case KeyEvent.KEYCODE_ALT_RIGHT:
                return "AltRight";
            case KeyEvent.KEYCODE_META_LEFT:
                return "MetaLeft";
            case KeyEvent.KEYCODE_META_RIGHT:
                return "MetaRight";
            case KeyEvent.KEYCODE_CAPS_LOCK:
                return "CapsLock";
            case KeyEvent.KEYCODE_ESCAPE:
                return "Escape";
            default:
                return "";
        }
    }

    private boolean isExpectedPreeditChangedSelection(
            int oldSelStart,
            int oldSelEnd,
            int newSelStart,
            int newSelEnd,
            int candidatesStart,
            int candidatesEnd) {
        // A composing extent that acknowledges one of our outstanding writes
        // is stronger evidence than an editor query that may still be cached
        // at the raw publication while inference has already resolved it.
        if (newSelStart == newSelEnd && newSelStart == candidatesEnd
                && candidatesStart >= 0 && candidatesEnd >= candidatesStart
                && (preeditStart < 0 || candidatesStart == preeditStart)
                && (pendingPreeditLengths.removeFirstOccurrence(candidatesEnd - candidatesStart)
                        || (candidatesStart == preeditStart && preeditCaretHistory.contains(newSelStart)))) {
            preeditStart = candidatesStart;
            preeditCaretHistory.add(newSelStart);
            return true;
        }
        if (preeditStart >= 0) {
            ExtractedText live = readEditorSelection();
            if (live != null && live.startOffset >= 0 && live.selectionStart >= 0 && live.selectionEnd >= 0) {
                int start = live.startOffset + Math.min(live.selectionStart, live.selectionEnd);
                int end = live.startOffset + Math.max(live.selectionStart, live.selectionEnd);
                int newMin = Math.min(newSelStart, newSelEnd);
                int newMax = Math.max(newSelStart, newSelEnd);
                int expected = preeditStart + preeditText.length();
                // Selection notifications can be delayed, duplicated, or omit
                // composing bounds. Compare normalized [min, max] ranges because
                // getSurroundingText() normalizes reversed (right-to-left) selections.
                if ((start == expected && end == expected)
                        || start != newMin || end != newMax) {
                    pendingPreeditLengths.removeFirstOccurrence(newSelStart - preeditStart);
                    return true;
                }
                return false;
            }
            if (newSelStart == newSelEnd && preeditCaretHistory.contains(newSelStart)
                    && (candidatesStart < 0 || (candidatesStart == preeditStart
                            && candidatesEnd == newSelEnd))) {
                pendingPreeditLengths.removeFirstOccurrence(newSelStart - preeditStart);
                return true;
            }
            if (candidatesStart >= 0 && candidatesStart != preeditStart) {
                // With no current selection query, a different composing
                // origin cannot acknowledge this editor's pending lengths.
                return true;
            }
        }
        if (pendingPreeditLengths.isEmpty() || newSelStart != newSelEnd) {
            return false;
        }

        int oldMin = Math.min(oldSelStart, oldSelEnd);
        boolean replacingSelection = oldSelStart != oldSelEnd && pendingPreeditBaseLength == 0;
        if (candidatesStart < 0 && oldMin >= 0 && (oldSelStart == oldSelEnd || replacingSelection)) {
            // An editor may supply neither query API nor an initial selection.
            // Match the delta of our unacknowledged writes, including a raw
            // update followed by inference coalesced into one notification, or
            // a fresh composition replacing a non-empty host selection.
            for (int length : pendingPreeditLengths) {
                if (newSelStart - oldMin == length - pendingPreeditBaseLength) {
                    preeditStart = oldMin - pendingPreeditBaseLength;
                    for (int ownedLength : pendingPreeditLengths)
                        preeditCaretHistory.add(preeditStart + ownedLength);
                    preeditCaretHistory.add(preeditStart + preeditText.length());
                    pendingPreeditLengths.removeFirstOccurrence(length);
                    return true;
                }
            }
        }

        if (candidatesStart >= 0 && candidatesEnd >= candidatesStart) {
            return false;
        }

        // Some editors omit composing bounds from the selection callback
        // generated by setComposingText. A pending collapsed callback is still
        // our update when selection did not move and must not clear the
        // WebUI buffer.
        if (oldSelStart != newSelStart || oldSelEnd != newSelEnd) {
            return false;
        }
        pendingPreeditLengths.removeFirst();
        return true;
    }

    private ExtractedText readEditorSelection() {
        InputConnection connection = getCurrentInputConnection();
        if (connection == null) return null;
        // Zero context obtains the caret without asking the editor to extract
        // its document. The older extraction API can return a cached snapshot.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                SurroundingText surrounding = connection.getSurroundingText(0, 0, 0);
                if (surrounding != null && surrounding.getOffset() >= 0
                        && surrounding.getSelectionStart() >= 0 && surrounding.getSelectionEnd() >= 0) {
                    ExtractedText result = new ExtractedText();
                    result.startOffset = surrounding.getOffset();
                    result.selectionStart = surrounding.getSelectionStart();
                    result.selectionEnd = surrounding.getSelectionEnd();
                    return result;
                }
            } catch (RuntimeException unavailable) { }
        }
        ExtractedTextRequest request = new ExtractedTextRequest();
        request.hintMaxChars = 1;
        request.hintMaxLines = 1;
        try {
            ExtractedText extracted = connection.getExtractedText(request, 0);
            if (extracted != null && extracted.startOffset >= 0
                    && extracted.selectionStart >= 0 && extracted.selectionEnd >= 0) return extracted;
        } catch (RuntimeException unavailable) { }
        return null;
    }

    private boolean applyPreeditText(
            String nextText,
            String nextGrammarSectionsJson) {
        String normalized = nextText == null ? "" : nextText;
        String normalizedGrammarSections = nextGrammarSectionsJson == null
                ? "[]"
                : nextGrammarSectionsJson;
        String previousPreeditText = preeditText;
        String previousGrammarSections = preeditGrammarSectionsJson;
        if (!completePendingEditorCommit(getCurrentInputConnection())) return false;
        if (normalized.equals(previousPreeditText)
                && normalizedGrammarSections.equals(previousGrammarSections)
                && !pendingComposingFinish) {
            return true;
        }
        InputConnection connection = getCurrentInputConnection();
        if (connection == null) {
            pendingPreeditLengths.clear();
            return false;
        }
        preeditConnection = connection;

        if (normalized.isEmpty()) {
            // setComposingText can synchronously report the new selection.
            // Publish the empty state before that call, just as for nonempty
            // updates, so our deletion cannot be mistaken for a cursor move.
            preeditText = "";
            preeditGrammarSectionsJson = normalizedGrammarSections;
            // Deletion moves our caret back to the composing origin. Its
            // acknowledgement can arrive after a new Plover preedit regrows,
            // including when neither selection query API is available.
            int deletionCaret = preeditStart;
            boolean newDeletionCaret = deletionCaret >= 0 && preeditCaretHistory.add(deletionCaret);
            boolean setApplied = pendingComposingFinish || connection.setComposingText("", 1);
            // Never commit the previous text when its requested deletion was
            // rejected. A successful deletion is retained even if finishing
            // the empty composing region needs a retry.
            boolean finishApplied = setApplied && connection.finishComposingText();
            pendingComposingFinish = setApplied && !finishApplied;
            if (!setApplied || !finishApplied) {
                if (!setApplied) {
                    if (newDeletionCaret) preeditCaretHistory.remove(deletionCaret);
                    preeditText = previousPreeditText;
                    preeditGrammarSectionsJson = previousGrammarSections;
                }
                Log.w(
                        LOG_TAG,
                        "Failed to clear composing text setApplied="
                                + setApplied
                                + " finishApplied="
                                + finishApplied
                );
                return false;
            }
            preeditText = "";
            preeditGrammarSectionsJson = "[]";
            pendingPreeditLengths.clear();
            preeditStart = -1;
            preeditConnection = null;
            return true;
        } else {
            int previousPreeditStart = preeditStart;
            if (preeditStart < 0 || previousPreeditText.isEmpty()) {
                ExtractedText current = readEditorSelection();
                if (current != null && current.startOffset >= 0 && current.selectionStart >= 0 && current.selectionEnd >= 0) {
                    preeditStart = current.startOffset
                            + Math.min(current.selectionStart, current.selectionEnd)
                            - previousPreeditText.length();
                }
            }
            preeditText = normalized;
            preeditGrammarSectionsJson = normalizedGrammarSections;
            pendingComposingFinish = false;
            if (pendingPreeditLengths.isEmpty()) pendingPreeditBaseLength = previousPreeditText.length();
            pendingPreeditLengths.addLast(preeditText.length());
            while (pendingPreeditLengths.size() > 256) pendingPreeditLengths.removeFirst();
            int caret = preeditStart < 0 ? -1 : preeditStart + preeditText.length();
            boolean newCaret = caret >= 0 && preeditCaretHistory.add(caret);
            boolean applied = connection.setComposingText(buildStyledPreedit(), 1);
            if (applied) {
                return true;
            }
            pendingPreeditLengths.removeLastOccurrence(normalized.length());
            if (newCaret) preeditCaretHistory.remove(caret);
            preeditStart = previousPreeditStart;
            preeditText = previousPreeditText;
            preeditGrammarSectionsJson = previousGrammarSections;
            Log.w(LOG_TAG, "Failed to set composing text");
            return false;
        }
    }

    private CharSequence buildStyledPreedit() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return preeditText;
        }

        SpannableString styled = new SpannableString(preeditText);
        try {
            JSONArray sections = new JSONArray(preeditGrammarSectionsJson);
            for (int index = 0; index < Math.min(2, sections.length()); index++) {
                JSONObject section = sections.optJSONObject(index);
                if (section == null) {
                    continue;
                }
                int start = Math.max(0, section.optInt("start", -1));
                int end = Math.min(
                        preeditText.length(),
                        section.optInt("end", -1)
                );
                if (start >= end) {
                    continue;
                }

                JSONArray suggestionsJson = section.optJSONArray("suggestions");
                int suggestionCount = suggestionsJson == null
                        ? 0
                        : Math.min(
                                SuggestionSpan.SUGGESTIONS_MAX_SIZE,
                                suggestionsJson.length()
                        );
                String[] suggestions = new String[suggestionCount];
                for (int suggestionIndex = 0;
                        suggestionIndex < suggestionCount;
                        suggestionIndex++) {
                    suggestions[suggestionIndex] = suggestionsJson.optString(
                            suggestionIndex,
                            ""
                    );
                }
                styled.setSpan(
                        new SuggestionSpan(
                                this,
                                suggestions,
                                SuggestionSpan.FLAG_GRAMMAR_ERROR
                        ),
                        start,
                        end,
                        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                );
            }
        } catch (Exception ignored) {
            return preeditText;
        }
        return styled;
    }

    private void clearPreeditSession() {
        finishCurrentPreedit();
    }

    private boolean completePendingEditorCommit(InputConnection connection) {
        if (pendingCommitConnection == null) return true;
        if (connection == null) return false;
        if (pendingCommitConnection != connection) {
            // An old editor's unfinished transaction must never touch a new one.
            pendingCommitConnection = null;
            pendingCommitSuffixes.clear();
            pendingCommitNeedsFinish = false;
            pendingCommitPreedit = null;
            return true;
        }
        if (pendingCommitPreedit != null) {
            if (!connection.setComposingText(pendingCommitPreedit, 1)) return false;
            pendingCommitPreedit = null;
        }
        if (pendingCommitNeedsFinish && !connection.finishComposingText()) return false;
        pendingCommitNeedsFinish = false;
        while (!pendingCommitSuffixes.isEmpty()) {
            if (!connection.commitText(pendingCommitSuffixes.peekFirst(), 1)) return false;
            pendingCommitSuffixes.removeFirst();
        }
        pendingCommitConnection = null;
        return true;
    }

    private void retryPendingPreedit() {
        if (!SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) return;
        if (isEffectiveTelexMode() && telexHasPreedit) {
            if (!applyPreeditText(nativeTelexRendered, "[]")) {
                schedulePreeditRetry();
                return;
            }
            takePendingTelexText(inputGeneration.get());
            preeditRetryCount = 0;
        }
        dispatchInputCommand("refresh");
    }

    private void schedulePreeditRetry() {
        if (preeditRetryCount++ < 3) {
            mainHandler.removeCallbacks(retryPreedit);
            mainHandler.post(retryPreedit);
        }
    }

    private void appendNativeCommitSuffix(String text) {
        InputConnection connection = getCurrentInputConnection();
        if (connection == null) return;
        if (pendingCommitConnection != null && pendingCommitConnection != connection)
            completePendingEditorCommit(connection);
        pendingCommitConnection = connection;
        pendingCommitSuffixes.addLast(text);
        if (!completePendingEditorCommit(connection)) schedulePreeditRetry();
        updatePloverSuggestions();
    }

    /**
     * Commits the editor's current composing text, then clears only V7's
     * in-memory/WebUI session. Calling finishComposingText (instead of
     * setComposingText with an empty value) deliberately preserves the text
     * that the user already sees in the editor.
     */
    private void finishCurrentPreedit() {
        mainHandler.removeCallbacks(retryPreedit);
        preeditRetryCount = 0;
        flushPendingTelexDeadAccent();
        int generation = inputGeneration.getAndIncrement();
        appliedPreeditSnapshot = "";
        latestInferenceRequestId.set(-1);
        String latestTelexText = takePendingTelexText(generation);
        boolean hadPreedit = !preeditText.isEmpty();
        preeditText = "";
        preeditStart = -1;
        telexHasPreedit = false;
        nativeTelexRaw.clear();
        nativeTelexActions.clear();
        telexSandboxSynced = true;
        nativeTelexRendered = "";
        pendingTelexDeadAccent = 0;
        if (telexSandbox != null) telexSandbox.resetIfReady();
        preeditGrammarSectionsJson = "[]";
        pendingPreeditLengths.clear();
        preeditCaretHistory.clear();
        if (hadPreedit || latestTelexText != null || pendingComposingFinish) {
            // onStartInput can already expose a replacement connection. Pending
            // Telex text and composing spans belong to the editor we wrote to.
            InputConnection connection = preeditConnection != null
                    ? preeditConnection : getCurrentInputConnection();
            if (connection != null) {
                pendingCommitConnection = connection;
                if (latestTelexText != null) pendingCommitPreedit = latestTelexText;
                pendingCommitNeedsFinish = true;
                if (!completePendingEditorCommit(connection)) schedulePreeditRetry();
            }
        }
        pendingComposingFinish = false;
        preeditConnection = null;
        dispatchInputCommand("clear");
        BundledStrippedPloverRuntime.get(this).request(
                "{\"id\":0,\"method\":\"reset_state\",\"params\":{}}", (body, error) -> {});
        if (inputSandbox == null || !inputSandbox.isReady()) {
            int revision = displayRevision.incrementAndGet();
            evaluateJavascript(
                    "window.clearPreeditFromAndroid && window.clearPreeditFromAndroid("
                            + inputGeneration.get()
                            + ","
                            + revision
                            + ")"
            );
        }
    }

    private void publishTelexAvailability() {
        if (inputSandbox != null && inputSandbox.isReady()) {
            dispatchInputCommand("refresh");
            return;
        }
        int revision = displayRevision.incrementAndGet();
        scheduleInputStateRefresh();
        evaluateJavascript(
                "window.handleAndroidTelexAvailability"
                        + " && window.handleAndroidTelexAvailability("
                        + telexSandbox.isReady() + "," + revision + ")");
    }

    private String takePendingTelexText(int generation) {
        return telexPreeditState.take(generation);
    }

    private void rememberPendingTelexText(String text, int generation) {
        telexPreeditState.remember(text, generation);
    }

    private void publishStenoModeState() {
        if (inputSandbox != null && inputSandbox.isReady()) {
            dispatchInputCommand("refresh");
            return;
        }
        int revision = displayRevision.incrementAndGet();
        scheduleInputStateRefresh();
        HardwareInputMode mode = hardwareInputMode;
        evaluateJavascript(
                "window.handleAndroidStenoModeChanged"
                        + " && window.handleAndroidStenoModeChanged("
                        + (mode == HardwareInputMode.V7_PLOVER)
                        + ","
                        + (mode == HardwareInputMode.TELEX)
                        + ","
                        + inputGeneration.get()
                        + ","
                        + revision
                        + ")"
        );
    }

    private void publishEditorModeState() {
        if (inputSandbox != null && inputSandbox.isReady()) {
            dispatchInputCommand("refresh");
            return;
        }
        int revision = displayRevision.incrementAndGet();
        scheduleInputStateRefresh();
        evaluateJavascript(
                "window.handleAndroidEditorModeChanged"
                        + " && window.handleAndroidEditorModeChanged("
                        + rawOutlineMode
                        + ","
                        + false
                        + ","
                        + revision
                        + ")"
        );
    }

    private void syncWebViewDisplay() {
        if (!SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) return;
        if (inputSandbox != null && inputSandbox.isReady()) {
            dispatchInputCommand("refresh");
        }
        evaluateJavascript(
                "window.syncAndroidDisplayState && window.syncAndroidDisplayState()"
        );
    }

    private void undoCommittedRawOutlineStroke() {
        if (!rawOutlineMode) {
            return;
        }
        InputConnection connection = getCurrentInputConnection();
        if (connection == null) {
            return;
        }
        CharSequence textBeforeCursor = connection.getTextBeforeCursor(
                RawOutlineEditor.MAX_CONTEXT_LENGTH,
                0
        );
        int deletionLength = RawOutlineEditor.deletionLength(textBeforeCursor);
        if (deletionLength > 0) {
            connection.deleteSurroundingText(deletionLength, 0);
        }
    }

    private void handlePloverEvent(String eventBody) {
        try {
            JSONObject event = new JSONObject(eventBody);
            PloverCommandEvent commandEvent = new PloverCommandEvent(
                    PloverCommandEvent.typeFor(
                            event.optString("event", ""),
                            event.optString("command", "")
                    ),
                    event.optString("argument", "")
            );
            Intent intent;
            switch (commandEvent.type) {
                case LOOKUP:
                    intent = new Intent(
                            this,
                            PloverCommandActivity.class
                    ).setAction(PloverCommandActivity.ACTION_LOOKUP);
                    intent.addFlags(PloverCommandLaunchPolicy.FLAGS);
                    break;
                case ADD_TRANSLATION:
                    intent = new Intent(
                            this,
                            PloverCommandActivity.class
                    ).setAction(PloverCommandActivity.ACTION_ADD_TRANSLATION);
                    intent.addFlags(PloverCommandLaunchPolicy.FLAGS);
                    break;
                case CONFIGURE:
                    intent = new Intent(this, SettingsActivity.class);
                    break;
                default:
                    Log.w(LOG_TAG, "Ignoring unknown Plover event: " + eventBody);
                    return;
            }
            if (!commandEvent.argument.isEmpty()) {
                intent.putExtra(
                        PloverCommandActivity.EXTRA_ARGUMENT,
                        commandEvent.argument
                );
            }
            if (commandEvent.type == PloverCommandEvent.Type.CONFIGURE) {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            }
            startActivity(intent);
        } catch (Exception error) {
            Log.e(LOG_TAG, "Unable to handle Plover event", error);
        }
    }

    private void warmInputSandbox() {
        inputSandbox.warmAsync(inputSandboxExecutor, () -> mainHandler.post(() -> {
            if (!SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) return;
            if (!inputSandbox.isReady()) {
                android.widget.Toast.makeText(this, "V7 input sandbox unavailable", android.widget.Toast.LENGTH_LONG).show();
                return;
            }
            while (inputSandbox.isReady() && !pendingInputCommands.isEmpty()) dispatchInputCommand(pendingInputCommands.removeFirst());
            dispatchInputCommand("refresh");
        }));
    }

    private void scheduleInputStateRefresh() {
        mainHandler.removeCallbacks(refreshInputState);
        mainHandler.post(refreshInputState);
    }

    private static boolean allowsPloverSuggestions(EditorInfo info) {
        if (info == null || (info.inputType & InputType.TYPE_MASK_CLASS) != InputType.TYPE_CLASS_TEXT) {
            return false;
        }
        int variation = info.inputType & InputType.TYPE_MASK_VARIATION;
        return variation != InputType.TYPE_TEXT_VARIATION_PASSWORD
                && variation != InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
                && variation != InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD;
    }

    private void updatePloverSuggestions() {
        ploverStrokeSuggestions.update(suggestionEditor && suggestionViewStarted
                && ploverEnabled && !ploverPaused && isV7PloverMode() && !rawOutlineMode);
    }

    private JSONObject inputContext() throws JSONException {
        return new JSONObject().put("epoch", inputGeneration.get())
                .put("editorSessionId", editorSessionId.get())
                .put("steno", isV7PloverMode()).put("telex", isTelexMode())
                .put("telexReady", telexSandbox.isReady()).put("rawOutline", rawOutlineMode)
                .put("ploverPaused", BundledStrippedPloverRuntime.get(this).isPaused())
                .put("ploverAvailable", true).put("modelState", getInferenceModelState())
                .put("modelError", getInferenceModelError())
                .put("slots", new JSONArray(new ClipboardSlotStore(this).toJson()))
                .put("hardwareKeyboardConnected",
                        keyboardVisibilityController.isHardwareKeyboardConnected())
                .put("touchUiVisible",
                        keyboardVisibilityController.shouldShowTouchUi());
    }

    private void dispatchInputCommand(String type) {
        try {
            dispatchInputCommand(new JSONObject().put("type", type).put("epoch", inputGeneration.get()));
        } catch (JSONException error) {
            Log.e(LOG_TAG, "Unable to encode input command", error);
        }
    }

    private void dispatchInputCommand(JSONObject command) {
        if (inputSandbox == null || !SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) return;
        if (command.optInt("epoch", -1) != inputGeneration.get()) return;
        if (!inputSandbox.isReady()) {
            pendingInputCommands.addLast(command);
            warmInputSandbox();
            return;
        }
        try {
            command.put("context", inputContext());
            applyInputPacket(inputSandbox.dispatch(command));
        } catch (Exception error) {
            handleInputSandboxFailure(error);
        }
    }

    private void handleInputSandboxFailure(Exception error) {
        Log.e(LOG_TAG, "V7 sandbox input failed", error);
        android.widget.Toast.makeText(this, "V7 input failed: " + error.getClass().getSimpleName(),
                android.widget.Toast.LENGTH_LONG).show();
        // Preserve the last completed composition before a replacement isolate
        // starts with an empty buffer. Never let recovery erase host text.
        inputSandbox.close();
        inputSandbox = new ImeJavaScriptSandbox(this);
        pendingInputCommands.clear();
        finishCurrentPreedit();
        warmInputSandbox();
    }

    private void applyInputPacket(JSONObject packet) throws Exception {
        JSONArray effects = packet.optJSONArray("effects");
        JSONObject next = packet.optJSONObject("snapshot");
        boolean hasSyncInfer = false;
        if (effects != null) {
            for (int index = 0; index < effects.length(); index++) {
                if ("infer".equals(effects.getJSONObject(index).optString("type"))) {
                    hasSyncInfer = true;
                    break;
                }
            }
        }
        applyPacketDepth++;
        try {
            if (next != null && next.optInt("epoch", -1) == inputGeneration.get()) {
                String nextSnapshot = next.toString();
                boolean snapshotChanged = !nextSnapshot.equals(inputSnapshot);
                boolean needsPreeditRetry = !isEffectiveTelexMode()
                        && !nextSnapshot.equals(appliedPreeditSnapshot);
                needsPreeditRetry |= pendingCommitConnection != null;
                needsPreeditRetry |= isEffectiveTelexMode() && telexHasPreedit
                        && !nativeTelexRendered.equals(preeditText);
                if (snapshotChanged || needsPreeditRetry) {
                    ploverEnabled = next.optBoolean("ploverEnabled");
                    boolean preeditApplied = completePendingEditorCommit(getCurrentInputConnection());
                    if (preeditApplied && !isEffectiveTelexMode()) {
                        preeditApplied = applyPreeditText(
                                next.optString("text", ""),
                                next.optJSONArray("grammarSections").toString()
                        );
                    } else if (preeditApplied && telexHasPreedit) {
                        preeditApplied = applyPreeditText(nativeTelexRendered, "[]");
                    }
                    if (snapshotChanged) {
                        inputSnapshot = nextSnapshot;
                        if (hasSyncInfer) {
                            // Keep raw V7 publication in InputConnection, but hold
                            // the intermediate display snapshot until synchronous
                            // inference finishes so the WebView never flickers or
                            // collapses candidates mid-chord.
                            deferredWebViewSnapshot = nextSnapshot;
                        } else {
                            deferredWebViewSnapshot = null;
                            int revision = displayRevision.incrementAndGet();
                            evaluateJavascript("window.handleAndroidInputSnapshot"
                                    + " && window.handleAndroidInputSnapshot("
                                    + nextSnapshot + "," + revision + ")");
                        }
                    }
                    if (preeditApplied) {
                        appliedPreeditSnapshot = nextSnapshot;
                        preeditRetryCount = 0;
                        mainHandler.removeCallbacks(retryPreedit);
                    } else {
                        // A transient InputConnection rejection must recover even
                        // when no new key or duplicate Plover callback arrives.
                        // Bound retries so an editor that rejects all writes cannot
                        // monopolize the main looper.
                        if (snapshotChanged) preeditRetryCount = 0;
                        schedulePreeditRetry();
                    }
                    updatePloverSuggestions();
                }
            }
            if (effects == null) return;
            for (int index = 0; index < effects.length(); index++) {
                JSONObject effect = effects.getJSONObject(index);
                int id = effect.getInt("id");
                switch (effect.getString("type")) {
                    case "infer": {
                        InferenceResult result = runNativeInference(effect.getString("body"), latestInferenceRequestId.incrementAndGet());
                        String value = result.errorMessage.isEmpty() ? result.responseBody : "null";
                        applyInputPacket(inputSandbox.reply(id, value, result.errorMessage));
                        break;
                    }
                    case "plover": {
                        JSONObject request = new JSONObject().put("id", id).put("method", effect.getString("method"))
                                .put("params", effect.opt("params"));
                        ImeJavaScriptSandbox owner = inputSandbox;
                        long isolateGeneration = owner.generation();
                        BundledStrippedPloverRuntime.get(this).request(request.toString(), (body, error) -> {
                            if (!SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration) || inputSandbox != owner
                                    || !owner.isReady() || owner.generation() != isolateGeneration) return;
                            String value = "null";
                            String failure = error;
                            try {
                                if (failure.isEmpty()) {
                                    JSONObject response = new JSONObject(body);
                                    if (response.has("error")) failure = response.get("error").toString();
                                    else value = response.getJSONObject("result").toString();
                                }
                            } catch (JSONException invalidResponse) {
                                failure = "Stripped Plover returned invalid JSON";
                            }
                            try {
                                applyInputPacket(owner.reply(id, value, failure));
                            } catch (Exception exception) {
                                handleInputSandboxFailure(exception);
                            }
                        });
                        break;
                    }
                    case "clipboard":
                        new ClipboardSlotStore(this).set(effect.getInt("slot"), effect.getString("text"));
                        break;
                    case "message":
                        android.widget.Toast.makeText(this, effect.getString("text"), android.widget.Toast.LENGTH_SHORT).show();
                        break;
                    case "undoOutline": undoCommittedRawOutlineStroke(); break;
                    case "switch": {
                        InputMethodManager manager = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                        if (manager != null) manager.showInputMethodPicker();
                        break;
                    }
                    default: throw new IllegalStateException("Unknown sandbox input effect");
                }
            }
        } finally {
            applyPacketDepth--;
            if (applyPacketDepth == 0 && deferredWebViewSnapshot != null) {
                String pending = deferredWebViewSnapshot;
                deferredWebViewSnapshot = null;
                int revision = displayRevision.incrementAndGet();
                evaluateJavascript("window.handleAndroidInputSnapshot"
                        + " && window.handleAndroidInputSnapshot("
                        + pending + "," + revision + ")");
            }
        }
    }

    private void evaluateJavascript(String script) {
        WebView target = webView;
        int targetGeneration = inputViewGeneration;
        if (target == null) {
            return;
        }
        Runnable evaluation = () -> {
            if (inputViewOwnership.isCurrent(target, targetGeneration)) {
                target.evaluateJavascript(script, null);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            evaluation.run();
        } else {
            target.post(evaluation);
        }
    }

    private void resetHardwareKeyboardStateInSandbox() {
        dispatchInputCommand("reset");
    }

    private void resetHardwareInputState() {
        lastNativeTelexEventSignature = "";
        hardwareKeyActionResolver.reset();
        hardwareKeyPressOwnership.invalidate();
        resetHardwareKeyboardStateInSandbox();
    }

    private InferenceResult runNativeInference(String requestBody, int requestId) {
        latestInferenceRequestId.set(requestId);
        String modelId = getCurrentInferenceModelId();
        if (modelId.isEmpty()) {
            publishInferenceModelState("missing", modelId);
        } else if (!"ready".equals(getInferenceModelState())) {
            publishInferenceModelState("loading", modelId);
        }

        String responseBody = "";
        String errorMessage = "";
        try {
            responseBody = NativeInference.infer(this, requestBody);
        } catch (Exception | LinkageError error) {
            errorMessage = error.getMessage() == null
                    ? error.getClass().getSimpleName()
                    : error.getMessage();
            Log.e(LOG_TAG, "Local inference failed", error);
        }

        if (latestInferenceRequestId.get() == requestId) {
            String nextState = errorMessage.isEmpty()
                    ? "ready"
                    : modelId.isEmpty() ? "missing" : "error";
            if (!nextState.equals(getInferenceModelState())
                    || !modelId.equals(inferenceModelId)
                    || !errorMessage.equals(inferenceModelError)) {
                inferenceModelError = errorMessage;
                publishInferenceModelState(nextState, modelId);
            }
        }
        return new InferenceResult(
                errorMessage.isEmpty() ? 200 : 0,
                responseBody,
                errorMessage
        );
    }

    private void warmInferenceModel() {
        String modelId = getCurrentInferenceModelId();
        if (modelId.isEmpty()) {
            publishInferenceModelState("missing", modelId);
            return;
        }
        if ("ready".equals(getInferenceModelState())
                || inferenceWarmupScheduled) {
            return;
        }

        inferenceWarmupScheduled = true;
        publishInferenceModelState("loading", modelId);
        inferenceExecutor.execute(() -> {
            String errorMessage = "";
            try {
                NativeInference.infer(this, "{\"islands\":[]}");
            } catch (Exception | LinkageError error) {
                errorMessage = error.getMessage() == null
                        ? error.getClass().getSimpleName()
                        : error.getMessage();
                Log.e(LOG_TAG, "Local inference model warm-up failed", error);
            } finally {
                inferenceWarmupScheduled = false;
            }

            final String warmupError = errorMessage;
            mainHandler.post(() -> {
                if (!SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) return;
                if (modelId.equals(getCurrentInferenceModelId())) {
                    inferenceModelError = warmupError;
                    publishInferenceModelState(
                            warmupError.isEmpty() ? "ready" : "error",
                            modelId
                    );
                    if (!warmupError.isEmpty() && (inputSandbox == null || !inputSandbox.isReady())) {
                        int revision = displayRevision.incrementAndGet();
                        String script = "window.handleAndroidInferenceWarmupError"
                                + " && window.handleAndroidInferenceWarmupError("
                                + JSONObject.quote(warmupError)
                                + ","
                                + revision
                                + ")";
                        evaluateJavascript(script);
                    }
                }
            });
        });
    }

    private String getCurrentInferenceModelId() {
        Uri modelUri = ImePreferences.getModelUri(this);
        return modelUri == null ? "" : modelUri.toString();
    }

    private String getInferenceModelState() {
        String currentModelId = getCurrentInferenceModelId();
        if (currentModelId.isEmpty()) {
            return "missing";
        }
        return currentModelId.equals(inferenceModelId)
                ? inferenceModelState
                : "not_loaded";
    }

    private String getInferenceModelError() {
        String currentModelId = getCurrentInferenceModelId();
        return currentModelId.equals(inferenceModelId)
                ? inferenceModelError
                : "";
    }

    private void publishInferenceModelState(String state, String modelId) {
        Runnable publish = () -> {
            if (!SERVICE_OWNERSHIP.isCurrent(this, serviceGeneration)) return;
            inferenceModelId = modelId;
            inferenceModelState = state;
            if (!"error".equals(state)) {
                inferenceModelError = "";
            }
            if (inputSandbox != null && inputSandbox.isReady() && applyPacketDepth == 0) {
                dispatchInputCommand("refresh");
                return;
            }
            scheduleInputStateRefresh();
            if (applyPacketDepth == 0) {
                int revision = displayRevision.incrementAndGet();
                evaluateJavascript(
                        "window.handleAndroidInferenceState"
                                + " && window.handleAndroidInferenceState("
                                + JSONObject.quote(state)
                                + ","
                                + revision
                                + ")"
                );
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            publish.run();
        } else {
            mainHandler.post(publish);
        }
    }

    private void requestPlover(String requestBody, int requestId) {
        BundledStrippedPloverRuntime runtime = BundledStrippedPloverRuntime.get(this);
        if (runtime.isPaused()) {
            try {
                JSONObject request = new JSONObject(requestBody);
                JSONObject result = new JSONObject();
                if ("translate".equals(request.optString("method"))) {
                    result.put("output", new JSONArray());
                }
                JSONObject response = new JSONObject()
                        .put("id", request.opt("id"))
                        .put("result", result);
                String script = "window.handleAndroidPloverResponse"
                        + " && window.handleAndroidPloverResponse("
                        + requestId + ","
                        + JSONObject.quote(response.toString()) + ",\"\")";
                evaluateJavascript(script);
            } catch (JSONException error) {
                Log.e(LOG_TAG, "Unable to ignore paused Plover request", error);
            }
            return;
        }
        runtime.request(
                requestBody,
                (responseBody, errorMessage) -> {
                    String script = "window.handleAndroidPloverResponse"
                            + " && window.handleAndroidPloverResponse("
                            + requestId + ","
                            + JSONObject.quote(responseBody) + ","
                            + JSONObject.quote(errorMessage)
                            + ")";
                    evaluateJavascript(script);
                }
        );
    }

    private int dpToPx(int dp) {
        return Math.round(dp * getResources().getDisplayMetrics().density);
    }

    private class ImeWebView extends WebView {
        ImeWebView() {
            super(V7ImeService.this);
        }

        @Override
        public boolean dispatchKeyEvent(KeyEvent event) {
            if (event.getAction() != KeyEvent.ACTION_DOWN
                    && event.getAction() != KeyEvent.ACTION_UP) {
                return super.dispatchKeyEvent(event);
            }
            if (dispatchHardwareKeyEvent(event)) {
                return true;
            }
            if (!isV7PloverMode()) {
                return false;
            }
            return super.dispatchKeyEvent(event);
        }
    }

    private static class InferenceResult {
        final int statusCode;
        final String responseBody;
        final String errorMessage;

        InferenceResult(int statusCode, String responseBody, String errorMessage) {
            this.statusCode = statusCode;
            this.responseBody = responseBody;
            this.errorMessage = errorMessage;
        }
    }

    private class AndroidBridge {
        private final WebView owner;
        private final int ownerGeneration;

        AndroidBridge(WebView owner, int ownerGeneration) {
            this.owner = owner;
            this.ownerGeneration = ownerGeneration;
        }

        private boolean isCurrentInputView() {
            return owner == webView
                    && inputViewOwnership.isCurrent(owner, ownerGeneration);
        }

        @JavascriptInterface
        public boolean isSandboxInputEnabled() { return true; }

        @JavascriptInterface
        public String getInputSnapshot() { return inputSnapshot; }

        @JavascriptInterface
        public String getPloverSuggestion() { return ploverSuggestion; }

        @JavascriptInterface
        public boolean isPloverEnabled() { return ploverEnabled; }

        @JavascriptInterface
        public int getDisplayRevision() { return displayRevision.get(); }

        @JavascriptInterface
        public int getEditorSessionId() {
            return editorSessionId.get();
        }

        private boolean isCurrentTouchSession(int sessionId, int epoch) {
            if (sessionId > 0) {
                return sessionId == editorSessionId.get();
            }
            return epoch == inputGeneration.get();
        }

        @JavascriptInterface
        public void submitInputCommand(String json) {
            if (!isCurrentInputView()) return;
            try {
                JSONObject command = new JSONObject(json);
                String type = command.optString("type");
                boolean allowed = "select".equals(type)
                        || "clipboard".equals(type)
                        || "chord".equals(type)
                        || "v7Code".equals(type)
                        || "convertLastTwoToDictionary".equals(type)
                        || "piecemealSelect".equals(type)
                        || "capital".equals(type)
                        || "setPloverEnabled".equals(type)
                        || "oneShotPlover".equals(type)
                        || "setPendingCapitalization".equals(type);
                if (!allowed) return;
                int epoch = command.optInt("epoch", -1);
                int sessionId = command.optInt("sessionId", -1);
                boolean isTouchAction = !("select".equals(type) || "clipboard".equals(type));
                mainHandler.post(() -> {
                    if (!isCurrentInputView()) return;
                    if (isTouchAction) {
                        if (!isCurrentTouchSession(sessionId, epoch)) return;
                        try {
                            command.put("epoch", inputGeneration.get());
                        } catch (JSONException ignored) {
                        }
                        if ("chord".equals(type) && "*".equals(command.optString("stroke"))) {
                            InputConnection connection = getCurrentInputConnection();
                            if (hasEditorSelection(connection)) {
                                if (hasActiveComposition()) finishCurrentPreedit();
                                deleteSelectedOrBackwardChar();
                                return;
                            }
                            if (!rawOutlineMode && !ploverEnabled && !hasActiveComposition()) {
                                deleteSelectedOrBackwardChar();
                                return;
                            }
                        }
                    } else if (epoch != inputGeneration.get()) {
                        return;
                    }
                    if ("clipboard".equals(type)
                            && command.optBoolean("copy", false)
                            && command.isNull("selected")) {
                        InputConnection connection = getCurrentInputConnection();
                        CharSequence selected = connection == null
                                ? null : connection.getSelectedText(0);
                        try {
                            command.put("selected",
                                    selected == null ? JSONObject.NULL : selected.toString());
                        } catch (JSONException ignored) {
                        }
                    }
                    dispatchInputCommand(command);
                });
            } catch (JSONException error) {
                Log.e(LOG_TAG, "Invalid display input command", error);
            }
        }

        @JavascriptInterface
        public boolean isHardwareKeyboardConnected() {
            return keyboardVisibilityController.isHardwareKeyboardConnected();
        }

        @JavascriptInterface
        public boolean isTouchUiVisible() {
            return keyboardVisibilityController.shouldShowTouchUi();
        }

        @JavascriptInterface
        public void setTouchUiVisible(boolean visible) {
            if (!isCurrentInputView()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView()) return;
                keyboardVisibilityController.setTouchUiWhileHardwareConnected(visible);
                publishTouchUiState();
            });
        }

        @JavascriptInterface
        public void setInputMode(String mode, int sessionId) {
            if (!isCurrentInputView() || mode == null) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView() || rawOutlineMode
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                HardwareInputMode target;
                switch (mode) {
                    case "v7_plover":
                        target = HardwareInputMode.V7_PLOVER;
                        break;
                    case "telex":
                        target = HardwareInputMode.TELEX;
                        break;
                    case "normal":
                        target = HardwareInputMode.NORMAL;
                        break;
                    default:
                        return;
                }
                if (target != hardwareInputMode) {
                    applyHardwareInputTransition(new HardwareInputMode.Transition(target));
                    publishStenoModeState();
                }
            });
        }

        @JavascriptInterface
        public void finishPreedit(boolean insertSpace, int sessionId) {
            if (!isCurrentInputView()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                finishCurrentPreedit();
                if (insertSpace) {
                    appendNativeCommitSuffix(" ");
                }
            });
        }

        @JavascriptInterface
        public void sendTouchEnter(int sessionId) {
            if (!isCurrentInputView()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                if (isEffectiveTelexMode()) {
                    flushPendingTelexDeadAccent();
                    finishCurrentPreedit();
                } else {
                    finishCurrentPreedit();
                }
                InputConnection connection = getCurrentInputConnection();
                if (connection == null) return;
                EditorInfo editorInfo = getCurrentInputEditorInfo();
                int editorAction = editorInfo == null
                        ? 0
                        : EditorActionResolver.resolve(
                                editorInfo.imeOptions,
                                editorInfo.actionId
                        );
                if (editorAction != 0) {
                    connection.performEditorAction(editorAction);
                } else {
                    connection.commitText("\n", 1);
                }
            });
        }

        @JavascriptInterface
        public void sendTouchTelexKey(String key, int sessionId) {
            if (!isCurrentInputView() || key == null || key.isEmpty()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView() || !isEffectiveTelexMode()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                handleNativeTelexKey(key);
            });
        }

        @JavascriptInterface
        public void sendTouchTelexBackspace(int sessionId) {
            if (!isCurrentInputView()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView() || !isEffectiveTelexMode()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                if (hasEditorSelection(getCurrentInputConnection())) {
                    if (hasActiveComposition()) finishCurrentPreedit();
                    deleteSelectedOrBackwardChar();
                    return;
                }
                if (pendingTelexDeadAccent != 0) {
                    pendingTelexDeadAccent = 0;
                    return;
                }
                if (!handleNativeTelexBackspace()) {
                    deleteSelectedOrBackwardChar();
                }
            });
        }

        @JavascriptInterface
        public void sendTouchTelexRawEscape(int sessionId) {
            if (!isCurrentInputView()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView() || !isEffectiveTelexMode()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                String raw = nativeTelexRaw.text();
                if (!raw.isEmpty()) {
                    commitNativeTelexResult(raw, " ");
                }
            });
        }

        @JavascriptInterface
        public String getTelexRawText() {
            return nativeTelexRaw.text();
        }

        @JavascriptInterface
        public void sendTouchNormalText(String text, int sessionId) {
            if (!isCurrentInputView() || text == null || text.isEmpty()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                if (rawOutlineMode || isV7PloverMode() || isTelexMode()) return;
                InputConnection connection = getCurrentInputConnection();
                if (connection != null) {
                    connection.commitText(text, 1);
                }
            });
        }

        @JavascriptInterface
        public void sendTouchNormalBackspace(int sessionId) {
            if (!isCurrentInputView()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                if (rawOutlineMode || isV7PloverMode() || isTelexMode()) return;
                deleteSelectedOrBackwardChar();
            });
        }

        @JavascriptInterface
        public void executeTouchCommand(String command, int repeatCount, int sessionId) {
            if (!isCurrentInputView() || command == null || command.isEmpty()) return;
            mainHandler.post(() -> {
                if (!isCurrentInputView()
                        || !isCurrentTouchSession(sessionId, sessionId)) return;
                executeNativeTouchCommand(command, repeatCount);
            });
        }

        @JavascriptInterface
        public void performTouchHaptic(String kind) {
            if (!isCurrentInputView() || kind == null) return;
            final int constant;
            switch (kind) {
                case "tap":
                    constant = HapticFeedbackConstants.KEYBOARD_TAP;
                    break;
                case "tick":
                    constant = HapticFeedbackConstants.CLOCK_TICK;
                    break;
                case "release":
                    constant = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1
                            ? HapticFeedbackConstants.KEYBOARD_RELEASE
                            : HapticFeedbackConstants.KEYBOARD_TAP;
                    break;
                case "long_press":
                    constant = HapticFeedbackConstants.LONG_PRESS;
                    break;
                default:
                    return;
            }
            owner.post(() -> {
                if (isCurrentInputView()) {
                    owner.performHapticFeedback(constant);
                }
            });
        }

        @JavascriptInterface
        public void openPloverCommand(String command) {
            if (!isCurrentInputView() || command == null || command.isEmpty()) return;
            final String normalized = command.trim().toLowerCase(java.util.Locale.ROOT);
            mainHandler.post(() -> {
                if (!isCurrentInputView()) return;
                try {
                    handlePloverEvent(new JSONObject()
                            .put("event", "plover:" + normalized)
                            .put("command", normalized)
                            .toString());
                } catch (JSONException ignored) {
                }
            });
        }

        @JavascriptInterface
        public String getClipboardSlots() {
            return new ClipboardSlotStore(V7ImeService.this).toJson();
        }

        @JavascriptInterface
        public boolean setClipboardSlot(int slot, String text) {
            return isCurrentInputView() && new ClipboardSlotStore(V7ImeService.this).set(slot, text);
        }

        @JavascriptInterface
        public boolean migrateClipboardSlots(String json) {
            return isCurrentInputView() && new ClipboardSlotStore(V7ImeService.this).migrate(json);
        }

        @JavascriptInterface
        public void showClipboardMessage(String text) {
            if (isCurrentInputView()) mainHandler.post(() ->
                    android.widget.Toast.makeText(V7ImeService.this, text,
                            android.widget.Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface
        public boolean hasPloverConfiguration() {
            return true;
        }

        @JavascriptInterface
        public boolean isPloverPaused() {
            return BundledStrippedPloverRuntime.get(
                    V7ImeService.this
            ).isPaused();
        }

        @JavascriptInterface
        public String getInferenceModelState() {
            return V7ImeService.this.getInferenceModelState();
        }

        @JavascriptInterface
        public String getInferenceModelError() {
            return V7ImeService.this.getInferenceModelError();
        }

        @JavascriptInterface
        public boolean isStenoModeEnabled() {
            return isV7PloverMode();
        }

        @JavascriptInterface
        public boolean isTelexModeEnabled() {
            return isTelexMode();
        }

        @JavascriptInterface
        public boolean isTelexReady() {
            return telexSandbox.isReady();
        }

        @JavascriptInterface
        public int getInputGeneration() {
            return inputGeneration.get();
        }

        @JavascriptInterface
        public boolean isRawOutlineMode() {
            return rawOutlineMode;
        }

        @JavascriptInterface
        public boolean isPlainTextMode() {
            return false;
        }

        @JavascriptInterface
        public void setKeyboardHeight(final int heightDp) {
            if (!isCurrentInputView()) {
                return;
            }
            owner.post(() -> {
                if (!isCurrentInputView() || inputContainer == null) {
                    return;
                }
                int requestedHeightPx = Math.max(
                        dpToPx(MIN_KEYBOARD_HEIGHT_DP),
                        dpToPx(heightDp)
                );
                int safeMaximumHeightPx = Math.max(
                        dpToPx(DEFAULT_KEYBOARD_HEIGHT_DP),
                        Math.round(
                                getResources().getDisplayMetrics().heightPixels
                                        * 0.7f
                        )
                );
                int targetHeightPx = Math.min(
                        requestedHeightPx,
                        safeMaximumHeightPx
                );
                ViewGroup.LayoutParams containerParams =
                        inputContainer.getLayoutParams();
                if (containerParams != null) {
                    containerParams.height = targetHeightPx;
                    inputContainer.setLayoutParams(containerParams);
                } else {
                    inputContainer.setLayoutParams(new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT,
                            targetHeightPx
                    ));
                }
                inputContainer.setMinimumHeight(targetHeightPx);
                ViewGroup.LayoutParams webViewParams = owner.getLayoutParams();
                if (webViewParams != null
                        && webViewParams.height
                                != FrameLayout.LayoutParams.MATCH_PARENT) {
                    webViewParams.height =
                            FrameLayout.LayoutParams.MATCH_PARENT;
                    owner.setLayoutParams(webViewParams);
                }
                owner.requestLayout();
                inputContainer.requestLayout();
                if (getWindow() != null
                        && getWindow().getWindow() != null) {
                    getWindow().getWindow().getDecorView().requestLayout();
                }
            });
        }

        @JavascriptInterface
        public void requestPlover(String body, int requestId) {
            if (isCurrentInputView()) {
                V7ImeService.this.requestPlover(body, requestId);
            }
        }

        @JavascriptInterface
        public void changeInputMethod() {
            if (isCurrentInputView()) {
                owner.post(() -> {
                    if (!isCurrentInputView()) {
                        return;
                    }
                    InputMethodManager manager = (InputMethodManager)
                            getSystemService(INPUT_METHOD_SERVICE);
                    if (manager != null) {
                        manager.showInputMethodPicker();
                    }
                });
            }
        }
    }
}
