# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Standardized development and CI on Node 26, aligned Node typings, and removed
  redundant older-Node CI jobs. Compatible GitHub Actions updates are grouped.

## [1.3.0] — 2026-12-19

### Added

- Keyboard access to inline suggestions with **Alt+Shift+G** and **Esc**, and a
  scrolling example on the local demo page.
- A **Show changes** toggle for reading plain corrected text and a two-pane
  full-page editor on wider screens.
- Inline validation for language tags, word thresholds, and site lists.

### Changed

- Show the first inline suggestions before waiting for another uncached sentence.
  Keep cached results together and return complete text for manual corrections.
- Cancel outdated website and editor checks when the text changes, without
  cancelling another field's work or interrupting shared model initialization.
- Stream sentence chunks per pass, reuse segmenters and sentence-relative
  edits, and calculate edit distances only over the changed middle of the text.
- Map rich text by text node rather than character. Measure input suggestions
  against one isolated layout and skip scroll work for fields without marks.
- Share light, dark, high-contrast, and reduced-motion styles across the editor
  and Settings. Update download progress without rebuilding the entire model list.
- Run non-DOM tests in Node and verify that packaged extension entry points
  and shared styles are present and nonempty.
- Refreshed compatible development tools and transitive dependencies, and added
  regression coverage for HTML build errors and real Transformers chat templates.

### Fixed

- Resolved all npm audit advisories, including the critical `cross-spawn` and
  vulnerable CSS selector dependencies, without downgrading the HTML plugin.
- Keep valid short corrections such as “she go home” → “She goes home.” by
  counting word changes separately from case and punctuation. Preserve the
  spacing around independently applicable edits.
- Block remote metadata lookups during cache-only warmup and recognize missing
  model configuration, tokenizer files, or graphs as an incomplete download.
- Reject model rewrites that change numbers, email addresses, web links, or
  common English negatives. Recheck older saved results without losing drafts.
- Clip input underlines to the visible field, including wrapped and scrolled
  suggestions. Reject stale insertions and changes to newly protected editors.
- Skip sensitive autocomplete fields, defer checks during text composition,
  and resume checking a focused field when its field type or site is re-enabled.
- Keep right-click selections temporary, preserve selection whitespace, and
  prevent expanding an untouched popup from overwriting another window's draft.
- Stop cancelled model loads without trying other quantizations, release a
  deleted model's active session, and avoid invalidating completed downloads.
- Verify the actual subject-verb correction during setup and report empty model
  responses, cache errors, and clipboard failures instead of claiming success.

## [1.2.1] — 2026-10-04

### Changed

- Updated Transformers.js to 4.3, including its matched ONNX Runtime assets, and
  refreshed compatible development tools and transitive dependencies.
- Moved development to supported Node 22.22.2+, 24.15+, and 26+ releases, with
  Node 24 recommended and all three release lines covered by CI.
- Added weekly Dependabot updates, dependency auditing in CI, read-only workflow
  permissions, bounded job runtimes, and cancellation of superseded CI runs.
- Kept TypeScript on 6.0 while the lint stack does not yet support TypeScript 7.

### Fixed

- Inline checks discard delayed results when fields become sensitive, read-only,
  disabled, or detached, before reading their current text.
- Inline and right-click replacements now share guarded native-input editing,
  honor cancellation, and never overwrite changes made by page `beforeinput`
  handlers.
- Settings-storage failures remain fail-closed and now emit a diagnostic warning.
- Selection-correction notifications recover when the page removes their DOM
  and cancel old fade-out timers when a newer notification appears.
- Updated build metadata adapters for the new inference dependencies, preserving
  packaged worker/WASM URLs without leaking checkout paths. Added regression
  checks that reject unexpected upstream changes.
- Removed obsolete ONNX Runtime assets; the verified production build is now
  approximately 26.5 MiB instead of 35.7 MiB.

## [1.2.0] — 2026-08-25

### Added

- Semantic added/removed text in the built-in editor diff, including visible
  delete-only corrections.
- Adaptive cached-model warmup after browser restart and on editing intent,
  gated by recent use and browser idle state.
- A model update indicator and one-click migration for superseded local-model
  caches, without disrupting offline use.
- Regression coverage for ratio- and byte-based download progress, editor diff
  rendering, optimized model metadata, and cache-marker failures.

### Changed

- Automatic model selection now prefers a compatible completed cache, avoiding
  a new download when an already-ready model can provide corrections.
- Speculative startup/focus warmups are strictly offline, and inactive model
  sessions release their GPU/WASM memory after five minutes without grammar
  activity.
- Moved Qwen3.5 0.8B to its upstream-recommended optimized ONNX export while
  preserving the existing model preset, settings, and offline legacy caches
  until the replacement is downloaded.
- Refreshed the TypeScript, ESLint, Prettier, Vitest, Webpack, Chrome typing,
  and GitHub Actions toolchain to current compatible releases.
- Updated security-sensitive transitive dependencies; `npm audit` now reports
  no known vulnerabilities.

### Fixed

- Automatic model labels/onboarding now use real WebGPU capability and the
  cached-first selection policy, avoiding an unnecessary WebGPU-only download
  on WASM devices.
- Changing the onboarding model safely aborts superseded loads/downloads
  instead of hard-closing the runner and interrupting unrelated queued work.
- Onboarding cancellation is limited to speculative warmups; a model load
  already owned by a real grammar check is never dropped.
- Cancelling a load of already-cached weights no longer marks that model as a
  partial download.
