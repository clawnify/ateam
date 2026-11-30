import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pinMcArrival, pinMcSwap } from "@ateam/protocol";
import { app, BrowserWindow, ipcMain } from "electron";
import { PIN_CH, type PinEdit, type PinPlacement, type TaskPins } from "../shared/task-pins";

// Main serializes edits from all desktop windows. Only confirmed pins go to disk.
export function registerTaskPins() {
	const file = join(app.getPath("userData"), "task-pins.json");
	let saved: TaskPins;
	const pending = new Map<string, PinPlacement & { owner: number }>();
	const placed = (pins: TaskPins, drop: PinPlacement, swap: boolean): TaskPins => {
		const { grid, ids, id, onto } = drop;
		const old = pins.grids[grid] ?? {};
		const slots =
			swap && onto !== null ? pinMcSwap(old, ids, id, onto) : pinMcArrival(old, ids, id, onto);
		return {
			tasks: grid.endsWith(":tasks") && !pins.tasks.includes(id) ? [...pins.tasks, id] : pins.tasks,
			grids: { ...pins.grids, [grid]: slots },
		};
	};
	const snapshot = () => {
		let view = saved;
		for (const drop of pending.values()) view = placed(view, drop, false);
		return view;
	};
	const persist = (next: TaskPins) => {
		writeFileSync(file + ".tmp", JSON.stringify(next), { mode: 0o600 });
		renameSync(file + ".tmp", file);
		saved = next;
	};
	const broadcast = () => {
		const view = snapshot();
		for (const win of BrowserWindow.getAllWindows()) win.webContents.send(PIN_CH.changed, view);
	};
	ipcMain.handle(PIN_CH.read, (_e, legacy: TaskPins) => {
		if (!saved) {
			if (existsSync(file)) saved = JSON.parse(readFileSync(file, "utf8"));
			else persist(legacy);
		}
		return snapshot();
	});
	app.on("web-contents-created", (_e, contents) => {
		const owner = contents.id;
		const discard = () => {
			let changed = false;
			for (const [token, drop] of pending) {
				if (drop.owner === owner) {
					pending.delete(token);
					changed = true;
				}
			}
			if (changed) broadcast();
		};
		contents.on("destroyed", discard);
		contents.on("did-navigate", discard);
	});
	ipcMain.handle(PIN_CH.edit, (e, edit: PinEdit) => {
		switch (edit.type) {
			case "reserve":
				pending.set(edit.token, { ...edit, owner: e.sender.id });
				break;
			case "settle": {
				const drop = pending.get(edit.token);
				if (!drop || drop.owner !== e.sender.id) return;
				if (edit.success) persist(placed(saved, drop, false));
				pending.delete(edit.token);
				break;
			}
			case "swap":
				persist(placed(saved, edit, true));
				break;
			case "clear": {
				const grids = { ...saved.grids };
				delete grids[edit.grid];
				persist({ tasks: saved.tasks, grids });
				for (const [token, drop] of pending) if (drop.grid === edit.grid) pending.delete(token);
				break;
			}
			case "set": {
				const tasks = new Set(saved.tasks);
				const grids = { ...saved.grids };
				if (edit.pinned) tasks.add(edit.id);
				else {
					tasks.delete(edit.id);
					for (const [grid, slots] of Object.entries(grids)) {
						if (!grid.endsWith(":tasks") || slots[edit.id] === undefined) continue;
						grids[grid] = { ...slots };
						delete grids[grid][edit.id];
					}
				}
				persist({ tasks: [...tasks], grids });
				if (!edit.pinned) {
					for (const [token, drop] of pending)
						if (drop.id === edit.id && drop.grid.endsWith(":tasks")) pending.delete(token);
				}
				break;
			}
		}
		broadcast();
	});
}
