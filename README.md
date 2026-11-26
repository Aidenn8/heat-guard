# heat

A quiet guard for fanless MacBooks. When the battery gets hot enough to wear out, `heat` slows down or
pauses the project work that is heating it, then lets it carry on once the Mac cools. It never kills
anything, needs no admin password, and comes with a live window, **Heat.app**, that shows where the heat
is coming from.

![The drill in Heat.app, drawn in text: the battery tank fills past 37 °C and the two busiest jobs' valves turn to slowed; past 40 °C they close and their pipes stop](docs/media/drill.gif)

*The drill: a pretend hot spell, sped up 3.5×, playing over the app's demo data. Nothing is really paused.*

**Try the console in your browser:** [aidenn8.github.io/heat-guard](https://aidenn8.github.io/heat-guard/)
runs the same page on demo data, Drill button included. It can't see your Mac; that takes the app.

## Why

- **The battery is what heat wears out.** A lithium-ion battery loses capacity faster the hotter it
  sits, roughly twice as fast for every 10 °C, and fastest when it is hot and full. Apple rates Macs
  for rooms up to 35 °C.
- **The chip looks after itself.** Apple silicon slows itself down near its limit, and 90–105 °C under
  load is normal on a fanless Air. Hard work can't hurt the chip; a long hot job can still age the
  battery.
- **So the guard watches the battery first**, then macOS's own report of how hard it is working to stay
  cool, with the chip as a backstop.

On the 15-inch M2 MacBook Air it was built on, the battery peaked at 31.4 °C over about 150 hours of
logged checks (November 2026). The limits sit above that: **35 °C** is calm, **37 °C** slows project work,
**40 °C** pauses it. Day to day the guard does nothing at all; it is there for the hot afternoon with a
long job running.

## What it does

The guard checks every 20 seconds.

| Level | When | What happens to project work |
|---|---|---|
| OK | everything below | nothing |
| EASE | battery at 37 °C or more, or the chip at 105 °C or more for three checks in a row (about a minute) | moved to the efficiency cores: it keeps running, slower and cooler |
| PAUSE | battery at 40 °C or more, or macOS throttling hard on two checks in a row (see below) | frozen in place: it keeps its memory and progress but uses no power, and resumes by itself |

- **Stepping down.** It lets go only once things are clearly cooler (battery under 35 °C, chip under
  95 °C), and never sooner than a minute after its last change, so it doesn't flicker on and off.
  A paused job stays paused while the battery is above 38 °C.
- **Early warning.** If the battery is at 33 °C or more, warming fast (0.5 °C or more per 10 minutes) and
  on course to reach 37 °C within about 15 minutes, you get a notification first. You also get one when
  it slows or pauses something, and again when paused work resumes.
- **macOS's word alone isn't enough.** macOS sometimes reports its hardest throttling level
  ("trapping") with nothing hot; it has done so with the chip at 44 °C. So that report pauses work only
  when the chip is at 85 °C or more or the battery at 35 °C or more. macOS's last level ("sleeping")
  pauses at once.

### What counts as project work

A process of yours using at least a quarter of one CPU core whose working folder is inside `~/Desktop`
or `~/Documents`, plus anything you start with `heat run`. Busy apps elsewhere, like a heavy browser
tab, are reported but left alone.

### What it never touches

- **Shells and terminals**: zsh, bash, fish, nu, pwsh and other common shells; Terminal, iTerm2, Ghostty,
  kitty, WezTerm, Alacritty and Warp; tmux, screen and ssh.
- **Protected programs** you list in the settings (`protectPaths`), for example a coding agent, plus the
  tool servers they start and everything those start.
- **Names and folders you exclude** (`heat exclude NAME`, `ignoreFolders`).
- **Heat.app** and the guard themselves.

**The command you type into a terminal** is never paused, only slowed: pausing it would make the shell
print "suspended" and take the terminal back from you. Heavy programs it starts (`npm` → `node`,
`make` → `cc`) can still be paused when it is hot. To have the whole job paused cleanly, start it with
`heat run`:

```sh
heat run python train.py
```

`heat resume PID` or `heat snooze` lets paused work carry on.

### Doing it yourself

```sh
heat pause 4211      # pause one process now; it stays paused until you resume it
heat slow 4211       # move it to the efficiency cores until you resume it
heat resume 4211     # undo either; a job the guard held is then left alone until it exits
heat snooze 60       # hands off for an hour; anything paused for heat resumes right away
heat snooze off
```

The same buttons are in Heat.app.

## Heat.app

A live window onto the guard. It reads every process's power from macOS's own energy counters, and the
whole Mac's power draw from its power sensor, once a second while you're using it. The whole window is
drawn in text: box lines, block characters and coloured letters on one monospace grid.

![FLOW in text: each busy process is a row of marching » glyphs through its valve into the chip's efficiency and performance cores, then a double-line trunk into the battery tank; the guard's box sits above the chip](docs/media/flow.png)

**Flow**: where the heat comes from right now. Each busy process is a pipe of marching `»` into the
chip and on to the battery tank, which fills in the heat colour against its 35, 37 and 40 °C marks. A
valve on each pipe the guard can act on shows what it is doing: `┤▶├` open, `┤»├` slowed (the pipe runs
on into the efficiency cores), `┤╳├` paused (the pipe after it stands empty).

| | |
|---|---|
| ![The drill at EASE: two jobs moved to the efficiency cores](docs/media/drill-ease.png) | ![The drill at PAUSE: two jobs frozen](docs/media/drill-pause.png) |
| **Drill, EASE**: past 37 °C the two busiest jobs move to the efficiency cores. | **Drill, PAUSE**: past 40 °C they are frozen; the rest of the Mac carries on. |
| ![PROCESSES: every process with its power, CPU and the guard's verdict](docs/media/processes.png) | ![HISTORY: battery, chip and whole-Mac power over the last hour](docs/media/history.png) |
| **Processes**: every process, its power, and what the guard makes of it and why. | **History**: battery, chip and power over an hour to a week in block characters, with the limits drawn in. |
| ![RULES: each rule as a sentence in a box with a text gauge](docs/media/rules.png) | |
| **Rules**: each rule in plain words, with a text gauge of how close it is. | |

The **Drill** button plays a 75-second pretend hot spell so you can see what the guard would do.
Nothing real is slowed or paused. Screenshots here use the app's built-in demo data.

**What the window costs.** It runs only while it is open (closing the window quits it) and does nothing
while minimised or covered. Measured on the M2 Air: under **0.1 W** while you're using it, about
**0.02 W** sitting visible in the background, **0 W** hidden. The guard itself uses about **0.06% of one
CPU core**.

## Install

You need an Apple silicon Mac with macOS 14 or later and Apple's command line tools
(`xcode-select --install`). Clone this repository, then:

```sh
make install
```

This builds everything, puts **Heat.app** in `~/Applications`, and installs the guard as a login item
that starts now and at every login. The `heat` command is linked into `~/.local/bin`; if your shell
can't find it, add that folder to your `PATH`:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Check that it is running with `heat`, and open the window with `heat ui`.

To remove it:

```sh
heat uninstall                  # stops the guard (releasing anything it holds) and removes it from login
rm -rf ~/Applications/Heat.app  # the window
rm -rf ~/.heat-guard            # settings and history, if you don't want them
```

## Commands

| Command | What it does |
|---|---|
| `heat` | same as `heat status` |
| `heat status` | temperatures now, in plain words, and what the guard is doing |
| `heat run CMD...` | run a command under the guard, so it can be paused cleanly when hot |
| `heat pause PID` | pause one process now; it stays paused until you resume it |
| `heat slow PID` | move one process to the efficiency cores until you resume it |
| `heat resume PID` | undo pause or slow (a job the guard held is then left alone until it exits) |
| `heat exclude NAME` | never touch processes with this name (adds it to `ignoreNames`) |
| `heat include NAME` | undo exclude |
| `heat snooze [MIN\|off]` | hands off for MIN minutes (default 30, at most a day): what the heat paused or slowed resumes at once; what you paused or slowed yourself stays that way |
| `heat report [HOURS]` | what happened over the last HOURS (default 24) |
| `heat sensors` | every raw temperature sensor |
| `heat snapshot [--json]` | every process now: watts, CPU, and what the guard makes of it and why |
| `heat ui` | open Heat.app, the live window |
| `heat install` | start the guard now and at every login (no admin password needed) |
| `heat uninstall` | stop the guard, release anything it holds, and remove it from login |
| `heat help` | this list |

## Settings

Settings live in `~/.heat-guard/config.json`. Change any of them and the guard picks it up within a
second; there's nothing to restart. A broken file falls back to the defaults and says so in `heat status`.

| Key | Default | Meaning |
|---|---|---|
| `roots` | `["~/Desktop", "~/Documents"]` | folders whose busy processes count as project work |
| `minCPUPercent` | `25` | how busy (% of one core) a process must be to count |
| `batteryCalm` | `35` | °C: back to normal below this |
| `batteryEase` | `37` | °C: move project work to the efficiency cores |
| `batteryPause` | `40` | °C: pause project work |
| `chipEase` | `105` | °C: slow project work if the chip stays this hot for three checks |
| `chipCalm` | `95` | °C: the chip must be below this before the guard lets go |
| `pressurePause` | `3` | macOS's throttling level that pauses work (1 moderate, 2 heavy, 3 trapping, 4 sleeping) |
| `pressureChipMin` | `85` | °C: how hot the chip must be (or the battery at `batteryCalm`) for that report to count |
| `intervalSeconds` | `20` | seconds between checks |
| `notify` | `true` | macOS notifications |
| `ignoreNames` | `[]` | process names never to touch (what `heat exclude` edits) |
| `protectPaths` | `[]` | programs never to touch, nor the tool servers they start (and what those start), matched against the program's path; commands they run through a shell are guarded as usual (see Known limits) |
| `ignoreFolders` | `[]` | folders whose processes are never touched, even inside `roots` |

For example, to protect a coding agent installed under `~/.local/share/agent/`:

```json
{ "protectPaths": ["~/.local/share/agent/"] }
```

History is kept next to the settings: `log.csv` (one line per check, rotated at 10 MB) and `events.log`
(one line per change, rotated at 1 MB). `heat report` sums them up.

## Safety

- **It never kills anything.** It only slows (moves work to the efficiency cores) or pauses (freezes
  work in place).
- **Paused work can't get stranded.** Everything it holds is written down before it acts. A normal stop
  releases all of it; after a crash macOS restarts the guard, and it releases everything before doing
  anything else. `heat uninstall` makes the same pass once the guard has stopped, and says if anything
  couldn't be released.
- **It never hits the wrong process.** Each process's start time is checked before any signal, so a
  process number that has been reused is never touched.

### Known limits

- A signal sent to a whole process group reaches a `heat run` job twice: once directly, and once
  passed on by `heat run`.
- To stop a `heat run` job from another process, send it TERM. INT, QUIT and HUP sent from another
  process are dropped while the job runs in your terminal's foreground (Ctrl-C at that terminal works
  as usual).
- When a protected program, such as a coding agent, runs a job as a single `sh -c` command, the job
  looks like one of its tool servers and is left alone. Jobs it starts with more than one command
  (`cd proj && python train.py`) are guarded as usual.
- Everything runs as you, with no admin rights. The flip side: it can't change how the Mac charges.

## Privacy

Everything stays on your Mac. Neither the guard nor the app uses the network: the readings, the
history and the settings are files in `~/.heat-guard`, and the app's page is blocked from making any
connection.

## License

MIT. See [LICENSE](LICENSE).
