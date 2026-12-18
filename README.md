<p align="center">
  <br>
  <em>small by default · pretty if desired · modular when needed · prose-first always</em>
  <br><br>
</p>

# White Lotus 

A SillyTavern companion for *White Lotus*, *Plum Blossom* and *Chrysanthemum*.

`Bundled presets: White Lotus [4.3.2] · Plum Blossom [1.1.0] · Chrysanthemum [3.0.0]`

All three presets work standalone. The extension puts their controls in a sidebar.

Click the flower button in the upper-right corner on desktop to open the sidebar.

## Features

**Module Toggles** — Flip preset prompt blocks on and off from the sidebar: tweaks, fixes, tools, trackers, NSFW styles, genre overlays, narrator modes, length presets, and diction styles. Changes apply immediately to the prompt order. Matching switches in SillyTavern's Prompt Manager are read-only while the preset is active so the two interfaces cannot drift out of sync.

**Preset Mode Switcher** — Click the title to choose a preset or open its installation controls. The panel remembers its current view when an unrelated preset is active.

**Plum Blossom Choose Controls** — PB’s complete Choose block is available in the sidebar, including permissions, narration, narrator, NSFW and violence styles, model fixes, analysis, length, POV, and tense. The preset prompt order remains the source of truth.

**Separate Scene Analysis** — Optionally run Plum Blossom’s native `<analyze>` report as an awaited sidecar after narration. Choose every message, every N messages, or manual only. The result is attached to the exact message and swipe before SillyTavern’s normal save finishes. Running it again replaces that swipe's prior report, and the prior report is excluded from the new analysis request.

**Plum Blossom Inspector** — Always available while PB is active. Inspect accepted state, pending candidates, progress gates, raw variables, and the current `<analyze>` block without adding a debug readout to the model prompt. Its Actions tab can re-run Establishment, rebuild Focus or Relationship tracking, reset all PB state, or permanently remove `<analyze>` blocks from every stored chat swipe.

**Sampler Presets** — Switch between tuned sampler configurations for different models (GLM, Kimi, Deepseek, Gemma, and custom/community sets). The sampler dropdown stays enabled even when you're using a different preset — it's useful for any setup.

**Separate Tracker Generation** — Offload tracker evaluation (Status Board, Temporal, Relationships) to a dedicated LLM call instead of running inline. Choose a different model via Connection Manager, set auto-run frequency (every message, every N messages, or manual only), and configure scan depth and generation parameters. Tracker data is stored in chat metadata and displayed as overlays — it never touches message content.

**Custom Trackers** — Available for White Lotus tracker generation. Plum Blossom custom trackers are intentionally deferred while its native analysis sidecar is stabilized.

**Last Payload Counter** — The panel footer shows the tokenized preset size from the last story request. White Lotus is broken down by module category. Plum Blossom is measured after macro expansion and split into Constant, Conditional or mixed, and Analysis blocks. Native Analysis is included in the story total; when separate scene analysis is enabled, the equivalent expanded instruction block appears on its own row outside the story total. Sidecar wrapper text, copied conversation, and card context are deliberately excluded from that row. An asterisk means the corresponding value is stale.

## Installation

Use SillyTavern's built-in extension installer:

```
https://github.com/mokimoko/SillyTavern-WhiteLotus
```

For Chat Completion, install or update White Lotus, Plum Blossom and Chrysanthemum from the extension panel. Sampler presets work with any active preset.

White Lotus and Chrysanthemum start at 50,000 tokens on a fresh install. Updates and repairs keep the context size and unlock setting of the preset being replaced. If that preset is active, the installer uses your current settings even if you haven’t saved them yet.

## Chrysanthemum with Chat Completion

The panel header and floating button show the flower of the active preset. UI Bedazzler mirrors it on the side button. Renamed copies inherit the flower when the extension recognizes their preset family.

Chrysanthemum copies can retain the bundled `extensions.mokimoko_preset` identity with ID `chrysanthemum`, version and schema. Untagged copies need the original Reset Variables, Contract and Turn Start IDs in both their prompts and their active order.

Select Chat Completion and click the panel title. Choose **Chrysanthemum**, then click **Install Preset**. If you have only 2.0.0, select it and click **Install 3.0.0**. The extension installs the new version separately. Switch between them from the panel title.

The bundle uses temperature 1, Top P 1, Top K 0, Min P 0 and neutral penalties. It leaves your connection and model selection alone. Existing standalone 3.0.0 imports are recognized without installing another copy.

Choose Short, Average, Long or Flexible and toggle NSFW On, Write for User, Guidance or Jailbreak. Version 3 also offers Bad Bad Stop. The sidebar reads the active prompt order. Save the preset in SillyTavern to keep changes across preset switches. Samplers and the last payload count are available. White Lotus trackers and Plum Blossom analysis stay off.

## White Lotus with Text Completion

1. Select **Text Completion** in SillyTavern and set up the connection, context template and instruct format for your model.
2. Open the lotus sidebar and turn on **Use White Lotus for Text Completion**. This stays on for all Text Completion chats until you switch it off. No separate White Lotus import is needed.
3. Choose your modules and send a message. **Last preset payload** estimates the tokens used by White Lotus instructions in the story request. It excludes your card, history, tracker state and separate tracker requests.
4. Enable a tracker and click **Run Trackers** for a one-time request. For automatic updates, go to **⚙ → Tracker Generation**, turn on **Use separate generation** and choose an Auto-run interval.

White Lotus reads the same preset bundled with the extension. Module choices are shared with Chat Completion. Sampler selections are separate. Edits made directly to a Chat Completion preset in Prompt Manager do not transfer.

Your Text Completion template supplies the character, persona, lore, examples and history. For best placement, keep `{{anchorBefore}}` and `{{anchorAfter}}` in the context template. Avoid duplicating White Lotus in your system prompt. Plum Blossom and Chrysanthemum require Chat Completion. In Text Completion, Kimi Wrangling uses one labeled exchange to preserve the request and answer order.

## Chat Completion usage

1. Click the flower icon (top-right) to open the sidebar
2. Click the panel title to switch presets
3. Toggle modules or PB Choose options — changes are live in the active preset
4. Configure tracker or analysis sidecars through the ⚙ settings view
5. Pin the panel open with the thumbtack if you want it to stay while you chat

### White Lotus controls

Narrator determines who controls the player persona. Storyteller can write for the player. Character and Omniscient leave the persona to the player. Enable Brainstorm to use Hyper-Mode.

Run Trackers and automatic updates use the selected connection. A saved profile failure stops the run. Choose Current model explicitly to use that connection. Switching chats or swipes discards outdated results. Inline trackers use the story response and any enabled formatting regexes. Separate runs use overlays.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
