package com.huynhtrankhanh.v7ime;

/**
 * Keeps Android configuration bookkeeping separate from the IME window calls.
 *
 * <p>The integer values deliberately mirror {@code Configuration}'s keyboard
 * fields without importing Android classes, so the policy can be unit-tested
 * on the host JVM.</p>
 */
final class KeyboardVisibilityController {
    static final long NO_RECOVERY = -1L;
    static final int KEYBOARD_UNDEFINED = 0;
    static final int KEYBOARD_NOKEYS = 1;
    static final int HARDKEYBOARDHIDDEN_YES = 2;

    private boolean configurationInitialized;
    private int keyboard;
    private int keyboardHidden;
    private int hardKeyboardHidden;
    private boolean inputActive;
    private long inputGeneration;
    private boolean touchUiWhileHardwareConnected;

    synchronized void initializeConfiguration(
            int keyboard,
            int keyboardHidden,
            int hardKeyboardHidden) {
        this.keyboard = keyboard;
        this.keyboardHidden = keyboardHidden;
        this.hardKeyboardHidden = hardKeyboardHidden;
        configurationInitialized = true;
    }

    synchronized boolean isHardwareKeyboardConnected() {
        return configurationInitialized
                && keyboard != KEYBOARD_UNDEFINED
                && keyboard != KEYBOARD_NOKEYS
                && hardKeyboardHidden != HARDKEYBOARDHIDDEN_YES;
    }

    synchronized boolean shouldShowTouchUi() {
        return !isHardwareKeyboardConnected() || touchUiWhileHardwareConnected;
    }

    synchronized boolean setTouchUiWhileHardwareConnected(boolean visible) {
        touchUiWhileHardwareConnected = isHardwareKeyboardConnected() && visible;
        return shouldShowTouchUi();
    }

    synchronized void startInput() {
        inputActive = true;
        inputGeneration++;
    }

    synchronized void finishInput() {
        inputActive = false;
        inputGeneration++;
    }

    synchronized boolean onConfigurationChanged(
            int keyboard,
            int keyboardHidden,
            int hardKeyboardHidden) {
        boolean wasHardwareConnected = isHardwareKeyboardConnected();
        boolean keyboardEnvironmentChanged = configurationInitialized
                && (this.keyboard != keyboard
                || this.keyboardHidden != keyboardHidden
                || this.hardKeyboardHidden != hardKeyboardHidden);
        initializeConfiguration(keyboard, keyboardHidden, hardKeyboardHidden);
        if (wasHardwareConnected != isHardwareKeyboardConnected()) {
            // Connecting a physical keyboard automatically switches back to
            // the hardware companion view; disconnecting switches to touch.
            touchUiWhileHardwareConnected = false;
        }
        return keyboardEnvironmentChanged && inputActive;
    }

    synchronized long beginRecovery() {
        return inputActive ? inputGeneration : NO_RECOVERY;
    }

    synchronized boolean shouldRunRecovery(long generation) {
        return inputActive && generation == inputGeneration;
    }

    synchronized boolean shouldAllowInputView() {
        return inputActive;
    }
}
