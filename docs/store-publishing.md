# Store Publishing Guide (Chrome Web Store, Edge Add-ons, Microsoft Store)

## 1. Futbolpedia Scout Browser Extension (Chrome & Edge)

The Manifest V3 extension lives in `extension/` and uses the same package for Chrome Web Store and Microsoft Edge Add-ons.

### Local testing (unpacked)
1. Build the extension:
   ```bash
   npm run ext:build
   ```
2. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
3. Choose **Load unpacked** and select `extension/dist/`.
4. Test both entry points:
   - Click the Futbolpedia toolbar icon to open the side panel.
   - Highlight a player name on any webpage, right-click, and choose **Scout "<name>" on Futbolpedia**.

### Packaging for Chrome Web Store and Edge Add-ons
1. Verify `https://futbolpedia.org/privacy` is live on the deployed site.
2. Build and zip the release archive (contains only `extension/dist/`, never `.git`, `node_modules`, `.env`, or `CHROMEWEBSTORE.md`):
   ```bash
   npm run ext:pack
   ```
   This outputs `extension/futbolpedia-scout-v<version>.zip`.
3. Copy listing metadata, permission justifications, and privacy disclosures from `extension/CHROMEWEBSTORE.md` into the Chrome Web Store Developer Dashboard (and Microsoft Partner Center for Edge Add-ons).
4. Add at least one `1280x800` screenshot before submitting.

### Regenerating icons
If `public/favicon.svg` changes, regenerate both PWA and extension PNG icons with:
```bash
npx tsx scripts/generate-app-icons.ts
```

## 2. Futbolpedia Installable Web App (PWA & Microsoft Store)

`futbolpedia.org` ships with:
- Web app manifest: `public/manifest.webmanifest`
- App icons: `public/icons/icon-192.png`, `public/icons/icon-512.png`, `public/icons/icon-maskable-512.png`, `public/icons/apple-touch-icon.png`
- Service worker: `public/sw.js` (network-first navigation with `public/offline.html` fallback; immutable static asset caching; bypasses `/api/*`, `/gemini-api-proxy*`, `/og/*`)
- Privacy Policy: `https://futbolpedia.org/privacy`

### Packaging for the Microsoft Store
1. Deploy this branch to `https://futbolpedia.org/`.
2. Open [PWABuilder](https://www.pwabuilder.com/) and enter `https://futbolpedia.org/`.
3. Confirm the manifest, icons, and service worker checks pass.
4. Choose **Package for Stores → Windows**, fill in your Microsoft Partner Center Publisher ID and Publisher Display Name, and download the `.msixbundle`.
5. Upload the package in Microsoft Partner Center with `https://futbolpedia.org/privacy` as the Privacy Policy URL. Future web deploys to `futbolpedia.org` update the installed Windows app automatically.
