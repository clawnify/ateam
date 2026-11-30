import type { McPins } from "@ateam/protocol";

export type TaskPins = { tasks: string[]; grids: Record<string, McPins> };
export type PinPlacement = {
	grid: string;
	id: string;
	onto: string | null;
	ids: string[];
};
export type PinEdit =
	| { type: "set"; id: string; pinned: boolean }
	| { type: "clear"; grid: string }
	| ({ type: "swap" } & PinPlacement)
	| ({ type: "reserve"; token: string } & PinPlacement)
	| { type: "settle"; token: string; success: boolean };

export interface TaskPinsApi {
	read(legacy: TaskPins): Promise<TaskPins>;
	edit(edit: PinEdit): Promise<void>;
	onChange(cb: (pins: TaskPins) => void): () => void;
}

export const PIN_CH = {
	read: "pins:read",
	edit: "pins:edit",
	changed: "evt:pins:changed",
} as const;
