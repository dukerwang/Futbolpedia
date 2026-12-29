import { cleanSelectionText } from './matching';
import { setPendingLookup } from './storage';
import type { ExtensionMessage } from './types';

/**
 * Manifest V3 background service worker for Futbolpedia Scout.
 * Strictly stateless: persists pending lookups in `chrome.storage.session` so restarts
 * never lose a right-click scout action.
 */

const CONTEXT_MENU_ID = 'futbolpedia-scout-selection';

async function configureSidePanelBehavior(): Promise<void> {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.error('[futbolpedia-ext] sidePanel.setPanelBehavior failed:', err);
  }
}

async function registerContextMenus(): Promise<void> {
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: 'Scout "%s" on Futbolpedia',
      contexts: ['selection'],
    });
  } catch (err) {
    console.error('[futbolpedia-ext] contextMenus setup failed:', err);
  }
}

async function clearBadge(): Promise<void> {
  try {
    await chrome.action.setBadgeText({ text: '' });
  } catch {
    // Non-fatal.
  }
}

async function showBadgeFeedback(): Promise<void> {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#059669' });
    await chrome.action.setBadgeText({ text: '•' });
  } catch {
    // Non-fatal.
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await configureSidePanelBehavior();
    await registerContextMenus();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void configureSidePanelBehavior();
});

// Configure immediately when the service worker wakes up.
void configureSidePanelBehavior();

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;

  const query = cleanSelectionText(info.selectionText ?? '');
  if (!query) return;

  // Open the side panel immediately inside the user-gesture turn before any await.
  const openPromise =
    typeof tab?.windowId === 'number'
      ? chrome.sidePanel.open({ windowId: tab.windowId })
      : typeof tab?.id === 'number'
        ? chrome.sidePanel.open({ tabId: tab.id })
        : Promise.resolve();

  void (async () => {
    await showBadgeFeedback();
    await setPendingLookup(query);
    try {
      await openPromise;
    } catch (err) {
      console.error('[futbolpedia-ext] sidePanel.open failed:', err);
    }
    try {
      const msg: ExtensionMessage = { type: 'SCOUT_SELECTION', query };
      await chrome.runtime.sendMessage(msg);
    } catch {
      // Side panel may still be mounting; it consumes pendingLookup from storage.session on load.
    }
  })();
});

chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
  const msg = rawMessage as ExtensionMessage | undefined;
  if (msg?.type === 'CLEAR_BADGE') {
    void (async () => {
      await clearBadge();
      sendResponse({ ok: true });
    })();
    return true;
  }
  return false;
});
