import { Socket } from "socket.io-client";
import { getSyncableElements } from ".";
import { SAVE_TO_BACKEND_INTERVAL_MS } from "../app_constants";
import {
  MIME_TYPES,
  getSceneVersion,
  restoreElements,
} from "../../packages/excalidraw";
import {
  AppState,
  BinaryFileData,
  BinaryFileMetadata,
  DataURL,
} from "../../packages/excalidraw/types";
import {
  ExcalidrawElement,
  FileId,
} from "../../packages/excalidraw/element/types";
import { PRECEDING_ELEMENT_KEY } from "../../packages/excalidraw/constants";
import { decompressData } from "../../packages/excalidraw/data/encode";
import { getDefaultAppState } from "../../packages/excalidraw/appState";
import {
  getAllowedParentOrigins,
  isAllowedParentOrigin,
} from "../embed/parentMessaging";
import Portal from "../collab/Portal";
import {
  BroadcastedExcalidrawElement,
  ElementVersion,
  getMissingElements,
  isSameVersion,
  reconcileElements,
} from "../collab/reconciliation";
import * as Sentry from "@sentry/browser";

export const encryptElements = async (
  elements: readonly ExcalidrawElement[],
): Promise<any> => {
  return JSON.stringify(elements);
};

type StoredVersion = ElementVersion &
  Pick<ExcalidrawElement, "id" | "isDeleted">;
type StoredVersions = Map<ExcalidrawElement["id"], StoredVersion>;
type SceneVersions = Map<ExcalidrawElement["id"], number>;

/** What storage has, as this client last saw it. */
const storedVersionsCache = new WeakMap<Socket, StoredVersions>();
/** The newest version of everything this client has had in its scene. */
const sceneVersionsCache = new WeakMap<Socket, SceneVersions>();
/** The last save that left storage up to date, by the order of their start. */
const lastSaveCache = new WeakMap<Socket, number>();
let startedSaves = 0;

const getVersions = (elements: readonly ExcalidrawElement[]): StoredVersions =>
  new Map(
    elements.map(({ id, version, versionNonce, isDeleted }) => [
      id,
      { id, version, versionNonce, isDeleted },
    ]),
  );

const hasVersions = (
  versions: StoredVersions,
  elements: readonly ExcalidrawElement[],
) =>
  elements.every((element) => isSameVersion(versions.get(element.id), element));

export const rememberSceneElements = (
  socket: Socket,
  elements: readonly ExcalidrawElement[],
) => {
  const versions: SceneVersions = sceneVersionsCache.get(socket) || new Map();
  for (const { id, version } of elements) {
    versions.set(id, Math.max(version, versions.get(id) || 0));
  }
  sceneVersionsCache.set(socket, versions);
};

/**
 * Whether this client had an element from storage in its scene and left it
 * behind: by cancelling an unfinished arrow, or by opening a file, which may
 * also bring an older version back. A deletion stays in storage, for the
 * clients that still have the element.
 */
const isLeftBehind = (
  { id, version, isDeleted }: StoredVersion,
  elements: StoredVersions,
  sceneVersions: SceneVersions | undefined,
) => {
  const local = elements.get(id);
  return (
    (sceneVersions?.get(id) || 0) >= version &&
    (local ? local.version < version : !isDeleted)
  );
};

/**
 * Leaves out what doesn't belong in the scene: the stored elements that it left
 * behind, and deletions of what it doesn't have.
 */
export const getElementsForScene = <T extends ExcalidrawElement>(
  socket: Socket,
  elements: readonly ExcalidrawElement[],
  storedElements: readonly T[],
) => {
  const localVersions = getVersions(elements);
  const sceneVersions = sceneVersionsCache.get(socket);
  return storedElements.filter(
    (element) =>
      (!element.isDeleted || localVersions.has(element.id)) &&
      !isLeftBehind(element, localVersions, sceneVersions),
  );
};

const isSceneSaved = (
  socket: Socket,
  elements: readonly ExcalidrawElement[],
  sceneVersions = sceneVersionsCache.get(socket),
) => {
  const storedVersions = storedVersionsCache.get(socket);
  const localVersions = getVersions(elements);

  return (
    !!storedVersions &&
    hasVersions(storedVersions, elements) &&
    ![...storedVersions.values()].some((stored) =>
      isLeftBehind(stored, localVersions, sceneVersions),
    )
  );
};

const HTTP_STORAGE_BACKEND_URL = import.meta.env.VITE_APP_HTTP_SERVER_URL;

