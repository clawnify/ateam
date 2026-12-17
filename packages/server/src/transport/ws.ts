// Server side of a WebSocket connection: one JSON frame per message. WebSocket is
// already message-framed, so — unlike socket.ts, which layers newline framing over
// a raw byte stream — there's nothing to delimit; each `message` IS one frame.
// This backs the daemon's opt-in WS listener (the phone's transport over Tailscale);
// the client half is @ateam/protocol's wsClientTransport, over the RN/browser global.

import type { ClientFrame, ServerFrame } from "@ateam/protocol";
import type { WebSocket } from "ws";
import type { ServerTransport } from "../rpc";

// A client this far behind (bytes queued for it that the network hasn't taken yet,
// past what the kernel already holds)...
export const BEHIND_BYTES = 1024 * 1024;
// ...for this long is reset, and reconnects to the box as it is now. A phone iOS
// has suspended keeps its socket open and reads nothing, while every terminal's
// output and every board change still went into it: hours of it, held in this
// process, and replayed on the phone when it woke, which froze the app.
export const BEHIND_MS = 60_000;
// One this far behind is reset at once, however briefly: an agent printing a large
// file would otherwise pile it up here for every client that isn't reading, for the
// minute above. Well over the largest reply (a terminal's snapshot, 5,000 lines).
// The soft and hard limits are Redis's for its pub/sub clients (32 MB, 8 MB for 60 s).
export const HARD_BEHIND_BYTES = 16 * 1024 * 1024;

export interface WsTransportOptions {
	behindBytes?: number;
	behindMs?: number;
	hardBehindBytes?: number;
	now?: () => number;
	log?: (line: string) => void;
}

/** Adapt one `ws` connection to a ServerTransport for serveRpc. */
export function wsServerTransport(
	socket: WebSocket,
	opts: WsTransportOptions = {},
): ServerTransport {
	const behindBytes = opts.behindBytes ?? BEHIND_BYTES;
	const behindMs = opts.behindMs ?? BEHIND_MS;
	const hardBytes = opts.hardBehindBytes ?? HARD_BEHIND_BYTES;
	const now = opts.now ?? Date.now;
	let behindSince: number | null = null;
	let cut = false;
	const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
	const cutOff = (why: string | null) => {
		cut = true;
		if (why) opts.log?.(`[ateam] ws client ${why}: reset`);
		reset(socket);
	};
	return {
		send(frame: ServerFrame) {
			if (cut) return;
			// It asked to close (a phone reconnecting for the latest, say) and the box
			// still has things to send it: what is queued is thrown away, not streamed
			// to it ahead of the close. bufferedAmount can't see what the kernel holds,
			// which can be megabytes, so this doesn't wait for it to look large. No
			// client reads the close code, so the reset costs an ordinary close nothing;
			// it is logged only when something was queued.
			if (socket.readyState !== socket.OPEN) {
				const queued = socket.bufferedAmount;
				cutOff(queued > 0 ? `closing with ${mb(queued)} MB queued past the kernel` : null);
				return;
			}
			socket.send(JSON.stringify(frame));
			const queued = socket.bufferedAmount;
			if (queued > hardBytes)
				return cutOff(`${mb(queued)} MB behind, so it reconnects to the latest`);
			if (queued <= behindBytes) {
				behindSince = null;
				return;
			}
			const at = now();
			behindSince ??= at;
			if (at - behindSince < behindMs) return;
			cutOff(
				`${mb(queued)} MB behind for ${Math.round((at - behindSince) / 1000)}s, so it reconnects to the latest`,
			);
		},
		onFrame(handler) {
			socket.on("message", (data: unknown) => {
				try {
					handler(JSON.parse(String(data)) as ClientFrame);
				} catch {
					/* ignore malformed */
				}
			});
		},
		onClose(handler) {
			// close and error both mean the client is gone; ws fires 'close' after
			// 'error' anyway, so listening on 'close' alone frees the subscriptions once.
			socket.on("close", handler);
		},
		close() {
			socket.close();
		},
	};
}

/** Drop the connection with a TCP reset, so what the kernel still holds for the
 *  client is thrown away with it rather than delivered on the way out. `ws` keeps
 *  the TCP socket as `_socket`; without one (another runtime's `ws`) it terminates. */
function reset(socket: WebSocket): void {
	const tcp = (socket as unknown as { _socket?: { resetAndDestroy?: () => void } })._socket;
	if (typeof tcp?.resetAndDestroy === "function") tcp.resetAndDestroy();
	else socket.terminate();
}
