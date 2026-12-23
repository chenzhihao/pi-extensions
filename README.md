# pi-extensions

A collection of [Pi](https://pi.dev/) extensions installed as one Git package.
Each extension has its own directory, entry point and usage guide.

## Extensions

- [Peer sessions](extensions/peer-sessions/) lets you start attachable workers, send messages between sessions and run multi-round reviews with `/peer-review`.
  Interactive workers need Herdr or, in any other terminal, tmux.
- [Session recap](extensions/session-recap/) shows a one-line recap of the session when you come back to the terminal, and on demand with `/recap`.

## Install

Install Pi, Node.js 22.19+ and Git on each machine where you want to use the extensions.
Check the setup instructions in each extension's guide for any additional requirements.

If you installed `peer-sessions/` or `reviewer-session.ts` manually, move that copy out of `~/.pi/agent/extensions/` first to avoid loading it twice.
Leave `~/.pi/agent/peer-sessions.db` in place.

Run in a terminal:

```sh
pi install git:github.com/chenzhihao/pi-extensions
pi list
```

Check that `git:github.com/chenzhihao/pi-extensions` appears under `User packages`.
Start Pi or run `/reload` in open sessions.
You do not need to clone the repository or run `npm install` yourself.

## Choose which extensions to load

Pi loads all extensions in this package by default.
Run `pi config` in a terminal to enable or disable individual extensions, then run `/reload` in Pi.

To load only Peer sessions, even when new extensions are added, replace this package's entry in the `packages` array in `~/.pi/agent/settings.json` with:

```json
{
  "source": "git:github.com/chenzhihao/pi-extensions",
  "extensions": ["extensions/peer-sessions/index.ts"]
}
```

## Update or remove

To update all configured extensions, including this package:

```sh
pi update --extensions
```

To remove this package:

```sh
pi remove git:github.com/chenzhihao/pi-extensions
```

## Add an extension

Create `extensions/<name>/index.ts` with a default export that registers the extension with Pi.
Keep its helper modules in the same directory, add a `README.md` with setup and usage, and link it under [Extensions](#extensions).
The root [package.json](package.json) loads only `extensions/*/index.ts` as entry points.
