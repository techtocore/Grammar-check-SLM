# Grammar Check SLM

Grammar, spelling, and punctuation suggestions for Chromium browsers. Checks run on your
device, using a local Qwen model by default or Chrome's built-in AI when you choose it.
No account or correction server is required.

[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/lohelopgomgjmabihgmcdpnmckjpdbhd)
· [Privacy](PRIVACY.md) · [Release notes](CHANGELOG.md) · [MIT license](LICENSE)

## First use

1. Install the extension. On a fresh install, Settings opens and starts preparing the
   recommended local model. Keep the tab open through the download and test correction.
2. Focus a writing field and enter `She go to school every day.` Pause until an underline
   appears under **go**. The default threshold is three words and the typing delay is 900 ms.
3. Hover or tap the underline, or press **Alt+Shift+G** for the first visible suggestion.
   Choose **Replace**, **Insert**, **Remove**, or **Dismiss**. **Esc** closes the suggestion.

The first check after a model has been unloaded can take longer. If you keep typing,
the extension cancels the outdated check for that field. It filters out suggestions
that change numbers, email addresses, web links, or common English negatives such
as “not” and “never.” **No suggestions** means no edit passed the checks, not that
the text is guaranteed correct. Review changes before using them.

## Ways to check text

- **On websites:** Automatic checking works in text inputs, textareas, and rich-text
  editors. In longer fields, the first suggestions can appear while later sentences
  are still being checked. The extension skips password fields and fields marked with sensitive
  autocomplete tokens, such as one-time codes and payment card details.
- **From the context menu:** Select text and choose **Correct grammar of …**. An editable
  selection is corrected in place if the field and text still match. For read-only text,
  the popup opens a temporary selection. **Back to draft** restores your saved draft.
  When Chrome cannot open the popup, the page can offer a **Copy** button instead.
- **In the toolbar editor:** Paste or type text. Checks run after a pause, or press
  **Ctrl+Enter** (**⌘+Enter** on macOS). Turn off **Show changes** to see plain text.
  **Copy text** always copies the corrected version. **Use result** replaces the input.
  The expand button opens the same local draft in a full-page editor. **Clear** removes
  the saved draft and its result.

Under **Controls**, toggle automatic website checks globally or for the current site.
These switches do not disable the built-in editor or explicit context-menu requests.
In **Settings**, adjust the field types, minimum word count, delay, and language tag
(for example, `en-GB` or `fr`). The tag guides segmentation and Chrome AI language
selection; it does not translate text or guarantee support for a language.

Site rules apply to exact origins. Enter one URL per line, including the scheme and any
non-default port. `https://example.com/path` becomes `https://example.com`; subdomains
and `http://example.com` are separate. `file://` covers **all** permitted local files.
Invalid lists are not saved.

## Engines and model storage

| Engine          | How it works                                                                      |
| --------------- | --------------------------------------------------------------------------------- |
| Local (default) | Runs a downloaded Qwen model with Transformers.js and ONNX Runtime Web.           |
| Automatic       | Uses Chrome AI when already ready; otherwise uses the local model.                |
| Chrome AI       | Uses only Gemini Nano. Choose **Set up** in Settings if Chrome offers a download. |

**Recommended for this device** reuses a compatible completed download first. With no
usable cache, it selects Qwen3.5 0.8B (WebGPU required, about 1 GB) or Qwen3 0.6B
(WebGPU or CPU/WASM, about 550 MB). Changing acceleration can require different weights.
Use **Local models** to download, update, or delete these files. Chrome manages Gemini
Nano separately.

Startup and focus warmups use only cached models, without contacting the model host
even if a file is missing. After a restart, warmup can run while the browser is idle.
The runner releases memory after five minutes of inactivity once queued work finishes.
An actual check, including one on text already in a focused field, can download missing
model files again. Your writing is not part of these requests. See [Privacy](PRIVACY.md)
for local storage, permissions, and model-host details.

**If setup stalls:** Check the status in Settings. Retry a partial download, or delete
the partial files and download again. For GPU or memory errors, select **WASM only**
and the compatible Qwen3 model. If a website doesn't show suggestions, check its site
rule, field type, word threshold, and Chrome site permissions. Reload tabs that were
open during an extension update.

## Build and load locally

Use Node.js 24.15+ on the 24 release line recommended by `.nvmrc`. The project also
supports Node 22.22.2+ on the 22 line and Node 26+. Use Chromium 116 or later; Chrome
AI availability depends on the browser, device, and language.

```sh
npm ci
npm run build
```

1. Open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**.
2. Select the generated `build` directory. For development, use a separate browser
   profile to avoid duplicate suggestions from a store installation.
3. Open [the demo](test.html). For local files, enable **Allow access to file URLs**
   on the extension's details page. Alternatively, serve the checkout on loopback
   with `python -m http.server 8000 --bind 127.0.0.1` and open
   `http://127.0.0.1:8000/test.html`.

The demo includes rich-text formatting, a scrolling textarea, and a question. Check
that replacements preserve formatting, underlines stay inside the scrolled field,
and the model corrects rather than answers the question.

## Development

```sh
npm run dev          # Watch and rebuild; reload the unpacked extension after changes
npm run typecheck    # TypeScript, no emit
npm run lint         # ESLint
npm test             # Vitest unit and DOM suites, then Node build-loader tests
npm run format       # Format with Prettier
npm run check        # Formatting, types, lint, tests, production build and verification
```

The Manifest V3 [service worker](src/background/service-worker.ts) routes checks to an
[offscreen runner](src/offscreen/corrector.ts). The runner processes bounded batches of
sentence chunks, caches sentence-relative edits, and maps them to document offsets.
[Core logic](src/core) handles segmentation, word alignment, and rewrite detection.
[Content adapters](src/content/fields) map edits to rich-text ranges or a text-field
overlay without replacing page markup. [Popup](src/popup) and [Settings](src/options)
share [extension-page styles](public/ui.css) and [typed messages](src/shared/messages.ts).

CI checks Node 22, 24, and 26, including a dependency audit. Dependabot proposes weekly
updates. Keep Node typings aligned with `.nvmrc`. TypeScript 6 and `ts-loader` 9 are
the latest versions supported by the current lint stack; TypeScript 7 and `ts-loader`
10 require a compatible `typescript-eslint` release. The `renderkid` override keeps
the HTML plugin's error formatter on a patched CSS selector without downgrading the
plugin. When updating inference dependencies, check the [runtime notices](THIRD_PARTY_NOTICES.txt),
Webpack loaders, and [packaged assets](scripts/verify-build.mjs). For a release, keep
package and manifest versions in sync, run the checks, and zip the **contents** of
`build` with `manifest.json` at the archive root.
