# Privacy Policy — Grammar Check SLM

**Last updated: December 19, 2026**

Grammar Check SLM ("the extension") is a privacy-first browser extension that
checks and corrects grammar, spelling, and punctuation **entirely on your own
device**. This policy explains, in plain language, exactly what the extension
does and does not do with your data.

## Summary

- **We do not collect any data.** The developer has no servers and receives
  nothing from you.
- **Your text never leaves your device for correction.** All grammar checking
  runs locally in your browser using either Chrome's built-in AI (Gemini Nano)
  or a local model (Transformers.js) via WebGPU/WASM.
- **No analytics, no tracking, no telemetry, no advertising, no cookies.**
- **No accounts, no sign-in.**

## What data the extension processes

### Text you are editing

When automatic checking is enabled for a site, the extension reads the text in
eligible fields you focus (rich-text editors, `<textarea>`, and text `<input>`
elements), including text already present in the field. It skips password,
disabled, and read-only fields, and text controls marked for password,
one-time-code, or payment card autofill. These checks depend on how a page
labels its fields. Use site rules or pause website checks if you do not want
the extension to read a particular site's writing fields.

The extension processes this text **only in memory, on your device**. It
passes the text to an on-device language model to produce corrections.
Text read from website fields is:

- **Never** sent to the developer.
- **Never** sent to any third-party server for correction.
- **Never** stored persistently by automatic website checking. The page script
  keeps temporary field and suggestion data for displaying and applying edits.
  A bounded in-memory cache in the model runner avoids re-checking unchanged
  sentences. The runner does not cache partial responses from interrupted checks.
  The cache is cleared when checking is disabled, the model or language changes,
  or the runner is released.

### Text selected from the context menu

Choosing **Correct grammar of …** explicitly checks the selection even when
automatic website checks are off. The extension can replace text in an editable
field on the page. Like any text you enter on a website, changes in that field
are visible to the site.

For a read-only selection, the extension can use `chrome.storage.session` to
pass the selected text to the popup. This is in-memory browser session storage,
not the saved editor draft. The popup removes handoffs when it reads them and
ignores ones older than 15 seconds. A handoff not picked up by the popup can
remain in session storage until the next pickup or the end of the browser
session. Temporary selections and their results do not overwrite your draft.

### Built-in editor drafts

Text that you deliberately type or paste into the extension's built-in editor
is automatically saved in `chrome.storage.local`, together with its matching
correction result when available. This prevents an accidental popup dismissal
from losing your work and lets the popup and full-page editor resume the same
draft. The draft:

- Stays only on this device and is never synced or transmitted.
- Is replaced as you continue editing.
- Is cleared when you click **Clear** in the editor or uninstall the extension.
  Clearing retains ordering metadata, not the draft text, so late writes cannot
  restore an older draft.

### Settings

Your preferences (enabled state, chosen engine/model, typing delay, per-site
allow/deny lists, and field toggles) are stored **locally** on your device using
`chrome.storage.local`. They are not transmitted anywhere and are not synced to
any account. A local flag records whether first-time setup still needs to finish.
The extension also stores one local timestamp, normally updated at most once
per hour, indicating when grammar checking was last used. It contains no page,
text, or site information and is used only to decide whether a cached model
should be prepared during a future browser-idle window.

### Downloaded model files

On first installation, Settings starts downloading the recommended local model
from the **Hugging Face** model hub (`huggingface.co` and its CDN). The extension
caches model files and completion markers locally for offline use. Startup and
focus warmups do not contact the model host, even to check for missing files.
Choosing a different model or acceleration mode, updating a model, or running
an actual check after files have been removed may require another download.
That includes automatic checks of text already present in a focused field.
Model requests **never include the text you are editing**.

As with any file download, the model host receives standard connection metadata
such as your IP address and browser user agent. It does not receive text you are
editing. Hugging Face's handling of that request is governed by its privacy
policy: <https://huggingface.co/privacy>. Chrome may separately download and
manage Gemini Nano when you choose its one-time setup; that download is handled
by the browser, not by this extension.

### Clipboard

The extension writes text to your clipboard **only when you press a copy
button**. It never reads your clipboard.

## Permissions and why they are needed

- **`storage` / `unlimitedStorage`** — save your settings and cache downloaded
  model files locally (models can be several hundred megabytes).
- **`alarms`** — reliably release an inactive model runner and schedule a
  cache-only readiness check after browser restart.
- **`idle`** — delay optional startup preparation until Chrome reports that the
  browser is idle, avoiding competition with active browsing. The extension
  receives only the current `active`, `idle`, or `locked` state and stores no
  idle history.
- **`offscreen`** — run the local language model in a hidden document, which is
  required to use WebGPU/WASM from a Manifest V3 extension.
- **`contextMenus`** — provide the right-click "Correct grammar of…" action and
  the per-site toggle.
- **`scripting`** — activate the bundled content script in eligible tabs that
  were already open when first-time setup finishes.
- **`activeTab`** — read the current tab's address in the popup so it can show
  and toggle checking for the site you are on.
- **`clipboardWrite`** — copy corrected text to your clipboard when you ask.
- **Host access (`<all_urls>`)** — a grammar checker must be able to run in the
  text fields on the pages where you write. You can restrict this at any time in
  Settings using the allow-list / deny-list, or disable the extension per site.

## Data sharing and selling

We do **not** sell, rent, share, or transfer any user data to anyone. We do not
have access to your data in the first place.

## Children's privacy

The extension does not knowingly collect any information from anyone, including
children.

## Changes to this policy

If this policy changes, the updated version will be published in the extension's
repository and the "Last updated" date above will be revised.

## Contact

Questions about this policy or the extension can be raised via the project's
issue tracker: <https://github.com/techtocore/Grammar-check-SLM/issues>.
