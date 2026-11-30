/** Absolute slots across pages, remembered separately for each grid. */
export type McPins = Record<string, number>;

/** Fill the free slots in sidebar order without changing the grid's shape. */
export function orderMcTiles<T extends { task: { id: string } }>(
	tiles: T[],
	pins: McPins,
	order: readonly string[],
): T[] {
	const pinned: { tile: T; slot: number }[] = [];
	const remaining = new Map<string, T>();
	for (const tile of tiles) {
		const slot = pins[tile.task.id];
		if (slot === undefined) remaining.set(tile.task.id, tile);
		else pinned.push({ tile, slot });
	}
	const free: T[] = [];
	for (const id of order) {
		const tile = remaining.get(id);
		if (tile) {
			free.push(tile);
			remaining.delete(id);
		}
	}
	// A tile arriving during a drag may be missing from its frozen order.
	for (const tile of remaining.values()) free.push(tile);
	if (!pinned.length) return free;
	pinned.sort((a, b) => a.slot - b.slot);
	const slots = new Map<number, T>();
	let previous = -1;
	for (const [i, pin] of pinned.entries()) {
		// When the grid shrinks, retain every tile once, with pins as close to
		// their requested slots as possible. Their saved slots survive regrowth.
		const slot = Math.max(previous + 1, Math.min(pin.slot, free.length + i));
		slots.set(slot, pin.tile);
		previous = slot;
	}
	let next = 0;
	const result: T[] = [];
	for (let i = 0; i < tiles.length; i++) {
		const tile = slots.get(i) ?? free[next++];
		if (tile) result.push(tile);
	}
	return result;
}

/**
 * Hold the selected tile in its slot through a sidebar reorder, as if pinned,
 * while it is on the page being viewed: the terminal you are working in never
 * leaves your page because its own activity (or anyone else's) moved its rank.
 * A selected tile on another page is not held, so it can come to yours.
 */
export function holdMcTile(
	pins: McPins,
	ids: string[],
	selected: string | null | undefined,
	page: number,
	pageSize: number,
): McPins {
	const slot = selected ? ids.indexOf(selected) : -1;
	if (!selected || slot < 0 || Math.floor(slot / pageSize) !== page) return pins;
	if (pins[selected] !== undefined || Object.values(pins).includes(slot)) return pins;
	return { ...pins, [selected]: slot };
}

// A manual drop edits the layout on screen, including pins compressed by a
// smaller grid. Retain the requested slots of tasks that have no visible tile.
function visiblePinSlots(pins: McPins, ids: string[]): McPins {
	const tiles = ids.map((id) => ({ task: { id } }));
	const slots = { ...pins };
	orderMcTiles(tiles, pins, ids).forEach(({ task }, i) => {
		if (pins[task.id] !== undefined) slots[task.id] = i;
	});
	return slots;
}

/** Pin the dragged tile; a pinned destination trades slots with it. */
export function pinMcSwap(pins: McPins, ids: string[], from: string, onto: string): McPins {
	const a = ids.indexOf(from);
	const b = ids.indexOf(onto);
	if (a < 0 || b < 0 || a === b) return pins;
	return { ...visiblePinSlots(pins, ids), [from]: b, ...(pins[onto] === undefined ? {} : { [onto]: a }) };
}

/** A task pill with no live tile reserves its destination while waking. */
export function pinMcArrival(pins: McPins, ids: string[], id: string, onto: string | null): McPins {
	const target = onto === null ? -1 : ids.indexOf(onto);
	const slot = target < 0 ? ids.length : target;
	const updated = { ...visiblePinSlots(pins, ids), [id]: slot };
	if (onto && pins[onto] !== undefined) {
		const occupied = new Set(
			Object.entries(updated)
				.filter(([key]) => key !== onto)
				.map(([, at]) => at),
		);
		let at = slot + 1;
		while (occupied.has(at)) at++;
		updated[onto] = at;
	}
	return updated;
}

/** Roll back a failed wake's placement, retaining subsequent manual changes. */
export function undoMcPins(current: McPins, before: McPins, after: McPins): McPins {
	const next = { ...current };
	for (const [id, slot] of Object.entries(after)) {
		if (slot === before[id] || next[id] !== slot) continue;
		const original = before[id];
		if (original === undefined) delete next[id];
		else next[id] = original;
	}
	return next;
}