export class TokenService {
  private cachedToken: string | null = null;
  private tokenPromise: Promise<string> | null = null;
  private eventHandlerRegistered = false;
  private pendingRequests = new Map();

  async getToken(): Promise<string> {
    if (this.cachedToken) {
      return this.cachedToken;
    }
    if (this.tokenPromise) {
      return this.tokenPromise;
    }

    this.ensureEventHandler();
    this.tokenPromise = this.fetchTokenFromParent();

    try {
      this.cachedToken = await this.tokenPromise;
      // Mintain a short cache to not send too many messages
      setTimeout(() => this.clearToken(), 10000); // 30 seconds
      return this.cachedToken;
    } finally {
      this.tokenPromise = null;
    }
  }

  private ensureEventHandler() {
    if (!this.eventHandlerRegistered) {
      window.addEventListener("message", this.handleMessage);
      this.eventHandlerRegistered = true;
      console.info(
        "[draw][token-service] Event handler registered for token service",
      );
    }
  }

  private handleMessage = (event: MessageEvent) => {
    if (!isAllowedParentOrigin(event.origin)) {
      console.warn(
        "[draw][token-service] Rejected message from untrusted origin:",
        event.origin,
        getAllowedParentOrigins(),
      );
      return;
    }

    const { type, requestId, data, error } = event.data;

    if (type === "TOKEN_RESPONSE" && this.pendingRequests.has(requestId)) {
      const { resolve, reject } = this.pendingRequests.get(requestId);
      this.pendingRequests.delete(requestId);

      console.info(
        "[draw][token-service] recieved token response for requestId:",
        requestId,
        "error:",
        error,
      );

      if (error) {
        console.warn("[draw][token-service] Error in token response:", error);
        reject(new Error(error));
      } else {
        resolve(data);
      }
    } else {
      console.warn(
        "[draw][token-service] Unhandled message type:",
        type,
        "for requestId:",
        requestId,
      );
    }
  };

  private async fetchTokenFromParent(timeout = 5000): Promise<string> {
    return new Promise((resolve, reject) => {
      const requestId = this.generateRequestId();

      this.pendingRequests.set(requestId, { resolve, reject });

      const timeoutId = setTimeout(() => {
        if (this.pendingRequests.has(requestId)) {
          this.pendingRequests.delete(requestId);
          console.warn(
            "[draw][token-service] Request timed out for requestId:",
            requestId,
          );
          reject(new Error("Request timeout"));
        }
      }, timeout);

      window.parent.postMessage(
        {
          type: "TOKEN_REQUEST",
          requestId,
        },
        "*",
      );

      console.info(
        "[draw][token-service] Requesting token from parent with requestId:",
        requestId,
      );

      // Clear timeout when promise resolves/rejects
      const originalResolve = resolve;
      const originalReject = reject;

      this.pendingRequests.set(requestId, {
        resolve: (value: string) => {
          clearTimeout(timeoutId);
          originalResolve(value);
        },
        reject: (error: Error) => {
          clearTimeout(timeoutId);
          originalReject(error);
        },
      });
    });
  }

  private generateRequestId(): string {
    return Math.random().toString(36).substring(2) + Date.now().toString(36);
  }

  destroy() {
    if (this.eventHandlerRegistered) {
      window.removeEventListener("message", this.handleMessage);
      this.eventHandlerRegistered = false;
    }
    this.pendingRequests.clear();
    this.clearToken();
  }

  clearToken() {
    this.cachedToken = null;
  }
}

export const isSavedToHttpStorage = (
  portal: Portal,
  elements: readonly ExcalidrawElement[],
): boolean => {
  if (portal.socket && portal.roomId && portal.roomKey) {
    return isSceneSaved(portal.socket, elements);
  }
  // if no room exists, consider the room saved so that we don't unnecessarily
  // prevent unload (there's nothing we could do at that point anyway)
  return true;
};

const getElementsFromResponse = async (response: Response) => {
  const elements: readonly ExcalidrawElement[] =
    JSON.parse((await response.json()).data) || [];
  const authoredIds = new Set(elements.map(({ id }) => id));
  const ids = new Set<ExcalidrawElement["id"]>();

  // Scenes authored as JSON may miss ids and versions, or repeat an id. An
  // element has to get the same ones on every read, or a save would take it for
  // a different one.
  return elements.map((element, idx) => {
    let { id } = element;
    while (!id || ids.has(id) || (id !== element.id && authoredIds.has(id))) {
      id = `${id || "stored"}-${idx}`;
    }
    ids.add(id);
    return {
      ...element,
      id,
      version: element.version || 1,
      versionNonce: element.versionNonce ?? 0,
    };
  });
};

