---
name: bnote-deploy
description: Build bnote (the Tauri app) and replace the running / installed /Applications/bnote.app. Use this when the user asks to "构建并替换" (build and replace), "打包部署" (package and deploy), "更新一下应用" (update the app), "构建启动" (build and launch), "发布一版试试" (ship a release), or anything else that involves building, packaging, deploying or replacing the running bnote instance; it also supports building without deploying. Whether a front-end change should be built is the user's decision — do not run this on your own (the user has explicitly said "只调试不构建" / debug only, do not build).
---

# Building and deploying bnote

Build the current code into a release bundle and replace the bnote running on
the system. The whole flow is wrapped in a script — run it, do not re-type the
commands by hand.

The deploy is **two-phase on purpose**. The build needs pnpm/cargo and stays in
the caller's session; the swap must survive bnote quitting (this script usually
runs inside bnote's own terminal), so it is submitted to launchd and continues
with PPID 1, outside bnote's process tree. `nohup` is not enough: it only
ignores SIGHUP while the process stays in the terminal's session.

## Usage

```bash
# Full flow: type check → build → hand the swap to launchd → ask bnote to quit
# → (launchd) replace /Applications/bnote.app → launch and verify
.agents/skills/bnote-deploy/scripts/deploy.sh

# Variants
.agents/skills/bnote-deploy/scripts/deploy.sh --skip-typecheck  # skip tsc (style/doc-only changes)
.agents/skills/bnote-deploy/scripts/deploy.sh --build-only      # build without deploying (produces app + dmg)
.agents/skills/bnote-deploy/scripts/deploy.sh --dry-run         # only print the steps that would run
.agents/skills/bnote-deploy/scripts/deploy.sh --wait            # outside bnote: wait and print the swap log
```

What the script does:

1. `pnpm exec tsc --noEmit` (unless `--skip-typecheck`)
2. `pnpm tauri build --bundles app` (deployment only needs the .app; the full
   log goes to /tmp/bnote-build.log, and the tail is printed on failure)
3. Submit the swap to launchd: `launchctl submit -l com.bnote.deploy --
   deploy.sh --swap`, output to `~/Library/Logs/bnote-deploy.log`
4. Ask the running bundle to quit with AppleScript (in the caller's TCC
   context, so the grant is the one the old flow already had)
5. The launchd job waits for every instance to disappear, escalating to
   SIGTERM/SIGKILL if the quit request never lands, then
   `rm -rf /Applications/bnote.app && ditto <new bundle> /Applications/bnote.app`
   (delete first, then ditto; ditto preserves metadata and the signature, so do
   not use cp -R), signs with the stable identity, `open`s the new bundle and
   verifies its pid

Building first and swapping afterwards is deliberate: a failed build leaves the
running instance untouched. The job writes `BNOTE_DEPLOY_DONE ok pid=…` or
`BNOTE_DEPLOY_FAILED` as its last line; after the app restarts, read that log to
confirm the deploy. Because `launchctl submit` creates a KeepAlive job, the swap
deregisters `com.bnote.deploy` as its last action on every exit path — without
that, launchd reruns the swap every ~10s and keeps replacing and relaunching the
app. `--wait` is for an external terminal — inside bnote the
caller's session is killed by the quit, which is expected.

Where the time goes (why deploying takes longer than you expect): the cargo
release rebuild is the bulk of it (tauri embeds the front-end assets into the
binary, so front-end changes trigger it too — roughly 1–1.5 minutes
incremental); DMG packaging was removed from the deploy path (create-dmg goes
through a Finder AppleScript, takes about half a minute and fails
intermittently) — deployment does not need it, use `--build-only` when you do
want a DMG (it builds the full app + dmg).

**"Every instance" includes the local ones**: `/Applications/bnote.app`, the
locally built `bundle/macos/bnote.app`, the `target/debug/bnote` of
`pnpm tauri dev`, and a directly run `target/release/bnote`. Local instances
register no bundle id, so AppleScript cannot find them — only signals reach
them. They can run side by side with the /Applications copy, and if they are
not closed you end up with "the new bundle is in place, but the screen still
shows the old window".

Detect instances **only by executable path** (`ps -Ao pid=,comm=`), never with
`pgrep -f bnote`: the repository path itself contains "bnote", so matching on
the command line would also kill the editor's language server.

## Notes

- A build usually takes 1–3 minutes (cargo incremental); run the script with
  `run_in_background` so it does not time out.
- Deploying quits the bnote instance the user is working in, and with it this
  agent session's terminal. That is part of the flow and needs no extra
  confirmation; the launchd job finishes the deploy after the app is gone.
  Report the log path (`~/Library/Logs/bnote-deploy.log`) before ending the
  turn; after the app restarts, the next session reads the result there.
- The graceful quit is requested by the caller, not by the launchd job: an
  Apple event from an unbundled `/bin/bash` under launchd may hit a TCC prompt.
  The job only escalates with SIGTERM/SIGKILL if the request never lands.
- Do not touch the old version inside the DMG mounted under `/Volumes/bnote`
  (read-only image, cannot be updated).
- If the Dock icon does not change after the replacement, that is the system
  icon cache — `killall Dock` or log out and back in to refresh it.
- When the user explicitly says "不用构建/只调试" (do not build / debug only),
  running this skill is forbidden — verify in the dev server instead.
