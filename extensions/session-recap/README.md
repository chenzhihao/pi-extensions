# Session recap

Show a one-line recap of the session when you come back to the terminal, like [Claude Code's session recap](https://code.claude.com/docs/en/interactive-mode#session-recap).

## Setup

Follow the [installation guide](../../README.md#install) and configure a model in Pi.
Tested on macOS with Pi 1.10.0, in Ghostty and in tmux.

Type `/recap` in Pi and check that the command appears in autocomplete.

## Get a recap

- **Automatically:** once 3 minutes have passed since the last completed run and the terminal is unfocused, Pi generates a recap in the background and adds it to the transcript as `※ recap: ...`, so it is there when you switch back.
  The session needs at least 3 user messages, and a new user message since the previous recap.
- **On demand:** type `/recap`.
  It answers with a notice instead while Pi is busy or while another recap is being generated.

The recap is shown and saved with the session, and is never sent to the model.
It is at most 400 characters, and its cost is counted in the footer.
A recap that is still being generated when you send a message or move in `/tree` is dropped.

## Configure

Set these environment variables before you start Pi:

| Variable | Effect |
|---|---|
| `PI_RECAP_AUTO=0` | Turns automatic recaps off. `/recap` still works. |
| `PI_RECAP_MODEL=provider/id` | Model for the recap. The default is the session's model. An override that is unknown or has no credentials is reported and is not replaced by another model. |
| `PI_RECAP_IDLE_MS` | Idle time before an automatic recap, in milliseconds. The default is 180000. |

## Limits

- Automatic recaps depend on the terminal sending focus reports.
  The extension never asks for them: Pi does, in fullscreen `tuiMode` (the default).
  In regular `tuiMode`, in a terminal without focus reporting, or in tmux without `set -g focus-events on`, only `/recap` works.
- `/recap` works only in the interactive terminal.
  Unlike Claude Code, it cannot tell a typed `/recap` from one that another extension dispatched.
- No recap is generated when you resume an old session; type `/recap`.
- The recap is a separate model request with the serialized conversation (its last 60,000 characters), so it does not reuse the session's prompt cache.
  With `PI_RECAP_MODEL` set to a model of another provider, that provider receives the conversation.

## Run the tests

In a clone of this repository:

```sh
npm install
npm test
```

`npm install` fetches the Pi packages that the tests import.
Installing the extension does not need it.
