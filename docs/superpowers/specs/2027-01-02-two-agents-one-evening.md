# Two agents, one evening

2027-01-02, 20:00 to 21:45. Claude and Antigravity built two sister tasks of this repo at the same
time, each in its own worktree: `bead_file` (claude-scheduler-a4v.5.9) and `runs_now` with `run_result`
(claude-scheduler-a4v.5.10). Both changed `server.js`, `lib/agent-beads.js` and `README.md`.

**Result:** the branches went together without a conflict. Nobody took the other's task. What cost time
was not files: it was an agent that stood still while nobody noticed.

| # | When | What clashed | Files | Who noticed | How it was solved | What would have stopped it |
|---|---|---|---|---|---|---|
| 1 | before the start | `AGENTS.md` told agents to push beads and to claim with the owner's name. Both are against the owner's rules, which only Claude reads. | `AGENTS.md` | Claude | A section of rules that win over the generated blocks | The repo's rules in the file that every agent reads |
| 2 | 20:01 | Antigravity asks for trust in each new folder, so a new worktree waits for the owner. | none | Claude | The owner's key press | Open the worktree while the owner is there |
| 3 | 20:10 | Antigravity reached its model limit after about 5 minutes of reading. It had not claimed its task. | none | Claude | The owner chose another model | A lighter model; claim before reading |
| 4 | 20:10 to 21:15 | After the change of model the agent did not go on. Its tab looked idle, like a finished one. | none | the owner | The owner typed `resume` | LaunchBox says "stopped: model limit" (claude-scheduler-a4v.5.11) |
| 5 | 21:20 | The reverse: the agent waited for its own tests, and its tab looked idle too. | none | Claude | Claude's watcher also read the count of running tasks | The same task, a4v.5.11 |
| 6 | 21:16 | Near miss: both changed the project lookup. | `lib/agent-beads.js` | Antigravity | It said so with `message_send` before it wrote code | This is what stopped it |
| 7 | 21:25 | Two faults in new code: text could leave its quote, and a good run was called failed. | `lib/agent-runs.js`, `mcp/tools/run-result.mjs` | Claude, who read it before the commit | Sent with `message_send`, fixed with a test each | A second agent reads before the commit |

## What to build, and what not

- **Build** claude-scheduler-a4v.5.11: show a tab that is stopped by a limit, and tell the owner once.
- **Done here:** `AGENTS.md` has the rules for all agents, with "claim before you read the code".
- **Not now:** a tool that says which files an agent is changing. One message that named the shared files
  was enough. Look again when three agents work in one repo, or when two meet in a file unannounced.

This was one evening with two small tasks that were cut to fit side by side. It does not show what
happens when two agents change the same function.
