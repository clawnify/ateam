import { clampQuotaPercent, quotaSeverity } from "@ateam/protocol";
import type { ReactNode } from "react";

function strokeToken(usedPercent: number): string {
	switch (quotaSeverity(usedPercent)) {
		case "danger":
			return "var(--red)";
		case "warn":
			return "var(--amber)";
		default:
			return "var(--green)";
	}
}

/**
 * Circular quota progress ring filling clockwise from 12 o'clock along a muted
 * track. Optionally wraps a centered agent glyph inside the ring.
 */
export function QuotaRing({
	usedPercent,
	size = 22,
	strokeWidth = 2.2,
	children,
	className,
}: {
	/** 0..100 used percent, or null when no reading is available yet. */
	usedPercent: number | null;
	size?: number;
	strokeWidth?: number;
	children?: ReactNode;
	className?: string;
}) {
	const radius = (size - strokeWidth) / 2;
	const circumference = 2 * Math.PI * radius;
	const pct = usedPercent == null ? 0 : clampQuotaPercent(usedPercent);
	const dashOffset = circumference * (1 - pct / 100);
	const center = size / 2;

	return (
		<span
			className={className ? `quota-ring ${className}` : "quota-ring"}
			style={{ width: size, height: size }}
		>
			<svg
				width={size}
				height={size}
				viewBox={`0 0 ${size} ${size}`}
				className="quota-ring-svg"
				aria-hidden="true"
			>
				<circle
					cx={center}
					cy={center}
					r={radius}
					fill="none"
					stroke="rgb(var(--ink) / 0.16)"
					strokeWidth={strokeWidth}
				/>
				{usedPercent != null && pct > 0 && (
					<circle
						cx={center}
						cy={center}
						r={radius}
						fill="none"
						stroke={strokeToken(usedPercent)}
						strokeWidth={strokeWidth}
						strokeLinecap="round"
						strokeDasharray={circumference}
						strokeDashoffset={dashOffset}
						transform={`rotate(-90 ${center} ${center})`}
						className="quota-ring-arc"
					/>
				)}
			</svg>
			{children ? <span className="quota-ring-inner">{children}</span> : null}
		</span>
	);
}
