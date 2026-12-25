# ETS2Telemetry: Product Concept

This file describes the product idea and how its features work. It is not a log.

**Changing this file.** Change it only when a feature is added or an existing feature's behavior changes. Edit the feature's description in place, in a few present-tense sentences. Do not add dates, task IDs, decisions, validation status or history: they belong in the PR description, the area's document in `docs/`, [DECISION-LOG.md](../DECISION-LOG.md) for owner decisions, and `docs/validation/` for real-game evidence. The earlier full concept and the dated design decisions are in [DESIGN-DECISIONS.md](../DESIGN-DECISIONS.md).

## Idea

**Yukon Union Telemetry** (technical name ETS2Telemetry) is a telemetry utility for **Euro Truck Simulator 2** and **American Truck Simulator**, made for the drivers of a virtual trucking company (VTC). It shows the essential driving data over the game, keeps a trip journal on its own, and records detailed samples for later analysis.

The current product is a local Windows x64 application. It works without an account or internet connection. The deployment-gated Dashboard integration sends recorded game-trip summaries to the existing VTC Dashboard for driver and company statistics, using its v1.0 API and a personal token. It uploads retained history and subsequent changes; it does not download or restore history into the application.

The owner knows React and TypeScript and is new to desktop development, so most of the product is TypeScript and React, and native code stays in one small game plugin.

## Principles

- **Official data only.** Telemetry comes from the official SCS Telemetry SDK through the project's own plugin. No game memory reads and no rendering hooks.
- **The game comes first.** The plugin only copies data in the game's callbacks and never waits for the application. A slow or missing application must not stall the game.
- **Honest data.** An unavailable value is never shown or stored as zero. Real time differs from game time, planned distance from driven distance, and expected income from actual revenue. Missing intervals are recorded as gaps, never filled in.
- **Real and test data never mix.** Simulated and replayed sources are marked as such and never written into the real history.
- **Out of the driver's way.** The overlay never takes focus or mouse input while driving. Closing the main window does not stop recording; leaving the application is an explicit action.
- **Local and private by default.** Trip summaries leave the computer only after the driver connects a Dashboard account and confirms the upload scope. Uninstall removes local data; uploaded records remain subject to Dashboard policies.

## Features

### Game connection and plugin setup

On launch the application finds ETS2 and ATS in the Steam libraries and silently installs or updates its plugin in each game's `bin/win_x64/plugins` folder. It does this only while the game is closed, verifies the copied file, never replaces a file it does not recognize and leaves other plugins alone. A game can be excluded, which removes the plugin from it, or pointed to a manual folder. A protected folder gets instructions for a manual copy. A Game plugin card shows each game's state, a connection diagnosis and an opt-in diagnostic bundle that is saved locally and never uploaded.

The plugin streams over local named pipes that only the current Windows user can open. By default the application waits for a game and connects automatically to the available ETS2 or ATS plugin, whether the application or game starts first. If both games are available before attachment, Live asks which to use. An attached session stays selected when another game appears; after it ends, discovery resumes.

### Live dashboard

The Live screen shows the connection state and every live telemetry field: speed and RPM gauges, gear, fuel or battery charge and range, the SDK average consumption, the current job (cargo, origin and destination, distance left, deadline, income, the next mandatory break), the truck and trailers, game time, the driver’s Rest State with a bed icon and the open trip's recording completeness. A value that stops updating becomes unavailable instead of staying frozen. While the game sends no current data (a pause counts as data), the screen shows an animated truck on the road with one line of text instead of the instruments; it switches only after the change has held for two seconds towards the dashboard and three towards the placeholder, so a loading game does not make it flicker. The dashboard and the overlay show the last non-zero average consumption through a zero for up to 10 seconds; history keeps what the game sent. Units follow a per-game profile, metric for ETS2 and US customary for ATS by default. Gears can be shown as automatic (1, 2, 3), manual range-splitter labels that follow the truck's gearbox layout (1L, 1H…), or crawler first (C, 1, 2…).

### Overlay

The overlay is a transparent window above the game in windowed or borderless fullscreen mode. It passes mouse clicks to the game, never takes focus, and hides when the game is paused, in menu, minimized, or another application is in front. It updates up to 20 times per second.

