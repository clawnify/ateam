import { useEffect, useMemo, useState } from "react";
import type { PinEdit, TaskPins } from "../../shared/task-pins";
import { readMcPins } from "./mc-order";

const EMPTY: TaskPins = { tasks: [], grids: {} };

// Read the previous desktop preferences when main initializes its store.
function legacyPins(): TaskPins {
	const tasks = new Set<string>();
	const grids: TaskPins["grids"] = {};
	for (const key of Object.keys(localStorage)) {
		if (key.startsWith("ateam.pinnedTask.")) tasks.add(key.slice("ateam.pinnedTask.".length));
		if (!key.startsWith("ateam.mcPins.")) continue;
		const grid = key.slice("ateam.mcPins.".length);
		const slots = readMcPins(key);
		grids[grid] = slots;
		if (grid.endsWith(":tasks")) for (const id of Object.keys(slots)) tasks.add(id);
	}
	return { tasks: [...tasks], grids };
}

export function usePinnedTasks(grid: string, onError: (message: string) => void) {
	const [pins, setPins] = useState(EMPTY);
	useEffect(() => {
		let changed = false;
		const off = window.ateamPins.onChange((next) => {
			changed = true;
			setPins(next);
		});
		void window.ateamPins.read(legacyPins()).then(
			(next) => {
				if (!changed) setPins(next);
			},
			(error) => onError(String(error)),
		);
		return () => {
			changed = true;
			off();
		};
	}, [onError]);
	const edit = (action: PinEdit) => {
		void window.ateamPins.edit(action).catch((error) => onError(String(error)));
	};
	return {
		pinnedIds: useMemo(() => new Set(pins.tasks), [pins.tasks]),
		mcPins: pins.grids[grid] ?? {},
		setPinned: (id: string, pinned: boolean) => edit({ type: "set", id, pinned }),
		clearPositions: () => edit({ type: "clear", grid }),
		edit,
	};
}
