/* A realistic snapshot in the shape the native app pushes once per second
   (see the snapshot contract). Calm afternoon on a fanless laptop: one training
   job, one video encode, a dev server, a browser, and ~340 idle processes.
   The idle tail is generated (deterministically) to keep this file readable. */
(function () {
  "use strict";
  var HG = (window.HG = window.HG || {});
  var T = 1795674438.7;

  /* ---- helpers shared by samples/*.js ---- */
  var kit = (HG.sampleKit = {});
  kit.T = T;
  kit.rng = function (seed) {
    var s = seed >>> 0;
    return function () {
      s = (s + 0x6d2b79f5) >>> 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  /* sort by watts, add up process power, keep "system" ≥ processes */
  kit.recalc = function (s) {
    s.processes.sort(function (a, b) { return b.watts - a.watts; });
    var sum = 0;
    s.processes.forEach(function (p) { sum += p.watts; });
    s.power.processes = Math.round(sum * 100) / 100;
    return s;
  };
  kit.idle = function (p) {
    return {
      pid: p.pid, ppid: p.ppid || 1, name: p.name, cmd: p.cmd || p.name,
      folder: p.folder || "/", project: null,
      cpu: p.cpu, pcore: p.pcore, watts: p.watts, mem: p.mem, started: p.started,
      status: p.status || "idle", manual: false, exempt: false, canPause: false,
      why: p.why || "using under 25% CPU, so the guard leaves it be"
    };
  };
  /* the long quiet tail every Mac has: helpers, agents, background services */
  kit.tail = function (seed, count, firstPid) {
    var r = kit.rng(seed);
    var names = [
      ["Google Chrome Helper (Renderer)", 14], ["Google Chrome Helper", 4], ["Google Chrome Helper (GPU)", 1],
      ["com.apple.WebKit.WebContent", 6], ["com.apple.WebKit.Networking", 2], ["Slack Helper (Renderer)", 3],
      ["Slack Helper", 2], ["Spotify Helper (GPU)", 1], ["Code Helper (Renderer)", 3], ["Code Helper (Plugin)", 2],
      ["Finder", 1], ["Dock", 1], ["SystemUIServer", 1], ["ControlCenter", 1], ["NotificationCenter", 1],
      ["Spotlight", 1], ["loginwindow", 1], ["cfprefsd", 1], ["distnoted", 1], ["trustd", 1], ["secd", 1],
      ["sharingd", 1], ["useractivityd", 1], ["photoanalysisd", 1], ["mediaanalysisd", 1], ["suggestd", 1],
      ["rapportd", 1], ["identityservicesd", 1], ["imagent", 1], ["callservicesd", 1], ["TextInputMenuAgent", 1],
      ["universalaccessd", 1], ["AirPlayUIAgent", 1], ["WiFiAgent", 1], ["nsurlsessiond", 1], ["cloudd", 1],
      ["bird", 1], ["fileproviderd", 1], ["CommCenter", 1], ["coreauthd", 1], ["pboard", 1], ["lsd", 1],
      ["tccd", 1], ["akd", 1], ["accountsd", 1], ["routined", 1], ["knowledge-agent", 1], ["siriknowledged", 1],
      ["ScreenTimeAgent", 1], ["UserEventAgent", 1], ["corespotlightd", 1], ["mdworker_shared", 9],
      ["com.apple.quicklook.ThumbnailsAgent", 1], ["zsh", 6], ["login", 3], ["ssh-agent", 1], ["git", 1],
      ["Xcode", 1], ["SourceKitService", 1], ["Spotify", 1], ["Slack", 1], ["Code", 1], ["Preview", 1],
      ["Messages", 1], ["Mail", 1], ["Calendar", 1], ["Photos", 1], ["Music", 1], ["Notes", 1]
    ];
    var xpc = [
      "Google Chrome Helper (Renderer)", "com.apple.WebKit.WebContent", "mdworker_shared",
      "com.apple.CloudPhotosConfiguration", "com.apple.siri.embeddedspeech", "ViewBridgeAuxiliary",
      "com.apple.hiservices-xpcservice", "QuickLookUIService", "TextInputSwitcher", "AutoFillPanelService",
      "com.apple.appkit.xpc.openAndSavePanelService", "com.apple.Safari.SafeBrowsing.Service",
      "LocalAuthenticationRemoteService", "com.apple.FileProvider.ui", "IMTransferAgent", "transparencyd",
      "PowerChime", "WallpaperAgent", "talagent", "ContinuityCaptureAgent"
    ];
    var pool = [];
    names.forEach(function (n) { for (var i = 0; i < n[1]; i++) pool.push(n[0]); });
    var out = [], pid = firstPid;
    for (var i = 0; i < count; i++) {
      var name = i < pool.length ? pool[i] : xpc[i % xpc.length];
      pid += 2 + Math.floor(r() * 150);
      var busyish = r();
      var cpu = busyish > 0.93 ? 1 + r() * 3 : r() * 0.6;
      var shell = name === "zsh" || name === "login";
      out.push(kit.idle({
        pid: pid, name: name,
        cmd: name === "zsh" ? "-zsh" : name === "git" ? "git fsmonitor--daemon run" : name,
        cpu: Math.round(cpu * 10) / 10,
        pcore: Math.round(10 + r() * 40),
        watts: Math.round((0.001 + cpu * 0.006 + r() * 0.012) * 1000) / 1000,
        mem: Math.round((4 + r() * (name.indexOf("Renderer") >= 0 ? 260 : 60)) * 1048576),
        started: T - 3600 * (2 + r() * 90),
        status: shell ? "protected" : "idle",
        why: shell ? "a shell, and the guard never touches shells or terminals" : null
      }));
    }
    return out;
  };

  var busy = [
    {
      pid: 76107, ppid: 76090, name: "python3.11",
      cmd: "python3.11 train.py --data ~/Desktop/code/tidepool/data --epochs 40 --batch 64",
      folder: "~/Desktop/code/tidepool", project: "tidepool",
      cpu: 175.9, pcore: 67.0, watts: 3.05, mem: 1514000000, started: T - 70210,
      status: "watched", manual: false, exempt: false, canPause: true,
      why: "working in ~/Desktop/code/tidepool and using 176% CPU"
    },
    {
      pid: 80312, ppid: 80301, name: "ffmpeg",
      cmd: "ffmpeg -i ~/Documents/renders/dailies-1123.mov -c:v libx265 -crf 22 -preset slow ~/Documents/renders/out/dailies-1123.mp4",
      folder: "~/Documents/renders", project: "renders",
      cpu: 92.4, pcore: 55.0, watts: 1.42, mem: 389000000, started: T - 1835,
      status: "watched", manual: false, exempt: false, canPause: true,
      why: "working in ~/Documents/renders and using 92% CPU"
    },
    {
      pid: 4102, ppid: 3988, name: "Google Chrome Helper (Renderer)",
      cmd: "Google Chrome Helper (Renderer) --type=renderer --lang=en-US --num-raster-threads=4 --renderer-client-id=212",
      folder: "/", project: null,
      cpu: 34.2, pcore: 38.0, watts: 0.71, mem: 301000000, started: T - 9120,
      status: "outside", manual: false, exempt: false, canPause: false,
      why: "busy, but not working in ~/Desktop or ~/Documents, so the guard only reports it"
    },
    {
      pid: 81544, ppid: 81530, name: "node",
      cmd: "node node_modules/.bin/vite --port 5173",
      folder: "~/Desktop/code/field-notes", project: "field-notes",
      cpu: 27.4, pcore: 21.0, watts: 0.46, mem: 212000000, started: T - 15400,
      status: "watched", manual: false, exempt: false, canPause: true,
      why: "working in ~/Desktop/code/field-notes and using 27% CPU"
    },
    {
      pid: 3988, ppid: 1, name: "Google Chrome",
      cmd: "Google Chrome",
      folder: "/", project: null,
      cpu: 9.8, pcore: 30.0, watts: 0.19, mem: 488000000, started: T - 260000,
      status: "idle", manual: false, exempt: false, canPause: false,
      why: "using under 25% CPU, so the guard leaves it be"
    },
    {
      pid: 2210, ppid: 1, name: "Terminal",
      cmd: "Terminal",
      folder: "/", project: null,
      cpu: 6.1, pcore: 18.0, watts: 0.09, mem: 143000000, started: T - 260400,
      status: "protected", manual: false, exempt: false, canPause: false,
      why: "a terminal, and the guard never touches shells or terminals"
    },
    {
      pid: 5120, ppid: 5101, name: "Spotify Helper",
      cmd: "Spotify Helper --type=utility --utility-sub-type=audio.mojom.AudioService",
      folder: "/", project: null,
      cpu: 4.4, pcore: 12.0, watts: 0.07, mem: 96000000, started: T - 98000,
      status: "idle", manual: false, exempt: false, canPause: false,
      why: "using under 25% CPU, so the guard leaves it be"
    },
    {
      pid: 66310, ppid: 66290, name: "node",
      cmd: "node ~/.local/lib/lang-tools/server.js --stdio",
      folder: "~/Desktop/code/field-notes", project: "field-notes",
      cpu: 3.2, pcore: 20.0, watts: 0.06, mem: 74000000, started: T - 5200,
      status: "protected", manual: false, exempt: false, canPause: false,
      why: "started by a protected program, so the guard leaves it alone"
    },
    {
      pid: 81530, ppid: 2240, name: "npm",
      cmd: "npm run dev",
      folder: "~/Desktop/code/field-notes", project: "field-notes",
      cpu: 0.1, pcore: 10.0, watts: 0.002, mem: 52000000, started: T - 15402,
      status: "idle", manual: false, exempt: false, canPause: true,
      why: "using under 25% CPU, so the guard leaves it be"
    },
    {
      pid: 76090, ppid: 2251, name: "zsh",
      cmd: "-zsh",
      folder: "~/Desktop/code/tidepool", project: "tidepool",
      cpu: 0.0, pcore: 0.0, watts: 0.001, mem: 3100000, started: T - 70400,
      status: "protected", manual: false, exempt: false, canPause: false,
      why: "a shell, and the guard never touches shells or terminals"
    }
  ];

  var sample = {
    v: 1, t: T, drill: false,
    guard: {
      running: true, pid: 4127, level: 0, levelName: "OK", reason: "all clear",
      levelSince: T - 4380, interval: 20, lastCheck: T - 8.6, nextCheck: T + 11.4,
      snoozedUntil: null, warnings: []
    },
    sensors: {
      battery: 30.4, batteryVirtual: 38.6, chip: 71.8, ssd: 33.0, pressure: 1,
      pressureName: "moderate", trend: 0.2, etaMinutes: null
    },
    power: {
      system: 13.6, processes: 0, adapterWatts: null, onAC: false, charging: false,
      charge: 82, health: 93, cycles: 212
    },
    limits: {
      batteryCalm: 35, batteryEase: 37, batteryPause: 40, chipCalm: 95, chipEase: 105,
      pressurePause: 3, minCPUPercent: 25, roots: ["~/Desktop", "~/Documents"]
    },
    processes: busy.concat(kit.tail(7, 340, 9000)),
    self: { appWatts: 0.06, appCPU: 2.4, guardWatts: 0.002, guardCPU: 0.03 },
    events: [
      { t: T - 268000, text: "guard started, checking every 20 s", kind: "info" },
      { t: T - 91000, text: "woke from sleep, still all clear", kind: "info" },
      { t: T - 70200, text: "new project work: python3.11 in ~/Desktop/code/tidepool", kind: "info" },
      { t: T - 15400, text: "new project work: node in ~/Desktop/code/field-notes", kind: "info" },
      { t: T - 4380, text: "snooze ended, watching again", kind: "guard" },
      { t: T - 1835, text: "new project work: ffmpeg in ~/Documents/renders", kind: "info" },
      { t: T - 640, text: "battery 30.4 °C, warming 0.2 °C per 10 min, far from 37 °C", kind: "info" }
    ]
  };
  kit.recalc(sample);
  HG.SAMPLE = sample;
  HG.SAMPLES.calm = sample;
})();
