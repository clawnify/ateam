/**
 * The Board and Loops icons of Ateam Go's bottom dock, for the top bar's tabs,
 * so a view looks the same on both apps. Outlined, and solid while the tab is
 * the current one, as on the phone.
 *
 * The geometry is copied from apps/mobile/src/TabStrip.tsx (react-native-svg
 * there, DOM svg here): change one, change the other.
 */
type IconProps = { size?: number; filled?: boolean };

/** Two columns, the left one taller: a kanban board. */
export function BoardIcon({ size = 14, filled = false }: IconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill={filled ? "currentColor" : "none"}
			stroke={filled ? "none" : "currentColor"}
			strokeWidth={1.85}
			aria-hidden="true"
		>
			{filled ? (
				<>
					<rect x={2.75} y={2.75} width={8} height={18.5} rx={2.25} />
					<rect x={13.25} y={2.75} width={8} height={12.5} rx={2.25} />
				</>
			) : (
				<>
					<rect x={3} y={3} width={7.5} height={18} rx={2} />
					<rect x={13.5} y={3} width={7.5} height={12} rx={2} />
				</>
			)}
		</svg>
	);
}

/** Two arrows chasing each other: a repeat. */
export function LoopsIcon({ size = 14, filled = false }: IconProps) {
	if (filled) {
		return (
			<svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
				<path
					d="M4 11.5V9.5A3.5 3.5 0 0 1 7.5 6H16"
					stroke="currentColor"
					strokeWidth={2.35}
					strokeLinecap="round"
				/>
				<path d="M15 2.4L21.2 6L15 9.6V2.4Z" fill="currentColor" />
				<path
					d="M20 12.5v2A3.5 3.5 0 0 1 16.5 18H8"
					stroke="currentColor"
					strokeWidth={2.35}
					strokeLinecap="round"
				/>
				<path d="M9 14.4L2.8 18L9 21.6V14.4Z" fill="currentColor" />
			</svg>
		);
	}
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.85}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M17 2.5l3.5 3.5L17 9.5" />
			<path d="M3.5 11.5V9.5A3.5 3.5 0 0 1 7 6h13.5" />
			<path d="M7 21.5L3.5 18L7 14.5" />
			<path d="M20.5 12.5v2A3.5 3.5 0 0 1 17 18H3.5" />
		</svg>
	);
}