/** Someone may be about to type in an empty text, and restoring deletes it. */
const isEmptyText = (element: ExcalidrawElement) =>
  element.type === "text" && !element.text && !element.isDeleted;

const restoreStoredElements = (elements: readonly ExcalidrawElement[]) =>
  // Re-measure text, as the embed bridge does: scenes authored as JSON carry
  // guessed text boxes, and the renderer clips text to its stored box.
  restoreElements(
    elements.filter((element) => !isEmptyText(element)),
    null,
    { repairBindings: true, refreshDimensions: true },
  );

/** Adds the z-index info that the reconciler needs. */
const withPrecedingElements = <T extends ExcalidrawElement>(
  elements: readonly T[],
) =>
  elements.map((element, idx) => ({
    ...element,
    [PRECEDING_ELEMENT_KEY]: elements[idx - 1]?.id || "^",
  }));

/** What the scene is missing, restored together with the rest, as on load. */
const restoreMissingElements = (
  socket: Socket,
  localElements: readonly ExcalidrawElement[],
  storedElements: readonly ExcalidrawElement[],
  appState: AppState,
): readonly BroadcastedExcalidrawElement[] => {
  try {
    return getMissingElements(
      localElements,
      withPrecedingElements(
        restoreStoredElements(
          getElementsForScene(socket, localElements, storedElements),
        ),
      ),
      appState,
    );
  } catch (error: any) {
    // It can't be shown here, but it can still be kept in storage.
    console.error(error);
    return [];
  }
};

/**
 * Saves the scene without dropping what storage has and this client doesn't:
 * the stored scene is merged in as if it came from another collaborator.
 *
 * Returns the stored elements that the given scene was missing.
 */
export const saveToHttpStorage = async (
  portal: Portal,
  elements: readonly ExcalidrawElement[],
  tokenService: TokenService,
  previousSave?: Promise<unknown>,
): Promise<readonly BroadcastedExcalidrawElement[]> => {
  const { roomId, roomKey, socket } = portal;
  // if no room exists, consider the room saved because there's nothing we can
  // do at this point
  if (!roomId || !roomKey || !socket) {
    return [];
  }

  const order = ++startedSaves;
  // The editor changes elements in place, also during a save. Copy them, and
  // what this client has had in its scene up to now.
  const localElements = elements.map((element) => ({ ...element }));
  rememberSceneElements(socket, localElements);
  const sceneVersions = new Map(sceneVersionsCache.get(socket));

  // One save at a time, or an older scene could be written last. But a request
  // that hangs must not hold up the next save forever.
  await Promise.race([
    previousSave?.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, SAVE_TO_BACKEND_INTERVAL_MS)),
  ]);

  if (isSceneSaved(socket, localElements, sceneVersions)) {
    lastSaveCache.set(socket, order);
    return [];
  }

  const token = await tokenService.getToken();

  console.info("[draw] Saving to HTTP storage", roomId, roomKey);

  const getResponse = await fetch(`${HTTP_STORAGE_BACKEND_URL}/drawing-data`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      roomId,
      roomKey,
    }),
  });

  if (!getResponse.ok && getResponse.status !== 404) {
    return [];
  }

  const storedElements = getResponse.ok
    ? await getElementsFromResponse(getResponse)
    : [];

  // A newer save got tired of waiting for this one and is done, so what was read
  // here is out of date.
  const isOutdated = () => (lastSaveCache.get(socket) || 0) > order;
  if (isOutdated()) {
    return [];
  }

  // Storage takes the newest version even of an element that is being edited
  // here, so leave this client's app state out of it.
  const appState = getDefaultAppState() as AppState;
  const localVersions = getVersions(localElements);
  const remainingElements = storedElements.filter(
    (element) => !isLeftBehind(element, localVersions, sceneVersions),
  );
  const missingElements = getMissingElements(
    localElements,
    withPrecedingElements(remainingElements),
    appState,
  );
  const mergedElements = getSyncableElements(
    reconcileElements(localElements, missingElements, appState),
  );

  const restoredElements = missingElements.length
    ? restoreMissingElements(socket, localElements, remainingElements, appState)
    : [];

  if (
    getResponse.ok &&
    mergedElements.length === storedElements.length &&
    hasVersions(getVersions(storedElements), mergedElements)
  ) {
    console.info("[draw] Scene is already saved");
    lastSaveCache.set(socket, order);
    storedVersionsCache.set(socket, getVersions(mergedElements));
    return restoredElements;
  }

  console.info("[draw] Saving drawing data...");

  const putHeaders: HeadersInit = {
    "Content-Type": "application/x-www-form-urlencoded",
  };

  putHeaders.Authorization = `Bearer ${token}`;

  const putResponse = await fetch(`${HTTP_STORAGE_BACKEND_URL}/drawing-data`, {
    method: "POST",
    headers: putHeaders,
    body: new URLSearchParams({
      roomId,
      roomKey,
      data: JSON.stringify(mergedElements),
    }),
  });

  if (isOutdated()) {
    return [];
  }
  if (putResponse.ok) {
    lastSaveCache.set(socket, order);
    storedVersionsCache.set(socket, getVersions(mergedElements));
  }
  return restoredElements;
};

