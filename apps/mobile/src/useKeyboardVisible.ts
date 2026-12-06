import { useEffect, useRef, useState } from "react";
import { Animated, Dimensions, Easing, Keyboard, type KeyboardEvent, Platform } from "react-native";

// Approximate iOS keyboard spring/ease curve (matches UIViewAnimationCurveKeyboard).
export const KEYBOARD_EASING = Easing.bezier(0.38, 0.7, 0.125, 1);

function visibleHeight(e: KeyboardEvent): number {
	const screenH = Dimensions.get("screen").height;
	const { height, screenY } = e.endCoordinates;
	if (height <= 0 || screenY >= screenH) return 0;
	return Math.max(0, screenH - screenY);
}

// True while the soft keyboard is on screen. Used to drop the home-indicator
// bottom padding when the keyboard is up (the keyboard already covers that area,
// and KeyboardAvoidingView has lifted the content above it).
//
// Judged by the keyboard's end frame rather than show/hide events: the native
// terminal hides its keyboard by swapping in an empty input view, which iOS
// reports as a (zero-height) keyboard frame change, not as a hide.
export function useKeyboardVisible(): boolean {
	const [visible, setVisible] = useState(() => Keyboard.isVisible());
	useEffect(() => {
		const onFrame = (e: KeyboardEvent) => setVisible(visibleHeight(e) > 0);
		const show = Keyboard.addListener(
			Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow",
			onFrame,
		);
		const change = Keyboard.addListener("keyboardWillChangeFrame", onFrame);
		const hide = Keyboard.addListener(
			Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide",
			() => setVisible(false),
		);
		return () => {
			show.remove();
			change.remove();
			hide.remove();
		};
	}, []);
	return visible;
}

/** Tracks the soft keyboard's height as a native-driven Animated.Value, synced
 *  to iOS's keyboardWillShow / keyboardWillChangeFrame / keyboardWillHide timing. */
export function useKeyboardHeight(): { visible: boolean; height: Animated.Value } {
	const initial = Keyboard.metrics()?.height ?? 0;
	const [visible, setVisible] = useState(() => Keyboard.isVisible() && initial > 0);
	const height = useRef(new Animated.Value(visible ? initial : 0)).current;
	useEffect(() => {
		const animateTo = (toValue: number, duration: number) => {
			setVisible(toValue > 0);
			Animated.timing(height, {
				toValue,
				duration: duration > 0 ? duration : 250,
				easing: KEYBOARD_EASING,
				useNativeDriver: true,
			}).start();
		};
		const onFrame = (e: KeyboardEvent) => animateTo(visibleHeight(e), e.duration ?? 250);
		const onHide = (e: KeyboardEvent) => animateTo(0, e.duration ?? 250);
		const show = Keyboard.addListener(
			Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow",
			onFrame,
		);
		const change = Keyboard.addListener("keyboardWillChangeFrame", onFrame);
		const hide = Keyboard.addListener(
			Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide",
			onHide,
		);
		return () => {
			show.remove();
			change.remove();
			hide.remove();
		};
	}, [height]);
	return { visible, height };
}
