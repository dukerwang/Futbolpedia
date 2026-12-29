/**
 * Minimal ambient declarations for the Manifest V3 Chrome Extension APIs used by Futbolpedia Scout.
 */
declare namespace chrome {
  namespace action {
    function setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
  }

  namespace sidePanel {
    function setPanelBehavior(behavior: { openPanelOnActionClick?: boolean }): Promise<void>;
    function open(options: { windowId?: number; tabId?: number }): Promise<void>;
  }

  namespace contextMenus {
    interface CreateProperties {
      id: string;
      title: string;
      contexts: string[];
    }
    interface OnClickData {
      menuItemId: string | number;
      selectionText?: string;
    }
    function removeAll(): Promise<void>;
    function create(createProperties: CreateProperties): number | string;
    const onClicked: {
      addListener(callback: (info: OnClickData, tab?: { id?: number; windowId?: number }) => void): void;
    };
  }

  namespace storage {
    interface StorageArea {
      get<T extends Record<string, unknown> = Record<string, unknown>>(
        keys?: string | string[] | Record<string, unknown> | null,
      ): Promise<T>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: StorageArea;
    const session: StorageArea;
  }

  namespace tabs {
    function create(createProperties: { url: string }): Promise<{ id?: number }>;
  }

  namespace runtime {
    function sendMessage<T = unknown>(message: unknown): Promise<T>;
    const onInstalled: {
      addListener(callback: (details: { reason: string }) => void): void;
    };
    const onStartup: {
      addListener(callback: () => void): void;
    };
    const onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: unknown,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
    };
  }
}
