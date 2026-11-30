import { contextBridge, ipcRenderer } from "electron";
import { PIN_CH, type TaskPins, type TaskPinsApi } from "../shared/task-pins";

const pins: TaskPinsApi = {
	read: (legacy) => ipcRenderer.invoke(PIN_CH.read, legacy),
	edit: (edit) => ipcRenderer.invoke(PIN_CH.edit, edit),
	onChange: (cb) => {
		const handler = (_: unknown, pins: TaskPins) => cb(pins);
		ipcRenderer.on(PIN_CH.changed, handler);
		return () => ipcRenderer.off(PIN_CH.changed, handler);
	},
};
contextBridge.exposeInMainWorld("ateamPins", pins);
