import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ViewProps } from "react-native";

export type NativeGlassPillProps = ViewProps & {
	/** Animate the glass away (true) or back. */
	dissolved?: boolean;
	/** Fixed corner radius (pt); omit for a full capsule. */
	cornerRadius?: number;
};

// Absent from a build that predates the module; `available` is false before iOS 26.
const glass = requireOptionalNativeModule<{
	available: boolean;
	supportsCornerRadius?: boolean;
}>("ExpoGlassPill");

/** The native glass capsule, or null where there is no Liquid Glass. */
export const NativeGlassPill = glass?.available
	? requireNativeView<NativeGlassPillProps>("ExpoGlassPill")
	: null;

/** True when the installed native build supports fixed cornerRadius on NativeGlassPill. */
export const GLASS_CORNER_RADIUS = Boolean(glass?.available && glass?.supportsCornerRadius);
