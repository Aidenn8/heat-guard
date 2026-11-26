CORE := $(wildcard Sources/Core/*.swift)
CLI := $(wildcard Sources/CLI/*.swift)
APPSRC := $(wildcard App/*.swift)
UI := $(shell find ui -type f ! -path 'ui/test/*')
UNIT := $(wildcard tests/unit/*.swift)
APP := build/Heat.app

build/heat: $(CORE) $(CLI)
	mkdir -p build
	swiftc -O -o build/heat $(CORE) $(CLI)

build/unit: $(CORE) $(UNIT)
	mkdir -p build
	swiftc -o build/unit $(CORE) $(UNIT)

# Heat.app: the window. The page (ui/, without its browser test) goes in Resources; the icon is drawn
# by the app itself; the bundle is signed ad hoc so macOS runs it as a whole.
$(APP): $(CORE) $(APPSRC) $(UI) packaging/Info.plist
	rm -rf $(APP) build/AppIcon.iconset
	mkdir -p $(APP)/Contents/MacOS $(APP)/Contents/Resources
	swiftc -O -o $(APP)/Contents/MacOS/Heat $(CORE) $(APPSRC)
	cp packaging/Info.plist $(APP)/Contents/Info.plist
	rsync -a --exclude test ui/ $(APP)/Contents/Resources/ui/
	$(APP)/Contents/MacOS/Heat --make-icon build/AppIcon.iconset
	iconutil -c icns -o $(APP)/Contents/Resources/AppIcon.icns build/AppIcon.iconset
	codesign --force --sign - $(APP)

app: $(APP)

unit: build/unit
	build/unit

# The bundle id in packaging/Info.plist, and whether an app with it is open.
HEAT_ID := local.heat-guard.app
running_heat = [ -n "$$(lsappinfo find bundleid=$(HEAT_ID) 2>/dev/null)" ]

# The window goes in first, so the guard never starts without it (and a failed copy stops the install).
# An open Heat.app is asked to quit first (as Cmd-Q would) rather than replaced under itself; if it is
# still open after 10 s, nothing is replaced.
install: build/heat $(APP)
	@if $(running_heat); then \
	  echo "Heat.app is open: asking it to quit before replacing it (open it again with: heat ui)"; \
	  osascript -e 'tell application id "$(HEAT_ID)" to quit' >/dev/null 2>&1 || true; \
	  for i in $$(seq 20); do $(running_heat) || break; sleep 0.5; done; \
	  if $(running_heat); then echo "Heat.app is still open; quit it and run make install again"; exit 1; fi; \
	fi
	mkdir -p "$(HOME)/Applications"
	rm -rf "$(HOME)/Applications/Heat.app.new"
	ditto $(APP) "$(HOME)/Applications/Heat.app.new"
	rm -rf "$(HOME)/Applications/Heat.app"
	mv "$(HOME)/Applications/Heat.app.new" "$(HOME)/Applications/Heat.app"
	build/heat install
	@echo "Heat.app is in ~/Applications (open it with: heat ui)"

uninstall: build/heat
	build/heat uninstall

test: unit build/heat
	tests/scenario.sh

# Heat.app end to end, off-screen, against its own throwaway guard, plus its power budgets (about
# three minutes).
apptest: $(APP) build/heat
	tests/app.sh

# The pictures in docs/media, rendered off-screen from the app's built-in demo data, so nothing of this
# Mac is shown. The drill GIF runs the drill's clock 3.5 times as fast.
MEDIA := docs/media
HEATAPP := $(APP)/Contents/MacOS/Heat
SHOT = $(HEATAPP) --demo --focused --width 1440 --snapshot

media: $(APP)
	mkdir -p $(MEDIA)
	$(SHOT) $(MEDIA)/flow.png --wait 4
	$(SHOT) $(MEDIA)/drill-ease.png --drill 27
	$(SHOT) $(MEDIA)/drill-pause.png --drill 41
	$(SHOT) $(MEDIA)/processes.png --tab processes
	$(SHOT) $(MEDIA)/history.png --tab history
	$(SHOT) $(MEDIA)/rules.png --tab rules
	$(HEATAPP) --demo --gif $(MEDIA)/drill.gif --seconds 8.5 --drill 17 --drill-speed 3.5

# A 15-second video of the whole drill (warm, slow, pause, cool, resume) for sharing: build/heat-flow.mp4.
clip: $(APP)
	$(HEATAPP) --demo --record build/heat-flow.mp4 --seconds 15 --drill 8 --drill-speed 4.4

clean:
	rm -rf build

.PHONY: app apptest unit install uninstall test media clip clean
