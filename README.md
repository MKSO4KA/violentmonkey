# Violentmonkey

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/jinjaccalgkegednnccohejagnlnfdag.svg)](https://chrome.google.com/webstore/detail/violentmonkey/jinjaccalgkegednnccohejagnlnfdag)
[![Firefox Add-ons](https://img.shields.io/amo/v/violentmonkey.svg)](https://addons.mozilla.org/firefox/addon/violentmonkey)
[![Microsoft Edge Add-on](https://img.shields.io/badge/dynamic/json?label=microsoft%20edge%20add-on&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Feeagobfjdenkkddmbclomhiblgggliao)](https://microsoftedge.microsoft.com/addons/detail/eeagobfjdenkkddmbclomhiblgggliao)

Violentmonkey provides userscripts support for browsers.
It works on browsers with [WebExtensions](https://developer.mozilla.org/en-US/Add-ons/WebExtensions) support.

More details can be found [here](https://violentmonkey.github.io/).

Join our Discord server:

[![Discord](https://img.shields.io/discord/995346102003965952?label=discord&logo=discord&logoColor=white&style=for-the-badge)](https://discord.gg/XHtUNSm6Xc)

## Automated Builds for Testers

* [CI workflows](https://github.com/violentmonkey/violentmonkey/actions/workflows/ci.yml) (only for signed-in github.com users)
* [nightly.link latest](https://nightly.link/violentmonkey/violentmonkey/workflows/ci/master?preview) (to download any other build replace `github.com` with `nightly.link` in the artifact URL)

A test build is generated automatically for changes between beta releases. It can be installed as an unpacked extension in Chrome and Chromium-based browsers or as a temporary extension in Firefox. It's likely to have bugs so do an export in Violentmonkey settings first. This zip is available only if you're logged-in on GitHub site. Open an entry in the [CI workflows](https://github.com/violentmonkey/violentmonkey/actions/workflows/ci.yml) table and click the `Violentmonkey-...` link at the bottom to download it.

## Workflows

### Development

Install [Node.js](https://nodejs.org/) and PNPM.
The version of Node.js should match `"node"` key in `package.json`.

``` sh
# Install dependencies
$ pnpm ci

# Watch and compile
$ pnpm dev
```

Then load the extension from 'dist/'.

### Test + lint

``` sh
$ pnpm run ci
```

### Build

To release a new version, we must build the assets and upload them to web stores.

``` sh
# Build for normal releases
$ pnpm build

# Build for self-hosted release that has an update_url
$ pnpm build:selfHosted
```

### Release

See [RELEASE](RELEASE.md) for the release flow.

## Related Projects

- [Violentmonkey for Opera Presto](https://github.com/violentmonkey/violentmonkey-oex)
- [Violentmonkey for Maxthon](https://github.com/violentmonkey/violentmonkey-mx)

## Meta keys this fork does not support

`@noinactiveframes` is accepted by the metablock parser and then ignored: nothing in this fork reads
it. The name promises "do not run in a frame that is not active", and a document cannot answer that
about itself: `document.visibilityState` reports the top page, `IntersectionObserver` inside a frame
measures against the frame's own viewport, and the frame element itself lives in the parent, which
is another origin more often than not. Ignoring the key is therefore the deliberate choice; a script
that relies on it runs in every frame that its `@match`/`@include` cover, which is what
Violentmonkey upstream does as well.

Note on provenance: this key is not in Violentmonkey upstream, and no browser documentation for it
could be verified from the stand (the Tampermonkey documentation page is rendered by script and the
public search engines returned nothing for the name). It is honoured here as "recognized, not
implemented" rather than as a documented feature with a known meaning.

What the engine *does* expose is tab-level state — `tab.active`, `tab.hidden`, `tab.frozen`,
`tab.discarded`, `tabs.onActivated`/`onUpdated`, and in the document `visibilitychange`,
`freeze`/`resume`, `document.wasDiscarded`, `document.prerendering`. Those describe the tab, not a
frame, so they cannot answer the key's question. They also cannot be used to *skip* the injection:
a document is injected once, so a script dropped for a hidden tab would never run even after the tab
was opened. The workable variant is to *defer* such a script and deliver it when the tab becomes
active — the content script already accepts a later batch (`InjectionFeedback`), so this needs no
protocol change — but that is a different promise than the key's name, so it is not done silently.

The one related key that *is* implemented is `@noframes`: its `custom.noframes` flag is passed to
the content script, so such a script runs in the top document only.
