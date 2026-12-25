# Chrome Web Store Listing — Futbolpedia Scout

> Last Updated: 2026-12-25

## Store Listing

**Extension Name** [REQUIRED]
Futbolpedia Scout

**Short Description** [REQUIRED]
Look up Futbolpedia football scouting dossiers and all-era player ratings from any webpage in your browser's side panel.

**Detailed Description** [REQUIRED]
Futbolpedia Scout brings Futbolpedia's all-era football scouting dossiers into your browser's side panel so you can check player ratings while reading articles, transfer news, match threads, or fantasy football pages.

Key features:
Highlight any player's name on any webpage, right-click, and select "Scout on Futbolpedia" to open their scouting dossier beside the page you are reading.
Search published Futbolpedia player dossiers by name, club, position, or archetype.
Compare multiple published editions of the same player (Current Form, Prime, Era, and Season cards) on one calibrated 1–99 all-era scale.
Inspect Overall and Potential ratings, scout profile, signature strengths, weaknesses, and full 25-attribute breakdowns (or 7 goalkeeper attributes).
Jump straight to the full interactive dossier or prefill Scout on futbolpedia.org to rate a new player or start a debate with the football analyst.

How to use it:
1. Click the Futbolpedia toolbar icon to open the Scout Desk side panel at any time.
2. Search for any published player, or highlight a player's name on any site and right-click "Scout on Futbolpedia".
3. Review the dossier in the side panel, switch between Current and Prime editions when available, or click through to futbolpedia.org for full analysis and new ratings.

Privacy:
Futbolpedia Scout never reads webpages automatically, never injects scripts into pages you visit, and never collects your browsing history. It only contacts futbolpedia.org to fetch published scouting cards when you open the side panel or search for a player.

Support and website:
https://futbolpedia.org/

**Category** [REQUIRED]
Sports

**Single Purpose** [REQUIRED]
Look up Futbolpedia football player scouting dossiers and ratings from any webpage in the browser side panel.

**Primary Language** [REQUIRED]
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `extension/icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 PNG | ✅ Ready | `extension/store-assets/screenshot-1-dossier.png` |
| Screenshot 2 [RECOMMENDED] | 1280×800 PNG | ✅ Ready | `extension/store-assets/screenshot-2-context-menu.png` |
| Screenshot 3 [RECOMMENDED] | 1280×800 PNG | ✅ Ready | `extension/store-assets/screenshot-3-editions-dark.png` |
| Small Promo Tile [RECOMMENDED] | 440×280 PNG | ✅ Ready | `extension/store-assets/promo-small-440x280.png` |
| Marquee Promo Tile | 1400×560 | ⬜ Optional | |

### Screenshot Notes
- Screenshot 1: Football article or Transfermarkt/Wikipedia page with the Futbolpedia Scout side panel open beside it showing a full player dossier (Overall, Potential, edition pill, strengths, weaknesses, and attributes).
- Screenshot 2: Right-clicking a highlighted player name on a webpage showing the "Scout … on Futbolpedia" context menu item.
- Screenshot 3: Side panel search view showing instant filtering, recent lookups, and version switching (Current Form vs Prime).

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `sidePanel` | permissions | Opens and displays the Futbolpedia Scout dossier viewer in the browser's side panel alongside the webpage the user is reading. |
| `contextMenus` | permissions | Adds the right-click "Scout \"%s\" on Futbolpedia" menu item when the user highlights a player's name on a webpage. |
| `storage` | permissions | Caches the published player dossier directory and the user's recent player lookups locally on the device so the side panel opens immediately and works smoothly across sessions. |
| `https://futbolpedia.org/*` | host_permissions | Fetches Futbolpedia's public, read-only published player card directory (`/api/cards`) and individual card breakdowns (`/api/cards/card`) directly from futbolpedia.org. No other websites are accessed. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | N/A | No |
| Health info | No | No | N/A | No |
| Financial info | No | No | N/A | No |
| Authentication info | No | No | N/A | No |
| Personal communications | No | No | N/A | No |
| Location | No | No | N/A | No |
| Web history | No | No | N/A | No |
| User activity | No | No | N/A | No |
| Website content | No | No | N/A | No |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
https://futbolpedia.org/privacy

## Distribution

**Visibility**: Public
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]
Futbolpedia

**Contact Email** [REQUIRED]
<!-- Fill in your Chrome Web Store developer contact email before submission. -->

**Support URL / Email** [RECOMMENDED]
https://futbolpedia.org/

**Homepage URL** [RECOMMENDED]
https://futbolpedia.org/

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 1.0.0 | 2026-12-25 | Initial release: Side Panel dossier browser, right-click highlighted player lookup, edition switcher, full attribute breakdown, and handoff to futbolpedia.org. | Draft |

## Review Notes

### Known Issues / Limitations
- Only players with a published card on futbolpedia.org appear directly inside the side panel. Selecting a player without a card offers a one-click handoff to `https://futbolpedia.org/#/scout?name=...` to generate a rating on the web app.
- No content scripts or broad host permissions are used; the extension only receives selected text when the user explicitly clicks the context menu item.