The driver chooses one of four layouts (Strip, the default, plus Card, Cluster and Minimal HUD) and which sections it shows, such as speed, gear, RPM, cruise control speed, the current speed limit, fuel, consumption, cargo, cargo damage, destination, distance left, deadline, income, game time, the time left until the next mandatory break and the driver’s Rest State. Rest State is enabled by default and uses the bed icon and remaining game time. Measurements round to whole units, route endpoints show only cities, the clock shows hours and minutes alongside the raw MP offset when the plugin carries it, and the delivery countdown omits "in" while retaining overdue warnings. Strip can use the game window's full available width with 16 DIP side margins at every scale; its background fits the visible content, and its text size determines how many rows it needs. In an explicit edit mode the driver moves and resizes it (50–300%). The background opacity and whether the overlay is shown at all are saved settings. Every layout includes a fixed Hard Mode indicator after the telemetry sections: active for passing current settings, not active (also when unknown), or lost for a legacy trip with an irreversible loss. The indicator is separate from a new trip's qualifying check ratio.

### Current track

An optional independent window shows the current Windows media item over the active game in windowed/borderless mode. Minimal shows title and artist; Full adds proportional artwork, album and a readable source name when recognized, and a bounded timeline. Its own saved position, background opacity and style are controlled from General settings, with a desktop preview while editing the position. The normal panel hides outside the game, during Alt+Tab and game minimization; paused media is labelled and progress freezes. Missing, stopped or failed media clears the panel. Automatic selection prefers playing sessions, while an explicit unavailable source never switches to another player. Media is read locally without accounts or listening-history storage.

### Trip recording

The application builds trips automatically from the game's job and delivery events and records them, with their events, gaps and one sample per real second of active driving, in a local SQLite database under `%LOCALAPPDATA%\ETS2Telemetry`. Pauses are recorded as events, not as repeated samples; free driving without a job is recorded too. Before the service can record, protocol 1.7 keeps up to five minutes of events in plugin memory within the shared queue limits. The service first saves game events and one-second readings in a bounded emergency journal outside SQLite. It transfers them to history in order and keeps entries until SQLite applies them. The journal can continue saving while SQLite is unavailable and resumes transferring on the next successful open.

A trip's outcome (delivered, cancelled, unknown) is kept separate from how completely it was recorded. A job with an unconfirmed start or lost recording coverage makes the trip partial. A proven start recovered on first attachment follows the short connection loss rule. A connection loss with less than a minute of driving and no lost event is not a loss of coverage: it stays a note in the trip's details. A game restart or a save load can retain a complete recording when the original start was observed and the save continues the recorded route, at most 100 km back; a load from farther back, or one with missing or conflicting evidence, stays partial. A matching verified profile and canonical job offer automatically continue one Journal entry across reconnects, game/application restarts and next-day save loads; missing or conflicting evidence keeps entries separate. A profile proof that arrives only after the delivery can still continue the trip within the same game session. Distance and fuel follow a trip across its recordings; a save rollback keeps only the retained progress, and a gap, truck change or transfer keeps the supported subtotal visible, the Journal labels it partial with its reasons and upload treats it as incomplete; a total that cannot be supported stays unavailable. History is never deleted automatically and survives updates.

### Journal and export

Cargo badges in the Journal reflect classifications captured from the installed base game and official DLC when the trip opened.

The Journal lists the recorded trips page by page with their count and recorded hours, and can be narrowed by game, game mode, job type, outcome and recording completeness or searched by cargo, city and company. Date, cargo and distance can be sorted across the full history; filter and sort changes restart at the first page. The list shows odometer distance and an estimated revenue value: expected job income less recorded fines, tolls, ferries, trains and cancellation penalty. The estimate remains visible for incomplete recordings and subtracts only known costs, using confirmed retained sections after a save rollback. Missing income or incompatible currencies give a dash; unknown charges and fuel costs are not deducted. Actual payout and planned distance remain in details. A trip's details lead with what a driver reads: the route, the site's qualification decision when there is one, four totals (distance, money, cargo mass and cargo damage), the cargo and its characteristics, the conditions, the money with each charge on request, the fuel or electrical energy used, and a short history; with site synchronization configured they also show the trip's upload state, which never means company acceptance. Planned and odometer distances, recorded time, Hard Mode evidence, a timeline of events with its gaps and refuels, speed and cargo damage charts for the current sample page in which gaps stay visible, completeness intervals and every recorded field are under a closed Technical details section. Mode badges in the list and details preserve the trip's opening evidence: TruckersMP, single-player or unknown. Module absence is shown as ordinary single-player; other weak results remain visibly unconfirmed, and differing later evidence marks the trip ambiguous without changing its opening mode or relabelling historical trips. Job market badges in the list and details name the trip's job type (cargo market, freight market, quick job or World of Trucks) and special transport, including trips recorded by earlier versions. A delivered trip's distance total is the game's own delivery distance with the odometer distance beside it; partial distance and fuel are labelled in details while the list keeps a separate recording completeness badge, and a closed trip whose profile is not yet confirmed shows that its profile check is pending, because it may still join an earlier one. A trip can be exported as versioned JSON, including matching connection diagnostics from retained logs, durable reasons when distance/fuel accounting loses its supported predecessor, and explicit limits when evidence is missing. The export is a copy for the driver's records and cannot be imported back. In staging builds, trips can be deleted individually from their details view after explicit confirmation.

