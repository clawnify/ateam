import { expect, test } from "bun:test";
import { findTasks, type SearchableTask } from "./task-search";

const task = (
	name: string,
	lastEventAt: number,
	more: Partial<SearchableTask> = {},
): SearchableTask => ({
	name,
	branch: name.toLowerCase().replaceAll(" ", "-"),
	summary: null,
	description: null,
	lastEventAt,
	...more,
});
const names = (list: SearchableTask[]) => list.map((t) => t.name);

const exportTask = task("Export invoices from the billing and CRM pages", 50, {
	summary: "In review, with pull request #812 open and waiting on its checks.",
	description: "Customers keep asking for a CSV of their invoices.",
});

test("every word must match, in any order and across fields", () => {
	const other = task("CRM contacts import", 60);
	expect(names(findTasks([other, exportTask], "invoices crm", 6))).toEqual([exportTask.name]);
	expect(names(findTasks([other, exportTask], "crm csv", 6))).toEqual([exportTask.name]);
	expect(findTasks([other, exportTask], "crm payroll", 6)).toEqual([]);
});

test("the summary is searched", () => {
	expect(names(findTasks([exportTask], "812", 6))).toEqual([exportTask.name]);
});

test("a task named for the word outranks newer ones that only mention it", () => {
	// The bug: newest first, six tasks whose prompts said "invoices" in passing
	// filled the list before the one with invoices in its name.
	const mentions = Array.from({ length: 6 }, (_, i) =>
		task(`Unrelated ${i}`, 100 + i, { description: "then send the invoices to the client" }),
	);
	const hits = findTasks([...mentions, exportTask], "invoices", 6);
	expect(hits[0]).toBe(exportTask);
	expect(hits).toHaveLength(6);
});

test("a summary hit outranks a prompt-only hit", () => {
	const inPrompt = task("Prompt only", 100, { description: "the newsletter app" });
	const inSummary = task("Summary hit", 10, { summary: "Shipped the newsletter app." });
	expect(names(findTasks([inPrompt, inSummary], "newsletter", 6))).toEqual([
		"Summary hit",
		"Prompt only",
	]);
});

test("within a tier, the task that moved last comes first", () => {
	const older = task("Invoices page loads slowly", 10);
	const newer = task("Invoices in the wrong currency", 30);
	expect(names(findTasks([older, exportTask, newer], "invoices", 6))).toEqual([
		"Export invoices from the billing and CRM pages",
		"Invoices in the wrong currency",
		"Invoices page loads slowly",
	]);
});

test("a blank query finds nothing and the limit holds", () => {
	expect(findTasks([exportTask], "   ", 6)).toEqual([]);
	const many = Array.from({ length: 9 }, (_, i) => task(`Invoices ${i}`, i));
	expect(findTasks(many, "invoices", 6)).toHaveLength(6);
});
