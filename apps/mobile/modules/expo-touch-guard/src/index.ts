import { NativeModule, requireOptionalNativeModule } from "expo";

type TouchGuardEvents = {
	/** A popup React Native had closed was closed, or touches keep landing off the board. */
	onReport(e: { message: string }): void;
};

declare class TouchGuard extends NativeModule<TouchGuardEvents> {
	start(): void;
	/** Debug builds only: leaves an empty popup controller over the board. */
	leaveEmptyPopup?(): void;
}

// Absent from a build that predates the module.
const guard = requireOptionalNativeModule<TouchGuard>("ExpoTouchGuard");

/**
 * Frees the board from a popup React Native closed but left on screen
 * (ios/TouchGuardModule.swift), passing each report to `onReport`. Returns the
 * unsubscribe.
 */
export function guardTouches(onReport: (message: string) => void): () => void {
	if (!guard) return () => {};
	const sub = guard.addListener("onReport", (e) => onReport(e.message));
	guard.start();
	return () => sub.remove();
}
