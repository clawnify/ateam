# Running Ateam online (agents on a remote box)

Ateam is local-first: by default it runs your agents, worktrees, and git on **this
Mac**. "Online Ateam" points the same desktop app at a **remote box** instead — a
Linux server that runs the agents while your Mac stays a thin UI. Useful when you
want agents working around the clock, on a beefier machine, or reachable from your
phone.

The connection rides **SSH over [Tailscale](https://tailscale.com)**, so the box
exposes **no public ports** — it's only reachable on your private tailnet.

> **Renting a box instead?** [boxd](https://boxd.sh) microVMs work as an Ateam box too,
> reached over boxd's own authenticated SSH proxy rather than a tailnet — see "Start to
> finish on a boxd microVM" in the [README](../README.md#run-your-agents-on-a-server).
> Everything below still applies except the Tailscale setup; note the **iOS app can't
> use boxd**, since its kernel ships no TUN device for `tailscaled`.

## How it works

```
   your Mac                         your box (on the tailnet)
┌───────────────┐   SSH over      ┌──────────────────────────────┐
│ Ateam desktop │───Tailscale────▶│ ateam daemon                 │
│  (the UI)     │                 │  ├─ agents (claude, …)       │
│               │◀── JSON-RPC ────│  ├─ git worktrees            │
└───────────────┘                 │  └─ PTY sessions             │
                                  └──────────────────────────────┘
```

When you pick a box in the desktop's connection switcher, Ateam runs
`ssh <host> ateam attach --stdio`, which relays JSON-RPC to the box's daemon. If no
daemon is running yet, `attach` **starts one automatically** and waits for it — you
never have to start it by hand. The daemon (and its running agents) **outlives your
connection**: close the app or drop off Wi-Fi and the agents keep working; reconnect
and you re-attach to the same live sessions.

## Prerequisites

- A Linux box you can SSH into (Hetzner, EC2, a home server, …).
- A free **[Tailscale](https://tailscale.com)** account. Every device that talks to the
  box — your Mac, the box itself, your phone — installs Tailscale and signs into the
  **same account**; that shared private network is what replaces opening ports.
- The **Ateam desktop app** on your Mac.

**Install Tailscale on your Mac first** ([tailscale.com/download](https://tailscale.com/download)
— App Store or standalone), sign in, and leave it connected. Everything below assumes
your Mac is on the tailnet; without it you won't be able to reach the box's `100.x`
address at all once you've closed its public port.

## 0. Preparing a freshly bought VPS

Skip this if you already have a box you work on. Starting from a provider's
"create server" screen:

**Size it for agents, not for the app.** A recent Ubuntu LTS with **4 GB RAM, 2 vCPU,
40 GB disk** is a comfortable starting point — a Hetzner **CX23** (x86) or **CAX11**
(Arm64), or the equivalent elsewhere. Each concurrent agent session wants roughly a
gigabyte, plus whatever your project's own dev server and test runs need. Size for
agents *active* rather than agents *started* — a finished one is reclaimed after two
hours and costs nothing until you open it again. x86_64 and arm64 both work.

**Create a non-root user.** Agents run as this user, in its login shell, with its
git and `gh` credentials — don't give them root.

```bash
adduser you && usermod -aG sudo you
install -d -m 700 -o you -g you /home/you/.ssh
cp ~/.ssh/authorized_keys /home/you/.ssh/ && chown you:you /home/you/.ssh/authorized_keys
```

**Close the public door.** A fresh VPS answers on port 22 from the entire internet.
Once Tailscale is up (step 2), restrict SSH to the tailnet:

```bash
sudo ufw allow in on tailscale0    # everything, but only over the tailnet
sudo ufw deny 22                   # nothing from the public internet
sudo ufw enable
```

Two details matter. Allow the **whole `tailscale0` interface**, not just port 22 —
`ufw enable` sets the default incoming policy to deny, so a port-22-only rule would
also silently block the WebSocket port the iOS app needs (step 5). And run this only
**after** confirming Tailscale works, or you'll lock yourself out of your own server.

This is what makes the "no public ports" property below actually true.

**Give the box a git identity and a GitHub login.** Ateam's agents commit, push, and
open PRs as this user. Without an identity, every commit fails:

```bash
git config --global user.name  "you"
git config --global user.email "you@example.com"
git config --global init.defaultBranch main
```

Connect GitHub from Ateam once the engine is running: the box's page in
**Settings → Boxes** on the desktop (it opens after setting a box up), or the GitHub button
on the box's card on the phone. You paste a [fine-grained
token](providers/README.md#github-credentials) into Ateam, which hands it to the box's
`gh` and shows which of the box's projects it can push to. `gh auth login` in a
terminal still works, but it gives the box's agents a token that reaches every repo
your account can.

**Install the agent CLIs you want** (e.g. `claude`) and log into each one once, in an
interactive SSH session. The daemon only offers agents that are installed and on its
**login-shell** PATH.

You can skip the install half of that: the desktop's composer lists every agent it
knows, greys out the ones this box hasn't got, and offers **Install** beside them,
which runs that agent's official installer on the box. The one-time OAuth login is
still yours to do, in a terminal there, on first use.

The first Codex task on a box also stops at Codex's **Hooks need review** prompt in
its terminal. Pick **Trust all and continue** once: Ateam's status hooks then run in
every Codex task on that box, so its card follows the agent's turns.

## 1. Install the `ateam` server on the box

One command, run **on the box as your non-root user**:

```bash
curl -fsSL https://raw.githubusercontent.com/clawnify/ateam/main/packages/server/scripts/install.sh | bash
```

It downloads the server bundle from the latest release, installs the two native
modules (prebuilt — the box needs no compiler), puts an `ateam` launcher on your
login-shell PATH, verifies the handshake, and finishes with a readiness report of
the things it can't do for you (git identity, `gh`, agent CLIs, Tailscale). Nothing
needs sudo; everything lands under your home directory.

If the box has no Node, or one too new for the native module prebuilds, the installer
installs **Node 22** via nvm into your home directory and uses that — the launcher
pins the exact interpreter the modules were built for, so a later `nvm use` can't
break it.

A box can also update itself: the phone's **Update box** button (and any client on
protocol v7+) tells the daemon to run this same installer over itself. A box older
than v7 has no such command, so it needs one update over SSH first, after which the
phone can drive every later one.

On the desktop, **Settings → Boxes** compares each box's engine with the app: by
protocol first, then by the release the engine names (engines from 0.1.80 on; an
older one counts as behind). A box a release behind gets **Update**, and an amber
dot on the Settings button, its Boxes section and its row in Run on. So does a box
whose GitHub token has under two weeks left or was refused. On connect the app
updates an SSH box by itself only when its protocol is behind, never for a release
alone, since an update restarts the engine and agents running there can stop.

Re-run the same command to upgrade. It stops the daemon still running the old dist,
then checks that the process answering afterwards is a different one, so an upgrade
can no longer report success while the previous version keeps serving. Live agents
are untouched: they belong to a separate PTY daemon the installer never signals.

Knobs, all optional:

| Knob | Effect |
| --- | --- |
| `--service` | also install a systemd unit so the daemon survives logout, reboot and an OOM kill (`… \| bash -s -- --service`). Required for the iOS app — see step 5. |
| `--tailscale` | also join your tailnet, installing Tailscale if it's missing, and open the iOS app's port on it (`… \| bash -s -- --tailscale`). Prints a link to approve the box, unless `TS_AUTHKEY` is set; kernel mode where the box has `/dev/net/tun`, userspace mode behind Tailscale Serve where it hasn't. Implies `--service` and needs passwordless sudo. |
| `TS_AUTHKEY=tskey-auth-…` | with `--tailscale`, join with this auth key instead of the link. A key made with a tag keeps the box on the tailnet for good; a box approved from the link drops off after 180 days unless its key expiry is turned off. |
| `ATEAM_VERSION=v0.1.30` | install a specific release instead of the latest |
| `ATEAM_TARBALL=<url\|path>` | install from your own `ateam-server.tar.gz` (dev builds, air-gapped boxes) |

<details>
<summary>Installing from a local checkout instead</summary>

If you're working on Ateam itself, `packages/server/scripts/install-remote.sh` builds
the dist on your Mac and pushes it over SSH in one shot:

```bash
SSH_FLAGS="-i ~/.ssh/mykey" packages/server/scripts/install-remote.sh you@your-box
```
</details>

> **Prefer the desktop app?** You can run this same installer over SSH without a
> terminal: in the New Task dialog's **Run on** picker choose **Set up a box over
> SSH** and give the box's `~/.ssh/config` alias (or `user@host`). Ateam installs
> the server with `--service` and, when the box has no `ATEAM_WS_ADDR` yet and its
> tailnet IP (step 2) is on one of its interfaces, sets `ATEAM_WS_ADDR` to that IP so
> the iOS app works too, streams the installer's log, and connects when it finishes.
> Then the box's page in **Settings → Boxes** (Ateam 0.1.88 or later) lists what's left:
> **Set up phone access** there does step 2 for you (the installer's `--tailscale`),
> GitHub connects there with the git identity following, and you sign in to an agent
> CLI once.

## 2. Put the box on your tailnet

Install Tailscale on the box and bring it up. `tailscale up` prints a URL — open it and
sign in with the **same account** your Mac uses, or the two won't see each other:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

Note the box's **tailnet IP** (`100.x.y.z`) or its MagicDNS name (`tailscale ip -4`).
Check both ends agree with `tailscale status` — the box should appear in your Mac's
list before you go further.

## 3. Add the box to `~/.ssh/config` (on your Mac)

The desktop lists whatever it finds in your SSH config. Add a `Host` entry pointing
at the box's **tailnet** address:

```sshconfig
Host my-ateam-box
    HostName 100.x.y.z        # the box's Tailscale IP (or MagicDNS name)
    User you
    # IdentityFile ~/.ssh/id_ed25519   # if you use a specific key
```

Test it:

```bash
ssh my-ateam-box "bash -lc 'ateam'"
```

> Don't want a config host offered as a box? Hover its row in the **Run on** picker
> and click the ✕ — it disappears from the list (your `~/.ssh/config` is never
> edited), and setting the box up again brings it back.

## 4. Connect from the desktop app

1. Open Ateam. Top-right of the toolbar is the **connection button** — it shows
   **Local** with a laptop icon.
2. Click it. The menu lists **This Mac** plus every `Host` in your SSH config.
3. Pick **my-ateam-box**. Ateam handshakes with the box (starting its daemon if
   needed) and the board reloads with the **box's** projects and tasks. The button
   turns green and shows the host name.
4. Work as usual — new tasks, agents, terminals, and git all run **on the box**.
5. Switch back to your Mac anytime via **This Mac**.
6. **Next launch it's already there.** Every box you've connected before is
   reconnected in the background when Ateam starts, so a project's remote tasks are
   on the board without picking anything first. A box that's asleep or unreachable
   keeps its tasks on the board as they were last seen, dimmed and marked asleep or
   offline. Opening one wakes the box. The rest of the board never waits for it.

**Model and reasoning effort.** On desktop and phone, **Model** appears in the
task, session, and loop forms when the target engine (v45+) reports selectable
models from the agent's own CLI (Claude Code, Codex, Antigravity, and OpenCode,
with Favorites/Recent and search for large catalogs). **Effort** appears when
the selected model offers effort levels (Claude Code, Codex, and Antigravity).
**Default** uses the CLI's settings. If a saved model is unavailable at launch,
Ateam falls back to the CLI default; if a chosen effort is unavailable for the
active model, Ateam uses the highest supported level at or below it, or the CLI
default if none qualifies. Loops save the requested model and effort, validate
both on each run, and let you change them in **Edit loop**.

**Moving a loop to another machine.** In **Edit loop**, pick another environment
(this Mac or a box that has the repo) and save. The loop is created there and
removed from where it was; if that machine can't be reached, nothing moves. Its
notes (`.ateam/loop-state.md`) go with it, ending with a line that says when and
from where it moved, and its first run there starts a new task. The task it
leaves is archived with its worktree. A run still going on the old machine isn't
stopped, and the dialog says so. Both machines need a **v43** engine to carry
the notes and archive the old task; with an older box the loop still moves, and
the dialog says what stays behind. In a list ordered by **Last updated**, the loop
keeps its place after the move; on a box too old to report when it was last
updated, it sits below the loops that have run until its first run there.

> **Editing files by hand on the box.** A task's toolbar has an **Edit files**
> button that opens VS Code *running on the box*, scoped to that task's worktree,
> inside the Ateam window — so you can fix a `.env` or anything else the agent
> didn't touch. The first click asks before installing anything: it's a one-time,
> user-space `code-server` install on the box (~200 MB in `~/.local`, no root),
> and declining just closes the dialog. It binds loopback and is reached through
> the SSH connection Ateam already holds, so no extra port is exposed. Budget
> ~0.5–1 GB of RAM while it's open — on a 4 GB box that's about one agent
> session's worth, so size the box accordingly. With the editor open, the button
> beside it (**Open worktree in your editor**) instead opens *your own* VS Code
> over Remote-SSH.

> **Settings, and which machine's you are editing.** Settings live in
> `~/.ateam/settings.json` on every machine, hand-editable. The **engine**
> half (default agent, merge and update strategy, branch deletion, the model
> for titles and summaries) is read by
> whichever engine runs the work, so a box reads its own file. With **Sync
> settings to boxes** on (the default) this Mac's engine settings are the source
> of truth and are pushed to a box as it connects and whenever they change, so a
> fresh box inherits your choices; the settings page names the boxes it synced
> to, and any it could not (a box on an Ateam older than settings sync takes
> the next release first). Off, each box keeps its own, edited by selecting it.
> The **client** half (updates, this toggle) is per machine and never syncs.

> **Skills on a box.** The Skills menu on an agent terminal's toolbar lists the
> skills that agent can invoke on the machine it runs on, so a task on a box
> shows the box's own skill folders (`~/.claude/skills`, `~/.agents/skills` and
> the agents' others there), not your Mac's. **Add skill…** links a folder on
> this Mac, so it is offered on local tasks only: for a box, put the skill in
> the box's folders. For Antigravity, a project skill goes in
> `.agents/skills/<name>/SKILL.md` inside the worktree. To share a skill
> stored elsewhere, link its folder under `~/.agents/skills` on the box.
> A box on an Ateam older than the skills menu says so in the
> menu and takes the next release first.

> **Files for an agent on a box.** A file dropped on a box task's terminal, pasted
> from Finder, or picked with **+ → Files…** or **Attach images** is copied to the
> box first, and the agent is given the copy's path in the box's temp folder
> (`ateam-attachments`, named by its extension only). Each file can be at most
> 10 MB, and a folder can't be sent; when one can't go, the agent is given nothing
> from that drop and the terminal's toolbar says why. The same applies to files attached in
> the New task dialog. On a task on this Mac the agent gets the file's own path.

### A browser for the box's agents

Browser MCP tools usually drive the Chrome on your laptop, and that only works
when the agent runs on the laptop too. A box gets a Chrome of its own instead.
New x86 boxes created in the desktop app or Ateam Go include it by default;
clear **Include browser** to leave it out. Arm boxes remain terminal-only.
Connecting an existing box or upgrading its engine keeps its current setup.
Upgrading does move an installed browser's TaskWindow to the version that Ateam
release was tested with. Only the TaskWindow daemon restarts, and only when its
version changed: agents' browser tools stop answering for a few seconds, while
Chrome and its tabs stay open. To update a box's TaskWindow, update the box
rather than running `taskwindow update` there.

In the desktop app, click the globe button on a task on the box: on a box with
no browser yet, Ateam asks, then installs it there. Or run the installer bundled
with the installed engine on the box yourself:

```bash
bash "$HOME/ateam-app/install-browser.sh"
```

Run it as the same user as `install.sh`. It needs passwordless sudo once, and an
x86_64 box (Google Chrome has no Linux Arm build). It installs:

- Chrome on a virtual desktop (Xvfb + Openbox), headed, with one profile every
  agent shares. Log into a site once and every agent is logged in. Chrome starts
  with no window: the first agent to use the browser opens the one window and
  every agent works in it, so watching it shows what they do. Until then the
  desktop is empty; to log in before any agent has, ask one to open the site.
- [TaskWindow](https://github.com/clawnify/TaskWindow) in that Chrome, its
  extension force-installed by policy and paired with its daemon automatically,
  registered as the `taskwindow` MCP server when Ateam launches Claude Code, Codex,
  OpenCode, or Antigravity, including agents installed later. Resume or relaunch an existing
  session to pick up newly installed browser tools. These are the same tools as
  the TaskWindow extension on a laptop.
- noVNC on port 6080, so you can watch the desktop and take over for a login, a
  2FA prompt or a CAPTCHA. In the desktop app, the globe button on a task on this
  box opens it in a Browser panel, already signed in. The desktop window remembers
  which tasks had the Browser panel open and restores it when you return to them.
  A task whose agent has used the box's browser shows it as a miniature in the top
  right of its terminal, under the session's browser tabs (see below). In the
  desktop app, click it to open the Browser panel. In the iOS app, tap it to bring
  it above the terminal, or minimize it to put it back. The clients provide its
  VNC password and separate viewer credential automatically.

#### Use the Chrome profile on your Mac

In the **Settings → Boxes** map, link **This Mac** and the paired box (drag a tile into
**Workers**, or choose **Link it** under **Leads** for the machine the Lead runs on). Then drag the box's dot onto **This Mac →
Chrome** under **Shared browsers**, or choose **Use This Mac's Chrome** in the box's
**···** menu.
This requires an updated box engine and the session-scoped endpoint in the
Mac's TaskWindow daemon and Chrome extension. Open Chrome with TaskWindow
connected to the profile you want to use.

The first browser action from a task session appears in **Needs You** on the
Mac and sends a macOS notification. Open the task to review the box and session, then
choose **Allow for this task session** or **Decline**. Approval lets the
session use accounts signed in to that profile, in its own tab group. Local
TaskWindow users can keep **All tabs** enabled. The box receives single
browser operations. Desktop control, shortcuts and batches are unavailable.

A box task session that can use another browser shows two tabs in the top right
of its terminal: **Own** for the box's Chrome, and **Mac** (or the name of the
box sharing its Chrome) for the preferred browser. After approval, the **Mac**
tab is selected and shows the end time. Choose **Stop** next to it to end access. Access also ends when the terminal
exits, the Mac locks or sleeps, Ateam restarts, or one hour passes. Changing
the connected Chrome profile requires fresh approval. When the box's connection
drops, the browser action in progress ends, and access carries on once the box
reconnects, until its end time. A request waiting for approval stays open for
its 90 seconds even if the agent stops waiting; the agent's next browser action
waits on the same request. A browser action already sent to Chrome can finish.
Waking the Mac requires a fresh approval. A session approved again gets back
the tab group it already had. Drag the box's wire off, or choose **Use its own
Chrome** in its **···** menu, to turn off the route for that box. Lead fallback still takes messages while the Mac sleeps.

#### Share Chrome hosted on a box

To use one signed-in Chrome from several boxes, install the browser on the box
that will host it. This can be a different machine from the Lead. Make the host
and the box running tasks private, then link both on the **Settings → Boxes** map.
Under **Shared browsers**, drag the dot of each box you trust with that Chrome
profile’s signed-in accounts onto the host's **Chrome**. **Chrome and desktop** also
grants whole-desktop control. One agent at a time can control the desktop. Drag the
wire off, or choose **Use its own Chrome**, to stop sharing with that box. If the
host is offline, Settings shows its pending revocation until this Mac reconnects
to the original host and confirms it.

On providers where Ateam manages idle sleep, Ateam keeps the browser host awake
as long as any paired box has browser or computer access, even with your Mac
closed. If you manage sleep separately, configure the browser host to stay on.
This can incur provider charges around the clock. If you stop the host manually,
start it before using the shared browser again. The other boxes need no provider
credentials.

New tasks use the selected host. An existing task keeps its original browser when you
move the Lead chat. A task that started before its box had a shared browser gets the two
tabs the next time it is opened with none of its agents running. A conversation that
already used the box's Chrome stays on **Own** until you choose the other tab. Each
agent gets its own tabs under TaskWindow’s default tab policy. Site sign-ins and
sign-outs affect the shared profile. A URL using `localhost` opens on the browser host.
For example, to test a dev server on the box running the task, open a URL reachable from
the host. Screenshots saved to disk also land on the host. Open the task’s Browser panel
from a desktop or phone connected to that host to watch or take over.

A session uses the preferred browser while it is available, and the box's own Chrome
while it is not: when the Mac is asleep, locked or offline, its Chrome is closed, or
its sharing is turned off. The switch is automatic. One failed action on a browser that
still answers doesn't cause it; two in a row do. The **Own** tab is then selected
and the other tab keeps a warning mark. The agent is told, and opens a fresh tab there
with that Chrome's own signed-in accounts; an action aimed at a tab in the other
browser is never repeated. The session goes back when the agent next opens a tab and
the preferred browser answers, so it is not moved off a page it is working on.
Declining a Mac request, or letting it expire while the agent waits on it, also moves
the session to **Own**, and it stays there until you choose **Mac**.

If the box has no Chrome of its own that works, the task reports the outage and can
retry later. Once the box notices that a Mac stopped answering, within about 25
seconds of its lid shutting for example, new browser actions fail at once instead
of keeping the agent waiting. In the desktop app or Ateam Go, the affected
session's **Mac** tab shows a warning mark and a line saying why. Choose the tab
to check the connection again. The check only tests readiness. Choosing either
tab asks you to try again while the agent is still waiting on a browser action,
but not after it gave up on one. If a click or submission lost its reply,
inspect the page before repeating it.

Choose **Own** to keep this session on the task box's installed Chrome, including after
Ateam closes it for being idle and you reopen it. It has its own tabs and signed-in
accounts, and its screen shows as a miniature under the tabs. A box without Chrome greys
**Own** out once you try it. Choosing **Mac** switches this session back only after the
preferred browser answers. Other sessions keep their browser. The next Mac browser
action requires approval if the previous grant has ended.

To stop sharing, drag that box's wire off, or choose **Use its own Chrome** in its
**···** menu. If the box is offline,
open **Access** on the host and revoke its browser or computer grant. That takes
effect on the next call, including from tasks that already have tabs. After the
last grant is revoked, the host follows its configured idle sleep setting again.
Taking a box out of Linked (dragging it to **Not linked**) also revokes the browser
grants it shares or uses. An unreachable host may still accept requests until the Mac can
deliver the revocation. Settings lists those hosts, and the Mac retries after a
reconnect or app restart.

Browser setup verifies Chrome's sandbox, extension pairing, authenticated MCP
discovery, and the viewer before reporting success. If setup fails, the engine
still starts for terminal work; details are in `~/.ateam/browser-install.log`.
Retry from the desktop Browser panel or with the bundled script above. For a
manual engine install, add `--browser` to the engine installer's options.

Everything runs as a service (systemd, or Sprite services on a Sprite), so it
survives reboots and keeps working with no laptop connected. Re-running the script
is safe: it never restarts a Chrome an agent may be using. A Chrome an older
version started keeps its blank startup window, with the agents' window behind
it, until it restarts; the script prints the command.

### Going out through a proxy

A box can send its traffic through a proxy of yours: a residential or
country-specific address for its browser, or a company proxy for everything. In
the desktop app, open the box's page (Settings → Boxes) and paste the proxy's
address in **Proxy**, like `http://user:password@host:port` (`https://` and
`socks5://` work too). Then choose what goes through it:

- **Browser**: the box's Chrome, so what agents browse and what the Browser panel
  shows. It applies within seconds and open tabs stay open: Ateam sets Chrome's
  managed proxy policy, which Chrome reloads by itself. That needs passwordless
  sudo, as the browser install does. WebRTC is kept from revealing the box's own
  address.
- **Server**: everything else the engine starts: agents' terminals, `git`, `gh`,
  `npm`, `curl` and the agent CLIs, through `HTTP_PROXY`/`HTTPS_PROXY`. Agents
  started from then on use it, and turning it off applies to running ones too. The
  engine's own requests follow on Node 24.14 or newer. SSH connections (`git@…`)
  always go direct.

**Check** shows the address sites see through the proxy, and its country. A small
forwarder on the box (`127.0.0.1:9380` for Chrome, `:9381` for the rest) adds the
proxy's username and password, which Chrome can't carry itself. If the proxy stops
answering, traffic set to use it fails rather than leaving from the box's own
address. **Server** can only reach programs that use `HTTP_PROXY`/`HTTPS_PROXY`: a
program that ignores them, like SSH, still goes out from the box's own address. Loopback and your tailnet never go through the proxy. The address and
password stay on the box in `~/.ateam/proxy.json` (readable by you only); clients
only ever see where the proxy is.

## 5. Same box, from the iOS app

The phone can't run `ssh`, so it speaks to the **same daemon** over a WebSocket
instead — same engine, same agents, same worktrees, still only over your tailnet. The
listener is **off by default**, and the phone needs the daemon to be **already
running**: unlike the desktop it can't start one on demand, because the WebSocket only
exists once a daemon is up.

So the phone path is one install with both: the address to listen on, and a service
to keep something listening.

```bash
export ATEAM_WS_ADDR=100.x.y.z:8787     # the box's OWN Tailscale IP
curl -fsSL https://raw.githubusercontent.com/clawnify/ateam/main/packages/server/scripts/install.sh | bash -s -- --service
```

That writes a `systemd --user` unit carrying `ATEAM_WS_ADDR`, enables lingering so it
survives logout **and reboot**, and starts it. No sudo — enabling lingering for your
own user is unprivileged.

The address is also kept in `~/.ateam/ws-addr`, which every engine on the box reads,
so a daemon started any other way (an `ateam attach` that found none running, say)
still serves the phone, and later upgrades keep the address without re-exporting it.

The address **must be the box's own `100.x`**: a wildcard bind (`0.0.0.0` / `::`) is
refused and the daemon exits. This socket carries no auth of its own, exactly like
the unix socket — the tailnet is the auth boundary.

If a daemon is already running outside systemd, the installer will **not** kill it. It
enables the service for next boot and prints the handover for you to run when it
suits — your agents keep running across it:

```bash
pkill -f 'ateam-app/cli.js daemon' && systemctl --user start ateam
```

From then on, systemd owns the daemon:

```bash
systemctl --user restart ateam     # instead of pkill
systemctl --user status ateam
journalctl --user -u ateam -f      # → daemon also listening on ws://…
```

Restarting does **not** kill your running agents. The unit is `KillMode=process`, so
only the RPC daemon is replaced; the detached PTY daemon holding every live session is
deliberately left alone.

**On the phone:** install **Tailscale** from the App Store, sign into the *same*
tailnet, and make sure its VPN toggle is on. Then open Ateam Go, enter the box's
Tailscale IP and port `8787`, and connect — the connection is remembered across
launches. Allow the iOS **Local Network** prompt if it appears.

Before its first connection the app shows a one-time disclosure: what it sends, that it
goes only to the box you name, and that the agents on that box talk to their own
providers under your accounts. Agreeing is remembered; declining opens the offline demo
instead, which connects to nothing.

**More than one box.** Add the others in **Boxes** (tap the status dot, then **+**).
The phone holds every box you've added at once, as the desktop does: the project dropdown
lists the projects of all of them, and the same GitHub repo on two boxes is one project, its
tasks marked with the box they run on. In a project that's on more than one box,
**Run on** under the composer's field picks where a new task starts. The phone never
wakes a box on its own: a box that's asleep keeps its projects and tasks on the board,
as the phone last saw them, dimmed and marked *asleep* (or *offline* when it doesn't
answer), until you tap its card, open one of its tasks or start a task there.

The phone remembers the agent, Auto mode, and **Run on** choices for your next task,
even after you close the app. On a box that lacks your preferred agent, it uses an
installed agent and keeps your preference for boxes that have it.

**What still needs a computer.** Everything above — don't try to defer it. The phone
has nothing to connect to until a daemon is listening, and it cannot install that
daemon for you. Do steps 0–4 in one SSH session.

After that, the phone is enough. **Add project** asks what you want rather than making
you find a folder:

| | |
| --- | --- |
| **Bring one over from GitHub** | Pick from the repos the box's `gh` can see (your own and your orgs', most recently pushed first) and it's cloned onto the box and registered in one tap. There's a paste-a-URL fallback for anything `gh` won't list. |
| **Use a repo already on the box** | Browse the box's folders, same as before. |
| **Start something new** | Names a folder, `git init`s it, and offers to create the GitHub repo for it at the same time. Take the offer: a project with no remote can't be merged with a copy on your Mac or another box, and can't be provisioned onto a second box at all. |

The first row needs a **v9 box**. An older one still works, it just shows the
paste-a-URL door instead of the picker and skips the create-a-repo offer, because it
would accept the request and silently not do it.

On a **v25 box** a tap first checks that the box's GitHub access can push to the
repo. One it can't see stops with **Fix GitHub access**, and one it can only read
asks before cloning, since tasks there could never open a pull request. A box with
no repos to list offers **Connect GitHub** instead of the box terminal.

Its terminal is a real login shell on the box too, so re-logging into `claude` when a
session expires and `gh auth refresh` also work from the app. On the phone, tap the
login URL the agent prints, even where it wraps across lines, and it opens in Safari;
tapping the output never hides the keyboard (the keyboard key pinned at the right end
of the shortcut bar does), and a long press selects text for Copy without bringing the
keyboard up.

The phone opens on **Home**, the desktop sidebar as a list: the project dropdown at the
top, as in the desktop sidebar (**Add project…** is its last row), then the selected
project's tasks in status order, then its loops. The pill in the navbar
switches to **Board** (the kanban), **Mission Control** (two live terminals per
page, paged with the control at the bottom right; tap a tile to highlight it and
drive it from the shortcut bar, or expand it to type), and **Loops** (create, edit,
run, pause and delete loops, the same ones the Mac shows; a loop that runs every day
at a set time is scheduled from the Mac, and the phone shows that schedule without
changing it; moving a loop to another machine is done from the Mac too). Opening a task keeps the
navbar; the back key stays pinned at the left end of the shortcut bar and the keyboard
key at the right, while the keys between them scroll, tick as each one passes, and come
to rest with a key beside the back key. One gap, set for the phone's width, runs between
the keys and beside the back and keyboard keys, so the first view shows whole keys evenly
spaced from the back key to the keyboard key; the last stop lines up with the keyboard key
too. A key cut off at either end fades out, and
a swipe that starts on the back or keyboard key scrolls the keys as well. On an iPad, once
the bar has room for every key in two halves (about 820 points at the standard text
size), it splits in two like a keyboard: the back key, esc,
⏎, /, ^C and ⇧tab on the left, the arrows, PgUp, PgDn and the keyboard key on the right.

The speech bubble at the navbar's right corner opens the **Lead**, the chat that reads
the board and steers its agents. On the phone it runs on the box itself (a **v24 box**;
an older one offers **Update box** there), so it works with your Mac off. It sees that
box's tasks only, and it is a different conversation from the Lead on your Mac, unless
the desktop's Lead runs on that box too: **Run the Lead here** on the box's card in the
desktop's **Settings → Boxes** makes the desktop's Lead chat that box's own, and then
the phone and the Mac show one conversation, live. The Mac's own conversation stays put,
and **Back to this Mac** shows it again. Emoji answers from the desktop need a **v28**
box, and a voice call with that Lead from the desktop needs a **v32** box: during a call
the Lead's messages and answers to tasks wait for your tap, and an older box would send
them unasked, so the call button stays off until the box is updated.

To keep your laptop as the main Lead and use a fallback while it sleeps, open the
**Settings → Boxes** map on the Mac. With **This Mac** in **Leads**, drag a linked,
connected box that supports shared Lead roles into **Leads**: it becomes the fallback
and shares the main history. For two box-hosted Leads, link both boxes, drag the
**LEAD** badge onto the main box, then drag the other box into **Leads**. Drag the
fallback back down to **Workers** to remove it.

With the main machine awake, Ateam Go opens its conversation. If the phone reaches
it through the fallback, you can read the main history. Send messages, attach files,
make calls, and approve requests from a direct connection to the active Lead. Both
machines need an updated Ateam for chat through the fallback, and the phone needs
a paired connection or SSH. For an existing pair, choose **Share main history** on the fallback’s card in **Settings → Boxes** to enable this access.

Choose **Take control** in the chat to switch to the fallback's own conversation.
After an automatic takeover, **Keep control here** keeps the fallback selected.
Choose **View main conversation** to read a reachable main without changing control,
then **Back to fallback chat** to continue there. A manually selected fallback keeps control across reconnects until you return control to the main. Without
a manual switch, the fallback takes over when the main stops answering and the
main resumes when it returns.

If the main loses contact with the fallback, you can still read its history.
Choose **Take control** to send there during the outage. Both machines may then
receive messages. When they reconnect, they follow the fallback's selection.
Each keeps the messages sent to its own conversation. Linked boxes can still find the
active machine through `list_peers`. **Remove fallback** on the
box's card turns off automatic switching.

Without a shared fallback, the phone uses the Lead of the box you pick in **Boxes** (swipe the box's
card, then **Lead**), or the box you used last until you pick one. That box is the
phone's home, as your Mac is on the desktop: new tasks start there unless you pick
another box in **Run on**, and its tasks carry no box label in the lists (an open
task's bar names the box it runs on, this one included). A dot
on the bubble says it has something for you: white for a reply since you last looked,
amber while it waits for your answer before it can go on. When it proposes a task or a
loop, the card's **Start it** or **Set it up** opens the New task sheet or the New loop
form filled in from the proposal; nothing starts until you confirm, and Auto mode stays
off. Whether you started it or dismissed it, the Lead learns with your next message, so
it steers the task you started instead of proposing it again. The Lead's agent stops after 10 minutes without a turn, so the first message after
that takes a few seconds while it picks the conversation back up. The
composer under Home and Board has a **Task | Lead** switch above it: on Task, sending
starts a task, as before; on Lead, it asks the Lead and opens the chat. The paperclip
attaches photos or files from Files (up to 10 MB each) to either. The box's own
shell, outside every project, is the terminal button on the box's card in **Boxes**
(tap the status dot).

### Write a Tailscale ACL — this one isn't optional

A new tailnet's policy **allows every device to reach every other device on every
port**; restricting that takes an explicit policy file. And this port isn't a
read-only status page — the engine behind it spawns shells, so reaching it is a login
on the box with your `gh` token and your repos.

So before you leave the listener on, scope it in your
[tailnet policy file](https://tailscale.com/kb/1018/acls) to just the devices that
should have it — your phone and your Mac, not "anything I ever add to this tailnet":

```jsonc
{
  "acls": [
    { "action": "accept", "src": ["your@email"], "dst": ["tag:ateam-box:8787"] },
  ],
}
```

The SSH transport doesn't need this — OpenSSH authenticates with your key regardless
of who can reach port 22. It's specific to the WebSocket.

### Keep the box private to your devices (v29)

A box on v29 or later can serve its WebSocket only to the devices paired with it.
A connection from anything else gets no events (no terminal output, no board) and
every call is refused with "This box needs pairing." until it pairs. SSH is never
affected. Keep the ACL anyway: pairing and the ACL guard against different things.

- **A new box starts private** (from v0.1.93). One set up from a Mac is reached over
  SSH, which pairing never gates, and the Mac pairs your phone from there. One created
  from Ateam Go is paired with that phone before it first starts. One installed by hand
  prints a pairing code for its first device at the end of the installer.
- **An older box stays as it was**: one that has run before keeps whatever it had, so
  an upgrade never shuts a device out. While it's open, its card says it's open to your
  Tailscale network.
- **Make one private** from **Settings → Boxes → the box → Access → Make private** on the
  Mac, or **Make private** under its card in the phone's **Boxes**. The device you do it
  from is paired first. A phone needs Ateam Go 1.4 or later to pair.
- **Pair a phone** from the same place on the Mac: a QR code the iPhone's Camera opens
  in Ateam Go (`ateamgo://pair?...`), which asks before it pairs, naming the box, and the
  code itself to type on the box's card in **Boxes** on the phone. A code works once, for
  10 minutes.
- **No paired device at hand** (the Mac reaches the box only over Tailscale, or the one
  paired phone is lost): run `ateam pair` in the box's terminal, which prints a code for
  a private box. `ateam pair --unlock` opens a box again when no paired device is left.
- **Unpair** a device from **Settings → Boxes → the box → Access**: its token stops working and
  its connection drops at once. Do it for a lost phone.

The box keeps the list in `~/.ateam/pairings.json`, readable by you alone, with hashes
of the tokens and codes, never the tokens themselves. Each device keeps its own token:
the Mac in its encrypted store, the phone in its Keychain.

### Let boxes reach each other (v30)

**Settings → Boxes** opens on a map of your machines: a **Workspace** frame holds
**Boxes** and, beside it, **Shared browsers**. **Boxes** shows each machine as a tile, coloured by state (green connected, amber connecting, red not
connected, blue asleep), in three groups:

- **Leads:** the machine your Lead chat runs on (**LEAD**) and its fallback
  (**FALLBACK**). Drag the **LEAD** badge onto another machine to move the Lead.
- **Workers:** every other linked machine. Leads see and message them, and they reach
  each other.
- **Not linked:** machines left out. Drag a tile into **Workers** to link it, and back
  out to unlink it. Each tile's **···** menu does the same without dragging.

Every box in **Leads** or **Workers** is linked to every other one:

- **Agents on one box reach the tasks on the others.** `list_peers` lists them too, each
  with the box it is on, and `send_message` to one of them goes across. The agent there
  sees the sending task and box. When both engines support tab replies, the message
  also names the sending tab and gives a reply address. Copying that address into
  `send_message` reaches the same conversation even if its tab number changes.
  An older engine can provide a task-wide reply address. Within one task, an agent can
  use `list_sessions` to find its sibling tabs and pass a tab’s address to `send_message`.
  In OpenCode, that address follows the conversation selected in the session picker.
  Messages wait while it is busy and count as delivered once OpenCode accepts them.
- **A Lead that runs on a box sees them all:** its board covers every linked box, and it
  can message their tasks. There its message is weighed as a colleague's request, not
  as your own words, and it can't answer an agent's question for you: answer those from
  your Mac or your phone, which reach every box.
- **Pairing grants board reads and messaging.** Sharing the signed-in browser or
  granting input on the whole desktop requires a separate grant on the host.
  Both boxes must support browser sharing for the host to appear in Settings.
  Terminal and git RPCs remain restricted to full clients.
- **Each link is a pairing** of kind "box" on the box it reaches, listed under
  **Access** there. Dragging a box to **Not linked** takes its links down and revokes
  their pairings, and it stays out until you drag it back. A box added later starts
  linked. The Mac sets the pairings up, since it holds every box: it asks the box being
  reached for a one-time code and hands it to the other box, which redeems it itself, so
  the token never comes through the Mac. An open box takes a link as it takes any
  device, and once you make it private, the Mac pairs the links to it.
- **A box that's asleep or off the tailnet** is listed as unreachable, and a message to
  one of its tasks fails with that reason. Boxes don't wake each other. A box that falls
  asleep under a link is waited for once, ten seconds, then dialled again in the
  background.
- **What a box needs:** v30, and a network port the other boxes can reach (the one Ateam
  Go uses). A box whose port listens on 127.0.0.1 behind Tailscale Serve, as on boxd,
  reports the tailnet address Serve forwards to it; one whose port listens on 127.0.0.1
  with nothing forwarding to it can reach the others but can't be reached. A box whose
  Tailscale runs in userspace mode (boxd again) can't dial the tailnet itself, so its
  links go through `tailscale nc`. If your tailnet policy limits which devices reach
  which, let the boxes reach each other on that port.
- **Your Mac's own tasks** join when **This Mac** is in **Leads** or **Workers**: see the
  next section.

Taking a box out removes its links and revokes their pairings as each box reconnects to
this Mac. Cleanup survives a desktop restart, and the two boxes can
reconnect at different times. If an earlier desktop left links configured with the
box links turned off, choose **Remove remaining links** in **Settings → Boxes** when
the box is connected. This also handles links the Mac had never observed and
unpaired links on older boxes. Updated boxes identify each stored link, so a
replacement at the same address keeps its own configuration.
A pairing whose link was already deleted by an earlier desktop can be unpaired
under **Access** on the box that received it.

The box keeps its links in `~/.ateam/links.json`, readable by you alone.

### Let this Mac and your boxes reach each other (v40)

A box can't dial your Mac: it sleeps, it has no port open, and a tailnet policy may let
no box reach it. So the Mac joins from its own side. Link **This Mac** on the
**Settings → Boxes** map, and on each connection the Mac already holds to a linked box,
the box calls back down that same connection:

- **Agents on this Mac reach the tasks on your boxes,** and agents on a box reach the
  tasks on this Mac: `list_peers` lists them with the machine they are on, and
  `send_message` goes across and its reply comes back.
- **A Lead that runs on a box sees this Mac's tasks** on its board and can message them,
  weighed as a colleague's request. It can't answer a question for you.
- **The board link grants read and message access.** A linked box can see every
  project and each task’s latest agent reply. Terminals, git operations, deleting
  tasks and answering as you stay restricted. A paired box can also use Chrome
  when you select this Mac as its browser host and approve a task session.
  See [Use the Chrome profile on your Mac](#use-the-chrome-profile-on-your-mac).
- **Only while Ateam is open on the Mac.** Closed, or with the lid shut, the box lists
  the Mac as out of reach, and a message to one of its tasks fails saying so. Nothing is
  queued. A Mac that goes to sleep says nothing, so the box finds out by asking: within
  about half a minute, or at the first call, which waits ten seconds once. When the Mac
  wakes it is taken back by itself.
- **What a box needs:** v40. An older box is left out of both directions until it is
  updated. No network port and no tailnet rule is needed: it works over SSH too.
- **This Mac** starts unlinked, so nothing is shared until you link it: when the Lead
  runs on it, choose **Link it** under **Leads**; otherwise drag its tile into **Workers**.

Not part of it: this Mac's tasks don't show as rows in Ateam Go, which reads each box's
own board.

### Read a secret from your Mac or Ateam Go (v49)

For credentials that stay on your devices, such as production keys. A command in a box
task asks for one value by name, you approve it on your Mac or your iPhone, and only that
command gets it:

```sh
API_KEY="$(ateam secret API_KEY)"
```

Two devices can send it. The box asks every one that can, and the first to answer wins.

- **Your Mac.** In **Settings → Boxes → Secrets for boxes**, give a command that prints
  one secret's value given its name. With `~/bin/read-secret`, Ateam runs
  `~/bin/read-secret API_KEY` from your home folder, with your login shell's environment.
  Link **This Mac** with the box as described above. Touch ID (or your Mac's password)
  names the box, the task and the secret. If your command shows its own Touch ID or
  password prompt on every run, check **The command asks me itself**. Ateam then runs it
  at once and shows a notification with the box and task that asked. `ATEAM_SECRET_FOR`
  holds `box · task`, so the command's own prompt can show it too. Only while Ateam is
  open on the unlocked Mac, like the rest of the link.
- **Ateam Go.** Under **Boxes → Secrets on this phone**, save a name and paste its value.
  It stays in the iPhone's keychain behind Face ID, on that phone only (not in a backup).
  The phone tells each box it is paired with which names it holds, never a value. A
  request shows in the **Waiting on you** sheet, which opens by itself when the app is
  open. **Send with Face ID** sends it straight down that box's own connection.
- **Ateam Go, from your secrets manager (v50).** Under **Boxes → Secrets on this phone**,
  connect **Infisical** (US, EU or your own server) and there is nothing to paste per
  secret or to keep in sync. The phone keeps one credential, a machine identity's
  universal auth client ID and secret, in its keychain behind Face ID. Each time you send,
  it signs in, reads that one value from the project, environment and folder you chose,
  sends it to that box, and revokes the access token. The value is never stored on the
  phone. Give the identity read access to only that folder: it is the limit on what a box
  can ask for. Since only Face ID unlocks the credential, the phone can't list the names,
  so it tells the box it may be asked any name. A name that isn't there still shows a
  card; once you approve it, the command is told the name doesn't exist. A value saved on
  the phone under the same name is sent instead. The box needs v50 too.
- **The box must be private** (paired with your devices), and Ateam Go must be paired with
  it. A phone that reaches the box over SSH can't send secrets yet: the box can't tell
  which phone it is.

What a run does:

- **Waits while a device can answer now:** a linked Mac, or Ateam Go open and holding the
  name. It waits up to 45 seconds, well within the two minutes agent tools give a
  command.
- **Otherwise it exits 75 at once** with "waiting for you to approve API_KEY in Ateam Go".
  The request stays for 10 minutes, filed on the task as a question, so the card waits in
  **Needs You**. When you send the value, Ateam tells the agent to run the command again,
  and that run gets it. In a Shell tab, run it again yourself.
- **Fails at once** when no device of yours holds the name, saying where to add it.
- **Decline** on the card, from any client, declines it. The next run in that terminal is
  told so for 30 seconds. Turning it down at Touch ID declines it only when no phone holds
  the name; otherwise Ateam Go can still send it.

- **From agents and Shell tabs** of a task on the box. A Shell tab opened before the box
  was updated can't ask: open a new one. Capture the value with `$( )` or a pipe.
  `ateam secret` refuses to print it straight to a terminal, where it would be one copy
  away from a chat.
- **Exit codes:** 0 with the value and a newline on stdout, 75 when it waits for your
  approval, 1 when nothing will come (the reason goes to stderr), 2 when it was called
  wrongly.
- **You trust the box, not just the task.** The prompt names the task that asked, but a
  program running on the box as your user could ask in any of its tasks' names. Decline
  a request you didn't expect.
- **Nothing is kept.** A value sent is held in the box's memory until the asking terminal
  takes it, at most 10 minutes, and goes when that terminal closes. It is never written to
  disk or logged. The Mac logs which secret went to which box and task, never the value.
  Values are capped at 64 KB (2 KB for one saved on the phone, the keychain's limit).
- **Limits:** at most 20 requests waiting on a box. On the Mac: one prompt at a time, at
  most two waiting per box, and two minutes to answer. After a Mac request that sent
  nothing (declined, or the command failed), that terminal waits 30 seconds before the
  Mac is asked again. Locking the Mac, its sleep, or the box's connection dropping ends
  the Mac's requests.

> **Without `--service`**, nothing re-launches the daemon after a reboot. That's fine
> for desktop-only use — `ssh … ateam attach` starts one on demand — but it strands a
> phone, which has no way to start one. Install the service if you use the app.

### Keeping the daemon alive

The desktop and the phone fail very differently when the daemon dies, and it's worth
knowing which one you're looking at. The desktop starts a daemon on demand over SSH,
so it repairs the box just by connecting. The phone only has the WebSocket, which
exists *only while a daemon is already running* — so the phone can't recover a box,
it can only report that one is down. **If the desktop connects and the phone doesn't,
suspect the daemon, not the app.** Tailscale showing green proves the network path,
nothing about what's listening at the other end.

The usual cause is memory. Agents are long-lived and hold 200–450 MB each, so a
busy 4 GB box reaches the kernel's out-of-memory killer, which then picks a victim
by score — and a systemd **user** service is scored as a *preferred* victim
(`user@.service` sets `OOMScoreAdjust=100`, inherited by everything under it) while
the far larger agents sit at 0. Worse, a user service dies with the systemd user
manager: if that is killed too, `enable-linger` does not bring it back and only a
new login does.

So `--service` installs a **system** unit wherever it can escalate without a
password, which is what the daemon actually is — the box's only ingress for the
phone, on par with `sshd`. That unit sets `OOMScoreAdjust=-500` (the convention
distros use for `udevd`, `dbus`, `journald`), so the kernel reaps an agent first.
Agents don't inherit it: the PTY daemon that runs them sets itself back to 0 as it
starts, even when the engine started it. The unit also sets
`StartLimitIntervalSec=0`, so systemd never permanently gives up restarting
after a burst of kills. On a box with no sudo you get the user unit instead, and
the installer says so — it still can't be protected from the OOM killer, because
lowering the score needs `CAP_SYS_RESOURCE` and systemd *silently ignores* the
setting in a user unit rather than failing.

The other cause is an agent on the box. Port 8787 is also `wrangler dev`'s default,
and an agent freeing it for its own server kills whatever listens there, which is
the engine. systemd counts a death by SIGTERM (or SIGHUP, SIGINT, SIGPIPE) as a
clean exit, so `Restart=on-failure` alone left the engine down until someone started
it by hand. The unit therefore also sets
`RestartForceExitStatus=SIGHUP SIGINT SIGTERM SIGPIPE`: the engine is back about 2
seconds later and its agents never stop. `systemctl stop` and `restart` are
unaffected. A unit written by an older installer lacks the line until the box is
updated; `journalctl -u ateam` then shows `code=killed, signal=TERM` and no restart.

The third cause freezes the whole box rather than the daemon. One runaway process,
such as a test run that crawls the whole disk, fills memory and then swap, and the
kernel's OOM killer waits until both are completely gone. Until then the box only
swaps: every agent, the engine and Tailscale stop answering, while Tailscale can
still list the box as online. We measured 22 minutes of that on a 16 GB box. So
wherever it installs the system unit, the installer also installs
[earlyoom](https://github.com/rfjakob/earlyoom), which ends the largest process once
available memory and free swap are both under 10% and passes over the engine for
the same `OOMScoreAdjust=-500`. Not `systemd-oomd`: it ends whole cgroups, and all
of a box's agents share the PTY daemon's, so it would end every agent at once. A box
set up before this gets earlyoom on its next update; a re-run leaves one you turned
off as it is. `journalctl -u earlyoom | grep sending` lists what it ended.

Which one you have:

```bash
systemctl status ateam          # system unit
systemctl --user status ateam   # user unit
```

Re-running the installer on a box that has gained sudo upgrades a user unit to a
system one, carrying `ATEAM_WS_ADDR` across and leaving running agents untouched.

## Troubleshooting

The connection menu surfaces the real error inline. Common ones:

| Symptom | Fix |
| --- | --- |
| **"No servers in ~/.ssh/config"** in the menu | Add a `Host` entry (step 3). |
| Connect hangs or fails | Check `ssh <box>` works, Tailscale is up on **both** ends (`tailscale status`), and `ateam` is on the box's login PATH: `ssh <box> "bash -lc 'command -v ateam'"`. |
| A box shows **"update available (vN)"** | Version skew no longer blocks anything: the box connects and works. A feature whose data shape changed on a newer engine is switched off with a reason rather than misreading the old shape (Cleanup needs a v6 box, a loop that runs every day at a set time needs a v13 one, and **Pause all** only stops a v14 box's loops; the Loops banner names any box it did not reach); a method the box simply does not have fails on its own, only where you use it. To update it, use the arrow on the box's row in the **Run on** picker, which runs the installer over SSH and streams the log. Connecting from the Mac app also upgrades a box on its own, so this often clears itself; on the phone, tap **Update box** in the banner. A box *ahead* of the client works with it as it is, minus the newer features, and says nothing: Ateam Go asks to be updated only when the box needs a newer one (the box sends the oldest app it serves, `minClient`, in its hello). |
| **The same repo shows twice** on the board | Two copies of one repo merge into a single card by their GitHub `owner/name`, read from each clone's `origin` URL. A clone with no `origin` has no identity to match on, so it stays its own card: that is what you get when a folder is created with **New project** on the phone and the repo is cloned into it afterwards. Add the remote where it's missing (`git -C <repo> remote add origin <url>`) and the rows merge on the next board load. A box also has to be running a server new enough to repair its own rows, so update the box if its copy still shows separately. |
| Board is empty after connecting | The box has no registered projects yet — add one from the box's filesystem via **Add project** (or register a repo path on the box). |
| Agents run but commits fail | The box has no git identity — `git config --global user.name/user.email` (step 0). |
| Antigravity says the board tools are unavailable | Ateam gives Antigravity its board tools through one plugin in `~/.gemini/config/plugins/ateam-board`, written when an Antigravity tab starts. It starts its tool servers with the CLI so they are ready for the first prompt; in an `agy` you start yourself it does nothing. Check that folder exists and that `agy plugin list` shows `ateam-board (enabled)`. A folder of that name Ateam did not write stops the launch with "Antigravity configuration already exists": move it aside. If the CLI asks for permission to call a board tool, approve that call in the terminal. |
| The agent picker is empty | The agent CLI isn't on the box's interactive login PATH: `ssh <box> "bash -ilc 'command -v claude'"`. |
| **"<Agent> isn't installed here"** when a task or loop starts | Exactly what it says, checked against the login shell the launch uses. It is normal for an agent that *used* to work: an uninstall, or a PATH that moved under a reboot, takes it away from a task or loop that is still pinned to it. Install it from the composer's agent picker (**Install** next to the greyed-out agent, which runs the official installer on that environment), or repoint the task/loop at an agent the machine has. Installing anywhere else works too — a terminal, `brew` — and the app picks it up without a restart. A loop keeps its task across the failure, so nothing accumulates while it is broken. |
| The iOS app won't connect (but the desktop does) | The daemon is down — the desktop restarts one over SSH just by connecting, so it hides this. Check `systemctl status ateam` (or `--user`, depending on the unit); if it was OOM-killed, `journalctl -u ateam \| grep oom` shows it. See [Keeping the daemon alive](#keeping-the-daemon-alive). |
| The Mac, the phone and other boxes all lose a box at once, though Tailscale lists it as online | The box is out of memory and swapping, so nothing on it gets to run. It comes back when the kernel or earlyoom ends the runaway process; `journalctl -k \| grep -i 'killed process'` and `journalctl -u earlyoom \| grep sending` name it. A box without earlyoom (set up before it, or with no apt) can stay frozen for many minutes: update the box once it answers, or restart it from the provider's console. See [Keeping the daemon alive](#keeping-the-daemon-alive). |
| The iOS app won't connect | In order: is Tailscale's VPN toggle on on the phone (green only proves the path, not that anything is listening); is a daemon running at all (`systemctl status ateam`, or `--user` for a user unit); does it say `also listening on ws://…` (if not, it started before the address was set: check `~/.ateam/ws-addr` and restart it); does `sudo ufw status` allow the **tailscale0 interface**, not just port 22. |

## Notes

- **Nothing is exposed publicly.** Both transports are reachable only over your
  tailnet — no port is open to the internet, and neither carries auth of its own
  because the tailnet *is* the auth boundary.
- **The same box also backs the iOS app** — see step 5. Same daemon, agents, and
  worktrees; a WebSocket instead of SSH, both riding Tailscale.
- **Sessions persist.** The daemon keeps agents and PTYs alive across disconnects;
  reconnecting re-attaches to the exact running sessions. The one exception is an
  agent that finished its turn and has been untouched for two hours: the app
  reclaims its process and leaves the tab on the strip, and bringing it back
  resumes the same conversation. Agents mid-turn or holding a question are never
  reclaimed.
- **A box that drops mid-session reconnects by itself.** Sleep the Mac, flip
  networks, or let the box go to sleep and Ateam drops the live link rather than
  leaving a dead one, but keeps the box's tasks on the board as last seen. It tries
  the box again after 5s, then less often, up to every 2 minutes, without ever waking
  a sleeping box: a Tailscale dial leaves it asleep, and an SSH box is dialled only
  once its provider says it's up. Reconnecting re-attaches to whatever kept running.
  SSH connections are held open with keepalives so an unreachable box is noticed in
  ~45s instead of never.
- **A client that stops reading starts again from the latest.** A box stops queueing
  updates for a WebSocket client that has stayed more than 1 MB behind for a minute, or
  fallen 16 MB behind at once, and resets it; the client reconnects and gets the
  current state. The iOS app holds updates while it is in the background: back within
  30 seconds, it applies them; back later, it reconnects for the latest instead of
  replaying everything it missed.
