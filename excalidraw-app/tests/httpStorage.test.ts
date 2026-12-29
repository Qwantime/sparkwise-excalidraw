import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API } from "../../packages/excalidraw/tests/helpers/api";
import { getBoundTextMaxWidth } from "../../packages/excalidraw/element/textElement";
import type {
  ExcalidrawElement,
  ExcalidrawTextElement,
} from "../../packages/excalidraw/element/types";
import { PRECEDING_ELEMENT_KEY } from "../../packages/excalidraw/constants";
import type Portal from "../collab/Portal";
import { SAVE_TO_BACKEND_INTERVAL_MS } from "../app_constants";
import {
  isSavedToHttpStorage,
  loadFromHttpStorage,
  rememberSceneElements,
  saveToHttpStorage,
  TokenService,
} from "../data/httpStorage";

// In the test env a glyph measures 10px, so this 215-wide box has a 205px
// inner width: one line holds 20 characters.
const container = () =>
  API.createElement({
    type: "rectangle",
    id: "box",
    x: 100,
    y: 220,
    width: 215,
    height: 190,
    boundElements: [{ type: "text", id: "label" }],
  });

// A label as an AI agent writes it: one line of text, but a box guessed for
// two wrapped lines and narrower than the line itself.
const guessedLabel = (text: string) => ({
  ...API.createElement({
    type: "text",
    id: "label",
    containerId: "box",
    text,
    fontSize: 20,
    textAlign: "center",
    verticalAlign: "middle",
  }),
  lineHeight: 1.25 as ExcalidrawTextElement["lineHeight"],
  x: 112,
  y: 290,
  width: 90,
  height: 50,
});

const loadRoom = async (elements: readonly ExcalidrawElement[]) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      json: async () => ({ data: JSON.stringify(elements) }),
    })),
  );
  const tokenService = {
    getToken: async () => "token",
  } as unknown as TokenService;
  const loaded = await loadFromHttpStorage("room", "key", null, tokenService);
  return loaded!.find(
    (element) => element.id === "label",
  ) as ExcalidrawTextElement;
};

describe("loadFromHttpStorage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("re-measures and re-centres a bound label stored with a guessed box", async () => {
    const box = container();
    const stored = guessedLabel("Short label");

    const label = await loadRoom([box, stored]);

    expect(label.text).toBe("Short label");
    expect(label.width).toBe(110);
    expect(label.height).toBe(25);
    expect(label.x).toBe(box.x + (box.width - 110) / 2);
    expect(label.y).toBe(box.y + (box.height - 25) / 2);
    // measured locally on every load, so nothing is broadcast or re-saved
    expect(label.version).toBe(stored.version);
  });

  it("wraps a bound label's original text to the container's inner width", async () => {
    const box = container();
    const stored = guessedLabel("a label long enough to need a wrap");

    const label = await loadRoom([box, stored]);

    const lines = label.text.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(label.text.replace(/\s+/g, " ")).toBe(stored.originalText);
    const innerWidth = getBoundTextMaxWidth(box, label);
    for (const line of lines) {
      expect(line.length * 10).toBeLessThanOrEqual(innerWidth);
    }
    expect(label.height).toBe(lines.length * 25);
    expect(label.y).toBe(box.y + (box.height - label.height) / 2);
  });
});

