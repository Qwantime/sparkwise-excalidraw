import { vi } from "vitest";
import {
  render,
  updateSceneData,
  waitFor,
} from "../../packages/excalidraw/tests/test-utils";
import ExcalidrawApp from "../App";
import { API } from "../../packages/excalidraw/tests/helpers/api";
import {
  Keyboard,
  Pointer,
  UI,
} from "../../packages/excalidraw/tests/helpers/ui";
import { KEYS } from "../../packages/excalidraw/keys";
import { newElementWith } from "../../packages/excalidraw/element/mutateElement";
import { createUndoAction } from "../../packages/excalidraw/actions/actionHistory";
import { actionBringToFront } from "../../packages/excalidraw/actions/actionZindex";
import type {
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "../../packages/excalidraw/element/types";
import { getSyncableElements } from "../data";
import { TokenService } from "../data/httpStorage";
const { h } = window;

Object.defineProperty(window, "crypto", {
  value: {
    getRandomValues: (arr: number[]) =>
      arr.forEach((v, i) => (arr[i] = Math.floor(Math.random() * 256))),
    subtle: {
      generateKey: () => {},
      exportKey: () => ({ k: "sTdLvMC_M3V8_vGa3UVRDg" }),
    },
  },
});

vi.mock("../../excalidraw-app/data/firebase.ts", () => {
  const loadFromFirebase = async () => null;
  const saveToFirebase = () => {};
  const isSavedToFirebase = () => true;
  const loadFilesFromFirebase = async () => ({
    loadedFiles: [],
    erroredFiles: [],
  });
  const saveFilesToFirebase = async () => ({
    savedFiles: new Map(),
    erroredFiles: new Map(),
  });

  return {
    loadFromFirebase,
    saveToFirebase,
    isSavedToFirebase,
    loadFilesFromFirebase,
    saveFilesToFirebase,
  };
});

vi.mock("socket.io-client", () => {
  return {
    default: () => {
      return {
        close: () => {},
        on: () => {},
        once: () => {},
        off: () => {},
        emit: () => {},
      };
    },
  };
});

describe("collaboration", () => {
  it("creating room should reset deleted elements", async () => {
    await render(<ExcalidrawApp />);
    // To update the scene with deleted elements before starting collab
    updateSceneData({
      elements: [
        API.createElement({ type: "rectangle", id: "A" }),
        API.createElement({
          type: "rectangle",
          id: "B",
          isDeleted: true,
        }),
      ],
    });
    await waitFor(() => {
      expect(h.elements).toEqual([
        expect.objectContaining({ id: "A" }),
        expect.objectContaining({ id: "B", isDeleted: true }),
      ]);
      expect(API.getStateHistory().length).toBe(1);
    });
    window.collab.startCollaboration(null);
    await waitFor(() => {
      expect(h.elements).toEqual([expect.objectContaining({ id: "A" })]);
      expect(API.getStateHistory().length).toBe(1);
    });

    const undoAction = createUndoAction(h.history);
    // noop
    h.app.actionManager.executeAction(undoAction);
    await waitFor(() => {
      expect(h.elements).toEqual([expect.objectContaining({ id: "A" })]);
      expect(API.getStateHistory().length).toBe(1);
    });
  });
});

describe("saving a room", () => {
  const theirs = API.createElement({ type: "rectangle", id: "theirs" });
  let stored: readonly ExcalidrawElement[] | null;
  /** Runs once, while the client waits for storage. */
  let during: { read?: () => unknown; write?: () => unknown };

  const draw = (x: number) =>
    UI.createElement("rectangle", { x, width: 50, height: 50 }).id;
  const save = () =>
    window.collab.saveCollabRoomToFirebase(getSyncableElements(h.elements));
  const visibleIds = (elements: readonly ExcalidrawElement[]) =>
    elements.filter(({ isDeleted }) => !isDeleted).map(({ id }) => id);
  /** In tests elements are updated at 1, and storage drops old deletions. */
  const deletion = (element: ExcalidrawElement) => ({
    ...newElementWith(element, { isDeleted: true }),
    updated: Date.now(),
  });

  beforeEach(async () => {
    stored = null;
    during = {};
    vi.spyOn(TokenService.prototype, "getToken").mockResolvedValue("token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, { body }: { body: URLSearchParams }) => {
        const data = body.get("data");
        const request = data ? "write" : "read";
        const run = during[request];
        delete during[request];
        await run?.();
        if (data) {
          stored = JSON.parse(data);
        }
        return stored
          ? new Response(JSON.stringify({ data: JSON.stringify(stored) }))
          : new Response(null, { status: 404 });
      }),
    );
    await render(<ExcalidrawApp />);
    window.collab.startCollaboration(null);
    await waitFor(() => expect(window.collab.portal.socket).toBeTruthy());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps what is drawn while a save brings in stored elements", async () => {
    const before = draw(0);
    stored = [theirs];
    let drawn = "";
    during.write = () => (drawn = draw(100));

    await save();

    expect(visibleIds(stored)).toEqual([theirs.id, before]);
    expect(visibleIds(h.elements)).toEqual([theirs.id, before, drawn]);
  });

  it.each(["read", "write"] as const)(
    "keeps a layer moved during the %s of a save that brings in elements",
    async (request) => {
      const [first, second] = [draw(0), draw(100)];
      await save();
      stored = [...stored!, theirs];
      const third = draw(200);
      during[request] = () => {
        API.setSelectedElements(h.elements.filter(({ id }) => id === first));
        h.app.actionManager.executeAction(actionBringToFront);
      };
      await save();

      const order = [second, theirs.id, third, first];
      expect(visibleIds(h.elements)).toEqual(order);
      await save();
      expect(visibleIds(stored!)).toEqual(order);
    },
  );

  it.each([
    ["during the read of a save", "read"],
    ["during the write of a save", "write"],
    ["after a save", undefined],
  ] as const)(
    "doesn't bring back an arrow that was cancelled %s",
    async (_, request) => {
      const kept = draw(0);
      const mouse = new Pointer("mouse");
      UI.clickTool("arrow");
      mouse.clickAt(100, 0);
      mouse.moveTo(150, 50);
      const cancel = () => Keyboard.keyPress(KEYS.ESCAPE);
      if (request) {
        during[request] = cancel;
      }
      await save();
      if (!request) {
        cancel();
      }
      expect(stored).toHaveLength(2);

      await save();

      expect(visibleIds(h.elements)).toEqual([kept]);
      expect(visibleIds(stored!)).toEqual([kept]);
    },
  );

  it("doesn't bring back someone else's elements after a file was opened", async () => {
    updateSceneData({ elements: [theirs] });
    stored = [theirs];

    updateSceneData({ elements: [] });
    const opened = draw(0);
    await save();

    expect(visibleIds(h.elements)).toEqual([opened]);
    expect(visibleIds(stored)).toEqual([opened]);
  });

  it("keeps what is opened again from a file", async () => {
    draw(0);
    const file = h.elements.map((element) => ({ ...element }));
    await save();
    updateSceneData({
      elements: [deletion(h.elements[0])],
    });
    await save();
    updateSceneData({ elements: [theirs] });
    await save();

    updateSceneData({ elements: file });
    draw(100);
    draw(200);
    await save();
    h.app.actionManager.executeAction(createUndoAction(h.history));

    expect(visibleIds(h.elements)).toEqual([file[0].id, h.elements[1].id]);
    expect(visibleIds(stored!)).toContain(file[0].id);
  });

  it("ignores the deletion of what was dropped during a save", async () => {
    updateSceneData({ elements: [theirs] });
    stored = [deletion(theirs)];
    let opened = "";
    during.read = () => {
      updateSceneData({ elements: [] });
      opened = draw(0);
      draw(100);
    };

    await save();
    h.app.actionManager.executeAction(createUndoAction(h.history));

    expect(visibleIds(h.elements)).toEqual([opened]);
  });

  it("doesn't bring back what was dropped during a save", async () => {
    draw(0);
    stored = [theirs];
    let opened = "";
    during.write = () => {
      // it came by the socket, and then a file was opened
      updateSceneData({ elements: [...h.elements, theirs] });
      updateSceneData({ elements: [] });
      opened = draw(100);
    };

    await save();

    expect(visibleIds(h.elements)).toEqual([opened]);
    await save();
    expect(visibleIds(stored)).toEqual([opened]);
  });

  it("doesn't let an older save write after a newer one", async () => {
    draw(0);
    let newer: Promise<void> | undefined;
    during.write = async () => {
      draw(100);
      newer = save();
      await new Promise((resolve) => setTimeout(resolve, 50));
    };

    await save();
    await newer;

    expect(visibleIds(stored!)).toEqual(visibleIds(h.elements));
    expect(stored).toHaveLength(2);
  });

  it("doesn't bring stored elements into a room that was left", async () => {
    draw(0);
    stored = [theirs];
    during.write = () => window.collab.stopCollaboration(false);

    await save();

    expect(visibleIds(stored)).toContain(theirs.id);
    expect(visibleIds(h.elements)).not.toContain(theirs.id);
  });

  it("doesn't touch the undo history when storage has nothing new", async () => {
    const first = draw(0);
    await save();
    draw(100);
    await save();

    h.app.actionManager.executeAction(createUndoAction(h.history));

    expect(visibleIds(h.elements)).toEqual([first]);
  });

  it("doesn't touch the undo history for elements a scene can't hold", async () => {
    const cancelled = { ...theirs, width: 0, height: 0, isDeleted: true };
    stored = [{ ...cancelled, updated: Date.now() }];
    const first = draw(0);
    draw(100);
    await save();

    h.app.actionManager.executeAction(createUndoAction(h.history));

    expect(visibleIds(h.elements)).toEqual([first]);
  });

  it("waits with someone else's change to an element that's being resized", async () => {
    draw(0);
    await save();
    const [resized] = h.elements;
    stored = [{ ...stored![0], version: resized.version + 1, width: 99 }];
    draw(100);
    h.setState({ resizingElement: resized as NonDeletedExcalidrawElement });
    const steps = API.getStateHistory().length;

    await save();
    expect(h.elements[0].width).toBe(50);
    expect(API.getStateHistory()).toHaveLength(steps);

    h.setState({ resizingElement: null });
    await save();
    expect(h.elements[0].width).toBe(99);
  });

  it("doesn't touch the undo history when the socket was faster", async () => {
    draw(0);
    stored = [theirs];
    let kept: string[] = [];
    during.write = () => {
      // an update from the socket clears the history itself
      updateSceneData({ elements: [...h.elements, theirs] });
      h.history.clear();
      draw(100);
      kept = visibleIds(h.elements);
      draw(200);
    };

    await save();
    h.app.actionManager.executeAction(createUndoAction(h.history));

    expect(visibleIds(h.elements)).toEqual(kept);
  });
});
