package com.huynhtrankhanh.v7ime;

import android.content.Context;
import android.text.Editable;
import android.text.Selection;
import android.text.InputType;
import android.view.KeyEvent;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.ExtractedText;
import android.view.inputmethod.ExtractedTextRequest;
import android.view.inputmethod.SurroundingText;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.AfterClass;
import org.junit.Before;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.annotation.LooperMode;
import org.robolectric.annotation.RealObject;
import org.robolectric.shadows.ShadowLooper;
import org.robolectric.shadows.ShadowWebView;
import java.io.*;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.*;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

/** Real service, InputConnection and JS protocol; only external runtimes are shadowed. */
@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE, sdk = 35, shadows = {
    V7PloverNativeFuzzTest.Sandbox.class,
    V7PloverNativeFuzzTest.Telex.class,
    V7PloverNativeFuzzTest.Inference.class,
    V7PloverNativeFuzzTest.Plover.class,
    V7PloverNativeFuzzTest.TrackedWebView.class
})
@LooperMode(LooperMode.Mode.PAUSED)
public class V7PloverNativeFuzzTest {
    private static boolean variedPlover;
    private static int translations;
    private static int inferenceCalls;
    private static boolean rejectPlover;
    private static Host schedulingHost;
    private static Random schedulingRandom;
    private static boolean alternateCandidates;
    private static int responseSeed;
    private static boolean inlinePloverReset;
    private static boolean inlinePloverTranslate;
    private static boolean rejectPloverReset;
    private static int resets;
    private static String traceRun = "";
    private static boolean delayedWarmup;
    private static boolean delayedTelexWarmup;
    private static boolean rejectSuggestionLookup;
    private static boolean failInference;
    private static boolean ploverPausedState;
    private static String forcedPloverPreedit;
    private static final List<Runnable> sandboxWarmups = new ArrayList<>();
    private static final List<Runnable> telexWarmups = new ArrayList<>();
    private static final List<BundledStrippedPloverRuntime.StateListener> ploverStateListeners = new ArrayList<>();
    private static final List<JSONArray> ploverOutputs = new ArrayList<>();
    private static final List<Runnable> suggestionReplies = new ArrayList<>();
    private static final List<String> suggestionQueries = new ArrayList<>();
    private static WebViewHarness activeWebViewHarness;
    @Before public void resetExternalResponses() {
        ploverReplies.clear(); duplicateHardware = false; variedPlover = false;
        translations = 0; inferenceCalls = 0; rejectPlover = false;
        schedulingHost = null; schedulingRandom = null; alternateCandidates = false;
        responseSeed = 0; ploverOutputs.clear();
        inlinePloverReset = false;
        inlinePloverTranslate = false; rejectPloverReset = false; resets = 0;
        delayedWarmup = false; delayedTelexWarmup = false;
        rejectSuggestionLookup = false; failInference = false;
        ploverPausedState = false; forcedPloverPreedit = null;
        sandboxWarmups.clear(); telexWarmups.clear(); ploverStateListeners.clear();
        traceRun = "";
        suggestionReplies.clear();
        suggestionQueries.clear();
        activeWebViewHarness = null;
    }
    public static class Ime extends V7ImeService {
        InputConnection connection;
        @Override public InputConnection getCurrentInputConnection() { return connection; }
    }
    private static Process node;
    private static BufferedReader input;
    private static PrintWriter output;
    private static int sessionSequence;
    private static synchronized JSONObject rpc(JSONObject call) throws Exception {
        if (node == null) {
            File rootDirectory = new File(System.getProperty("v7.test.root", ".")).getCanonicalFile();
            while (rootDirectory != null && !new File(rootDirectory, "scripts/native-ime-fuzz-host.cjs").isFile())
                rootDirectory = rootDirectory.getParentFile();
            if (rootDirectory == null) throw new IOException("Cannot locate native-ime-fuzz-host.cjs");
            String root = rootDirectory.getPath();
            node = new ProcessBuilder("node", root + "/scripts/native-ime-fuzz-host.cjs")
                    .redirectError(ProcessBuilder.Redirect.INHERIT).start();
            input = new BufferedReader(new InputStreamReader(node.getInputStream()));
            output = new PrintWriter(node.getOutputStream(), true);
        }
        output.println(call);
        String line = input.readLine();
        if (line == null) throw new IOException("Node protocol host stopped");
        JSONObject packet = new JSONObject(line);
        if (packet.has("hostError")) throw new IOException(packet.getString("hostError"));
        return packet;
    }
    @AfterClass public static void stopNode() {
        if (node != null) node.destroyForcibly();
        node = null;
    }
    @Implements(value = ImeJavaScriptSandbox.class, isInAndroidSdk = false)
    public static class Sandbox {
        private final int session = ++sessionSequence;
        private boolean ready;
        private boolean warming;
        private long generation;
        @Implementation protected void warmAsync(Executor executor, Runnable changed) {
            if (ready || warming) return;
            warming = true; long owner = generation;
            Runnable complete = () -> {
                if (owner != generation) return;
                warming = false; ready = true; changed.run();
            };
            if (delayedWarmup) sandboxWarmups.add(complete); else complete.run();
        }
        @Implementation protected boolean isReady() { return ready; }
        @Implementation protected long generation() { return generation; }
        @Implementation protected JSONObject dispatch(JSONObject command) throws Exception {
            return rpc(new JSONObject().put("session", session).put("command", command));
        }
        @Implementation protected JSONObject reply(int id, String value, String error) throws Exception {
            return rpc(new JSONObject().put("session", session).put("id", id)
                    .put("value", "null".equals(value) ? JSONObject.NULL : new JSONObject(value)).put("error", error));
        }
        @Implementation protected void close() {
            ready = false; warming = false; generation++;
            try { rpc(new JSONObject().put("session", session).put("close", true)); }
            catch (Exception e) { throw new AssertionError(e); }
        }
    }
    @Implements(value = TelexJavaScriptSandbox.class, isInAndroidSdk = false)
    public static class Telex {
        private boolean ready;
        private boolean warming;
        @Implementation protected void warmAsync(Executor executor, Runnable changed) {
            if (ready || warming) return;
            warming = true;
            Runnable complete = () -> { warming = false; ready = true; changed.run(); };
            if (delayedTelexWarmup) telexWarmups.add(complete); else complete.run();
        }
        @Implementation protected boolean isReady() { return ready; }
        @Implementation protected String convertIfReady(String raw) {
            if (!ready) return null;
            try { return rpc(new JSONObject().put("telex", raw)).getString("text"); }
            catch (Exception e) { throw new AssertionError(e); }
        }
        @Implementation protected TelexJavaScriptSandbox.StepResult stepKeyIfReady(String key) {
            if (!ready) return null;
            try {
                return TelexJavaScriptSandbox.StepResult.parse(
                        rpc(new JSONObject().put("telexStepKey", key)).getString("result"));
            } catch (Exception e) { throw new AssertionError(e); }
        }
        @Implementation protected TelexJavaScriptSandbox.StepResult stepBackspaceIfReady() {
            if (!ready) return null;
            try {
                return TelexJavaScriptSandbox.StepResult.parse(
                        rpc(new JSONObject().put("telexStepBackspace", true)).getString("result"));
            } catch (Exception e) { throw new AssertionError(e); }
        }
        @Implementation protected TelexJavaScriptSandbox.StepResult replayActionsIfReady(String actionsJson) {
            if (!ready) return null;
            try {
                return TelexJavaScriptSandbox.StepResult.parse(
                        rpc(new JSONObject().put("telexReplay", actionsJson)).getString("result"));
            } catch (Exception e) { throw new AssertionError(e); }
        }
        @Implementation protected void resetIfReady() {
            if (!ready) return;
            try { rpc(new JSONObject().put("telexReset", true)); }
            catch (Exception e) { throw new AssertionError(e); }
        }
        @Implementation protected void close() { ready = false; warming = false; }
    }
    @Implements(value = NativeInference.class, isInAndroidSdk = false)
    public static class Inference {
        @Implementation protected static String infer(Context context, String body) throws Exception {
            inferenceCalls++;
            if (failInference) throw new IOException("Injected model failure");
            JSONArray islands = new JSONObject(body).getJSONArray("islands");
            JSONArray parts = new JSONArray();
            JSONArray alternate = new JSONArray();
            for (int i = 0; i < islands.length(); i++) {
                JSONObject island = islands.getJSONObject(i);
                String decoded;
                if ("fixed".equals(island.getString("kind"))) decoded = island.getString("text");
                else switch (island.getString("code")) {
                    case "su3du5": decoded = "sử dụng"; break;
                    case "ti1na0": decoded = "tính năng"; break;
                    case "cho0phe6": decoded = "cho phép"; break;
                    default: decoded = "chính thức";
                }
                parts.put(decoded);
                alternate.put("fixed".equals(island.getString("kind")) ? decoded : "mở rộng");
            }
            JSONArray candidates = new JSONArray().put(parts);
            if (alternateCandidates) candidates.put(alternate);
            return new JSONObject().put("candidates", candidates).toString();
        }
    }
    private static final List<Runnable> ploverReplies = new ArrayList<>();
    @Implements(value = BundledStrippedPloverRuntime.class, isInAndroidSdk = false)
    public static class Plover {
        @Implementation protected boolean isPaused() { return ploverPausedState; }
        @Implementation protected void attachTo(FrameLayout host) {}
        @Implementation protected void detachFrom(FrameLayout host) {}
        @Implementation protected void addStateListener(BundledStrippedPloverRuntime.StateListener listener) {
            if (!ploverStateListeners.contains(listener)) ploverStateListeners.add(listener);
            listener.onPausedChanged(ploverPausedState);
        }
        @Implementation protected void removeStateListener(BundledStrippedPloverRuntime.StateListener listener) {
            ploverStateListeners.remove(listener);
        }
        @Implementation protected void addEventListener(BundledStrippedPloverRuntime.EventListener listener) {}
        @Implementation protected void removeEventListener(BundledStrippedPloverRuntime.EventListener listener) {}
        @Implementation protected void request(String body, BundledStrippedPloverRuntime.Callback callback) {
            try {
                JSONObject request = new JSONObject(body);
                if ("reverse_lookup".equals(request.getString("method"))) {
                    String translation = request.getJSONObject("params").getString("translation");
                    suggestionQueries.add(translation);
                    List<String> strokes = switch (translation) {
                        case "xin chào" -> List.of("SIN/KAU", "SWAU", "SKWAU", "A", "SW", "SWAU");
                        case "chào" -> List.of("KAU");
                        case "video" -> List.of("V-D");
                        case "don't" -> List.of("TKOPBT");
                        case "test-case" -> List.of("TEFT/KAES");
                        default -> List.of();
                    };
                    String response = new JSONObject().put("result",
                            new JSONObject().put("strokes", new JSONArray(strokes))).toString();
                    boolean fail = rejectSuggestionLookup;
                    suggestionReplies.add(() -> callback.onResult(fail ? "" : response, fail ? "Lookup failed" : ""));
                    return;
                }
                JSONArray text = new JSONArray();
                boolean translate = "translate".equals(request.getString("method"));
                if (translate) {
                    int sequence = translations++;
                    if (forcedPloverPreedit != null) {
                        if (!forcedPloverPreedit.isEmpty())
                            text.put(new JSONObject().put("type", "preedit").put("text", forcedPloverPreedit));
                    } else if (!variedPlover) text.put(new JSONObject().put("type", "preedit").put("text", "video"));
                    else switch (sequence % 9) {
                        case 0: text.put(new JSONObject().put("type", "preedit").put("text", sequence < 9 ? "v" : variedPreedit(sequence))); break;
                        case 1: text.put(new JSONObject().put("type", "preedit").put("text", "video playback grows much longer".repeat(sequence < 9 ? 1 : 1+Math.floorMod(responseSeed+sequence*13, 7)))); break;
                        case 2: text.put(new JSONObject().put("type", "preedit").put("text", sequence < 9 ? "vid" : variedPreedit(sequence))); break;
                        case 3: text.put(new JSONObject().put("type", "preedit").put("text", "")); break;
                        case 4: text.put(new JSONObject().put("type", "preedit").put("text", "🙂 tiếng Việt\n中 e\u0301".repeat(sequence < 9 ? 1 : 1+Math.floorMod(responseSeed+sequence, 5)))); break;
                        case 5:
                            text.put(new JSONObject().put("type", "committed").put("text", "committed "));
                            text.put(new JSONObject().put("type", "preedit").put("text", "next")); break;
                        case 6: text.put(new JSONObject().put("type", "preedit").put("text", "replacement with no shared prefix".repeat(sequence < 9 ? 1 : 1+Math.floorMod(responseSeed*3+sequence, 3)))); break;
                        case 7: text.put(new JSONObject().put("type", "committed").put("text", "done")); break;
                        case 8: break; // An empty output retracts the current preedit.
                    }
                }
                if (translate) ploverOutputs.add(text);
                String response = new JSONObject().put("result", new JSONObject().put("output", text)).toString();
                boolean resetFailure = !translate && request.optInt("id") != 0
                        && rejectPloverReset && ++resets % 5 == 1;
                boolean fail = resetFailure || (rejectPlover && translate && translations % 7 == 0);
                Runnable reply = () -> callback.onResult(fail ? "" : response, fail ? "Injected Plover failure" : "");
                if (translate ? inlinePloverTranslate : inlinePloverReset) reply.run(); else ploverReplies.add(reply);
            } catch (Exception e) { throw new AssertionError(e); }
        }
    }
    @Implements(WebView.class)
    public static class TrackedWebView extends ShadowWebView {
        @RealObject private WebView realWebView;
        @Override @Implementation protected void addJavascriptInterface(Object obj, String interfaceName) {
            super.addJavascriptInterface(obj, interfaceName);
            if (activeWebViewHarness != null && "AndroidIme".equals(interfaceName)) {
                activeWebViewHarness.onInterfaceAdded(realWebView, obj);
            }
        }
        @Override @Implementation protected void setWebViewClient(WebViewClient client) {
            super.setWebViewClient(client);
            if (activeWebViewHarness != null) activeWebViewHarness.onClientSet(realWebView, client);
        }
        @Override @Implementation protected void loadUrl(String url) {
            super.loadUrl(url);
            if (activeWebViewHarness != null) activeWebViewHarness.onLoadUrl(realWebView, url);
        }
        @Override @Implementation protected void evaluateJavascript(String script, ValueCallback<String> callback) {
            super.evaluateJavascript(script, callback);
            if (activeWebViewHarness != null) activeWebViewHarness.onEvaluateJavascript(realWebView, script);
        }
        @Override @Implementation protected void destroy() {
            if (activeWebViewHarness != null) activeWebViewHarness.onDestroy(realWebView);
            super.destroy();
        }
    }
    private static String variedPreedit(int sequence) {
        Random random = new Random(((long) responseSeed << 32) ^ sequence);
        String[] alphabet = {"a", "đ", "ế", "中", "🙂", "e\u0301", " ", "\n", "\t", ".", "'", "Ω"};
        StringBuilder result = new StringBuilder();
        int tokens = random.nextInt(257);
        for (int i = 0; i < tokens; i++) result.append(alphabet[random.nextInt(alphabet.length)]);
        return result.toString();
    }
    private static class Host extends BaseInputConnection {
        final Ime ime;
        final EditText editor;
        final List<Runnable> selections = new ArrayList<>();
        boolean omitBounds;
        boolean reentrant;
        boolean partialExtraction;
        boolean extractionUnavailable;
        boolean surroundingUnavailable;
        boolean staleExtraction;
        boolean cursorTextUnavailable;
        String cachedText;
        int cachedCaret;
        int rejectedWrites;
        int rejectedFinishes;
        final List<String> published = new ArrayList<>();
        @Override public boolean sendKeyEvent(KeyEvent event) {
            assertFalse("Printable hardware key leaked to the host", event.getKeyCode() >= KeyEvent.KEYCODE_A
                    && event.getKeyCode() <= KeyEvent.KEYCODE_Z);
            if (event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN) {
                int start = Selection.getSelectionStart(getEditable()), end = Selection.getSelectionEnd(getEditable());
                super.finishComposingText();
                getEditable().replace(Math.min(start, end), Math.max(start, end), "\n");
                int caret = Math.min(start, end) + 1;
                Selection.setSelection(getEditable(), caret);
                ime.onUpdateSelection(start, end, caret, caret, -1, -1);
            }
            return true;
        }
        Host(Ime ime) { this(ime, "prefix "); }
        Host(Ime ime, String prefix) {
            super(new EditText(ime), true); this.ime = ime; editor = new EditText(ime);
            editor.setText(prefix); Selection.setSelection(editor.getText(), editor.length());
        }
        @Override public Editable getEditable() { return editor.getText(); }
        @Override public CharSequence getTextBeforeCursor(int length, int flags) {
            return cursorTextUnavailable ? null : super.getTextBeforeCursor(length, flags);
        }
        @Override public ExtractedText getExtractedText(ExtractedTextRequest request, int flags) {
            if (extractionUnavailable) return null;
            ExtractedText text = new ExtractedText();
            if (staleExtraction && cachedText != null) {
                text.text = cachedText; text.startOffset = 0;
                text.selectionStart = text.selectionEnd = cachedCaret;
                return text;
            }
            int offset = partialExtraction ? Math.max(0, Math.min(Selection.getSelectionStart(getEditable()),
                    Selection.getSelectionEnd(getEditable())) - 1) : 0;
            text.text = getEditable().subSequence(offset, getEditable().length()); text.startOffset = offset;
            text.selectionStart = Selection.getSelectionStart(getEditable()) - offset;
            text.selectionEnd = Selection.getSelectionEnd(getEditable()) - offset;
            if (Boolean.getBoolean("v7.trace") && !traceRun.isEmpty()) {
                try { System.err.println(traceRun+" QUERY offset="+offset+" rel="+text.selectionStart+":"+text.selectionEnd+" origin="+field(ime,"preeditStart")+" preedit="+field(ime,"preeditText")); }
                catch (Exception e) { throw new AssertionError(e); }
            }
            return text;
        }
        @Override public SurroundingText getSurroundingText(int before, int after, int flags) {
            return surroundingUnavailable ? null : super.getSurroundingText(before, after, flags);
        }
        @Override public boolean setComposingText(CharSequence text, int position) {
            published.add(text.toString());
            if (rejectedWrites > 0) { rejectedWrites--; return false; }
            int old = Selection.getSelectionStart(getEditable());
            boolean result = super.setComposingText(text, position);
            recordSelection(old, text.toString());
            return result;
        }
        @Override public boolean commitText(CharSequence text, int position) {
            int old = Selection.getSelectionStart(getEditable());
            boolean result = super.commitText(text, position);
            recordSelection(old, "commit:"+text);
            return result;
        }
        @Override public boolean finishComposingText() {
            if (rejectedFinishes > 0) { rejectedFinishes--; return false; }
            int old = Selection.getSelectionStart(getEditable());
            boolean result = super.finishComposingText();
            recordSelection(old, "finish");
            return result;
        }
        private void recordSelection(int old, String text) {
            int end = Selection.getSelectionStart(getEditable());
            if (staleExtraction && text.contains("[0a00a0]")) {
                cachedText = getEditable().toString(); cachedCaret = end;
            }
            int a = omitBounds ? -1 : getComposingSpanStart(getEditable());
            int z = omitBounds ? -1 : getComposingSpanEnd(getEditable());
            String publishedOrigin;
            try { publishedOrigin = " writeOrigin="+field(ime, "preeditStart")+" writePreedit="+field(ime, "preeditText"); }
            catch (Exception e) { throw new AssertionError(e); }
            if (Boolean.getBoolean("v7.trace") && !traceRun.isEmpty()) System.err.println(traceRun+" WRITE old="+old+" new="+end+publishedOrigin+" text="+text);
            Runnable callback = () -> {
                try {
                    int before = epoch(ime);
                    String origin = " origin="+field(ime, "preeditStart")+" preedit="+field(ime, "preeditText")
                            +" live="+Selection.getSelectionStart(getEditable());
                    ime.onUpdateSelection(old, old, end, end, a, z);
                    assertEquals("Own callback reset session old="+old+" new="+end+" bounds="+a+":"+z
                            +" callback text="+text+" editor="+getEditable()+origin+publishedOrigin, before, epoch(ime));
                } catch (Exception e) { throw new AssertionError(e); }
            };
            if (reentrant) callback.run();
            selections.add(callback);
        }
    }
    private static int epoch(Ime ime) throws Exception {
        Field field = V7ImeService.class.getDeclaredField("inputGeneration"); field.setAccessible(true);
        return ((java.util.concurrent.atomic.AtomicInteger) field.get(ime)).get();
    }
    private static long time;
    private static void chord(Ime ime, int... keys) {
        for (int code : keys) assertTrue(ime.onKeyDown(code, new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, code, 0)));
        for (int code : keys) assertTrue(ime.onKeyUp(code, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, code, 0)));
    }
    private static boolean duplicateHardware;
    private static void hardware(Ime ime, int action, int code, int modifiers) {
        KeyEvent event = new KeyEvent(0, ++time, action, code, 0, modifiers);
        boolean handled = action == KeyEvent.ACTION_DOWN ? ime.onKeyDown(code, event) : ime.onKeyUp(code, event);
        assertTrue("key="+code+" action="+action, handled);
        if (duplicateHardware) {
            if (action == KeyEvent.ACTION_DOWN) assertTrue(ime.onKeyDown(code, event));
            else assertTrue(ime.onKeyUp(code, event));
        }
        if (schedulingHost != null) {
            if (!schedulingHost.selections.isEmpty() && schedulingRandom.nextInt(4) == 0)
                schedulingHost.selections.remove(schedulingRandom.nextInt(schedulingHost.selections.size())).run();
            if (!ploverReplies.isEmpty() && schedulingRandom.nextInt(5) == 0)
                ploverReplies.remove(schedulingRandom.nextInt(ploverReplies.size())).run();
        }
    }
    private static void input(Ime ime, boolean caps, int... codes) {
        int modifiers = caps ? KeyEvent.META_CAPS_LOCK_ON : 0;
        for (int code : codes) hardware(ime, KeyEvent.ACTION_DOWN, code, modifiers);
        List<Integer> release = new ArrayList<>(); for (int code : codes) release.add(code);
        if (schedulingRandom != null) Collections.shuffle(release, schedulingRandom);
        for (int code : release) hardware(ime, KeyEvent.ACTION_UP, code, modifiers);
    }
    private static class Part {
        final String text;
        final boolean capital;
        Part(String text, boolean capital) { this.text = text; this.capital = capital; }
    }
    private static String render(List<Part> parts) {
        StringBuilder text = new StringBuilder("prefix ");
        for (int i = 0; i < parts.size(); i++) {
            if (i > 0 && !(parts.get(i - 1).capital && parts.get(i).capital)) text.append(' ');
            text.append(parts.get(i).text);
        }
        return text.toString();
    }
    @Test public void fuzzModeSwitchesAndEditorAcknowledgements() throws Exception {
        requireScenario("basic");
        int seeds = Integer.getInteger("v7.fuzz.seeds", 100);
        int steps = Integer.getInteger("v7.fuzz.steps", 100);
        int firstSeed = Integer.getInteger("v7.fuzz.firstSeed", 0);
        for (int seed = firstSeed; seed < firstSeed + seeds; seed++) {
            Random random = new Random(seed);
            ploverReplies.clear();
            Ime ime = Robolectric.buildService(Ime.class).create().get();
            Host host = new Host(ime); ime.connection = host;
            host.extractionUnavailable = seed % 7 == 0;
            android.view.inputmethod.EditorInfo info = new android.view.inputmethod.EditorInfo();
            info.initialSelStart = info.initialSelEnd = host.editor.length();
            ime.onStartInput(info, false);
            ShadowLooper.idleMainLooper();
            int generation = epoch(ime);
            boolean plover = false;
            String preedit = null;
            List<Part> fixed = new ArrayList<>();
            List<String> history = new ArrayList<>();
            for (int step = 0; step < steps; step++) {
                int action = random.nextInt(5);
                boolean caps = random.nextBoolean();
                history.add(action+(caps ? "U" : "L"));
                duplicateHardware = random.nextBoolean();
                host.omitBounds = random.nextBoolean();
                host.partialExtraction = random.nextBoolean();
                host.reentrant = random.nextInt(5) == 0;
                int modifiers = caps ? KeyEvent.META_CAPS_LOCK_ON : 0;
                if (action == 0) {
                    input(ime, caps, KeyEvent.KEYCODE_Q);
                    if (plover && preedit != null) { fixed.add(new Part(preedit, false)); preedit = null; }
                    plover = !plover;
                } else {
                    if (action == 1) input(ime, caps, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
                    else if (action == 2) input(ime, caps, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
                    else if (action == 3) {
                        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SHIFT_LEFT, modifiers | KeyEvent.META_SHIFT_ON);
                        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, modifiers | KeyEvent.META_SHIFT_ON);
                        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, modifiers | KeyEvent.META_SHIFT_ON);
                        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_SHIFT_LEFT, modifiers);
                    } else input(ime, caps, KeyEvent.KEYCODE_7);
                    if (plover) {
                        // Numeric row keys have no assigned Plover chord in this layout.
                        if (action != 4) preedit = caps ? "VIDEO" : "video";
                    } else {
                        String text = action == 1 ? "chính thức" : action == 2 ? "ta" : action == 3 ? "A" : "7";
                        fixed.add(new Part(caps ? text.toUpperCase(Locale.forLanguageTag("vi")) : text, action >= 3));
                    }
                }
                if (!host.selections.isEmpty() && random.nextBoolean()) {
                    Runnable callback = host.selections.remove(random.nextInt(host.selections.size()));
                    callback.run();
                    if (random.nextBoolean()) callback.run();
                }
                if (!ploverReplies.isEmpty() && random.nextBoolean())
                    ploverReplies.remove(random.nextInt(ploverReplies.size())).run();
                if (random.nextInt(5) == 0) ShadowLooper.idleMainLooper();
                assertEquals("seed="+seed+" steps="+history+" IME-owned callbacks cleared the session", generation, epoch(ime));
            }
            for (int count = 0; count < steps * 30 && (!ploverReplies.isEmpty() || !host.selections.isEmpty()); count++) {
                if (!ploverReplies.isEmpty()) ploverReplies.remove(random.nextInt(ploverReplies.size())).run();
                if (!host.selections.isEmpty()) {
                    Runnable callback = host.selections.remove(random.nextInt(host.selections.size()));
                    callback.run();
                    if (random.nextBoolean()) callback.run();
                }
                assertEquals("seed="+seed+" drain="+count+" IME-owned callbacks cleared the session", generation, epoch(ime));
            }
            assertTrue("seed="+seed+" Plover did not drain", ploverReplies.isEmpty());
            List<Part> expected = new ArrayList<>(fixed);
            if (preedit != null) expected.add(new Part(preedit, false));
            assertEquals("seed="+seed+" steps="+history, render(expected), host.editor.getText().toString());
            JSONObject snapshot = new JSONObject((String) field(ime, "inputSnapshot"));
            assertEquals("seed="+seed+" final mode", plover, snapshot.getBoolean("ploverEnabled"));
            ime.onDestroy();
            if ((seed - firstSeed + 1) % 25 == 0)
                System.out.println("Native fuzz: " + (seed - firstSeed + 1) + " seeds x " + steps + " steps passed");
        }
    }
    private static Object field(Ime ime, String name) throws Exception {
        Field field = V7ImeService.class.getDeclaredField(name); field.setAccessible(true); return field.get(ime);
    }
    private static void command(Ime ime, String type, int index) throws Exception {
        java.lang.reflect.Method method = V7ImeService.class.getDeclaredMethod("dispatchInputCommand", JSONObject.class);
        method.setAccessible(true);
        method.invoke(ime, new JSONObject().put("type", type).put("index", index).put("epoch", epoch(ime)));
    }
    private static void settle(Host host, Random timing, boolean hostile) throws Exception {
        for (int turn = 0; turn < 20000; turn++) {
            if (ploverReplies.isEmpty() && host.selections.isEmpty()) {
                ShadowLooper.idleMainLooper();
                if (ploverReplies.isEmpty() && host.selections.isEmpty()) return;
            }
            if (!host.selections.isEmpty() && (ploverReplies.isEmpty() || timing.nextBoolean())) {
                int at = hostile ? timing.nextInt(host.selections.size()) : 0;
                Runnable callback = host.selections.remove(at); callback.run();
                if (hostile && timing.nextBoolean()) callback.run();
            } else if (!ploverReplies.isEmpty()) {
                int at = hostile ? timing.nextInt(ploverReplies.size()) : 0;
                Runnable callback = ploverReplies.remove(at); callback.run();
                if (hostile && timing.nextInt(5) == 0) callback.run();
            }
        }
        fail("Native input did not settle: replies="+ploverReplies.size()+" selections="+host.selections.size());
    }
    private static android.view.inputmethod.EditorInfo editorInfo(Host host) {
        android.view.inputmethod.EditorInfo info = new android.view.inputmethod.EditorInfo();
        info.initialSelStart = Selection.getSelectionStart(host.getEditable());
        info.initialSelEnd = Selection.getSelectionEnd(host.getEditable());
        return info;
    }
    private static void modifiers(Ime ime, boolean telex) {
        ime.onKeyDown(KeyEvent.KEYCODE_CTRL_LEFT, new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, 0, KeyEvent.META_CTRL_ON));
        int key = telex ? KeyEvent.KEYCODE_TAB : KeyEvent.KEYCODE_SHIFT_LEFT;
        int flags = KeyEvent.META_CTRL_ON | (telex ? 0 : KeyEvent.META_SHIFT_ON);
        ime.onKeyDown(key, new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, key, 0, flags));
        ime.onKeyUp(key, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, key, 0, KeyEvent.META_CTRL_ON));
        ime.onKeyUp(KeyEvent.KEYCODE_CTRL_LEFT, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0));
    }
    private static List<String> runScenario(int seed, int steps, boolean hostile, boolean sustainedPlover) throws Exception {
        ploverReplies.clear(); duplicateHardware = false; translations = 0; inferenceCalls = 0;
        variedPlover = true; rejectPlover = seed % 3 == 0; alternateCandidates = true; responseSeed = seed;
        resets = 0; rejectPloverReset = seed % 3 == 1;
        inlinePloverReset = hostile && seed % 4 < 2;
        inlinePloverTranslate = hostile && seed % 4 == 1;
        ploverOutputs.clear();
        Random actions = new Random(seed), timing = new Random(seed ^ 0x5deece66dL);
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime, "prefix 🙂 "); ime.connection = host;
        ime.onStartInput(editorInfo(host), false); ShadowLooper.idleMainLooper();
        host.extractionUnavailable = hostile && seed % 7 == 0;
        host.staleExtraction = hostile && seed % 13 == 0;
        if (sustainedPlover && hostile && seed % 11 == 0) {
            host.extractionUnavailable = true; host.surroundingUnavailable = true;
        }
        // Every scenario starts with a V7 island; sustained runs enter Plover
        // once and never toggle again while that island is repeatedly inferred.
        boolean withV7 = !sustainedPlover || seed % 2 == 0;
        if (withV7) input(ime, false, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        settle(host, timing, hostile);
        if (sustainedPlover) { input(ime, false, KeyEvent.KEYCODE_Q); settle(host, timing, hostile); }
        List<String> result = new ArrayList<>(), history = new ArrayList<>();
        traceRun = "seed="+seed+" hostile="+hostile+" sustained="+sustainedPlover;
        if (hostile) { schedulingHost = host; schedulingRandom = timing; }
        try {
            for (int step = 0; step < steps; step++) {
                int action = sustainedPlover ? 1 + actions.nextInt(8) : actions.nextInt(27);
                boolean caps = actions.nextBoolean(); history.add(action+(caps ? "U" : "L"));
                if (Boolean.getBoolean("v7.trace")) System.err.println(traceRun+" STEP "+step+" action="+action+" caps="+caps);
                // Explicit commits/cursor moves operate on settled text; view
                // resets intentionally occur while completed input is queued.
                boolean boundary = action >= 9 && action != 14 && action != 24;
                if (boundary) settle(host, timing, hostile);
                int generation = epoch(ime);
                host.omitBounds = hostile && timing.nextBoolean();
                host.partialExtraction = hostile && timing.nextBoolean();
                host.reentrant = hostile && timing.nextInt(3) == 0;
                duplicateHardware = hostile && timing.nextBoolean();
                switch (action) {
                    case 0: input(ime, caps, KeyEvent.KEYCODE_Q); break;
                    case 1: input(ime, caps, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M); break;
                    case 2: input(ime, caps, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C); break;
                    case 3:
                        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, KeyEvent.META_SHIFT_ON | (caps ? KeyEvent.META_CAPS_LOCK_ON : 0));
                        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, KeyEvent.META_SHIFT_ON | (caps ? KeyEvent.META_CAPS_LOCK_ON : 0)); break;
                    case 4: input(ime, caps, KeyEvent.KEYCODE_7); break;
                    case 5: input(ime, caps, KeyEvent.KEYCODE_SPACE); break;
                    case 6: input(ime, caps, KeyEvent.KEYCODE_A, KeyEvent.KEYCODE_I); break; // S-P spacing.
                    case 7: input(ime, caps, KeyEvent.KEYCODE_A, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_S, KeyEvent.KEYCODE_R,
                            KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_V, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_U,
                            KeyEvent.KEYCODE_J, KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_L, KeyEvent.KEYCODE_G); break;
                    case 8: input(ime, caps, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_O); break; // TP-PL punctuation.
                    case 9: paste(ime, 0, " literal 🙂\nΩ "); break;
                    case 10: command(ime, "select", caps ? 1 : 0); break;
                    case 11: input(ime, caps, KeyEvent.KEYCODE_LEFT_BRACKET); break;
                    case 12: input(ime, caps, KeyEvent.KEYCODE_APOSTROPHE); break;
                    case 13: ime.onStartInput(editorInfo(host), true); break;
                    case 14:
                        ime.onFinishInputView(false); ime.onStartInputView(editorInfo(host), false); break;
                    case 15: {
                        int old = Selection.getSelectionStart(host.getEditable());
                        int moved = Math.max(0, host.editor.length() - 2);
                        Selection.setSelection(host.getEditable(), moved);
                        ime.onUpdateSelection(old, old, moved, moved, -1, -1); break;
                    }
                    case 16:
                        modifiers(ime, false); modifiers(ime, false); break;
                    case 17:
                        host.rejectedWrites = 1;
                        input(ime, caps, KeyEvent.KEYCODE_7);
                        command(ime, "refresh", 0); break;
                    case 18:
                        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_W, 0);
                        ime.onFinishInputView(false); ime.onStartInputView(editorInfo(host), false);
                        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_W, 0); break;
                    case 19: modifiers(ime, true); modifiers(ime, true); break;
                    case 20:
                        input(ime, caps, KeyEvent.KEYCODE_ENTER); break;
                    case 21:
                        ime.onFinishInput(); ime.onStartInput(editorInfo(host), false); break;
                    case 22:
                        modifiers(ime, true);
                        input(ime, false, KeyEvent.KEYCODE_T); input(ime, false, KeyEvent.KEYCODE_I);
                        input(ime, false, KeyEvent.KEYCODE_E); input(ime, false, KeyEvent.KEYCODE_E);
                        input(ime, false, KeyEvent.KEYCODE_N); input(ime, false, KeyEvent.KEYCODE_G);
                        input(ime, false, KeyEvent.KEYCODE_S); input(ime, false, KeyEvent.KEYCODE_SPACE);
                        modifiers(ime, true); break;
                    case 23:
                        host.rejectedFinishes = 1;
                        input(ime, caps, KeyEvent.KEYCODE_SPACE); break;
                    case 24:
                        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, KeyEvent.META_SHIFT_ON);
                        ime.onFinishInputView(false); ime.onStartInputView(editorInfo(host), false);
                        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, KeyEvent.META_SHIFT_ON); break;
                    case 25:
                        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_C, 0);
                        assertTrue(ime.onKeyDown(KeyEvent.KEYCODE_C, new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_C, 1)));
                        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_C, 0); break;
                    case 26: input(ime, caps, KeyEvent.KEYCODE_NUMPAD_7); break;
                    default: throw new AssertionError(action);
                }
                if (action < 9 || action == 14 || action == 17 || action == 18)
                    assertEquals("Unexpected session reset seed="+seed+" actions="+history, generation, epoch(ime));
                if (!hostile) settle(host, timing, false);
                else {
                    if (!host.selections.isEmpty() && timing.nextBoolean()) host.selections.remove(timing.nextInt(host.selections.size())).run();
                    if (!ploverReplies.isEmpty() && timing.nextInt(3) == 0) ploverReplies.remove(timing.nextInt(ploverReplies.size())).run();
                }
                // Compare at fixed checkpoints, without extra physical input to
                // unstick progress. Use the same semantic checkpoints in both runs.
                if (step % 12 == 11 || boundary || step == steps - 1) {
                    settle(host, timing, hostile); command(ime, "refresh", 0); settle(host, timing, hostile);
                    JSONObject snapshot = new JSONObject((String) field(ime, "inputSnapshot"));
                    assertFalse("Raw V7 persisted seed="+seed+" actions="+history, snapshot.getString("text").contains("[0a00a0]"));
                    result.add(history+"\n"+host.editor.getText().toString()+"|"+snapshot.getString("text")+"|"+snapshot.getBoolean("ploverEnabled")+"|"+epoch(ime));
                }
            }
            if (sustainedPlover && withV7) assertTrue("Sustained Plover must keep exercising inference", inferenceCalls > 1);
            return result;
        } catch (Throwable error) {
            throw new AssertionError("seed="+seed+" hostile="+hostile+" sustained="+sustainedPlover+" actions="+history, error);
        } finally { traceRun = ""; schedulingHost = null; schedulingRandom = null; ime.onDestroy(); }
    }
    @Test public void fuzzEditingAndLifecycleAgainstImmediateExecution() throws Exception {
        requireScenario("lifecycle");
        int seeds = Integer.getInteger("v7.fuzz.seeds", 100), steps = Integer.getInteger("v7.fuzz.steps", 100);
        int first = Integer.getInteger("v7.fuzz.firstSeed", 0);
        for (int seed = first; seed < first + seeds; seed++) {
            compareScenarios(seed, steps, false);
            if ((seed-first+1)%25 == 0) System.out.println("Lifecycle fuzz: "+(seed-first+1)+" seeds x "+steps+" steps passed twice");
        }
    }
    @Test public void fuzzSustainedVariedPloverOverV7AgainstImmediateExecution() throws Exception {
        requireScenario("plover");
        int seeds = Integer.getInteger("v7.fuzz.seeds", 100), steps = Integer.getInteger("v7.fuzz.steps", 100);
        int first = Integer.getInteger("v7.fuzz.firstSeed", 0);
        for (int seed = first; seed < first + seeds; seed++) {
            compareScenarios(seed, steps, true);
            if ((seed-first+1)%25 == 0) System.out.println("Sustained Plover fuzz: "+(seed-first+1)+" seeds x "+steps+" steps passed twice");
        }
    }

    @Test public void ploverSuggestionsReadNormalTypingAndPloverPreedit() throws Exception {
        requireScenario("suggestions");
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        Host host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
        chord(ime, KeyEvent.KEYCODE_Q);
        modifiers(ime, false);
        replaceEditorText(host, "🙂 Earlier. Xin   cha\u0300o! ", -1);
        settleSuggestions();
        assertTrue(suggestionQueries.isEmpty());

        modifiers(ime, false);
        settleSuggestions();
        assertEquals(List.of("Xin chào", "xin chào"), suggestionQueries);
        JSONObject suggestion = new JSONObject((String) field(ime, "ploverSuggestion"));
        assertEquals("xin chào", suggestion.getString("translation"));
        assertEquals("[\"A\",\"SW\",\"SWAU\",\"SKWAU\"]", suggestion.getJSONArray("strokes").toString());

        input(ime, false, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        assertFalse(ploverReplies.isEmpty());
        for (Runnable reply : new ArrayList<>(ploverReplies)) reply.run();
        ploverReplies.clear();
        settleSuggestions();
        assertTrue(host.getEditable().toString().endsWith("video"));
        assertSuggestion(ime, "video", "after translating a stroke");

        startSuggestionEditor(ime, "secret video", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        int queriesBeforePassword = suggestionQueries.size();
        settleSuggestions();
        assertSuggestion(ime, null, "password editor");
        assertEquals(queriesBeforePassword, suggestionQueries.size());
        service.destroy();
    }

    @Test public void fuzzPloverSuggestionsAcrossEditorEditsAndDelayedReplies() throws Exception {
        requireScenario("suggestions");
        String[] contexts = {
                "noise video. ", "noise Xin\tcha\u0300o!", "video\n", "don't", "x".repeat(129),
                "x".repeat(129) + " chào?", "unmatched", "video, test-case", "", "chào"
        };
        String[] expected = {"video", "xin chào", null, "don't", null, "chào", null, "test-case", null, "chào"};
        int seeds = Integer.getInteger("v7.fuzz.seeds", 100);
        int steps = Integer.getInteger("v7.fuzz.steps", 100);
        int first = Integer.getInteger("v7.fuzz.firstSeed", 0);
        for (int seed = first; seed < first + seeds; seed++) {
            Random random = new Random(seed);
            var service = Robolectric.buildService(Ime.class).create();
            Ime ime = service.get();
            Host host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
            chord(ime, KeyEvent.KEYCODE_Q);
            boolean plover = true, steno = true, visible = true;
            int context = 8;
            for (int step = 0; step < steps; step++) {
                switch (random.nextInt(8)) {
                    case 0 -> {
                        if (steno) {
                            chord(ime, KeyEvent.KEYCODE_Q);
                            plover = !plover;
                        }
                    }
                    case 1 -> {
                        modifiers(ime, false);
                        steno = !steno;
                    }
                    case 2 -> {
                        if (visible) ime.onFinishInputView(false);
                        else ime.onStartInputView(editorInfo(host), false);
                        visible = !visible;
                    }
                    case 3 -> {
                        host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
                        context = 8;
                        visible = true;
                    }
                    default -> {
                        context = random.nextInt(contexts.length);
                        String before = contexts[context];
                        String tail = random.nextBoolean() ? " after" : "";
                        host.cursorTextUnavailable = random.nextInt(6) == 0;
                        replaceEditorText(host, before + tail, before.length());
                    }
                }
                String textBeforeLookup = host.getEditable().toString();
                int caretBeforeLookup = Selection.getSelectionStart(host.getEditable());
                String expectedTranslation = plover && steno && visible && !host.cursorTextUnavailable
                        ? expected[context] : null;
                String description = "seed=" + seed + " step=" + step + " context=" + context;
                advanceSuggestionClock();
                assertTrue("Only one lookup may be pending", suggestionReplies.size() <= 1);
                if (random.nextBoolean()) {
                    settleSuggestions();
                    assertSuggestion(ime, expectedTranslation, description);
                } else if (!"null".equals(field(ime, "ploverSuggestion"))) {
                    assertSuggestion(ime, expectedTranslation, description);
                }
                assertEquals(description, textBeforeLookup, host.getEditable().toString());
                assertEquals(description, caretBeforeLookup, Selection.getSelectionStart(host.getEditable()));
                assertEquals(description, caretBeforeLookup,
                        Selection.getSelectionEnd(host.getEditable()));
            }
            settleSuggestions();
            service.destroy();
            ploverReplies.clear();
            suggestionQueries.clear();
            if ((seed - first + 1) % 25 == 0)
                System.out.println("Plover suggestion fuzz: " + (seed - first + 1) + " seeds x " + steps + " steps passed");
        }
    }

    private static Host startSuggestionEditor(Ime ime, String text, int inputType) {
        Host host = new Host(ime, text);
        ime.connection = host;
        EditorInfo info = editorInfo(host);
        info.inputType = inputType;
        ime.onStartInput(info, false);
        ime.onStartInputView(info, false);
        ShadowLooper.idleMainLooper();
        return host;
    }

    private static void replaceEditorText(Host host, String text, int caret) {
        int old = Selection.getSelectionStart(host.getEditable());
        host.editor.setText(text);
        int next = caret < 0 ? text.length() : caret;
        Selection.setSelection(host.getEditable(), next);
        host.ime.onUpdateSelection(old, old, next, next, -1, -1);
        assertEquals(text, host.getEditable().toString());
    }

    private static void advanceSuggestionClock() {
        ShadowLooper.idleMainLooper();
        ShadowLooper.idleMainLooper(150, TimeUnit.MILLISECONDS);
    }

    private static void settleSuggestions() {
        for (int i = 0; i < 10; i++) {
            advanceSuggestionClock();
            if (suggestionReplies.isEmpty()) return;
            suggestionReplies.remove(0).run();
        }
        fail("Plover suggestion requests did not settle");
    }

    private static void assertSuggestion(Ime ime, String translation, String description) throws Exception {
        String result = (String) field(ime, "ploverSuggestion");
        assertEquals(description, translation, "null".equals(result) ? null
                : new JSONObject(result).getString("translation"));
    }
    private static void compareScenarios(int seed, int steps, boolean sustained) throws Exception {
        List<String> immediate = runScenario(seed, steps, false, sustained);
        List<String> delayed = runScenario(seed, steps, true, sustained);
        assertEquals("checkpoint count", immediate.size(), delayed.size());
        for (int checkpoint = 0; checkpoint < immediate.size(); checkpoint++)
            if (!immediate.get(checkpoint).equals(delayed.get(checkpoint)))
                fail("Timing changed result seed="+seed+" sustained="+sustained+" checkpoint="+checkpoint
                        +"\nexpected="+JSONObject.quote(immediate.get(checkpoint))+"\nactual="+JSONObject.quote(delayed.get(checkpoint)));
    }
    private static void requireScenario(String scenario) {
        String selected = System.getProperty("v7.fuzz.scenario", "all");
        org.junit.Assume.assumeTrue("Scenario disabled: "+scenario, "all".equals(selected) || scenario.equals(selected));
    }
    private static void paste(Ime ime, int slot, String value) {
        new ClipboardSlotStore(ime).set(slot, value);
        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.META_CTRL_ON);
        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_0 + slot, KeyEvent.META_CTRL_ON);
        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0);
        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_0 + slot, 0);
    }
    @Test public void recordedDictionarySegmentSurvivesPloverExitAndNativeCallbacks() throws Exception {
        ploverReplies.clear(); duplicateHardware = true;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        String prefix = "Tháng 6 vừa qua, YouTube ";
        Host host = new Host(ime, prefix); ime.connection = host;
        ShadowLooper.idleMainLooper();
        host.omitBounds = true; host.reentrant = true;
        chord(ime, KeyEvent.KEYCODE_A, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_S, KeyEvent.KEYCODE_R,
                KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_V, KeyEvent.KEYCODE_SPACE,
                KeyEvent.KEYCODE_U, KeyEvent.KEYCODE_J, KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_L, KeyEvent.KEYCODE_G);
        paste(ime, 0, " đưa vào ");
        chord(ime, KeyEvent.KEYCODE_A, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_F,
                KeyEvent.KEYCODE_V, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_U, KeyEvent.KEYCODE_J,
                KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_K, KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_P,
                KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_H);
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_S, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_V,
                KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M, KeyEvent.KEYCODE_U, KeyEvent.KEYCODE_I,
                KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_H);
        chord(ime, KeyEvent.KEYCODE_A, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_R, KeyEvent.KEYCODE_V,
                KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_J, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_O,
                KeyEvent.KEYCODE_L, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_H);
        paste(ime, 1, " phát ");
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_Q);
        chord(ime, KeyEvent.KEYCODE_A); // The video translation stays pending.
        chord(ime, KeyEvent.KEYCODE_Q);
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        Collections.reverse(host.selections);
        while (!host.selections.isEmpty()) { Runnable callback = host.selections.remove(0); callback.run(); callback.run(); }
        assertEquals(generation, epoch(ime));
        assertEquals(prefix+"chính thức đưa vào sử dụng tính năng cho phép phát video ta", host.editor.getText().toString());
        assertFalse(new JSONObject((String) field(ime, "inputSnapshot")).getBoolean("ploverEnabled"));
        assertTrue(host.published.stream().anyMatch(text -> text.contains("[D: chi1thu6]") && text.contains("[D: cho0phe6]")));
        ime.onDestroy();
    }
    @Test public void reentrantRawPublicationCallbackCannotInvalidateItsInferenceReply() throws Exception {
        ploverReplies.clear();
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        host.omitBounds = true;
        host.reentrant = true;
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        chord(ime, KeyEvent.KEYCODE_Q);
        chord(ime, KeyEvent.KEYCODE_A);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        chord(ime, KeyEvent.KEYCODE_Q);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        assertEquals(generation, epoch(ime));
        assertEquals("prefix chính thức video", host.editor.getText().toString());
        assertTrue(host.published.contains("[0a00a0] video"));
        ime.onDestroy();
    }
    @Test public void queuedPloverExitUsesV7RulesForShiftedLettersAndDigits() throws Exception {
        ploverReplies.clear();
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_Q); // Enter Plover.
        chord(ime, KeyEvent.KEYCODE_A); // Translation deliberately left pending.
        chord(ime, KeyEvent.KEYCODE_Q); // Exit queued behind that translation.
        ime.onKeyDown(KeyEvent.KEYCODE_SHIFT_LEFT, new KeyEvent(0, ++time,
                KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SHIFT_LEFT, 0, KeyEvent.META_SHIFT_ON));
        ime.onKeyDown(KeyEvent.KEYCODE_A, new KeyEvent(0, ++time,
                KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, 0, KeyEvent.META_SHIFT_ON));
        ime.onKeyUp(KeyEvent.KEYCODE_A, new KeyEvent(0, ++time,
                KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, 0, KeyEvent.META_SHIFT_ON));
        ime.onKeyUp(KeyEvent.KEYCODE_SHIFT_LEFT, new KeyEvent(0, ++time,
                KeyEvent.ACTION_UP, KeyEvent.KEYCODE_SHIFT_LEFT, 0));
        chord(ime, KeyEvent.KEYCODE_7);
        for (int turn = 0; turn < 100 && !ploverReplies.isEmpty(); turn++)
            ploverReplies.remove(0).run();
        assertTrue(ploverReplies.isEmpty());
        assertEquals("prefix video A7", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void inputViewOwnershipResetDropsQueuedKeydownBeforeNextChord() throws Exception {
        ploverReplies.clear(); duplicateHardware = false;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_Q);
        chord(ime, KeyEvent.KEYCODE_A); // Hold the first Plover reply.
        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_Q, 0);
        ime.onFinishInputView(false); // Q's keyup is owned by another view.
        ime.onStartInputView(new android.view.inputmethod.EditorInfo(), false);
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        assertEquals(generation, epoch(ime));
        assertEquals("prefix video", host.editor.getText().toString());
        assertTrue(new JSONObject((String) field(ime, "inputSnapshot")).getBoolean("ploverEnabled"));
        ime.onDestroy();
    }
    @Test public void inputViewResetPreservesAlreadyReleasedChordsQueuedBehindPlover() throws Exception {
        ploverReplies.clear(); duplicateHardware = false;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_Q);
        chord(ime, KeyEvent.KEYCODE_A);
        chord(ime, KeyEvent.KEYCODE_Q); // Entire exit chord was already released.
        chord(ime, KeyEvent.KEYCODE_7);
        ime.onFinishInputView(false);
        ime.onStartInputView(new android.view.inputmethod.EditorInfo(), false);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        assertEquals("prefix video 7", host.editor.getText().toString());
        assertFalse(new JSONObject((String) field(ime, "inputSnapshot")).getBoolean("ploverEnabled"));
        ime.onDestroy();
    }
    @Test public void acceptedLiteralKeydownIsNotLostWhenViewResetTakesItsKeyup() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_Q); chord(ime, KeyEvent.KEYCODE_A);
        chord(ime, KeyEvent.KEYCODE_Q);
        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, KeyEvent.META_SHIFT_ON);
        ime.onFinishInputView(false); ime.onStartInputView(editorInfo(host), false);
        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, KeyEvent.META_SHIFT_ON);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        assertEquals("prefix video A", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void undoToEmptyWithReentrantSelectionDoesNotInvalidateTheSession() throws Exception {
        ploverReplies.clear(); duplicateHardware = false;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.omitBounds = true; host.reentrant = true;
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        chord(ime, KeyEvent.KEYCODE_SPACE);
        assertEquals(generation, epoch(ime));
        assertEquals("prefix ", host.editor.getText().toString());
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        assertEquals("prefix ta", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void viewRestartDuringSustainedPloverKeepsTheEditorCompositionOwned() throws Exception {
        ploverReplies.clear(); duplicateHardware = false; variedPlover = true; translations = 0;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        chord(ime, KeyEvent.KEYCODE_Q);
        chord(ime, KeyEvent.KEYCODE_A);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        assertEquals("prefix chính thức v", host.editor.getText().toString());
        ime.onFinishInputView(false); ime.onStartInputView(editorInfo(host), false);
        chord(ime, KeyEvent.KEYCODE_A);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        assertEquals("prefix chính thức video playback grows much longer", host.editor.getText().toString());
        assertEquals(generation, epoch(ime));
        assertTrue(new JSONObject((String) field(ime, "inputSnapshot")).getBoolean("ploverEnabled"));
        ime.onDestroy();
    }
    @Test public void omittedBoundsAndUnavailableSelectionQueriesStillRecognizeOwnWrites() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        host.extractionUnavailable = true; host.surroundingUnavailable = true; host.omitBounds = true;
        android.view.inputmethod.EditorInfo info = new android.view.inputmethod.EditorInfo();
        info.initialSelStart = info.initialSelEnd = -1;
        ime.onStartInput(info, false); ShadowLooper.idleMainLooper();
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        while (!host.selections.isEmpty()) host.selections.remove(0).run();
        chord(ime, KeyEvent.KEYCODE_Q);
        variedPlover = true; translations = 0;
        for (int i = 0; i < 20; i++) {
            chord(ime, KeyEvent.KEYCODE_A);
            while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
            while (!host.selections.isEmpty()) host.selections.remove(0).run();
        }
        assertEquals(generation, epoch(ime));
        assertTrue(host.editor.getText().toString().startsWith("prefix chính thức"));
        assertFalse(host.editor.getText().toString().contains("[0a00a0]"));
        ime.onDestroy();
    }
    @Test public void separatorCommitWithReentrantCallbackEndsTelexExactlyOnce() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true; host.omitBounds = true;
        modifiers(ime, true);
        int generation = epoch(ime);
        for (int key : new int[]{KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_S}) input(ime, false, key);
        input(ime, false, KeyEvent.KEYCODE_SPACE);
        assertEquals(generation + 1, epoch(ime));
        assertEquals("prefix tiếng ", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void duplicateNativeTelexCallbacksDoNotDoubleTheTextOrSeparator() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true; duplicateHardware = true;
        modifiers(ime, true);
        int generation = epoch(ime);
        for (int key : new int[]{KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_S}) input(ime, false, key);
        input(ime, false, KeyEvent.KEYCODE_SPACE);
        assertEquals(generation + 1, epoch(ime));
        assertEquals("prefix tiếng ", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void telexBackspaceDeletesVisibleCharRelocatesToneAndHandsOffWhenEmpty() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        modifiers(ime, true);
        for (int key : new int[]{KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_S}) input(ime, false, key);
        assertEquals("prefix tiếng", host.editor.getText().toString());
        input(ime, false, KeyEvent.KEYCODE_DEL);
        assertEquals("prefix tiến", host.editor.getText().toString());
        input(ime, false, KeyEvent.KEYCODE_G);
        input(ime, false, KeyEvent.KEYCODE_SPACE);
        assertEquals("prefix tiếng ", host.editor.getText().toString());

        // Tone shifts back from `hoàng` -> `hoàn` -> `hòa` -> `hò` -> `h` -> empty
        for (int key : new int[]{KeyEvent.KEYCODE_H, KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_A,
                KeyEvent.KEYCODE_F, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G}) input(ime, false, key);
        assertEquals("prefix tiếng hoàng", host.editor.getText().toString());
        input(ime, false, KeyEvent.KEYCODE_DEL);
        assertEquals("prefix tiếng hoàn", host.editor.getText().toString());
        input(ime, false, KeyEvent.KEYCODE_DEL);
        assertEquals("prefix tiếng hòa", host.editor.getText().toString());
        for (int i = 0; i < 3; i++) input(ime, false, KeyEvent.KEYCODE_DEL);
        assertEquals("prefix tiếng ", host.editor.getText().toString());
        // Preedit is now empty, so DEL passes through to the editor.
        assertFalse(ime.onKeyDown(KeyEvent.KEYCODE_DEL,
                new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL, 0)));
        ime.onDestroy();
    }
    @Test public void telexSupportsUppercaseBracketsAndAutoRestoresEnglishWords() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        modifiers(ime, true);
        // `t{ ` -> `tƠ `, `t} ` -> `tƯ `, `t{{ ` -> `t{ `
        input(ime, false, KeyEvent.KEYCODE_T);
        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_LEFT_BRACKET, KeyEvent.META_SHIFT_ON);
        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_LEFT_BRACKET, KeyEvent.META_SHIFT_ON);
        input(ime, false, KeyEvent.KEYCODE_SPACE);
        assertEquals("prefix tƠ ", host.editor.getText().toString());

        // `Windows ` -> preedit `Ưindows` -> auto-restores to `Windows ` on Space
        hardware(ime, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_W, KeyEvent.META_SHIFT_ON);
        hardware(ime, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_W, KeyEvent.META_SHIFT_ON);
        for (int key : new int[]{KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_D,
                KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_S}) input(ime, false, key);
        assertEquals("prefix tƠ Ưindows", host.editor.getText().toString());
        input(ime, false, KeyEvent.KEYCODE_SPACE);
        assertEquals("prefix tƠ Windows ", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void coldTelexSandboxReplaysPendingWordOnWarmup() throws Exception {
        delayedTelexWarmup = true;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        modifiers(ime, true);
        for (int key : new int[]{KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_S}) input(ime, false, key);
        assertEquals("prefix tieengs", host.editor.getText().toString());
        while (!telexWarmups.isEmpty()) telexWarmups.remove(0).run();
        ShadowLooper.idleMainLooper();
        assertEquals("prefix tiếng", host.editor.getText().toString());
        input(ime, false, KeyEvent.KEYCODE_SPACE);
        assertEquals("prefix tiếng ", host.editor.getText().toString());
        ime.onDestroy();
    }
    private static void simulateEditorShortcutOrNav(Ime ime, Host host, KeyEvent event) {
        if (event.getAction() != KeyEvent.ACTION_DOWN) return;
        Editable ed = host.getEditable();
        int oldS = Selection.getSelectionStart(ed), oldE = Selection.getSelectionEnd(ed);
        int lo = Math.min(oldS, oldE), hi = Math.max(oldS, oldE);
        int code = event.getKeyCode();
        if (code == KeyEvent.KEYCODE_A && event.isCtrlPressed()) {
            Selection.setSelection(ed, 0, ed.length());
        } else if (code == KeyEvent.KEYCODE_DEL && event.isCtrlPressed()) {
            if (lo != hi) {
                ed.delete(lo, hi);
                Selection.setSelection(ed, lo);
            } else {
                int cut = lo;
                while (cut > 0 && ed.charAt(cut - 1) == ' ') cut--;
                while (cut > 0 && ed.charAt(cut - 1) != ' ') cut--;
                ed.delete(cut, lo);
                Selection.setSelection(ed, cut);
            }
        } else if (code == KeyEvent.KEYCODE_DEL) {
            if (lo != hi) { ed.delete(lo, hi); Selection.setSelection(ed, lo); }
            else if (lo > 0) { ed.delete(lo - 1, lo); Selection.setSelection(ed, lo - 1); }
        } else if (code == KeyEvent.KEYCODE_FORWARD_DEL) {
            if (lo != hi) { ed.delete(lo, hi); Selection.setSelection(ed, lo); }
            else if (lo < ed.length()) { ed.delete(lo, lo + 1); Selection.setSelection(ed, lo); }
        } else if (code == KeyEvent.KEYCODE_DPAD_LEFT) {
            int next = event.isCtrlPressed() ? 0 : Math.max(0, oldE - 1);
            if (event.isShiftPressed()) Selection.setSelection(ed, oldS, next);
            else Selection.setSelection(ed, lo != hi ? lo : next);
        } else if (code == KeyEvent.KEYCODE_DPAD_RIGHT) {
            int next = event.isCtrlPressed() ? ed.length() : Math.min(ed.length(), oldE + 1);
            if (event.isShiftPressed()) Selection.setSelection(ed, oldS, next);
            else Selection.setSelection(ed, lo != hi ? hi : next);
        } else if (code == KeyEvent.KEYCODE_MOVE_HOME) {
            if (event.isShiftPressed()) Selection.setSelection(ed, oldS, 0);
            else Selection.setSelection(ed, 0);
        } else if (code == KeyEvent.KEYCODE_MOVE_END) {
            if (event.isShiftPressed()) Selection.setSelection(ed, oldS, ed.length());
            else Selection.setSelection(ed, ed.length());
        } else {
            return;
        }
        int newS = Selection.getSelectionStart(ed), newE = Selection.getSelectionEnd(ed);
        int cs = host.omitBounds ? -1 : BaseInputConnection.getComposingSpanStart(ed);
        int ce = host.omitBounds ? -1 : BaseInputConnection.getComposingSpanEnd(ed);
        ime.onUpdateSelection(oldS, oldE, newS, newE, cs, ce);
    }
    @Test public void telexCtrlAWhileComposingSelectsAllAndAllowsDeleteOrReplace() throws Exception {
        for (boolean omitBounds : new boolean[]{false, true}) {
            Ime ime = Robolectric.buildService(Ime.class).create().get();
            Host host = new Host(ime); ime.connection = host;
            ShadowLooper.idleMainLooper(); host.reentrant = true;
            host.omitBounds = omitBounds;
            host.extractionUnavailable = omitBounds;
            host.surroundingUnavailable = omitBounds;
            modifiers(ime, true);
            for (int key : new int[]{KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                    KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_S}) input(ime, false, key);
            assertEquals("prefix tiếng", host.editor.getText().toString());
            // Ctrl+A (releasing Ctrl BEFORE A to test key-up ownership!)
            KeyEvent ctrlDown = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, 0, KeyEvent.META_CTRL_ON);
            ime.onKeyDown(KeyEvent.KEYCODE_CTRL_LEFT, ctrlDown);
            KeyEvent aDown = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, 0, KeyEvent.META_CTRL_ON);
            assertFalse("Ctrl+A must pass to editor", ime.onKeyDown(KeyEvent.KEYCODE_A, aDown));
            simulateEditorShortcutOrNav(ime, host, aDown);
            KeyEvent ctrlUp = new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0, 0);
            ime.onKeyUp(KeyEvent.KEYCODE_CTRL_LEFT, ctrlUp);
            KeyEvent aUp = new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, 0, 0);
            assertFalse("A key-up after Ctrl+A must pass to editor", ime.onKeyUp(KeyEvent.KEYCODE_A, aUp));
            assertEquals(0, Selection.getSelectionStart(host.getEditable()));
            assertEquals("prefix tiếng".length(), Selection.getSelectionEnd(host.getEditable()));
            assertEquals(-1, BaseInputConnection.getComposingSpanStart(host.getEditable()));
            // Typing a new Vietnamese word replaces the entire selection cleanly even without bounds/extraction.
            for (int key : new int[]{KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_H, KeyEvent.KEYCODE_A,
                    KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_F}) input(ime, false, key);
            assertEquals("chào", host.editor.getText().toString());
            // Select all again and press Backspace to clear everything.
            ime.onKeyDown(KeyEvent.KEYCODE_CTRL_LEFT, new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, 0, KeyEvent.META_CTRL_ON));
            KeyEvent aDown2 = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, 0, KeyEvent.META_CTRL_ON);
            assertFalse(ime.onKeyDown(KeyEvent.KEYCODE_A, aDown2));
            simulateEditorShortcutOrNav(ime, host, aDown2);
            ime.onKeyUp(KeyEvent.KEYCODE_A, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, 0, KeyEvent.META_CTRL_ON));
            ime.onKeyUp(KeyEvent.KEYCODE_CTRL_LEFT, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0, 0));
            KeyEvent delDown = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL, 0, 0);
            assertFalse("Backspace on empty preedit with selection must pass to editor", ime.onKeyDown(KeyEvent.KEYCODE_DEL, delDown));
            simulateEditorShortcutOrNav(ime, host, delDown);
            ime.onKeyUp(KeyEvent.KEYCODE_DEL, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL, 0, 0));
            assertEquals("", host.editor.getText().toString());
            ime.onDestroy();
        }
    }
    @Test public void telexCtrlBackspaceWhileComposingDeletesWholeWordWithoutResurrection() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        modifiers(ime, true);
        for (int key : new int[]{KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_S}) input(ime, false, key);
        assertEquals("prefix tiếng", host.editor.getText().toString());
        ime.onKeyDown(KeyEvent.KEYCODE_CTRL_LEFT, new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, 0, KeyEvent.META_CTRL_ON));
        KeyEvent ctrlBs = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL, 0, KeyEvent.META_CTRL_ON);
        assertFalse("Ctrl+Backspace must pass to editor", ime.onKeyDown(KeyEvent.KEYCODE_DEL, ctrlBs));
        simulateEditorShortcutOrNav(ime, host, ctrlBs);
        // Release Ctrl before Backspace: key-up must still go to editor.
        ime.onKeyUp(KeyEvent.KEYCODE_CTRL_LEFT, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0, 0));
        assertFalse(ime.onKeyUp(KeyEvent.KEYCODE_DEL, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL, 0, 0)));
        assertEquals("prefix ", host.editor.getText().toString());
        // Next word must start fresh without merging with deleted `tiếng`.
        for (int key : new int[]{KeyEvent.KEYCODE_V, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_J}) input(ime, false, key);
        assertEquals("prefix việt", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void telexArrowsHomeEndForwardDeleteAndTouchTapPreserveCaret() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime, ""); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        modifiers(ime, true);
        for (int key : new int[]{KeyEvent.KEYCODE_T, KeyEvent.KEYCODE_I, KeyEvent.KEYCODE_E,
                KeyEvent.KEYCODE_E, KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_G, KeyEvent.KEYCODE_S}) input(ime, false, key);
        assertEquals("tiếng", host.editor.getText().toString());
        // Plain Left Arrow while composing must finalize `tiếng` and move caret to index 4 (NOT snap back to 5).
        KeyEvent leftDown = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, 0, 0);
        assertFalse(ime.onKeyDown(KeyEvent.KEYCODE_DPAD_LEFT, leftDown));
        simulateEditorShortcutOrNav(ime, host, leftDown);
        assertFalse(ime.onKeyUp(KeyEvent.KEYCODE_DPAD_LEFT, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_LEFT, 0, 0)));
        assertEquals(4, Selection.getSelectionStart(host.getEditable()));
        assertEquals(-1, BaseInputConnection.getComposingSpanStart(host.getEditable()));
        // Forward Delete at index 4 deletes `g` -> `tiến`.
        KeyEvent fwdDel = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_FORWARD_DEL, 0, 0);
        assertFalse(ime.onKeyDown(KeyEvent.KEYCODE_FORWARD_DEL, fwdDel));
        simulateEditorShortcutOrNav(ime, host, fwdDel);
        ime.onKeyUp(KeyEvent.KEYCODE_FORWARD_DEL, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_FORWARD_DEL, 0, 0));
        assertEquals("tiến", host.editor.getText().toString());
        // Home moves caret to 0 and typing inserts at start.
        KeyEvent homeDown = new KeyEvent(0, ++time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MOVE_HOME, 0, 0);
        assertFalse(ime.onKeyDown(KeyEvent.KEYCODE_MOVE_HOME, homeDown));
        simulateEditorShortcutOrNav(ime, host, homeDown);
        ime.onKeyUp(KeyEvent.KEYCODE_MOVE_HOME, new KeyEvent(0, ++time, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_MOVE_HOME, 0, 0));
        assertEquals(0, Selection.getSelectionStart(host.getEditable()));
        for (int key : new int[]{KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_H, KeyEvent.KEYCODE_A,
                KeyEvent.KEYCODE_O, KeyEvent.KEYCODE_F, KeyEvent.KEYCODE_SPACE}) input(ime, false, key);
        assertEquals("chào tiến", host.editor.getText().toString());
        // Touch/programmatic tap mid-word during active Telex composition preserves the tapped caret.
        for (int key : new int[]{KeyEvent.KEYCODE_N, KeyEvent.KEYCODE_A, KeyEvent.KEYCODE_M, KeyEvent.KEYCODE_W}) input(ime, false, key);
        assertEquals("chào nămtiến", host.editor.getText().toString());
        int beforeCaret = Selection.getSelectionStart(host.getEditable());
        int cs = BaseInputConnection.getComposingSpanStart(host.getEditable());
        int ce = BaseInputConnection.getComposingSpanEnd(host.getEditable());
        Selection.setSelection(host.getEditable(), 2);
        ime.onUpdateSelection(beforeCaret, beforeCaret, 2, 2, cs, ce);
        assertEquals("Touch tap caret must not snap back", 2, Selection.getSelectionStart(host.getEditable()));
        assertEquals("chào nămtiến", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void sustainedNonMonotonePloverWithoutQueriesMatchesAnIndependentTextModel() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        host.extractionUnavailable = true; host.surroundingUnavailable = true; host.omitBounds = true;
        android.view.inputmethod.EditorInfo info = new android.view.inputmethod.EditorInfo();
        info.initialSelStart = info.initialSelEnd = -1;
        ime.onStartInput(info, false); ShadowLooper.idleMainLooper();
        int generation = epoch(ime);
        variedPlover = true;
        chord(ime, KeyEvent.KEYCODE_Q);
        Random timing = new Random(91);
        List<String> committed = new ArrayList<>();
        for (int step = 0; step < 100; step++) {
            host.reentrant = timing.nextBoolean();
            chord(ime, KeyEvent.KEYCODE_A);
            while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
            JSONArray output = ploverOutputs.get(step);
            StringBuilder commit = new StringBuilder(); String preedit = "";
            for (int part = 0; part < output.length(); part++) {
                JSONObject item = output.getJSONObject(part);
                if ("committed".equals(item.getString("type"))) commit.append(item.getString("text"));
                else preedit = item.getString("text");
            }
            if (commit.length() > 0) committed.add(commit.toString());
            List<String> visible = new ArrayList<>(committed);
            if (!preedit.isEmpty()) visible.add(preedit);
            assertEquals("step="+step, "prefix "+String.join(" ", visible), host.editor.getText().toString());
            if (!host.selections.isEmpty() && timing.nextBoolean())
                host.selections.remove(timing.nextInt(host.selections.size())).run();
            assertEquals(generation, epoch(ime));
        }
        while (!host.selections.isEmpty()) host.selections.remove(timing.nextInt(host.selections.size())).run();
        assertEquals(generation, epoch(ime));
        ime.onDestroy();
    }
    @Test public void delayedEmptyPloverAcknowledgementCannotEndRegrownPreeditWithoutQueries() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        host.extractionUnavailable = true; host.surroundingUnavailable = true; host.omitBounds = true;
        ime.onStartInput(editorInfo(host), false); ShadowLooper.idleMainLooper();
        variedPlover = true;
        chord(ime, KeyEvent.KEYCODE_Q);
        int generation = epoch(ime);
        for (int step = 0; step < 3; step++) {
            chord(ime, KeyEvent.KEYCODE_A);
            settle(host, new Random(step), false);
        }
        chord(ime, KeyEvent.KEYCODE_A); // Retract "vid" to empty.
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        List<Runnable> deletionCallbacks = new ArrayList<>(host.selections);
        host.selections.clear();
        chord(ime, KeyEvent.KEYCODE_A); // Regrow before the deletion is acknowledged.
        settle(host, new Random(4), false);
        for (Runnable callback : deletionCallbacks) callback.run();
        assertEquals(generation, epoch(ime));
        assertEquals("prefix 🙂 tiếng Việt\n中 e\u0301", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void rejectedEmptyWriteCannotCommitOldTextAndRetriesWithoutAnotherKey() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        host.rejectedWrites = 1;
        chord(ime, KeyEvent.KEYCODE_SPACE);
        ShadowLooper.idleMainLooper();
        assertEquals("prefix ", host.editor.getText().toString());
        assertEquals(generation, epoch(ime));
        assertEquals(-1, BaseInputConnection.getComposingSpanStart(host.getEditable()));
        ime.onDestroy();
    }
    @Test public void rejectedFinishAfterSuccessfulDeletionCannotResurrectOldPreedit() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        host.rejectedFinishes = 1;
        chord(ime, KeyEvent.KEYCODE_SPACE);
        ShadowLooper.idleMainLooper();
        assertEquals("prefix ", host.editor.getText().toString());
        assertEquals(generation, epoch(ime));
        assertEquals(-1, BaseInputConnection.getComposingSpanStart(host.getEditable()));
        ime.onDestroy();
    }
    @Test public void rejectedExplicitFinishCannotLeaveARegionThatOverwritesCommittedText() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.reentrant = true;
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        host.rejectedFinishes = 1;
        chord(ime, KeyEvent.KEYCODE_APOSTROPHE);
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        ShadowLooper.idleMainLooper();
        assertEquals("prefix chính thức ta", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void permanentlyRejectedComposingWriteHasBoundedAutomaticRetries() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); host.rejectedWrites = 100;
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        ShadowLooper.idleMainLooper();
        assertEquals("prefix ", host.editor.getText().toString());
        assertTrue("Retries must stop without another event", host.published.size() <= 5);
        host.rejectedWrites = 0;
        chord(ime, KeyEvent.KEYCODE_7);
        assertEquals("prefix ta 7", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void coldSandboxRetainsQueuedModeSwitchesAndInferenceWithoutAnotherKey() throws Exception {
        delayedWarmup = true;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ime.onStartInput(editorInfo(host), false); ShadowLooper.idleMainLooper();
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        chord(ime, KeyEvent.KEYCODE_Q); chord(ime, KeyEvent.KEYCODE_A);
        chord(ime, KeyEvent.KEYCODE_Q); chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        assertEquals("prefix ", host.editor.getText().toString());
        while (!sandboxWarmups.isEmpty()) sandboxWarmups.remove(0).run();
        settle(host, new Random(41), true);
        assertEquals("prefix chính thức video ta", host.editor.getText().toString());
        assertEquals(generation, epoch(ime));
        assertFalse(new JSONObject((String) field(ime, "inputSnapshot")).getBoolean("ploverEnabled"));
        ime.onDestroy();
    }
    @Test public void editorReplacementDoesNotWaitForOrApplyTheOldPloverReply() throws Exception {
        variedPlover = true;
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host old = new Host(ime); ime.connection = old;
        ime.onStartInput(editorInfo(old), false); ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        chord(ime, KeyEvent.KEYCODE_Q); chord(ime, KeyEvent.KEYCODE_A);
        Runnable stale = ploverReplies.remove(0);
        Host current = new Host(ime, "new editor "); ime.connection = current;
        ime.onStartInput(editorInfo(current), false);
        chord(ime, KeyEvent.KEYCODE_A);
        assertEquals("New editor must start its own translation", 2, translations);
        while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
        stale.run();
        while (!old.selections.isEmpty()) old.selections.remove(0).run();
        settle(current, new Random(27), true);
        assertEquals("new editor video playback grows much longer", current.editor.getText().toString());
        assertEquals("prefix chính thức", old.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void editorReplacementCannotPublishTheOldTelexWordIntoTheNewEditor() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host old = new Host(ime); ime.connection = old;
        ime.onStartInput(editorInfo(old), false); ShadowLooper.idleMainLooper();
        modifiers(ime, true);
        input(ime, false, KeyEvent.KEYCODE_T); input(ime, false, KeyEvent.KEYCODE_A);
        assertEquals("prefix ta", old.editor.getText().toString());
        Host current = new Host(ime, "new editor "); ime.connection = current;
        ime.onStartInput(editorInfo(current), false);
        settle(current, new Random(21), true);
        assertEquals("new editor ", current.editor.getText().toString());
        assertEquals("prefix ta", old.editor.getText().toString());
        input(ime, false, KeyEvent.KEYCODE_B);
        assertEquals("new editor b", current.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void oldEditorBoundsCannotConsumeSameLengthAcknowledgementsForTheNewEditor() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host old = new Host(ime); ime.connection = old;
        ime.onStartInput(editorInfo(old), false); ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        Host current = new Host(ime, "new editor "); ime.connection = current;
        ime.onStartInput(editorInfo(current), false);
        int generation = epoch(ime);
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        while (!old.selections.isEmpty()) old.selections.remove(0).run();
        settle(current, new Random(7), true);
        assertEquals(generation, epoch(ime));
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        assertEquals("new editor chính thức ta", current.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void rejectedTelexWriteRecoversWithoutAnotherKeyOrModeChange() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper(); modifiers(ime, true);
        host.rejectedWrites = 1;
        input(ime, false, KeyEvent.KEYCODE_A);
        ShadowLooper.idleMainLooper();
        assertEquals("prefix a", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void missingConnectionDoesNotAcknowledgeUnpublishedText() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        ime.connection = null;
        chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
        ShadowLooper.idleMainLooper();
        assertEquals("prefix chính thức", host.editor.getText().toString());
        ime.connection = host;
        ime.onStartInputView(editorInfo(host), true);
        settle(host, new Random(4), true);
        assertEquals("prefix chính thức ta", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void laggingExtractedSelectionCannotEndSustainedPloverOrLeaveRawV7() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        chord(ime, KeyEvent.KEYCODE_Q);
        settle(host, new Random(0), false);
        int generation = epoch(ime);
        variedPlover = true; host.staleExtraction = true; host.surroundingUnavailable = true;
        for (int step = 0; step < 5; step++) {
            chord(ime, KeyEvent.KEYCODE_A);
            while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
            settle(host, new Random(step), true);
        }
        assertEquals(generation, epoch(ime));
        assertFalse(host.editor.getText().toString().contains("[0a00a0]"));
        assertTrue(new JSONObject((String) field(ime, "inputSnapshot")).getBoolean("ploverEnabled"));
        ime.onDestroy();
    }
    @Test public void transientPloverResetFailureRetainsTheWaitingStroke() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ime.onStartInput(editorInfo(host), false); ShadowLooper.idleMainLooper();
        input(ime, false, KeyEvent.KEYCODE_Q); settle(host, new Random(1), false);
        rejectPloverReset = true;
        input(ime, false, KeyEvent.KEYCODE_Q);
        input(ime, false, KeyEvent.KEYCODE_Q);
        input(ime, false, KeyEvent.KEYCODE_A);
        settle(host, new Random(2), true);
        assertEquals("prefix video", host.editor.getText().toString());
        assertEquals(2, resets);
        assertEquals(1, translations);
        ime.onDestroy();
    }
    @Test public void synchronousPloverResetReplyCannotBlockNativeInferenceAndCommitRaw() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        chord(ime, KeyEvent.KEYCODE_Q);
        int generation = epoch(ime);
        inlinePloverReset = true;
        chord(ime, KeyEvent.KEYCODE_Q);
        assertEquals(generation, epoch(ime));
        assertEquals("prefix chính thức", host.editor.getText().toString());
        ime.onDestroy();
    }
    @Test public void realSelectionMoveToAnEarlierOwnedCaretStillEndsComposition() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        while (!host.selections.isEmpty()) host.selections.remove(0).run();
        int generation = epoch(ime);
        int old = Selection.getSelectionStart(host.getEditable());
        int moved = "prefix [0a00a0]".length(); // A caret position from the earlier raw publication.
        Selection.setSelection(host.getEditable(), moved);
        ime.onUpdateSelection(old, old, moved, moved, -1, -1);
        assertEquals(generation + 1, epoch(ime));
        assertEquals("prefix chính thức", host.editor.getText().toString());
        assertEquals(-1, BaseInputConnection.getComposingSpanStart(host.getEditable()));
        ime.onDestroy();
    }
    @Test public void omittedComposingBoundsDuringModeSwitchDoNotCommitRaw() throws Exception {
        Ime ime = Robolectric.buildService(Ime.class).create().get();
        Host host = new Host(ime); ime.connection = host;
        ShadowLooper.idleMainLooper();
        chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
        while (!host.selections.isEmpty()) host.selections.remove(0).run();
        assertEquals("prefix chính thức", host.editor.getText().toString());
        int generation = epoch(ime);
        host.omitBounds = true;
        chord(ime, KeyEvent.KEYCODE_Q);
        assertEquals("prefix chính thức", host.editor.getText().toString());
        while (!host.selections.isEmpty()) host.selections.remove(0).run();
        assertEquals("IME-owned selection update must not reset its epoch", generation, epoch(ime));
        chord(ime, KeyEvent.KEYCODE_Q);
        for (Runnable reply : new ArrayList<>(ploverReplies)) reply.run();
        ploverReplies.clear();
        while (!host.selections.isEmpty()) host.selections.remove(0).run();
        assertEquals("prefix chính thức", host.editor.getText().toString());
        assertTrue("Raw V7 publication must remain enabled", host.published.contains("[0a00a0]"));
        ime.onDestroy();
    }

    private static final class WebViewHarness {
        private static int nextWebViewId = 1;
        private final Ime ime;
        private final Map<WebView, Object> bridges = new IdentityHashMap<>();
        private final Map<WebView, WebViewClient> clients = new IdentityHashMap<>();
        private final Map<WebView, Integer> hostIds = new IdentityHashMap<>();
        private final Map<WebView, Boolean> loaded = new IdentityHashMap<>();
        private final Map<WebView, String> urls = new IdentityHashMap<>();
        private final Map<WebView, Deque<String>> pendingScripts = new IdentityHashMap<>();
        private final Map<WebView, Boolean> destroyed = new IdentityHashMap<>();
        private WebView currentView;
        final List<Integer> recordedHeights = new ArrayList<>();
        final List<JSONObject> pendingPloverBridgeRequests = new ArrayList<>();
        int lastHeight = -1;
        boolean failWebViewStatusCheck;

        WebViewHarness(Ime ime) {
            this.ime = ime;
        }

        void onInterfaceAdded(WebView view, Object bridge) {
            bridges.put(view, bridge);
            currentView = view;
        }

        void onClientSet(WebView view, WebViewClient client) {
            clients.put(view, client);
        }

        void onLoadUrl(WebView view, String url) {
            currentView = view;
            urls.put(view, url);
            loaded.put(view, false);
            pendingScripts.put(view, new ArrayDeque<>());
            destroyed.put(view, false);
        }

        void onEvaluateJavascript(WebView view, String script) {
            if (Boolean.TRUE.equals(destroyed.get(view))) return;
            // Real Android WebView drops evaluateJavascript sent before page JS initializes.
            if (!Boolean.TRUE.equals(loaded.get(view))) return;
            pendingScripts.computeIfAbsent(view, ignored -> new ArrayDeque<>()).addLast(script);
        }

        void onDestroy(WebView view) {
            destroyed.put(view, true);
            pendingScripts.remove(view);
            Integer id = hostIds.remove(view);
            if (id != null) {
                try { rpc(new JSONObject().put("webview", "close").put("id", id)); }
                catch (Exception e) { throw new AssertionError(e); }
            }
            if (currentView == view) currentView = null;
        }

        boolean isLoaded() {
            return currentView != null && Boolean.TRUE.equals(loaded.get(currentView));
        }

        JSONObject readBridge(WebView view) throws Exception {
            Object bridge = bridges.get(view);
            JSONObject obj = new JSONObject();
            obj.put("sandboxInputEnabled", invokeBool(bridge, "isSandboxInputEnabled"));
            obj.put("inputSnapshot", invokeString(bridge, "getInputSnapshot"));
            obj.put("ploverSuggestion", invokeString(bridge, "getPloverSuggestion"));
            obj.put("clipboardSlots", invokeString(bridge, "getClipboardSlots"));
            obj.put("ploverPaused", invokeBool(bridge, "isPloverPaused"));
            obj.put("inferenceModelState", invokeString(bridge, "getInferenceModelState"));
            obj.put("inferenceModelError", invokeString(bridge, "getInferenceModelError"));
            obj.put("stenoModeEnabled", invokeBool(bridge, "isStenoModeEnabled"));
            obj.put("telexModeEnabled", invokeBool(bridge, "isTelexModeEnabled"));
            obj.put("telexReady", invokeBool(bridge, "isTelexReady"));
            obj.put("inputGeneration", invokeInt(bridge, "getInputGeneration"));
            obj.put("rawOutlineMode", invokeBool(bridge, "isRawOutlineMode"));
            obj.put("plainTextMode", invokeBool(bridge, "isPlainTextMode"));
            obj.put("ploverEnabled", hasMethod(bridge, "isPloverEnabled")
                    ? invokeBool(bridge, "isPloverEnabled") : false);
            obj.put("displayRevision", hasMethod(bridge, "getDisplayRevision")
                    ? invokeInt(bridge, "getDisplayRevision") : 0);
            return obj;
        }

        private static boolean hasMethod(Object target, String name) {
            try { target.getClass().getMethod(name); return true; }
            catch (NoSuchMethodException e) { return false; }
        }
        private static boolean invokeBool(Object target, String name) throws Exception {
            Method m = target.getClass().getMethod(name); m.setAccessible(true); return (Boolean) m.invoke(target);
        }
        private static int invokeInt(Object target, String name) throws Exception {
            Method m = target.getClass().getMethod(name); m.setAccessible(true); return (Integer) m.invoke(target);
        }
        private static String invokeString(Object target, String name) throws Exception {
            Method m = target.getClass().getMethod(name); m.setAccessible(true); return (String) m.invoke(target);
        }

        private void consumeResult(JSONObject result) throws Exception {
            JSONArray hs = result.optJSONArray("heights");
            if (hs != null) {
                for (int i = 0; i < hs.length(); i++) {
                    int h = hs.getInt(i);
                    lastHeight = h;
                    if (recordedHeights.isEmpty() || recordedHeights.get(recordedHeights.size() - 1) != h) {
                        recordedHeights.add(h);
                    }
                }
            }
            JSONArray prs = result.optJSONArray("ploverRequests");
            if (prs != null) {
                for (int i = 0; i < prs.length(); i++) {
                    pendingPloverBridgeRequests.add(prs.getJSONObject(i));
                }
            }
        }

        JSONObject finishLoad() throws Exception {
            if (currentView == null || Boolean.TRUE.equals(loaded.get(currentView))) return inspect();
            int id = nextWebViewId++;
            hostIds.put(currentView, id);
            JSONObject result = rpc(new JSONObject().put("webview", "create").put("id", id)
                    .put("bridge", readBridge(currentView)));
            loaded.put(currentView, true);
            consumeResult(result);
            WebViewClient client = clients.get(currentView);
            if (client != null) {
                client.onPageFinished(currentView, urls.get(currentView));
            }
            return result;
        }

        boolean hasPendingScripts() {
            if (currentView == null || !isLoaded()) return false;
            Deque<String> q = pendingScripts.get(currentView);
            return q != null && !q.isEmpty();
        }

        JSONObject deliverOneScript() throws Exception {
            if (!hasPendingScripts()) return inspect();
            String script = pendingScripts.get(currentView).removeFirst();
            int id = hostIds.get(currentView);
            JSONObject result = rpc(new JSONObject().put("webview", "eval").put("id", id)
                    .put("script", script).put("bridge", readBridge(currentView)));
            consumeResult(result);
            return result;
        }

        JSONObject flushRaf() throws Exception {
            if (currentView == null || !isLoaded()) return null;
            int id = hostIds.get(currentView);
            JSONObject result = rpc(new JSONObject().put("webview", "raf").put("id", id)
                    .put("bridge", readBridge(currentView)));
            consumeResult(result);
            return result;
        }

        void deliverOneBridgePloverReply() throws Exception {
            if (pendingPloverBridgeRequests.isEmpty() || currentView == null || !isLoaded()) return;
            JSONObject req = pendingPloverBridgeRequests.remove(0);
            int reqId = req.getInt("requestId");
            String body = failWebViewStatusCheck ? "" : "{\"result\":{}}";
            String err = failWebViewStatusCheck ? "Runtime restarted" : "";
            String script = "window.handleAndroidPloverResponse && window.handleAndroidPloverResponse("
                    + reqId + "," + JSONObject.quote(body) + "," + JSONObject.quote(err) + ")";
            pendingScripts.computeIfAbsent(currentView, ignored -> new ArrayDeque<>()).addLast(script);
        }

        JSONObject inspect() throws Exception {
            if (currentView == null || !isLoaded()) return null;
            int id = hostIds.get(currentView);
            JSONObject result = rpc(new JSONObject().put("webview", "state").put("id", id)
                    .put("bridge", readBridge(currentView)));
            consumeResult(result);
            return result;
        }

        void resetHeightTrace() {
            recordedHeights.clear();
            if (lastHeight >= 0) recordedHeights.add(lastHeight);
        }

        void closeAll() {
            for (Integer id : new ArrayList<>(hostIds.values())) {
                try { rpc(new JSONObject().put("webview", "close").put("id", id)); }
                catch (Exception e) { throw new AssertionError(e); }
            }
            hostIds.clear();
        }
    }

    private static void setPloverPaused(boolean paused) {
        ploverPausedState = paused;
        for (BundledStrippedPloverRuntime.StateListener listener : new ArrayList<>(ploverStateListeners)) {
            listener.onPausedChanged(paused);
        }
    }

    private static JSONObject settleEverything(Ime ime, Host host, WebViewHarness webView, Random timing, boolean hostile)
            throws Exception {
        for (int turn = 0; turn < 500; turn++) {
            boolean didWork = false;
            if (!sandboxWarmups.isEmpty()) { sandboxWarmups.remove(0).run(); didWork = true; }
            if (!telexWarmups.isEmpty()) { telexWarmups.remove(0).run(); didWork = true; }
            if (!ploverReplies.isEmpty()) {
                int idx = hostile ? timing.nextInt(ploverReplies.size()) : 0;
                ploverReplies.remove(idx).run();
                didWork = true;
            }
            if (!host.selections.isEmpty()) {
                int idx = hostile ? timing.nextInt(host.selections.size()) : 0;
                host.selections.remove(idx).run();
                didWork = true;
            }
            ShadowLooper.idleMainLooper();
            ShadowLooper.idleMainLooper(150, TimeUnit.MILLISECONDS);
            if (!suggestionReplies.isEmpty()) {
                suggestionReplies.remove(0).run();
                didWork = true;
            }
            if (webView.currentView != null && !webView.isLoaded()) {
                webView.finishLoad();
                didWork = true;
            }
            if (!webView.pendingPloverBridgeRequests.isEmpty()) {
                webView.deliverOneBridgePloverReply();
                didWork = true;
            }
            if (webView.hasPendingScripts()) {
                webView.deliverOneScript();
                didWork = true;
            }
            JSONObject state = webView.inspect();
            if (state != null && state.optInt("pendingRafs", 0) > 0) {
                webView.flushRaf();
                didWork = true;
            }
            if (!didWork) {
                ShadowLooper.idleMainLooper();
                ShadowLooper.idleMainLooper(150, TimeUnit.MILLISECONDS);
                if (sandboxWarmups.isEmpty() && telexWarmups.isEmpty() && ploverReplies.isEmpty()
                        && host.selections.isEmpty() && suggestionReplies.isEmpty()
                        && !webView.hasPendingScripts() && webView.pendingPloverBridgeRequests.isEmpty()
                        && (state == null || state.optInt("pendingRafs", 0) == 0)) {
                    return webView.inspect();
                }
            }
        }
        fail("WebView + native state did not settle");
        return null;
    }

    private static void assertWebViewMatchesNative(Ime ime, JSONObject dom, int lastHeight, String context) throws Exception {
        assertNotNull("WebView state missing: " + context, dom);
        HardwareInputMode mode = (HardwareInputMode) field(ime, "hardwareInputMode");
        boolean rawOutline = (Boolean) field(ime, "rawOutlineMode");
        boolean ploverEnabled = (Boolean) field(ime, "ploverEnabled");
        boolean ploverPaused = ploverPausedState;
        TelexJavaScriptSandbox telexSandbox = (TelexJavaScriptSandbox) field(ime, "telexSandbox");
        boolean telexReady = telexSandbox.isReady();
        String snapshotStr = (String) field(ime, "inputSnapshot");
        JSONObject snapshot = snapshotStr.isEmpty() ? null : new JSONObject(snapshotStr);
        String suggestionStr = (String) field(ime, "ploverSuggestion");
        JSONObject suggestion = "null".equals(suggestionStr) ? null : new JSONObject(suggestionStr);

        String expectedMode;
        if (rawOutline) expectedMode = "raw-outline";
        else if (mode == HardwareInputMode.TELEX) expectedMode = "telex";
        else if (mode == HardwareInputMode.NORMAL) expectedMode = "normal";
        else if (ploverEnabled) expectedMode = "plover";
        else expectedMode = "v7";

        JSONArray modes = dom.getJSONArray("modes");
        assertTrue("Multiple simultaneous compact mode classes (" + modes + ") " + context, modes.length() <= 1);
        String actualMode = modes.length() == 0 ? "v7" : modes.getString(0);
        assertEquals("Stale WebView mode " + context + " dom=" + dom, expectedMode, actualMode);

        if ("telex".equals(expectedMode)) {
            assertEquals("Stale Telex degraded state " + context, !telexReady, dom.getBoolean("telexDegraded"));
        }
        assertEquals("Stale Plover paused class " + context, ploverPaused, dom.getBoolean("ploverPausedClass"));
        if ("plover".equals(expectedMode)) {
            String expectedBanner = ploverPaused ? "Stripped Plover (PAUSED)" : "Stripped Plover";
            assertEquals("Stale Plover banner " + context, expectedBanner, dom.getString("ploverBanner"));
        }

        // Check clipboard slot count
        JSONArray storedSlots = new JSONArray(new ClipboardSlotStore(ime).toJson());
        int occupiedSlots = 0;
        for (int i = 0; i < storedSlots.length(); i++) {
            if (!storedSlots.isNull(i)) occupiedSlots++;
        }
        boolean expectedClipboardMode = !rawOutline && mode == HardwareInputMode.V7_PLOVER;
        boolean expectedClipboardVisible = expectedClipboardMode && occupiedSlots > 0;
        assertEquals("Stale clipboard visibility " + context, !expectedClipboardVisible, dom.getBoolean("clipboardHidden"));
        if (expectedClipboardVisible) {
            assertEquals("Stale clipboard slot count " + context, occupiedSlots, dom.getInt("clipboardVisibleCount"));
        }

        // Check suggestion row
        boolean expectSuggestionVisible = "plover".equals(expectedMode) && suggestion != null
                && !suggestion.optBoolean("pending", false);
        assertEquals("Stale suggestion visibility " + context + " suggestion=" + suggestionStr,
                expectSuggestionVisible, dom.getBoolean("suggestionVisible"));
        if (expectSuggestionVisible) {
            assertEquals("Stale suggestion translation " + context,
                    suggestion.getString("translation"), dom.optString("suggestionTranslation"));
        }

        // Check V7 text & candidates
        if ("v7".equals(expectedMode) && snapshot != null) {
            String expectedText = snapshot.getString("text");
            String renderedText = dom.getString("textDisplay");
            if (expectedText.isEmpty()) {
                assertEquals("Stale empty V7 display " + context, "👋", renderedText);
            } else if (!expectedText.startsWith("[")) {
                assertEquals("Stale V7 text display " + context, expectedText, renderedText);
            } else {
                assertTrue("Stale raw V7 text display " + context + " expected=" + expectedText + " actual=" + renderedText,
                        expectedText.endsWith(renderedText) && !renderedText.isEmpty());
            }
            JSONArray cands = snapshot.getJSONArray("candidates");
            assertEquals("Stale candidates visibility " + context, cands.length() > 1, dom.getBoolean("candidatesVisible"));
        }

        // Check keyboard height matches mode!
        int clipboardHeight = expectedClipboardVisible ? 53 : 0;
        int suggestionHeight = expectSuggestionVisible ? 40 : 0;
        if (!"v7".equals(expectedMode)) {
            int expectedHeight = 48 + clipboardHeight + suggestionHeight;
            assertEquals("Stale/wrong compact keyboard height " + context + " dom=" + dom,
                    expectedHeight, lastHeight);
        } else {
            assertTrue("Stale/wrong expanded V7 keyboard height=" + lastHeight + " " + context,
                    lastHeight >= 112);
        }
    }

    @Test public void fuzzWebViewSyncAndLayoutJumps() throws Exception {
        requireScenario("webview");
        int seeds = Integer.getInteger("v7.fuzz.seeds", 40);
        int steps = Integer.getInteger("v7.fuzz.steps", 40);
        int first = Integer.getInteger("v7.fuzz.firstSeed", 0);
        boolean summarize = Boolean.getBoolean("v7.fuzz.summary");
        Map<String, String> foundBugs = new LinkedHashMap<>();
        String[] ploverWords = {"video", "chào", "xin chào", "don't", "unmatched", "test-case", ""};
        for (int seed = first; seed < first + seeds; seed++) {
            Random random = new Random(seed);
            alternateCandidates = true;
            delayedWarmup = seed % 5 == 4;
            delayedTelexWarmup = seed % 4 == 3;
            failInference = false;
            ploverPausedState = false;
            forcedPloverPreedit = null;
            rejectSuggestionLookup = false;
            var service = Robolectric.buildService(Ime.class).create();
            Ime ime = service.get();
            if (seed % 2 == 0) {
                ImePreferences.setModelUri(ime, android.net.Uri.parse("content://test/lm.binary"));
            }
            WebViewHarness webView = new WebViewHarness(ime);
            activeWebViewHarness = webView;
            try {
                ime.onCreateInputView();
                Host host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
                settleEverything(ime, host, webView, random, false);
                List<String> history = new ArrayList<>();
                for (int step = 0; step < steps; step++) {
                    boolean checkSingleActionJump = random.nextInt(3) != 0;
                    if (checkSingleActionJump) {
                        settleEverything(ime, host, webView, random, false);
                        webView.resetHeightTrace();
                    }
                    int action = random.nextInt(18);
                    String actionDesc = "step=" + step + " action=" + action;
                    history.add(actionDesc);
                    switch (action) {
                        case 0 -> { // Toggle Stripped Plover (#)
                            if (field(ime, "hardwareInputMode") == HardwareInputMode.V7_PLOVER
                                    && !(Boolean) field(ime, "rawOutlineMode")) {
                                chord(ime, KeyEvent.KEYCODE_Q);
                            }
                        }
                        case 1 -> { // Ctrl+Shift (Steno <-> Normal)
                            modifiers(ime, false);
                        }
                        case 2 -> { // Ctrl+Tab (Steno/Normal <-> Telex)
                            modifiers(ime, true);
                        }
                        case 3 -> { // Input a chord (Plover stroke or V7 two-syllable chord)
                            forcedPloverPreedit = ploverWords[random.nextInt(ploverWords.length)];
                            rejectSuggestionLookup = random.nextInt(6) == 0;
                            if ((Boolean) field(ime, "ploverEnabled")
                                    && field(ime, "hardwareInputMode") == HardwareInputMode.V7_PLOVER
                                    && !(Boolean) field(ime, "rawOutlineMode")) {
                                chord(ime, KeyEvent.KEYCODE_A);
                            } else if (field(ime, "hardwareInputMode") == HardwareInputMode.V7_PLOVER
                                    && !(Boolean) field(ime, "rawOutlineMode")) {
                                failInference = random.nextInt(8) == 0;
                                chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
                            } else if (field(ime, "hardwareInputMode") == HardwareInputMode.TELEX
                                    && !(Boolean) field(ime, "rawOutlineMode")) {
                                input(ime, false, KeyEvent.KEYCODE_A);
                            }
                        }
                        case 4 -> { // Switch to Raw Outline editor
                            host = new Host(ime, "");
                            ime.connection = host;
                            EditorInfo info = editorInfo(host);
                            info.inputType = InputType.TYPE_CLASS_TEXT;
                            info.privateImeOptions = PloverCommandEditorMode.RAW_OUTLINE_IME_OPTION;
                            ime.onStartInput(info, false);
                            ime.onStartInputView(info, false);
                        }
                        case 5 -> { // Switch to regular text editor (possibly with existing text)
                            String initText = random.nextBoolean() ? "video " : "";
                            host = startSuggestionEditor(ime, initText, InputType.TYPE_CLASS_TEXT);
                        }
                        case 6 -> { // Switch to password editor
                            host = startSuggestionEditor(ime, "video", InputType.TYPE_CLASS_TEXT
                                    | InputType.TYPE_TEXT_VARIATION_PASSWORD);
                        }
                        case 7 -> { // Recreate WebView (onCreateInputView)
                            ime.onCreateInputView();
                        }
                        case 8 -> { // Toggle Plover paused state
                            setPloverPaused(!ploverPausedState);
                        }
                        case 9 -> { // Toggle clipboard slot occupied/empty
                            ClipboardSlotStore store = new ClipboardSlotStore(ime);
                            store.set(0, random.nextBoolean() ? "saved item" : null);
                        }
                        case 10 -> { // Finish preedit (`[` or `'`)
                            if (field(ime, "hardwareInputMode") == HardwareInputMode.V7_PLOVER
                                    && !(Boolean) field(ime, "rawOutlineMode")) {
                                chord(ime, KeyEvent.KEYCODE_LEFT_BRACKET);
                            }
                        }
                        case 11 -> { // Editor text replaced directly (e.g. external edit / paste in host app)
                            String nextText = ploverWords[random.nextInt(ploverWords.length)];
                            int oldCaret = Selection.getSelectionStart(host.getEditable());
                            host.editor.setText(nextText);
                            Selection.setSelection(host.getEditable(), nextText.length());
                            host.ime.onUpdateSelection(oldCaret, oldCaret, nextText.length(), nextText.length(), -1, -1);
                        }
                        case 12 -> { // Rapid double mode switch with partial WebView delivery
                            modifiers(ime, false);
                            if (random.nextBoolean() && webView.hasPendingScripts()) {
                                webView.deliverOneScript();
                            }
                            modifiers(ime, true);
                        }
                        case 13 -> { // View hide & show (onFinishInputView / onStartInputView)
                            ime.onFinishInputView(false);
                            ime.onStartInputView(editorInfo(host), false);
                        }
                        case 14 -> { // WebView status check failure (e.g. runtime restart)
                            webView.failWebViewStatusCheck = random.nextBoolean();
                            ime.onCreateInputView();
                        }
                        case 15 -> { // Mode change right BEFORE WebView recreates (before refreshInputState runs!)
                            modifiers(ime, random.nextBoolean());
                            ime.onCreateInputView();
                        }
                        case 16 -> { // Mode change WHILE WebView is still loading (evaluateJavascript dropped!)
                            ime.onCreateInputView();
                            modifiers(ime, random.nextBoolean());
                            if (random.nextBoolean()) {
                                setPloverPaused(!ploverPausedState);
                            }
                        }
                        case 17 -> { // Delayed rAF from V7 fires right after switching to Telex/Normal/Plover!
                            if (field(ime, "hardwareInputMode") == HardwareInputMode.V7_PLOVER
                                    && !(Boolean) field(ime, "rawOutlineMode")) {
                                chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
                                while (webView.hasPendingScripts()) webView.deliverOneScript();
                                // Do NOT flush rAF yet; switch mode now so stale rAF fires in compact mode!
                                modifiers(ime, random.nextBoolean());
                            }
                        }
                    }
                    if (!checkSingleActionJump) {
                        if (random.nextBoolean() && webView.hasPendingScripts()) webView.deliverOneScript();
                        if (random.nextBoolean()) webView.flushRaf();
                    }
                    if (checkSingleActionJump) {
                        int phase0Count = 0;
                        boolean suggestionBeforeAsync = false;
                        for (int phase = 0; phase < 3; phase++) {
                            if (phase == 0) {
                                ShadowLooper.idleMainLooper();
                                if (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
                                ShadowLooper.idleMainLooper();
                                if (webView.currentView != null && !webView.isLoaded()) webView.finishLoad();
                                while (webView.hasPendingScripts()) webView.deliverOneScript();
                                webView.flushRaf();
                                phase0Count = webView.recordedHeights.size();
                                JSONObject afterPhase0 = webView.inspect();
                                suggestionBeforeAsync = afterPhase0 != null && afterPhase0.optBoolean("suggestionVisible", false);
                            } else if (phase == 1) {
                                ShadowLooper.idleMainLooper(150, TimeUnit.MILLISECONDS);
                                while (!suggestionReplies.isEmpty()) suggestionReplies.remove(0).run();
                                ShadowLooper.idleMainLooper();
                                while (webView.hasPendingScripts()) webView.deliverOneScript();
                                webView.flushRaf();
                            } else {
                                settleEverything(ime, host, webView, random, false);
                            }
                        }
                        if (action != 12 && action != 15 && action != 16 && action != 17) {
                            JSONObject afterAsync = webView.inspect();
                            boolean suggestionNewlyAppeared = !suggestionBeforeAsync
                                    && afterAsync != null && afterAsync.optBoolean("suggestionVisible", false);
                            boolean monotonic = true;
                            List<Integer> hs = webView.recordedHeights;
                            for (int i = 2; i < hs.size(); i++) {
                                int d1 = hs.get(i - 1) - hs.get(i - 2);
                                int d2 = hs.get(i) - hs.get(i - 1);
                                if ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) monotonic = false;
                            }
                            boolean ok = phase0Count <= 2 && monotonic
                                    && (hs.size() <= 2 || (suggestionNewlyAppeared && hs.size() <= 3));
                            try {
                                assertTrue("Rapid layout jump in response to one action! seed=" + seed
                                        + " " + actionDesc + " heights=" + hs
                                        + " phase0Count=" + phase0Count
                                        + " suggestionNewlyAppeared=" + suggestionNewlyAppeared
                                        + " history=" + history,
                                        ok);
                            } catch (AssertionError e) {
                                if (!summarize) throw e;
                                String key = "JUMP:action=" + action + ":" + hs;
                                foundBugs.putIfAbsent(key, e.getMessage());
                            }
                        }
                    }
                    if (checkSingleActionJump || step % 4 == 3 || step == steps - 1) {
                        JSONObject dom = settleEverything(ime, host, webView, random, !checkSingleActionJump);
                        try {
                            assertWebViewMatchesNative(ime, dom, webView.lastHeight,
                                    "seed=" + seed + " " + actionDesc + " history=" + history);
                        } catch (AssertionError e) {
                            if (!summarize) throw e;
                            String msg = e.getMessage();
                            String key = "STALE:" + (msg == null ? "null" : msg.split(" seed=")[0]);
                            foundBugs.putIfAbsent(key, msg);
                        }
                    }
                }
            } finally {
                webView.closeAll();
                activeWebViewHarness = null;
                service.destroy();
            }
            if ((seed - first + 1) % 10 == 0)
                System.out.println("WebView sync & layout fuzz: " + (seed - first + 1) + " seeds x " + steps + " steps passed");
        }
        if (summarize && !foundBugs.isEmpty()) {
            System.out.println("=== FUZZ SUMMARY (" + foundBugs.size() + " distinct failure classes) ===");
            for (Map.Entry<String, String> entry : foundBugs.entrySet()) {
                System.out.println("[" + entry.getKey() + "] -> " + entry.getValue());
            }
            fail("Found " + foundBugs.size() + " distinct failure classes");
        }
    }

    @Test public void strippedPloverStrokeSuggestionDoesNotBounceLayoutHeight() throws Exception {
        requireScenario("webview");
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
            settleEverything(ime, host, webView, new Random(1), false);

            // Enter Stripped Plover and settle on first word with suggestion ("video").
            chord(ime, KeyEvent.KEYCODE_Q);
            forcedPloverPreedit = "video";
            chord(ime, KeyEvent.KEYCODE_A);
            JSONObject settled1 = settleEverything(ime, host, webView, new Random(2), false);
            assertEquals("video", settled1.optString("suggestionTranslation"));
            assertEquals(88, webView.lastHeight);

            // Input another stroke with a different suggestion ("chào"):
            // must clear stale text while holding height at 88 without bouncing 88 -> 48 -> 88!
            webView.resetHeightTrace();
            forcedPloverPreedit = "chào";
            chord(ime, KeyEvent.KEYCODE_A);
            ShadowLooper.idleMainLooper();
            while (!ploverReplies.isEmpty()) ploverReplies.remove(0).run();
            ShadowLooper.idleMainLooper();
            while (webView.hasPendingScripts()) webView.deliverOneScript();
            webView.flushRaf();
            JSONObject loadingState = webView.inspect();
            assertTrue("Stale suggestion text must be cleared while loading", loadingState.isNull("suggestionTranslation"));
            assertEquals("Height must stay at 88 while replacement lookup is pending", List.of(88), webView.recordedHeights);

            // Advance 120ms and deliver lookup reply: still 88!
            JSONObject settled2 = settleEverything(ime, host, webView, new Random(3), false);
            assertEquals("chào", settled2.optString("suggestionTranslation"));
            assertEquals("No layout jump across Plover stroke suggestion load", List.of(88), webView.recordedHeights);

            // Input an unmatched word: holds 88 while checking, then collapses 88 -> 48 ONCE.
            webView.resetHeightTrace();
            forcedPloverPreedit = "unmatched";
            chord(ime, KeyEvent.KEYCODE_A);
            JSONObject settled3 = settleEverything(ime, host, webView, new Random(4), false);
            assertFalse(settled3.getBoolean("suggestionVisible"));
            assertEquals("Unmatched word should collapse monotonically 88 -> 48", List.of(88, 48), webView.recordedHeights);

            // Lookup failure also settles cleanly (never leaves empty loading strip open).
            forcedPloverPreedit = "video";
            chord(ime, KeyEvent.KEYCODE_A);
            settleEverything(ime, host, webView, new Random(5), false);
            assertEquals(88, webView.lastHeight);
            webView.resetHeightTrace();
            rejectSuggestionLookup = true;
            forcedPloverPreedit = "chào";
            chord(ime, KeyEvent.KEYCODE_A);
            JSONObject settled4 = settleEverything(ime, host, webView, new Random(6), false);
            assertFalse("Failed lookup must collapse loading strip", settled4.getBoolean("suggestionVisible"));
            assertEquals(List.of(88, 48), webView.recordedHeights);
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }

    @Test public void telexModeSwitchStaysCompactAndNeverExpandsFromStaleRaf() throws Exception {
        requireScenario("webview");
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
            settleEverything(ime, host, webView, new Random(1), false);
            int expandedHeight = webView.lastHeight;
            assertTrue(expandedHeight >= 112);

            // Trigger V7 update leaving a rAF pending, then switch to Telex (Ctrl+Tab).
            webView.resetHeightTrace();
            chord(ime, KeyEvent.KEYCODE_W, KeyEvent.KEYCODE_C);
            while (webView.hasPendingScripts()) webView.deliverOneScript();
            modifiers(ime, true);
            JSONObject dom = settleEverything(ime, host, webView, new Random(2), false);
            assertWebViewMatchesNative(ime, dom, webView.lastHeight, "telex after V7");
            assertEquals(48, webView.lastHeight);
            assertEquals(List.of(expandedHeight, 48), webView.recordedHeights);

            // Switch back from Telex to V7: must go directly 48 -> expandedHeight without 160 jump!
            webView.resetHeightTrace();
            modifiers(ime, true);
            dom = settleEverything(ime, host, webView, new Random(3), false);
            assertWebViewMatchesNative(ime, dom, webView.lastHeight, "V7 after telex");
            assertEquals(List.of(48, expandedHeight), webView.recordedHeights);
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }

    @Test public void modeChangeDuringColdSandboxAndWebViewLoadNeverLeavesWebViewStale() throws Exception {
        requireScenario("webview");
        delayedWarmup = true;
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
            // Switch to Normal and then Telex WHILE WebView is still loading AND sandbox is cold!
            modifiers(ime, false);
            modifiers(ime, true);
            webView.finishLoad();
            ShadowLooper.idleMainLooper();
            while (webView.hasPendingScripts()) webView.deliverOneScript();
            webView.flushRaf();
            // Even BEFORE sandbox warmup finishes, WebView must already reflect Telex mode!
            assertWebViewMatchesNative(ime, webView.inspect(), webView.lastHeight, "cold sandbox telex");

            // Switch back to V7 while sandbox is STILL cold: no jump, stays synchronized!
            webView.resetHeightTrace();
            modifiers(ime, true);
            ShadowLooper.idleMainLooper();
            while (webView.hasPendingScripts()) webView.deliverOneScript();
            webView.flushRaf();
            assertWebViewMatchesNative(ime, webView.inspect(), webView.lastHeight, "cold sandbox v7");
            assertTrue("Cold sandbox mode switch jumped: " + webView.recordedHeights,
                    webView.recordedHeights.size() <= 2);

            // Now complete sandbox warmup and verify everything stays in sync.
            JSONObject settled = settleEverything(ime, host, webView, new Random(7), false);
            assertWebViewMatchesNative(ime, settled, webView.lastHeight, "post-warmup");
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }

    @Test public void v7SynchronousInferenceDoesNotFlickerOrCollapseCandidatesInWebView() throws Exception {
        requireScenario("webview");
        alternateCandidates = true;
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "", InputType.TYPE_CLASS_TEXT);
            settleEverything(ime, host, webView, new Random(1), false);

            chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
            JSONObject afterFirst = settleEverything(ime, host, webView, new Random(2), false);
            assertTrue(afterFirst.getBoolean("candidatesVisible"));
            int heightWithCandidates = webView.lastHeight;

            // Second V7 chord: InputConnection gets raw V7, but WebView must NOT flicker
            // through an intermediate candidates-hidden height!
            webView.resetHeightTrace();
            chord(ime, KeyEvent.KEYCODE_C, KeyEvent.KEYCODE_SPACE, KeyEvent.KEYCODE_M);
            while (webView.hasPendingScripts()) {
                JSONObject mid = webView.deliverOneScript();
                assertTrue("WebView collapsed candidates mid-inference", mid.getBoolean("candidatesVisible"));
                assertFalse("WebView flashed raw V7 mid-inference", mid.getString("textDisplay").contains("0a00a0"));
                webView.flushRaf();
            }
            JSONObject afterSecond = settleEverything(ime, host, webView, new Random(3), false);
            assertWebViewMatchesNative(ime, afterSecond, webView.lastHeight, "after second V7 chord");
            assertTrue("Height bounced during V7 inference: " + webView.recordedHeights,
                    webView.recordedHeights.size() <= 2);
            assertTrue(webView.lastHeight >= heightWithCandidates);
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }

    @Test public void touchBackspaceAndV7UndoDeleteSelectedTextAndSurviveIpcLag() throws Exception {
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "hello world", InputType.TYPE_CLASS_TEXT);
            ShadowLooper.idleMainLooper();
            Object bridge = webView.bridges.get(webView.currentView);
            assertNotNull("Expected AndroidBridge to be registered", bridge);
            Method getSession = bridge.getClass().getMethod("getEditorSessionId");
            Method setMode = bridge.getClass().getMethod("setInputMode", String.class, int.class);
            Method normalBs = bridge.getClass().getMethod("sendTouchNormalBackspace", int.class);
            Method normalTxt = bridge.getClass().getMethod("sendTouchNormalText", String.class, int.class);
            Method telexBs = bridge.getClass().getMethod("sendTouchTelexBackspace", int.class);
            Method finishPreedit = bridge.getClass().getMethod("finishPreedit", boolean.class, int.class);
            Method submitCmd = bridge.getClass().getMethod("submitInputCommand", String.class);

            int sessionId = (Integer) getSession.invoke(bridge);
            assertTrue("editorSessionId must be positive", sessionId > 0);

            // 1. Normal mode: deleting selected text deletes the exact selected range
            setMode.invoke(bridge, "normal", sessionId);
            ShadowLooper.idleMainLooper();
            Selection.setSelection(host.editor.getText(), 6, 11); // "world"
            normalBs.invoke(bridge, sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals("hello ", host.editor.getText().toString());

            // 2. Telex mode: deleting selected text deletes the exact selected range
            setMode.invoke(bridge, "telex", sessionId);
            ShadowLooper.idleMainLooper();
            host.editor.setText("xin chao ban");
            Selection.setSelection(host.editor.getText(), 4, 9); // "chao "
            telexBs.invoke(bridge, sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals("xin ban", host.editor.getText().toString());

            // 3. V7 mode: '* Undo' deletes selected text AND deletes backward when preedit is empty
            setMode.invoke(bridge, "v7_plover", sessionId);
            ShadowLooper.idleMainLooper();
            host.editor.setText("viet nam dep");
            Selection.setSelection(host.editor.getText(), 5, 9); // "nam "
            // Intentionally pass stale epoch=0 with current sessionId to also verify IPC-lag resilience
            submitCmd.invoke(bridge, new JSONObject()
                    .put("type", "chord").put("stroke", "*")
                    .put("epoch", 0).put("sessionId", sessionId).toString());
            ShadowLooper.idleMainLooper();
            assertEquals("viet dep", host.editor.getText().toString());

            // Empty preedit + no selection -> deletes 1 char backward
            Selection.setSelection(host.editor.getText(), host.editor.length());
            submitCmd.invoke(bridge, new JSONObject()
                    .put("type", "chord").put("stroke", "*")
                    .put("epoch", 0).put("sessionId", sessionId).toString());
            ShadowLooper.idleMainLooper();
            assertEquals("viet de", host.editor.getText().toString());

            // 4. System-stress IPC lag: finishPreedit increments inputGeneration, same sessionId STILL accepted!
            setMode.invoke(bridge, "normal", sessionId);
            ShadowLooper.idleMainLooper();
            int genBefore = epoch(ime);
            finishPreedit.invoke(bridge, false, sessionId);
            ShadowLooper.idleMainLooper();
            assertTrue("finishPreedit should bump inputGeneration", epoch(ime) > genBefore);
            normalTxt.invoke(bridge, "!", sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals("viet de!", host.editor.getText().toString());

            // 5. Cross-editor isolation: new editor bumps editorSessionId -> old sessionId is rejected!
            Host nextHost = startSuggestionEditor(ime, "fresh", InputType.TYPE_CLASS_TEXT);
            ShadowLooper.idleMainLooper();
            int nextSessionId = (Integer) getSession.invoke(bridge);
            assertTrue("New editor must bump editorSessionId", nextSessionId > sessionId);
            normalTxt.invoke(bridge, "LEAK", sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals("fresh", nextHost.editor.getText().toString());
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }

    @Test public void touchBridgeDeleteSelectionRepeatAndIpcLagFuzz() throws Exception {
        int seeds = Integer.getInteger("v7.touch.bridge.fuzz.seeds", 25);
        int steps = Integer.getInteger("v7.touch.bridge.fuzz.steps", 60);
        String[] tokens = { "a", "b", " ", "!", "😀", "việt" };

        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "init", InputType.TYPE_CLASS_TEXT);
            ShadowLooper.idleMainLooper();
            Object bridge = webView.bridges.get(webView.currentView);
            assertNotNull("Expected AndroidBridge to be registered", bridge);
            Method getSession = bridge.getClass().getMethod("getEditorSessionId");
            Method setMode = bridge.getClass().getMethod("setInputMode", String.class, int.class);
            Method normalBs = bridge.getClass().getMethod("sendTouchNormalBackspace", int.class);
            Method normalTxt = bridge.getClass().getMethod("sendTouchNormalText", String.class, int.class);
            Method telexBs = bridge.getClass().getMethod("sendTouchTelexBackspace", int.class);
            Method finishPreedit = bridge.getClass().getMethod("finishPreedit", boolean.class, int.class);
            Method submitCmd = bridge.getClass().getMethod("submitInputCommand", String.class);

            for (int seed = 1; seed <= seeds; seed++) {
                Random rng = new Random(0xB41D_0000L + seed);
                String initial = "seed" + seed + " 😀 text";
                host = startSuggestionEditor(ime, initial, InputType.TYPE_CLASS_TEXT);
                ShadowLooper.idleMainLooper();
                int sessionId = (Integer) getSession.invoke(bridge);
                StringBuilder oracle = new StringBuilder(initial);
                int selStart = oracle.length();
                int selEnd = oracle.length();
                Selection.setSelection(host.editor.getText(), selStart, selEnd);

                for (int step = 0; step < steps; step++) {
                    host.extractionUnavailable = rng.nextInt(3) == 0;
                    int op = rng.nextInt(7);
                    if (op == 0) {
                        // Normal text commit (replaces any active selection!)
                        setMode.invoke(bridge, "normal", sessionId);
                        ShadowLooper.idleMainLooper();
                        String tok = tokens[rng.nextInt(tokens.length)];
                        normalTxt.invoke(bridge, tok, sessionId);
                        ShadowLooper.idleMainLooper();
                        int lo = Math.min(selStart, selEnd);
                        int hi = Math.max(selStart, selEnd);
                        oracle.replace(lo, hi, tok);
                        selStart = selEnd = lo + tok.length();
                    } else if (op == 1 || op == 2 || op == 3) {
                        // Hold-to-repeat backspace/undo burst (1..4 ticks) across Normal, Telex, and V7 '* Undo'
                        String mode = op == 1 ? "normal" : (op == 2 ? "telex" : "v7_plover");
                        setMode.invoke(bridge, mode, sessionId);
                        ShadowLooper.idleMainLooper();
                        int burst = 1 + rng.nextInt(4);
                        for (int k = 0; k < burst; k++) {
                            if (op == 1) {
                                normalBs.invoke(bridge, sessionId);
                            } else if (op == 2) {
                                telexBs.invoke(bridge, sessionId);
                            } else {
                                // Intentionally stale epoch=0 with valid sessionId (IPC lag stress!)
                                submitCmd.invoke(bridge, new JSONObject()
                                        .put("type", "chord").put("stroke", "*")
                                        .put("epoch", 0).put("sessionId", sessionId).toString());
                            }
                            ShadowLooper.idleMainLooper();
                            int lo = Math.min(selStart, selEnd);
                            int hi = Math.max(selStart, selEnd);
                            if (lo != hi) {
                                oracle.delete(lo, hi);
                                selStart = selEnd = lo;
                            } else if (lo > 0) {
                                int cp = Character.codePointBefore(oracle, lo);
                                int cc = Character.charCount(cp);
                                oracle.delete(lo - cc, lo);
                                selStart = selEnd = lo - cc;
                            }
                        }
                    } else if (op == 4) {
                        // Random forward OR backward drag selection (aligned to code point boundaries)
                        List<Integer> bounds = new ArrayList<>();
                        bounds.add(0);
                        for (int idx = 0; idx < oracle.length(); ) {
                            idx += Character.charCount(Character.codePointAt(oracle, idx));
                            bounds.add(idx);
                        }
                        selStart = bounds.get(rng.nextInt(bounds.size()));
                        selEnd = bounds.get(rng.nextInt(bounds.size()));
                        Selection.setSelection(host.editor.getText(), selStart, selEnd);
                    } else if (op == 5) {
                        // IPC-lag burst: bump inputGeneration via finishPreedit, immediately type with same sessionId
                        setMode.invoke(bridge, "normal", sessionId);
                        ShadowLooper.idleMainLooper();
                        finishPreedit.invoke(bridge, false, sessionId);
                        ShadowLooper.idleMainLooper();
                        normalTxt.invoke(bridge, "z", sessionId);
                        ShadowLooper.idleMainLooper();
                        int lo = Math.min(selStart, selEnd);
                        int hi = Math.max(selStart, selEnd);
                        oracle.replace(lo, hi, "z");
                        selStart = selEnd = lo + 1;
                    } else {
                        // Cross-editor switch + hostile stale-sessionId burst MUST be dropped!
                        int staleSession = sessionId;
                        String fresh = "ed" + seed + "_" + step;
                        host = startSuggestionEditor(ime, fresh, InputType.TYPE_CLASS_TEXT);
                        ShadowLooper.idleMainLooper();
                        sessionId = (Integer) getSession.invoke(bridge);
                        assertTrue("Editor switch must advance sessionId", sessionId > staleSession);
                        oracle = new StringBuilder(fresh);
                        selStart = selEnd = oracle.length();
                        Selection.setSelection(host.editor.getText(), 0, Math.min(2, oracle.length()));
                        selStart = 0;
                        selEnd = Math.min(2, oracle.length());

                        normalTxt.invoke(bridge, "LEAK", staleSession);
                        normalBs.invoke(bridge, staleSession);
                        telexBs.invoke(bridge, staleSession);
                        submitCmd.invoke(bridge, new JSONObject()
                                .put("type", "chord").put("stroke", "*")
                                .put("epoch", 0).put("sessionId", staleSession).toString());
                        ShadowLooper.idleMainLooper();
                    }

                    String actual = host.editor.getText().toString();
                    assertEquals("Seed " + seed + " step " + step + " op " + op + " text mismatch",
                            oracle.toString(), actual);
                    // Ensure no broken lone UTF-16 surrogates from emoji deletion
                    for (int i = 0; i < actual.length(); i++) {
                        char ch = actual.charAt(i);
                        if (Character.isHighSurrogate(ch)) {
                            assertTrue("Lone high surrogate at seed " + seed + " step " + step,
                                    i + 1 < actual.length() && Character.isLowSurrogate(actual.charAt(i + 1)));
                            i++;
                        } else {
                            assertFalse("Lone low surrogate at seed " + seed + " step " + step,
                                    Character.isLowSurrogate(ch));
                        }
                    }
                }
            }
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }

    @Test public void touchTelexDifferentialHostileEditorFuzz() throws Exception {
        int seeds = Integer.getInteger("v7.touch.telex.fuzz.seeds", 25);
        int steps = Integer.getInteger("v7.touch.telex.fuzz.steps", 65);
        String[] words = {
            "tieengs", "ddwowngf", "nguoif", "hoom", "khoong",
            "vieetj", "trwowngf", "chuongw", "nhaans", "baans",
            "tooi", "muwa", "ngayf", "ddi", "[", "]"
        };

        for (int seed = 1; seed <= seeds; seed++) {
            // Generate a deterministic action script for this seed
            Random gen = new Random(0x7E1E_0000L + seed);
            List<String[]> script = new ArrayList<>();
            for (int step = 0; step < steps; step++) {
                int kind = gen.nextInt(10);
                if (kind < 5) {
                    String w = words[gen.nextInt(words.length)];
                    if (gen.nextInt(4) == 0 && Character.isLetter(w.charAt(0))) {
                        w = Character.toUpperCase(w.charAt(0)) + w.substring(1);
                    }
                    script.add(new String[] { "word", w, gen.nextInt(5) < 4 ? " " : "" });
                } else if (kind < 8) {
                    script.add(new String[] { "bs", String.valueOf(1 + gen.nextInt(5)) });
                } else if (kind == 8) {
                    script.add(new String[] { "select", String.valueOf(gen.nextInt(100)), String.valueOf(gen.nextInt(100)) });
                } else {
                    script.add(new String[] { gen.nextBoolean() ? "rawEsc" : "enter" });
                }
            }

            // Run 1: Clean synchronous host (reference behavior)
            String cleanText = runTouchTelexScript(seed, script, false);
            // Run 2: Hostile Android editor (delayed/reordered/duplicated onUpdateSelection,
            // omitBounds, partialExtraction, extractionUnavailable, reentrant callbacks!)
            String hostileText = runTouchTelexScript(seed, script, true);

            assertEquals("Seed " + seed + " hostile Telex touch diverged from clean reference",
                    cleanText, hostileText);
        }
    }

    private String runTouchTelexScript(int seed, List<String[]> script, boolean hostile) throws Exception {
        Random rng = new Random(0xC0DE_0000L + seed);
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "xin ", InputType.TYPE_CLASS_TEXT);
            ShadowLooper.idleMainLooper();
            Object bridge = webView.bridges.get(webView.currentView);
            Method getSession = bridge.getClass().getMethod("getEditorSessionId");
            Method setMode = bridge.getClass().getMethod("setInputMode", String.class, int.class);
            Method telexKey = bridge.getClass().getMethod("sendTouchTelexKey", String.class, int.class);
            Method telexBs = bridge.getClass().getMethod("sendTouchTelexBackspace", int.class);
            Method telexEsc = bridge.getClass().getMethod("sendTouchTelexRawEscape", int.class);
            Method touchEnter = bridge.getClass().getMethod("sendTouchEnter", int.class);

            int sessionId = (Integer) getSession.invoke(bridge);
            setMode.invoke(bridge, "telex", sessionId);
            ShadowLooper.idleMainLooper();
            while (!host.selections.isEmpty()) host.selections.remove(0).run();

            for (String[] action : script) {
                if (hostile) {
                    host.omitBounds = rng.nextBoolean();
                    host.partialExtraction = rng.nextBoolean();
                    host.extractionUnavailable = rng.nextInt(4) == 0;
                    host.reentrant = rng.nextInt(5) == 0;
                }
                switch (action[0]) {
                    case "word": {
                        String w = action[1];
                        for (int i = 0; i < w.length(); i++) {
                            telexKey.invoke(bridge, String.valueOf(w.charAt(i)), sessionId);
                            ShadowLooper.idleMainLooper();
                            drainSelections(host, hostile, rng);
                        }
                        if (!action[2].isEmpty()) {
                            telexKey.invoke(bridge, action[2], sessionId);
                            ShadowLooper.idleMainLooper();
                            drainSelections(host, hostile, rng);
                        }
                        break;
                    }
                    case "bs": {
                        int n = Integer.parseInt(action[1]);
                        for (int i = 0; i < n; i++) {
                            telexBs.invoke(bridge, sessionId);
                            ShadowLooper.idleMainLooper();
                            drainSelections(host, hostile, rng);
                        }
                        break;
                    }
                    case "select": {
                        // Drain pending own selection notifications before user drags a new selection
                        while (!host.selections.isEmpty()) host.selections.remove(0).run();
                        int len = host.editor.length();
                        if (len > 0) {
                            int a = Integer.parseInt(action[1]) % (len + 1);
                            int b = Integer.parseInt(action[2]) % (len + 1);
                            int oldS = Selection.getSelectionStart(host.editor.getText());
                            int oldE = Selection.getSelectionEnd(host.editor.getText());
                            Selection.setSelection(host.editor.getText(), a, b);
                            ime.onUpdateSelection(oldS, oldE, a, b, -1, -1);
                            ShadowLooper.idleMainLooper();
                        }
                        break;
                    }
                    case "rawEsc":
                        telexEsc.invoke(bridge, sessionId);
                        ShadowLooper.idleMainLooper();
                        drainSelections(host, hostile, rng);
                        break;
                    case "enter":
                        touchEnter.invoke(bridge, sessionId);
                        ShadowLooper.idleMainLooper();
                        drainSelections(host, hostile, rng);
                        break;
                }
            }
            while (!host.selections.isEmpty()) host.selections.remove(0).run();
            ShadowLooper.idleMainLooper();
            return host.editor.getText().toString();
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }

    private static void drainSelections(Host host, boolean hostile, Random rng) {
        if (!hostile) {
            while (!host.selections.isEmpty()) host.selections.remove(0).run();
            return;
        }
        // Hostile schedule: randomly delay, reorder, or duplicate selection callbacks!
        if (!host.selections.isEmpty() && rng.nextBoolean()) {
            Runnable cb = host.selections.remove(rng.nextInt(host.selections.size()));
            cb.run();
            if (rng.nextInt(4) == 0) cb.run();
        }
    }

    @Test public void emilyComputerShortcutsExecuteNativelyInIme() throws Exception {
        var service = Robolectric.buildService(Ime.class).create();
        Ime ime = service.get();
        WebViewHarness webView = new WebViewHarness(ime);
        activeWebViewHarness = webView;
        try {
            ime.onCreateInputView();
            Host host = startSuggestionEditor(ime, "hello world", InputType.TYPE_CLASS_TEXT);
            ShadowLooper.idleMainLooper();
            Object bridge = webView.bridges.get(webView.currentView);
            Method getSession = bridge.getClass().getMethod("getEditorSessionId");
            Method execCmd = bridge.getClass().getMethod("executeTouchCommand", String.class, int.class, int.class);
            int sessionId = (Integer) getSession.invoke(bridge);

            // Forward delete ('delete') removes char after cursor without writing raw steno text
            Selection.setSelection(host.editor.getText(), 5); // right before " world"
            execCmd.invoke(bridge, "delete", 2, sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals("helloorld", host.editor.getText().toString());

            // Backspace with repeatCount=2 deletes 2 chars backward
            execCmd.invoke(bridge, "backspace", 2, sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals("helorld", host.editor.getText().toString());

            // Select All + Backspace clears entire editor natively
            execCmd.invoke(bridge, "select_all", 1, sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals(0, Selection.getSelectionStart(host.editor.getText()));
            assertEquals(host.editor.length(), Selection.getSelectionEnd(host.editor.getText()));
            execCmd.invoke(bridge, "backspace", 1, sessionId);
            ShadowLooper.idleMainLooper();
            assertEquals("", host.editor.getText().toString());

            // Stale sessionId must be rejected cleanly
            host.editor.setText("safe");
            Selection.setSelection(host.editor.getText(), 4);
            execCmd.invoke(bridge, "backspace", 2, sessionId + 99);
            ShadowLooper.idleMainLooper();
            assertEquals("safe", host.editor.getText().toString());
        } finally {
            webView.closeAll();
            activeWebViewHarness = null;
            service.destroy();
        }
    }
}