// TODO (Jess): might need to look at getSceneVersion... new is using elements
// as a whole, not just version number for the version cache
export const loadFromHttpStorage = async (
  roomId: string,
  roomKey: string,
  socket: Socket | null,
  tokenService: TokenService,
): Promise<readonly ExcalidrawElement[] | null> => {
  const token = await tokenService.getToken();

  const getResponse = await fetch(`${HTTP_STORAGE_BACKEND_URL}/drawing-data`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      roomId,
      roomKey,
    }),
  });

  const elements = getSyncableElements(
    await getElementsFromResponse(getResponse),
  );

  console.info("[draw] Loaded scene version", getSceneVersion(elements));

  if (socket) {
    storedVersionsCache.set(socket, getVersions(elements));
  }

  return restoreStoredElements(elements);
};

export const saveFilesToHttpStorage = async ({
  files,
  roomId,
  roomKey,
  tokenService,
}: {
  files: { id: FileId; buffer: Uint8Array }[];
  roomId: string;
  roomKey: string;
  tokenService: TokenService;
}) => {
  const erroredFiles = new Map<FileId, true>();
  const savedFiles = new Map<FileId, true>();

  await Promise.all(
    files.map(async ({ id, buffer }) => {
      try {
        const payloadBlob = new Blob([buffer]);
        const body = await new Response(payloadBlob).arrayBuffer();

        const headers: HeadersInit = {
          "Room-Id": roomId,
          "Room-Key": roomKey,
          "File-Id": id,
        };

        const token = await tokenService.getToken();
        headers.Authorization = `Bearer ${token}`;

        await fetch(`${HTTP_STORAGE_BACKEND_URL}/drawing-file`, {
          method: "POST",
          headers,
          body,
        });
        savedFiles.set(id, true);
      } catch (error: any) {
        Sentry.captureException(error);
        console.error("Error saving file", error);
        erroredFiles.set(id, true);
      }
    }),
  );

  return { savedFiles, erroredFiles };
};

export const loadFilesFromHttpStorage = async (
  filesIds: readonly FileId[],
  roomId: string,
  roomKey: string,
  tokenService: TokenService,
) => {
  const loadedFiles: BinaryFileData[] = [];
  const erroredFiles = new Map<FileId, true>();

  await Promise.all(
    [...new Set(filesIds)].map(async (id) => {
      try {
        const token = await tokenService.getToken();

        const response = await fetch(
          `${HTTP_STORAGE_BACKEND_URL}/drawing-file`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              "Room-Id": roomId,
              "Room-Key": roomKey,
              "File-Id": id,
            },
          },
        );
        if (response.status < 400) {
          const buffer = await response.arrayBuffer();

          const { data, metadata } = await decompressData<BinaryFileMetadata>(
            new Uint8Array(buffer),
            {
              decryptionKey: roomKey,
            },
          );

          const dataURL = new TextDecoder().decode(data) as DataURL;

          loadedFiles.push({
            mimeType: metadata.mimeType || MIME_TYPES.binary,
            id,
            dataURL,
            created: metadata?.created || Date.now(),
            // TODO (Jess): consider adding:
            // lastRetrieved: metadata?.created || Date.now(),
          });
        } else if (response.status === 403) {
          // Note that we don't consider this an "erroredFile" because we still want
          // other connected clients to be able to load the file
          Sentry.captureException(new Error(`File access forbidden ${id}`));
          console.error("File access forbidden", id);
        } else {
          Sentry.captureException(new Error(`Error loading file ${id}`));
          console.error("Error loading file", id);
          erroredFiles.set(id, true);
        }
      } catch (error: any) {
        erroredFiles.set(id, true);
        Sentry.captureException(error);
        console.error(error);
      }
    }),
  );

  return { loadedFiles, erroredFiles };
};
