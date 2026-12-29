# LaunchBox's own lock around an unattended run

Bead: `claude-scheduler-a4v.2`. Built after `a4v.1` (the agent wrapper, `lib/agents.js`).

## The problem

What a bead or a review may touch is written as Claude Code's own settings (`lib/run-profile.js`).
Another agent does not read them, so it would run with no limits at all.

## The fact that decides the shape (probed 2026-12-30, macOS 27)

macOS refuses to start a sandbox inside another one, unless the outer one denies nothing
("sandbox_apply: Operation not permitted"). Claude Code starts its own sandbox for each command. So
one lock around every agent would make every command of Claude fail.

## What is built

- An agent says how it is held: `lock: 'own'` (Claude: its own sandbox, as before) or
  `lock: {hosts, write, read, mach}` (LaunchBox holds it). An agent that says neither gets no
  unattended work.
- `lib/run-lock.js` holds the second kind. The whole program runs under `/usr/bin/sandbox-exec`, so
  every tool it has and every process it starts is held, not only its shell commands. The folders are
  read from `runSettings()` and `triageSettings()`, the same lists Claude gets, so the two cannot drift.
- The runner applies it (`lib/runner.js`). A job that carries a bead or a review, and whose program
  has no lock, does not start. This is the second gate: `lib/agents.js` refuses earlier, at no cost.
- The network is closed except loopback (a bead's gates listen there) and one small proxy on
  loopback, `lib/run-proxy.js`. It passes HTTPS to the names on its list only: the npm registry for a
  bead, and the hosts the agent declares (its model). A review gets the agent's hosts only.
- No agent uses it yet. The proxy starts only when one does, so nothing changes for the owner.

## What the profile closes beside files and network

A run held by file rules alone can still ask another program to act for it. So the profile starts
from "deny everything" and leaves closed: Launch Services (`open`), AppleEvents, launchd jobs, the
keychain, and every unix socket (herdr, ssh-agent, Docker). Files: a rename of a parent folder, a
hard link, another letter case, and `/.vol` or `/System/Volumes/Data` spellings of a closed path.
Terminals: each one on the Mac is a file in `/dev`, so all are closed but the one a run opens for
itself. The environment: a run gets a short neutral list and its own agent's variables (`agent.env`),
so no agent gets another one's key.

## Proof

`node tools/lock-probe.mjs` starts one bead run and one review through the real runner, with a
worktree under a data dir as in production. Each attempt to get out runs twice: with the lock, where
it must fail, and without it, where it must work. An attempt that fails in both proves nothing and
fails the probe. It also checks that ordinary work still runs: a commit, a loopback server, the registry.

## Not covered

- Rules about commands. Claude's settings also refuse `bd close` and `bd create`; a folder lock
  cannot, because a bead must write the bead database. A second agent (`a4v.3`) needs an answer first.
- A program that needs a sandbox of its own (a browser) does not start inside the lock.
- The environment of the owner's other programs. macOS gives it to any process of the same user, and
  no profile rule stops it (tried: a deny by name, and a list without the name). So a key held in the
  environment of a shell or a server can be read. The probe shows this line as `gap`.
- What an agent may read, it can send to its own model host. That is so for Claude too, but a second
  agent means a second company. All of the home folder is readable except the closed list. The owner
  decides on a shorter list before `a4v.3`.
- The proxy knows a host by the name asked for, not by the certificate; and a bead run, which has all
  of loopback, could use another agent's proxy.
- `sandbox-exec` is marked deprecated by Apple. Claude Code uses it too. When it is missing, a locked
  run does not start.