describe("saveToHttpStorage", () => {
  const element = (id: string, version = 1) => ({
    ...API.createElement({ type: "rectangle", id }),
    version,
  });
  const ids = (elements: readonly ExcalidrawElement[]) =>
    elements.map(({ id }) => id);

  let stored: readonly object[];
  let portal: Portal;
  const tokenService = {
    getToken: async () => "token",
  } as unknown as TokenService;

  const request: typeof fetch = async (_url, init) => {
    const body = init!.body as URLSearchParams;
    if (body.has("data")) {
      stored = JSON.parse(body.get("data")!);
    }
    return new Response(JSON.stringify({ data: JSON.stringify(stored) }));
  };
  /** Puts the stored scene in the client's scene. */
  const load = async () => {
    const elements = await loadFromHttpStorage(
      "room",
      "key",
      portal.socket,
      tokenService,
    );
    rememberSceneElements(portal.socket!, elements!);
    return elements!;
  };
  const save = async (elements: readonly ExcalidrawElement[]) => {
    vi.mocked(fetch).mockClear();
    return {
      missing: await saveToHttpStorage(portal, elements, tokenService),
      // the first request reads the stored scene, the second one writes
      written: vi.mocked(fetch).mock.calls.length > 1,
    };
  };

  beforeEach(() => {
    portal = { roomId: "room", roomKey: "key", socket: {} } as Portal;
    vi.stubGlobal("fetch", vi.fn(request));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // One edit scores below the stored scene's version, nine score above it.
  it.each([1, 9])(
    "adds to a stored scene the client never loaded (%i edits)",
    async (edits) => {
      stored = [element("a", 2), element("b", 2)];

      const { missing } = await save([element("new", edits)]);

      expect(ids(stored as ExcalidrawElement[])).toEqual(["a", "b", "new"]);
      expect(ids(missing)).toEqual(["a", "b"]);
    },
  );

  it("keeps a change of layer order made here", async () => {
    const [a, b] = [element("a"), element("b")];
    stored = [a, b];

    const { missing } = await save([b, { ...a, version: 2 }]);

    expect(ids(stored as ExcalidrawElement[])).toEqual(["b", "a"]);
    expect(missing).toEqual([]);
  });

  it("takes a change of layer order made by someone else", async () => {
    const [a, b, c] = [element("a"), element("b"), element("c")];
    stored = [{ ...c, version: 2 }, a, b];

    const { missing } = await save([a, b, c, element("new")]);

    expect(ids(stored as ExcalidrawElement[])).toEqual(["c", "a", "b", "new"]);
    expect(ids(missing)).toEqual(["c"]);
  });

  it.each([
    ["deleted long ago", { updated: Date.now() - 25 * 60 * 60 * 1000 }, []],
    ["deleted just now", { updated: Date.now() }, ["gone"]],
    ["never visible", { updated: Date.now(), width: 0, height: 0 }, ["gone"]],
    ["without text", { isDeleted: false, type: "text", text: "" }, ["gone"]],
  ])("keeps the layer order above an element %s", async (_, hidden, kept) => {
    stored = [
      { ...element("gone"), isDeleted: true, ...hidden },
      element("background"),
    ];

    const { missing } = await save([element("new")]);

    expect(ids(stored as ExcalidrawElement[])).toEqual([
      ...kept,
      "background",
      "new",
    ]);
    expect(missing).toEqual([
      expect.objectContaining({ [PRECEDING_ELEMENT_KEY]: "^" }),
    ]);
  });

  it("measures a label that the scene is missing, as on load", async () => {
    const { width, height, ...label } = guessedLabel("Short label");
    stored = [container(), label];

    const { missing } = await save([element("new")]);

    expect(missing).toEqual([
      expect.objectContaining({ id: "box" }),
      expect.objectContaining({ id: "label", width: 110, height: 25 }),
    ]);
  });

  it("keeps an edit to an element stored without a version", async () => {
    const { version, versionNonce, ...authored } = element("a");
    stored = [authored];

    await save([{ ...element("a", 2), x: 7 }]);

    expect(stored).toEqual([expect.objectContaining({ id: "a", x: 7 })]);
  });

  it("settles a tie like the clients do, by the lowest nonce", async () => {
    const [low, high] = [1, 2].map((versionNonce) => ({
      ...element("a"),
      versionNonce,
    }));

    stored = [high];
    expect((await save([low])).missing).toEqual([]);
    expect(stored).toEqual([low]);

    portal.socket = {} as Portal["socket"];
    expect(ids((await save([high])).missing)).toEqual(["a"]);
    expect(stored).toEqual([low]);
  });

  it("doesn't bring back a scene that was replaced here", async () => {
    stored = [element("old")];
    await load();
    // someone else got it over the socket and saved it first
    const opened = element("opened");
    stored = [...stored, opened];

    const { missing } = await save([opened]);

    expect(ids(stored as ExcalidrawElement[])).toEqual(["opened"]);
    expect(missing).toEqual([]);
  });

  it("doesn't bring back a replaced scene whose last save failed", async () => {
    stored = [element("old")];
    await load();
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    await expect(save([element("old", 2)])).rejects.toThrow("offline");

    await save([element("opened")]);

    expect(ids(stored as ExcalidrawElement[])).toEqual(["opened"]);
  });

  it("brings back what someone else changed after it was replaced", async () => {
    stored = [element("old", 2)];
    await load();
    stored = [element("old", 3)];

    const { missing } = await save([element("opened")]);

    expect(ids(stored as ExcalidrawElement[])).toEqual(["old", "opened"]);
    expect(ids(missing)).toEqual(["old"]);
  });

  it.each([true, false])(
    "keeps elements stored without an id or with the same one (loaded: %s)",
    async (loaded) => {
      const { id, versionNonce, ...authored } = element("a");
      const twins = [element("b"), element("b", 2), element("stored-1")];
      stored = [authored, authored, ...twins].map((el, x) => ({ ...el, x }));
      const scene = loaded ? await load() : [];
      expect(isSavedToHttpStorage(portal, scene)).toBe(loaded);

      const { missing } = await save([...scene, { ...element("new"), x: 5 }]);

      expect((stored as ExcalidrawElement[]).map(({ x }) => x)).toEqual([
        0, 1, 2, 3, 4, 5,
      ]);
      expect(stored).toContainEqual(
        expect.objectContaining({ id: "stored-1", x: 4 }),
      );
      expect(missing).toHaveLength(loaded ? 0 : 5);
    },
  );

  it("leaves a text box that someone else has just opened to them", async () => {
    const text = API.createElement({ type: "text", id: "text" });
    const opened = { ...text, text: "", originalText: "" };
    stored = [opened];

    expect((await save([element("a")])).missing).toEqual([]);
    expect(stored).toEqual([
      expect.objectContaining({ id: "text", version: opened.version }),
      expect.objectContaining({ id: "a" }),
    ]);
  });

  it("keeps a text that someone else has just cleared", async () => {
    const text = API.createElement({ type: "text", id: "text", text: "old" });
    const cleared = { ...text, text: "", originalText: "", version: 5 };
    stored = [cleared];

    const { missing } = await save([text, element("a")]);

    expect(stored).toEqual([
      expect.objectContaining({ id: "text", text: "" }),
      expect.objectContaining({ id: "a" }),
    ]);
    expect(missing).toEqual([]);
    expect(ids(await load())).toEqual(["a"]);
  });

  it("keeps a cleared text when the room is opened again", async () => {
    const text = API.createElement({ type: "text", id: "text", text: "old" });
    stored = [{ ...text, text: "", originalText: "", version: 5 }];
    await save([...(await load()), element("a")]);

    // a client that has missed it
    portal = { ...portal, socket: {} } as Portal;
    await save([text, element("b")]);

    expect(stored).toContainEqual(
      expect.objectContaining({ id: "text", text: "" }),
    );
  });

  it("brings in the deletion of a text that was cleared", async () => {
    const text = API.createElement({ type: "text", id: "text", text: "old" });
    const deleted = { version: 5, isDeleted: true, updated: Date.now() };
    stored = [{ ...text, text: "", originalText: "", ...deleted }];

    expect((await save([text])).missing).toEqual([
      expect.objectContaining({ id: "text", isDeleted: true }),
    ]);
  });

  it("keeps the record of a deletion when a file is opened", async () => {
    const deleted = { isDeleted: true, updated: Date.now() };
    stored = [];
    await save([element("a", 2)]);
    await save([{ ...element("a", 3), ...deleted }]);

    const { missing } = await save([element("opened")]);

    expect(missing).toEqual([]);
    expect(isSavedToHttpStorage(portal, [element("opened")])).toBe(true);
    expect(stored).toEqual([
      expect.objectContaining({ id: "a", isDeleted: true }),
      expect.objectContaining({ id: "opened" }),
    ]);
  });

  it("keeps an older version that a file brought back", async () => {
    const deleted = { isDeleted: true, updated: Date.now() };
    const backup = element("a", 2);
    stored = [];
    await save([backup]);
    await save([{ ...element("a", 3), ...deleted }]);
    await save([element("opened")]);

    const { missing } = await save([backup]);

    expect(missing).toEqual([]);
    expect(stored).toEqual([
      expect.objectContaining({ id: "a", version: 2, isDeleted: false }),
    ]);
    expect(isSavedToHttpStorage(portal, [backup])).toBe(true);
  });

  it("doesn't bring back what was deleted more than a day ago", async () => {
    const updated = Date.now() - 25 * 60 * 60 * 1000;
    stored = [element("old", 3), element("unknown", 3)].map((el) => ({
      ...el,
      isDeleted: true,
      updated,
    }));

    const { missing } = await save([element("old", 2), element("new")]);

    expect(ids(stored as ExcalidrawElement[])).toEqual(["new"]);
    expect(missing).toEqual([
      expect.objectContaining({ id: "old", isDeleted: true }),
    ]);
  });

  it("keeps a deletion that left nothing to show", async () => {
    const arrow = API.createElement({ type: "arrow", id: "arrow" });
    const deleted = { version: 4, isDeleted: true, updated: Date.now() };
    stored = [{ ...arrow, ...deleted, points: [[0, 0]] }];

    await save([arrow, element("new")]);

    expect(stored).toEqual([
      expect.objectContaining({ id: "arrow", isDeleted: true }),
      expect.objectContaining({ id: "new" }),
    ]);
  });

  it.each([true, false])(
    "ignores an old deletion without points (loaded: %s)",
    async (loaded) => {
      const arrow = API.createElement({ type: "arrow", id: "arrow" });
      const deleted = { isDeleted: true, updated: 0, points: undefined };
      stored = [element("a"), { ...arrow, ...deleted }];

      const elements = loaded
        ? await load()
        : (await save([element("new")])).missing;

      expect(ids(elements)).toEqual(["a"]);
    },
  );

  it("keeps a stored scene that failed to restore", async () => {
    stored = [{ ...element("a"), boundElements: {} }];
    await expect(load()).rejects.toThrow();

    const { missing } = await save([element("new")]);

    expect(ids(stored as ExcalidrawElement[])).toEqual(["a", "new"]);
    expect(missing).toEqual([]);
  });

  describe("with an unfinished save", () => {
    const deleted = { isDeleted: true, updated: Date.now() };
    /** Holds back the client's next request. */
    const hold = (held: "read" | "write") => {
      let answer = (_?: Response) => {};
      if (held === "write") {
        vi.mocked(fetch).mockImplementationOnce(request);
      }
      vi.mocked(fetch).mockImplementationOnce(
        (...args) =>
          new Promise((resolve) => {
            answer = (response) => resolve(response || request(...args));
          }),
      );
      return (response?: Response) => answer(response);
    };
    const start = (
      elements: readonly ExcalidrawElement[],
      previous?: Promise<unknown>,
    ) => saveToHttpStorage(portal, elements, tokenService, previous);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    it.each(["read", "write"] as const)(
      "writes the newer scene last (held: %s)",
      async (held) => {
        stored = [element("theirs", 5)];
        const answer = hold(held);
        const older = start([element("a")]);
        await settle();
        const newer = start([{ ...element("a", 2), ...deleted }], older);
        await settle();

        answer();
        await Promise.all([older, newer]);

        expect(stored).toEqual([
          expect.objectContaining({ id: "theirs" }),
          expect.objectContaining({ id: "a", isDeleted: true }),
        ]);
      },
    );

    it("keeps the older one when the newer one fails", async () => {
      stored = [];
      const answer = hold("read");
      const older = start([element("a")]);
      await settle();
      const newer = start([element("a"), element("b")], older);
      vi.mocked(fetch)
        .mockImplementationOnce(request)
        .mockResolvedValueOnce(new Response(null, { status: 502 }));

      answer();
      await Promise.all([older, newer]);

      expect(ids(stored as ExcalidrawElement[])).toEqual(["a"]);
    });

    it("goes on after an older one that failed", async () => {
      stored = [];
      vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
      const older = start([element("a")]);
      const newer = start([element("a", 2)], older);

      await expect(older).rejects.toThrow("offline");
      await newer;

      expect(ids(stored as ExcalidrawElement[])).toEqual(["a"]);
    });

    it.each(["older", "newer"] as const)(
      "doesn't wait forever, and still ends with the newer scene (first: %s)",
      async (first) => {
        vi.useFakeTimers();
        stored = [];
        const empty = () => new Response(JSON.stringify({ data: "[]" }));
        const answer = { older: hold("read"), newer: hold("read") };
        const older = start([element("a")]);
        const newer = start([element("a", 2)], older);

        await vi.advanceTimersByTimeAsync(SAVE_TO_BACKEND_INTERVAL_MS - 1);
        expect(fetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(fetch).toHaveBeenCalledTimes(2);

        answer[first](empty());
        await { older, newer }[first];
        answer.older(empty());
        answer.newer();
        await Promise.all([older, newer]);

        expect(stored).toEqual([expect.objectContaining({ version: 2 })]);
      },
    );

    it.each([true, false])(
      "doesn't let it write after a newer one with nothing to save (loaded: %s)",
      async (loaded) => {
        vi.useFakeTimers();
        stored = [element("a")];
        if (loaded) {
          await load();
        }
        const answer = hold("read");
        const older = start([element("a"), element("arrow")]);
        const newer = start([element("a")], older);
        await vi.advanceTimersByTimeAsync(SAVE_TO_BACKEND_INTERVAL_MS);
        await newer;

        answer();
        await older;

        expect(ids(stored as ExcalidrawElement[])).toEqual(["a"]);
      },
    );

    it.each(["read", "write"] as const)(
      "doesn't bring in what it read before a newer one (held: %s)",
      async (held) => {
        vi.useFakeTimers();
        stored = [element("arrow")];
        const answer = hold(held);
        const elements = [element("a"), element("b")];
        const older = start([elements[0]]);
        await vi.advanceTimersByTimeAsync(0);
        const newer = start(elements, older);
        const outdated = new Response(
          JSON.stringify({ data: JSON.stringify(stored) }),
        );
        stored = [];
        await vi.advanceTimersByTimeAsync(SAVE_TO_BACKEND_INTERVAL_MS);
        await newer;

        answer(outdated);

        expect(await older).toEqual([]);
        expect(ids(stored as ExcalidrawElement[])).toEqual(["a", "b"]);
        expect(isSavedToHttpStorage(portal, elements)).toBe(true);
      },
    );

    it("keeps what the older one brings in", async () => {
      stored = [element("theirs")];
      const answer = hold("write");
      const older = start([element("a")]);
      await settle();
      const newer = start([element("a", 2)], older);

      answer();
      rememberSceneElements(portal.socket!, await older);
      await newer;

      expect(ids(stored as ExcalidrawElement[])).toEqual(["theirs", "a"]);
    });

    it("doesn't bring back what was dropped here meanwhile", async () => {
      stored = [element("a")];
      await load();
      const answer = hold("write");
      const older = start([element("a"), element("arrow")]);
      await settle();
      const newer = start([element("a")], older);

      answer();
      await older;

      expect(await newer).toEqual([]);
      expect(ids(stored as ExcalidrawElement[])).toEqual(["a"]);
    });
  });

  it("isn't done while storage has what was dropped here", async () => {
    const a = element("a");
    await save([a, element("arrow")]);
    expect(isSavedToHttpStorage(portal, [a])).toBe(false);

    await save([a]);
    expect(isSavedToHttpStorage(portal, [a])).toBe(true);

    stored = [...stored, element("theirs")];
    await save([a, element("b")]);
    expect(isSavedToHttpStorage(portal, [a, element("b")])).toBe(true);
  });

  it("doesn't write when storage already has everything", async () => {
    stored = [element("a"), element("b")];

    const { missing, written } = await save([stored[0] as ExcalidrawElement]);

    expect(written).toBe(false);
    expect(ids(missing)).toEqual(["b"]);
  });
});
