# Pi peer sessions

Start a second [Pi](https://pi.dev/) session, give it a task and get its reply in the original session.
You can attach to the running session to see what it is doing or ask a separate model to review your changes over several rounds.

## Install

### 1. Check the prerequisites

- Install [Pi](https://pi.dev/) and Git, and configure a model in Pi.
- Use Node.js 22.19+ with `node:sqlite` on a Unix-like system with `ps` and `/usr/bin/env`.
- For interactive workers inside Herdr, make sure `hc` is on your `PATH`.
- For other terminals, including standalone Ghostty and iTerm2, install `tmux` (on macOS, `brew install tmux`).

Tested on macOS with Pi 1.10.0.

### 2. Install from GitHub

If you previously copied `peer-sessions/` or `reviewer-session.ts` into `~/.pi/agent/extensions/`, move that copy outside the extensions directory first so Pi loads the extension only once.
Leave `~/.pi/agent/peer-sessions.db` in place.

Run these commands in a terminal on each machine where you use Pi:

```sh
pi install git:github.com/chenzhihao/pi-extensions
pi list
```

The package should appear under `User packages`, making it available across projects on that machine.
You do not need to clone the repository or run `npm install` yourself.

### 3. Verify the extension loaded

Start Pi or run `/reload` in an existing Pi session.
Type `/peer-review` and check that Pi offers the command in autocomplete.
To try an interactive worker, use the example below.

## Start a worker

For example, ask Pi:

> Start a separate session to find where the CLI parses arguments and send me the relevant files and line numbers.

Pi starts the worker with `session_start` and returns the session ID and an attach command.
Run that command in a separate terminal to join the running worker.
In Herdr, closing the **View:** tab leaves the worker running.
In tmux, detach with `Ctrl-b d`.

Either session can use `session_send` to send the other a message.
If the recipient is busy, the message waits until it is idle.
If the recipient is closed, Pi delivers the message when that session reopens.

## Ask for a review

Replace `provider/model` with a model available in Pi:

```text
/peer-review provider/model:high review the staged changes for data loss on retry
```

Pi uses `reviewer_session` to keep the same reviewer and its context across rounds.
The reviewer returns `CHANGES` or `APPROVED`.
In interactive mode the reviewer's reply arrives as a message.
In print mode, ask Pi for a reviewer session in words and the tool returns the verdict directly.

## What stays local?

Sessions communicate through the same Pi agent directory (`~/.pi/agent/peer-sessions.db` by default).
Install the package on each machine separately.
The installations do not exchange messages across machines, and you should not sync the live database.

Incoming messages can start model runs automatically with the receiving session's permissions.
The reviewer still has shell access, so use this extension only with trusted peers and projects.

## Update or remove

To update all configured extensions, including this one, run:

```sh
pi update --extensions
```

To remove just this package:

```sh
pi remove git:github.com/chenzhihao/pi-extensions
```