- Question text is now framed as inert editing input and guarded
  deterministically, so Chrome AI answers are discarded instead of appearing
  as grammar suggestions.
- Chrome AI setup progress now handles both ratio-style and standard byte
  progress events and always stays within 0–100%.
- A failed model-cache completion marker no longer causes successfully loaded
  weights to be loaded repeatedly with every fallback quantization.

## [1.1.0] — 2026-07-22

### Added

- Durable local drafts for the built-in editor, including restored correction
  results and a responsive full-page editing mode.

### Changed

- Simplified local model selection to Qwen3.5 0.8B on WebGPU and Qwen3 0.6B
  on WASM, removing Qwen3 1.7B and FLAN-T5.
- Refined the popup and Settings UI with a quieter visual system, clearer
  editor states, denser responsive settings, and improved mobile layouts.
- Made the verified local model the fresh-install default; Automatic now skips
  Chrome AI unless it is already ready instead of logging a load failure.
- First-run setup now requires a successful grammar correction and activates
  content scripts in eligible tabs that were already open during installation.

### Fixed

- Long documents are now checked in bounded, cancelable passes instead of
  silently stopping after the first 60 sentence chunks.
- Popup draft writes are ordered and persisted by the service worker, preventing
  delayed edits from overwriting newer text.
- Concurrent right-click handoffs can no longer delete or replay a different
  selected-text correction.
- Disabling the extension clears cached sentence text immediately and prevents
  in-flight checks from repopulating it.
- Release verification now checks manifest assets, version parity, source-map
  exclusion, CSP safety, and accidental Node-only dependency bundling.

## [1.0.1] — 2026-07-15

### Added

- First-install onboarding that opens Settings and downloads the selected local
  model with visible progress, retries, and setup persistence.
- Device-specific model-cache completion markers and cleanup for interrupted or
  partial downloads.

### Changed

- Automatic acceleration now prefers a previously successful local backend and
  falls back without repeating setup downloads.
- Model download, deletion, retargeting, suspension, and cache cleanup now share
  coordinated lifecycle handling.

### Fixed

- Stale setup responses, rapid model/device changes, duplicate requests, and
  obsolete queued downloads can no longer complete or block the wrong target.
- Popup initialization, settings updates, Settings shortcuts, and retry failures
  now surface errors instead of producing unhandled promise rejections.
- Warmup and retry requests now report loading immediately instead of returning
  a stale idle status.

## [1.0.0] — 2026-07-12

### Added

- Runtime-message schema validation and sender-role authorization for content,
  popup, options, background, and offscreen contexts.
- Release-artifact verification for required files, ONNX Runtime references,
  checkout-path leaks, and package-size regressions.
- Third-party notices and license texts in production builds.
- Repository-wide formatting enforcement in local checks and CI, with stable LF
  line endings across platforms.
- Regression coverage for settings normalization, concurrent writes, selection
  targeting, offscreen creation, inference failures, and protected rich-editor
  content.
- Initial public release.
- On-device grammar, spelling, and punctuation correction with zero edited text
  leaving the browser.
- Chrome built-in AI (Prompt API / Gemini Nano) engine with automatic fallback
  to local Transformers.js models (Qwen3 0.6B / 1.7B, FLAN-T5 Base).
- WebGPU acceleration with a locally bundled WASM fallback.
- Inline wavy-underline highlights for `contenteditable`, `<textarea>`, and
  `<input>` fields using the CSS Custom Highlight API and positioned overlays.
- Hover/tap tooltip to accept or dismiss a suggestion.
- Built-in popup editor with an instant diff view and one-click copy.
- Right-click correction for selected text and configurable engines, models,
  acceleration, typing delay, fields, and per-site rules.

### Changed

- Model loading is demand-driven: installation, popup opening, and settings
  changes no longer initiate a large local-model download.
- Offscreen creation, shutdown, configuration, warmup, inference, and download
  work are serialized to avoid model races and overlapping memory use.
- The production extension is about 35.7 MiB instead of 74.5 MiB after removing
  unreferenced ONNX Runtime variants.
- Popup and options controls now expose complete keyboard, focus, live-region,
  progress, and reduced-motion behavior.
- Extension-page network access is restricted to local files and documented
  Hugging Face model hosts/CDNs.
- Site lists, locales, models, enums, and numeric settings are validated and
  canonicalized before use; concurrent settings updates are serialized.
- ESLint and Prettier were updated to their latest compatible patch releases.

### Fixed

- Model output cleanup no longer strips legitimate quotes, label-like text,
  literal think tags, or line-wrapped answers.
- Hallucination detection now counts inserted words and rejects expansions at
  the configured rewrite threshold.
- Invalid locales, unpunctuated lines, and oversized unspaced Unicode text no
  longer break or bypass sentence limits.
- Inference errors are surfaced instead of being reported as clean text;
  WebGPU-only mode no longer silently falls back to CPU, and lower-memory
  quantizations remain eligible after allocation failures.
- Selection corrections remain bound to the original field and range when
  focus moves or asynchronous requests resolve out of order.
- Rich-editor corrections cannot modify `contenteditable=false` tokens or
  hidden/non-rendered subtrees.
- Field corrections preserve selections, emit cancelable `beforeinput` and
  composed input events, remain visible in shadow-root editors, and revalidate
  field safety immediately before checking or applying.
- Popup corrections preserve leading and trailing whitespace, end insertions
  remain visible, and generic LRU eviction handles `undefined` keys correctly.
