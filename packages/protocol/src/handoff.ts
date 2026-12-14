// Handing a task to another coding agent: the first instruction the new agent
// gets, whether the user opened it from a task's "+" menu or answered the
// question Ateam files when an agent hits its usage limit. Shared so both say
// the same thing; the substance (what was said, the branch, the PR) is not in
// it but in the board's get_handoff tool, read fresh when the agent starts.

/** Starts every handoff prompt. get_handoff leaves these turns out: they say
 *  nothing about the work. */
export const HANDOFF_MARK = "[Ateam handoff]";

export function handoffPrompt(input: {
	/** The agent the work comes from ("Codex"), when known. */
	from?: string | null;
	/** Why it stopped, in its own words ("You've hit your usage limit..."). */
	why?: string | null;
}): string {
	const from = input.from ? ` from ${input.from}` : " from another agent";
	const why = input.why ? `, which stopped with: ${input.why.trim()}` : "";
	const head = `${HANDOFF_MARK} You are taking over this task${from}${why}`;
	return `${head}${/[.!?]$/.test(head) ? "" : "."}

Before anything else, call the ateam_board get_handoff tool. It gives what the task is for, its branch, pull request and uncommitted changes, and the latest messages between the user and the agents before you, ending with where the work stopped. Check the branch and the files against it, then carry on from there: don't redo committed work, and don't undo uncommitted changes the other agent left. If the next step isn't clear from it, ask the user with ask_user. Without that tool (an older Ateam), read the branch's commits and uncommitted changes with git instead.`;
}
