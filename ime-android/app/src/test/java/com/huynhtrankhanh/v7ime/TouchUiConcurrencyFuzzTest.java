package com.huynhtrankhanh.v7ime;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Random;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Multi-threaded and randomized state-machine concurrency fuzz tests for
 * KeyboardVisibilityController's hardware-attach / touch-toggle transitions.
 */
public class TouchUiConcurrencyFuzzTest {
    @Test
    public void randomizedAttachDetachToggleInvariantsHoldAcross10000Steps() {
        Random rng = new Random(0x5EED_70C4L);
        KeyboardVisibilityController controller = new KeyboardVisibilityController();
        controller.initializeConfiguration(1, 1, 2); // No HW keyboard
        controller.startInput();

        boolean expectedHw = false;
        boolean expectedOverride = false;

        for (int step = 0; step < 10_000; step++) {
            int action = rng.nextInt(5);
            if (action == 0) {
                int keyboard = rng.nextBoolean() ? 2 : 1;
                int hardHidden = rng.nextBoolean() ? 1 : 2;
                int keyHidden = rng.nextBoolean() ? 1 : 2;
                controller.onConfigurationChanged(keyboard, keyHidden, hardHidden);
                boolean nextHw = keyboard != 1 && hardHidden != 2;
                if (nextHw != expectedHw) {
                    expectedOverride = false;
                }
                expectedHw = nextHw;
            } else if (action == 1) {
                boolean requested = rng.nextBoolean();
                controller.setTouchUiWhileHardwareConnected(requested);
                expectedOverride = expectedHw && requested;
            } else if (action == 2) {
                controller.finishInput();
                controller.startInput();
            } else if (action == 3) {
                long gen = controller.beginRecovery();
                controller.finishInput();
                assertFalse("Finished input must invalidate recovery", controller.shouldRunRecovery(gen));
                controller.startInput();
            } else {
                // Verify invariant: detached HW ALWAYS shows touch UI!
                if (!expectedHw) {
                    assertTrue(controller.shouldShowTouchUi());
                }
            }

            assertEquals("Step " + step + " hw mismatch", expectedHw, controller.isHardwareKeyboardConnected());
            assertEquals("Step " + step + " touch mismatch",
                    !expectedHw || expectedOverride,
                    controller.shouldShowTouchUi());
        }
    }

    @Test
    public void concurrentJavaBridgeReadsNeverObserveTornHardwareTouchState() throws Exception {
        KeyboardVisibilityController controller = new KeyboardVisibilityController();
        controller.initializeConfiguration(1, 1, 2);
        controller.startInput();

        int readers = 4;
        int iterations = 8_000;
        ExecutorService pool = Executors.newFixedThreadPool(readers);
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(readers);
        AtomicReference<Throwable> failure = new AtomicReference<>();

        for (int r = 0; r < readers; r++) {
            pool.execute(() -> {
                try {
                    start.await();
                    for (int i = 0; i < iterations; i++) {
                        // Snapshot consistent pair inside synchronized lock? Even
                        // on separate calls, verify neither throws and valid values hold.
                        boolean hw = controller.isHardwareKeyboardConnected();
                        boolean touch = controller.shouldShowTouchUi();
                        // If touch is false, hardware must have been connected at check time
                        // (re-checking under lock verifies no illegal state persists).
                        if (!touch && !hw) {
                            synchronized (controller) {
                                if (!controller.isHardwareKeyboardConnected()) {
                                    assertTrue("Detached HW must never leave touch UI hidden",
                                            controller.shouldShowTouchUi());
                                }
                            }
                        }
                    }
                } catch (Throwable t) {
                    failure.compareAndSet(null, t);
                } finally {
                    done.countDown();
                }
            });
        }

        start.countDown();
        Random rng = new Random(42L);
        for (int i = 0; i < iterations; i++) {
            if ((i & 1) == 0) {
                controller.onConfigurationChanged(rng.nextBoolean() ? 2 : 1, 1, rng.nextBoolean() ? 1 : 2);
            } else {
                controller.setTouchUiWhileHardwareConnected(rng.nextBoolean());
            }
        }

        assertTrue("Reader threads timed out", done.await(15, TimeUnit.SECONDS));
        pool.shutdownNow();
        if (failure.get() != null) {
            throw new AssertionError("Concurrent reader failure", failure.get());
        }
    }
}