### Hard Mode

Hard Mode checks whether the game's persisted profile settings meet thirteen realistic-driving rules. Advanced trailer coupling must be on, and truck and trailer stability must each be zero. The page shows every rule's state and the detected and required values. A delivered trip qualifies when at least 95% of its known scheduled checks pass, with all thirteen current rules required for each passing check. Unknown checks are counted separately and excluded from the ratio; the ratio can recover while the trip is open. Verified continuation preserves the accumulated checks across sessions. A profile that cannot be verified is shown as such, with a reason, separately from a failing rule and a missing game connection. Parking is checked through settings only. Historical audits retain their original qualification policy. Hard Mode reads files only and is not anti-cheat proof.

### Account and synchronization

Account & sync verifies a personal token, then asks the driver to confirm the exact Dashboard owner and all retained eligible game-trip summaries before upload. Existing owners remain attached to their trips. The page shows one connection card and one upload result counted in distinct trips, keeps the last complete totals through recounts and lists trips awaiting identity, held trips and queue pressure only when they occur; Journal badges require current material and durable receipt evidence. Upload is not company acceptance. When a deployment has no configured service origin, Account explains unavailable configuration and exposes no token controls or sync decorations. Local recording works throughout.

My qualification shows connected drivers their separate ETS2/ATS levels, credited progress and five server-owned requirements, retaining scoped snapshots through temporary outages. For an active trip, the application checks requirements at trip start, when the lead trailer is attached or replaced, when the game resumes from pause, and when the driver refreshes the page during play. The last applicable check stays visible between updates. The overlay shows the provisional qualification as a medal with QL in Strip or Qualification in the other layouts. The overlay and qualification page use current Hard Mode settings while the trip audit is pending. The Journal table shows the server result as an icon-only medal beside Hard Mode. Journal details retain final server assessment snapshots and previous explanations after corrections; upload receipts never imply qualification, company acceptance or promotion. These decorations do not change JSON exports or restore server history.

### Application

The application runs in the notification area as a single instance. Closing the main window hides it; recording and the overlay continue until the driver chooses Exit. It can start with Windows and shows its interface in English or Russian, in a light or dark theme that can follow the Windows setting. Game-provided names (cargo, cities, companies, trucks) are never translated.

### Installation, updates and uninstall

A Windows installer installs the application per user without administrator rights. The application checks its release channel for updates, verifies a signed manifest, and downloads and installs an update only when the driver clicks, and only while no game is running. Uninstalling removes the application, its plugin files and all local data. A separate staging channel installs beside the production one for testing.

## Supported environments

Windows x64, ETS2 and ATS, each in single-player and TruckersMP, in windowed and borderless fullscreen mode. Support for a combination is claimed only after a test in the real game. The built-in Convoy mode and exclusive fullscreen are not supported.

## Not in scope yet

- Dashboard deployment activation: enabling the configured service origins and verifying uploads against the existing company website. Accounts, company permissions and reports belong to the Dashboard; samples and raw event streams stay local. History download and restoration are outside the product scope.
- A geographic map: game coordinates are game-world coordinates, not latitude and longitude.
- Telemetry of other TruckersMP players, and screenshots that include the overlay.

## How it works

```text
ETS2 / ATS (single-player or TruckersMP)
    | official SCS Telemetry SDK callbacks
    v
Project C++17 plugin DLL  --local named pipes-->  native broker
                                                      |
Electron main (windows, tray, supervision)  <--  telemetry service (utilityProcess)
    |-- main window (React, sandboxed)               `-- storage worker --> SQLite
    `-- overlay window (React, sandboxed)
```

The plugin serves live snapshots and durable gameplay events over a versioned protocol. The telemetry service validates them, builds the live view and trips, and saves history through its storage worker. Electron main owns the windows and passes the renderers only validated, formatted data through a narrow preload API; the renderers have no Node.js or file access. Details are in `docs/`: protocols in [docs/protocol](protocol), trips in [docs/trips.md](trips.md), storage in [docs/storage.md](storage.md), the overlay in [docs/minimal-overlay.md](minimal-overlay.md), and installation in [docs/user-guide.md](user-guide.md).
