# Changelog

Earlier releases were not recorded here.

## Unreleased

## 0.7.7 — 2026-12-17

- White Lotus and Chrysanthemum updates and repairs keep your context size and context unlock setting. New installs still start at 50,000 tokens.

## 0.7.6 — 2026-12-17

- Choose a TauriTavern Model Only entry under Sidecar Generation for separate tracker updates and Plum Blossom scene analysis.

## 0.7.5 — 2026-12-17

- Updated the bundled White Lotus preset to 4.3.2. The Status Board and Relationship Tracker prompts now exclude the player by name while keeping other characters' attitudes toward the player.

## 0.7.4 — 2026-12-17

- Fixed the gap above the White Lotus sidebar when the top bar fits beside it. The panel moves down only when the toolbar or its controls overlap it, including in Full Bleed. It also respects the device safe area.

## 0.7.3 — 2026-12-17

### Presets and controls

- The panel header and floating button now show the flower of the active preset. Unrecognized presets use the lotus.
- Recognize Chrysanthemum by its identity tag or the original three prompt IDs. Tagged copies expose only the controls present in their prompt order.
- Refined the panel title and preset menu with a lotus icon, aligned versions, a selection checkmark and keyboard navigation. Compatible Chrysanthemum copies appear under Verse or Other using their saved names.
- Bundled Chrysanthemum 3.0.0 with neutral samplers and no provider or model selections. Install it from the panel title menu, including alongside 2.0.0. Existing standalone 3.0.0 imports are recognized.
- Added Chat Completion controls for Chrysanthemum 2.0.0 and 3.0.0. Each version uses its own prompt order and payload count.
- Updated bundled White Lotus to 4.3.1 with revised writing instructions, consistent tracker examples, and narrator-aware pre-writing checks. The bundled sampler and module defaults are unchanged.

### Generation and fixes

- Bound tracker requests to their starting chat, message and swipe. Saved profile failures stop without retrying on another connection. Newer inline tags take precedence over old manual results.
- Fixed Kimi ordering and Continue placement in Text Completion. Layout now follows prompt IDs. The payload estimate flags unmatched instructions.
- Made User Autonomy follow Narrator, linked Hyper-Mode to Brainstorm, and hid unused Chat Completion controls in text mode. Improved overlay cleanup, preset drawer suspension and token counting.
- Added opt-in White Lotus support for SillyTavern Text Completion using the same bundled preset, including module controls, samplers, tracker context and payload estimates.
- Run Trackers now works as a one-time request with any enabled tracker, even when separate generation is off.
- Fixed full-width top bars covering the White Lotus and Plum Blossom panel header, including the Settings button.
- Added an MIT license and started tracking project changes in this changelog.
