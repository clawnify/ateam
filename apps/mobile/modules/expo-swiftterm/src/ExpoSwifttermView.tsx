import { requireNativeView, requireOptionalNativeModule } from "expo";
import * as React from "react";
import type { StyleProp, ViewStyle } from "react-native";

const swiftterm = requireOptionalNativeModule<{ supportsAutocorrect?: boolean }>("ExpoSwiftterm");
const SUPPORTS_AUTOCORRECT = Boolean(swiftterm?.supportsAutocorrect);

// The native SwiftTerm view (a UIScrollView-backed terminal). Events flow up as
// { nativeEvent: {...} }; PTY bytes flow down via the imperative `feed` handle
// (a view function — not a prop — so streamed chunks are never dropped).
interface NativeRef {
	feed(text: string): Promise<void>;
	blurKeyboard(): Promise<void>;
	focusKeyboard(): Promise<void>;
	resetInputBuffer?(): Promise<void>;
}

const NativeView: React.ComponentType<{
	style?: StyleProp<ViewStyle>;
	onInput?: (e: { nativeEvent: { data: string } }) => void;
	onSizeChange?: (e: { nativeEvent: { cols: number; rows: number } }) => void;
	onOpenLink?: (e: { nativeEvent: { url: string } }) => void;
	fontSize?: number;
	autoCorrect?: boolean;
	ref?: React.Ref<NativeRef>;
}> = requireNativeView("ExpoSwiftterm");

export interface SwiftTermHandle {
	feed(text: string): void;
	blurKeyboard(): void;
	focusKeyboard(): void;
	resetInputBuffer(): void;
}

export interface SwiftTermViewProps {
	style?: StyleProp<ViewStyle>;
	onInput?: (data: string) => void;
	onSizeChange?: (cols: number, rows: number) => void;
	onOpenLink?: (url: string) => void;
	/** Terminal font point size; omit for SwiftTerm's default. */
	fontSize?: number;
	/** Enable Apple autocorrect and QuickType (for agent prompts, not raw shells). */
	autoCorrect?: boolean;
}

export const SwiftTermView = React.forwardRef<SwiftTermHandle, SwiftTermViewProps>(
	({ style, onInput, onSizeChange, onOpenLink, fontSize, autoCorrect = false }, ref) => {
		const nativeRef = React.useRef<NativeRef>(null);
		React.useImperativeHandle(ref, () => ({
			feed: (text: string) => void nativeRef.current?.feed(text),
			blurKeyboard: () => void nativeRef.current?.blurKeyboard(),
			focusKeyboard: () => void nativeRef.current?.focusKeyboard(),
			resetInputBuffer: () => {
				if (SUPPORTS_AUTOCORRECT) void nativeRef.current?.resetInputBuffer?.();
			},
		}));
		return (
			<NativeView
				ref={nativeRef}
				style={style}
				onInput={(e) => onInput?.(e.nativeEvent.data)}
				onSizeChange={(e) => onSizeChange?.(e.nativeEvent.cols, e.nativeEvent.rows)}
				onOpenLink={(e) => onOpenLink?.(e.nativeEvent.url)}
				fontSize={fontSize}
				{...(SUPPORTS_AUTOCORRECT ? { autoCorrect } : {})}
			/>
		);
	},
);
