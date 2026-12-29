package com.huynhtrankhanh.v7ime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class KeyboardVisibilityControllerTest {
    @Test
    public void externalKeyboardAttachRequestsRecoveryDuringActiveInput() {
        KeyboardVisibilityController controller = initializedController();
        controller.startInput();

        assertTrue(controller.onConfigurationChanged(2, 1, 2));
        long generation = controller.beginRecovery();

        assertTrue(controller.shouldRunRecovery(generation));
    }

    @Test
    public void externalKeyboardDetachRequestsRecoveryDuringActiveInput() {
        KeyboardVisibilityController controller = new KeyboardVisibilityController();
        controller.initializeConfiguration(2, 1, 2);
        controller.startInput();

        assertTrue(controller.onConfigurationChanged(1, 1, 1));
    }

    @Test
    public void hardKeyboardVisibilityChangeRequestsRecovery() {
        KeyboardVisibilityController controller = initializedController();
        controller.startInput();

        assertTrue(controller.onConfigurationChanged(1, 1, 2));
    }

    @Test
    public void unrelatedConfigurationChangeDoesNotRequestRecovery() {
        KeyboardVisibilityController controller = initializedController();
        controller.startInput();

        assertFalse(controller.onConfigurationChanged(1, 1, 1));
    }

    @Test
    public void keyboardChangeWithoutActiveEditorDoesNotRequestRecovery() {
        KeyboardVisibilityController controller = initializedController();

        assertFalse(controller.onConfigurationChanged(2, 1, 2));
        assertEquals(
                KeyboardVisibilityController.NO_RECOVERY,
                controller.beginRecovery()
        );
    }

    @Test
    public void finishedInputInvalidatesPostedRecovery() {
        KeyboardVisibilityController controller = initializedController();
        controller.startInput();
        assertTrue(controller.onConfigurationChanged(2, 1, 2));
        long generation = controller.beginRecovery();

        controller.finishInput();

        assertFalse(controller.shouldRunRecovery(generation));
        assertFalse(controller.shouldAllowInputView());
    }

    @Test
    public void aNewEditorInvalidatesRecoveryForThePreviousEditor() {
        KeyboardVisibilityController controller = initializedController();
        controller.startInput();
        long previousGeneration = controller.beginRecovery();

        controller.finishInput();
        controller.startInput();

        assertFalse(controller.shouldRunRecovery(previousGeneration));
        assertTrue(controller.shouldAllowInputView());
    }

    @Test
    public void touchUiShowsAutomaticallyWhenNoHardwareKeyboardIsConnected() {
        KeyboardVisibilityController controller = initializedController();

        assertFalse(controller.isHardwareKeyboardConnected());
        assertTrue(controller.shouldShowTouchUi());
    }

    @Test
    public void connectingHardwareKeyboardSwitchesToCompanionWithTouchToggle() {
        KeyboardVisibilityController controller = initializedController();
        controller.startInput();

        // Attach external QWERTY (keyboard=2, hardKeyboardHidden=1/NO).
        assertTrue(controller.onConfigurationChanged(2, 1, 1));
        assertTrue(controller.isHardwareKeyboardConnected());
        assertFalse(controller.shouldShowTouchUi());

        // User toggles back to touch interface while hardware keyboard remains connected.
        assertTrue(controller.setTouchUiWhileHardwareConnected(true));
        assertTrue(controller.shouldShowTouchUi());

        // User toggles back to hardware companion mode.
        assertFalse(controller.setTouchUiWhileHardwareConnected(false));
        assertFalse(controller.shouldShowTouchUi());
    }

    @Test
    public void detachAndReattachResetsHardwareTouchOverride() {
        KeyboardVisibilityController controller = new KeyboardVisibilityController();
        controller.initializeConfiguration(2, 1, 1);
        controller.startInput();
        controller.setTouchUiWhileHardwareConnected(true);
        assertTrue(controller.shouldShowTouchUi());

        // Detach: touch UI stays active because no hardware keyboard is present.
        assertTrue(controller.onConfigurationChanged(1, 1, 2));
        assertFalse(controller.isHardwareKeyboardConnected());
        assertTrue(controller.shouldShowTouchUi());

        // Reattach: automatically switches back to hardware companion UI.
        assertTrue(controller.onConfigurationChanged(2, 1, 1));
        assertTrue(controller.isHardwareKeyboardConnected());
        assertFalse(controller.shouldShowTouchUi());
    }

    private KeyboardVisibilityController initializedController() {
        KeyboardVisibilityController controller = new KeyboardVisibilityController();
        controller.initializeConfiguration(1, 1, 1);
        return controller;
    }
}
