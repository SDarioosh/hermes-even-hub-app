import {
  CreateStartUpPageContainer, RebuildPageContainer,
  ListContainerProperty, ListItemContainerProperty,
  TextContainerProperty, TextContainerUpgrade,
  MenuContainerProperty, MenuItemProperty,
} from "@evenrealities/even_hub_sdk";
import { PROMPT_LIST_BOX, PROMPT_TEXT_BOX } from "./prompt";
import { splitForUpload } from "./stream";
import type { EvenAppBridge } from "@evenrealities/even_hub_sdk";

export const IDS = { header: 1, body: 2, status: 3, list: 4, dot: 5, prompt: 6 } as const;
export const NAMES: Record<number, string> = {
  [IDS.header]: "header", [IDS.body]: "body", [IDS.status]: "status",
  [IDS.list]: "list", [IDS.dot]: "dot", [IDS.prompt]: "prompt",
};

/**
 * The chat's contextual menu (the glasses' own menu gesture opens it). Everything in it can
 * also be done with taps, so a host without menus loses nothing. Ids are what
 * `menuItemClickEvent.itemID` reports.
 */
export const MENU = { stop: 1, newChat: 2, chats: 3, model: 4, profile: 5 } as const;
const MENU_ITEMS: [number, string][] = [
  [MENU.stop, "Stop Hermes"],
  [MENU.newChat, "New chat"],
  [MENU.chats, "All chats"],
  [MENU.model, "Change model"],
  [MENU.profile, "Change profile"],
];

/** The status bar is dimmer than the thread (brightness 0..4, default 4), so it reads as chrome. */
export const STATUS_BRIGHTNESS = 2;

// The 4 chat text containers (header, dot, body, status), shared by showSessionPage.
// createStartUpPageContainer is one-shot, so the startup page is the list;
// re-entering a session uses rebuildPageContainer with these 4 text containers.
function chatTextObjects(): TextContainerProperty[] {
  return [
    new TextContainerProperty({ containerID: IDS.header, containerName: "header", xPosition: 0,   yPosition: 0,   width: 540, height: 40,  paddingLength: 4, content: "Hermes" }),
    new TextContainerProperty({ containerID: IDS.dot,    containerName: "dot",    xPosition: 540, yPosition: 0,   width: 36,  height: 40,  paddingLength: 4, content: "◌" }),
    new TextContainerProperty({ containerID: IDS.body,   containerName: "body",   xPosition: 0,   yPosition: 44,  width: 576, height: 200, paddingLength: 4, content: "", isEventCapture: 1 }),
    new TextContainerProperty({ containerID: IDS.status, containerName: "status", xPosition: 0,   yPosition: 248, width: 576, height: 36,  paddingLength: 4, content: "connecting…", textColor: STATUS_BRIGHTNESS }),
  ];
}

function loadingTextObject(content = "loading sessions...\nconnecting bridge"): TextContainerProperty[] {
  return [
    new TextContainerProperty({
      containerID: IDS.body,
      containerName: "body",
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      paddingLength: 12,
      isEventCapture: 1,
      content,
    }),
  ];
}

// Session page: the four text containers (header / dot / body / status), reused for
// every session render. createStartUpPageContainer is one-shot, so re-entering a
// session uses rebuildPageContainer; renderSession() then fills content in-place.
export async function showSessionPage(bridge: EvenAppBridge, withMenu = true): Promise<void> {
  forgetShownText(bridge);
  const plain = { containerTotalNum: 4, textObject: chatTextObjects() };
  if (withMenu && menusWork !== false) {
    const menuObject = new MenuContainerProperty({
      menuItems: MENU_ITEMS.map(([itemID, itemName]) => new MenuItemProperty({ itemID, itemName })),
    });
    const ok = await bridge.rebuildPageContainer(new RebuildPageContainer({ ...plain, menuObject }));
    if (ok !== false) { menusWork = true; return; }
    // An Even app that predates menus (or text brightness) may refuse the page: never lose the
    // chat over its extras.
    menusWork = false;
  }
  const ok = await bridge.rebuildPageContainer(new RebuildPageContainer(plain));
  if (ok === false) {
    await bridge.rebuildPageContainer(new RebuildPageContainer({
      containerTotalNum: 4,
      textObject: chatTextObjects().map((t) => new TextContainerProperty({ ...t, textColor: undefined })),
    }));
  }
}

/** Whether this host accepted a page with a menu (null: not tried yet). */
let menusWork: boolean | null = null;

/**
 * The prompt card: the prompt's text above its answers. The list takes the gestures; the text
 * box only shows what fits (prompt.ts offers the rest through "Read all").
 */
export async function showPromptPage(bridge: EvenAppBridge, text: string, rows: string[]): Promise<void> {
  forgetShownText(bridge);
  await bridge.rebuildPageContainer(new RebuildPageContainer({
    containerTotalNum: 2,
    textObject: [new TextContainerProperty({
      containerID: IDS.prompt, containerName: "prompt", xPosition: 0, yPosition: PROMPT_TEXT_BOX.y,
      width: 576, height: PROMPT_TEXT_BOX.height, paddingLength: PROMPT_TEXT_BOX.padding, content: text,
    })],
    listObject: [new ListContainerProperty({
      containerID: IDS.list, containerName: "list",
      xPosition: 0, yPosition: PROMPT_LIST_BOX.y, width: 576, height: PROMPT_LIST_BOX.height,
      isEventCapture: 1,
      itemContainer: new ListItemContainerProperty({
        itemCount: Math.max(1, rows.length), itemWidth: 0, isItemSelectBorderEn: 1,
        itemName: rows.length ? rows : ["(no answers)"],
      }),
    })],
  }));
}

/** The prompt's whole text on its own page, scrolled natively; a tap goes back to the card. */
export async function showPromptTextPage(bridge: EvenAppBridge, text: string): Promise<void> {
  await showLoadingPage(bridge, text);
}

function listContainer(rows: string[]): ListContainerProperty[] {
  const items = rows.slice(0, 20);
  return [
    new ListContainerProperty({
      containerID: IDS.list, containerName: "list",
      xPosition: 0, yPosition: 0, width: 576, height: 288,
      isEventCapture: 1,
      itemContainer: new ListItemContainerProperty({
        itemCount: Math.max(1, items.length),
        itemWidth: 0,
        isItemSelectBorderEn: 1,
        itemName: items.length ? items : ["No sessions"],
      }),
    }),
  ];
}

// Boot lands on the list, so the one-shot startup page IS the list.
export async function createListStartup(bridge: EvenAppBridge, rows: string[]): Promise<void> {
  forgetShownText(bridge);
  await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
    containerTotalNum: 1,
    listObject: listContainer(rows),
  }));
}

export async function createLoadingStartup(bridge: EvenAppBridge): Promise<void> {
  forgetShownText(bridge);
  await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: loadingTextObject(),
  }));
}

export async function createSetupStartup(bridge: EvenAppBridge): Promise<void> {
  forgetShownText(bridge);
  await bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [
      new TextContainerProperty({
        containerID: IDS.body,
        containerName: "body",
        xPosition: 0,
        yPosition: 0,
        width: 576,
        height: 288,
        paddingLength: 12,
        isEventCapture: 1,
        content: "Open phone app\nto configure bridge.",
      }),
    ],
  }));
}

export async function showLoadingPage(bridge: EvenAppBridge, content: string): Promise<void> {
  forgetShownText(bridge);
  await bridge.rebuildPageContainer(new RebuildPageContainer({
    containerTotalNum: 1,
    textObject: loadingTextObject(content),
  }));
}

export async function showListPage(bridge: EvenAppBridge, rows: string[]): Promise<void> {
  forgetShownText(bridge);
  await bridge.rebuildPageContainer(new RebuildPageContainer({
    containerTotalNum: 1,
    listObject: listContainer(rows),
  }));
}

/**
 * What each text container on the current page last showed, per bridge.
 *
 * Any textContainerUpgrade of the scrolling body snaps the firmware's native
 * scroll back to the top, even when the text is identical, so a status-only
 * render must not touch the body. A page rebuild starts the record afresh.
 */
const shownText = new WeakMap<EvenAppBridge, Map<number, string>>();

/** The thread window the body last showed: which wrapped lines it holds. */
export interface ShownWindow { startLine: number; endLine: number; content: string }
const shownWindow = new WeakMap<EvenAppBridge, ShownWindow>();

function forgetShownText(bridge: EvenAppBridge): void {
  shownText.delete(bridge);
  shownWindow.delete(bridge);
}

/** The thread window on the glasses now, or undefined when the body shows something else. */
export function shownThreadWindow(bridge: EvenAppBridge): ShownWindow | undefined {
  return shownWindow.get(bridge);
}

/**
 * Show a thread window in the body, unless the glasses already show the same window with
 * the same first screen. Then the only change is text below the screen (a long reply still
 * arriving), and redrawing would snap the wearer's native scroll back to the top on every
 * chunk. They reach the new text by swiping past the bottom of what they hold.
 */
export async function setThreadWindow(bridge: EvenAppBridge, w: ShownWindow, screenLines: number): Promise<void> {
  const prev = shownWindow.get(bridge);
  const head = (text: string): string[] => text.split("\n").slice(0, screenLines);
  const scrollable = prev !== undefined && prev.content.split("\n").length > screenLines;
  if (prev && scrollable && prev.startLine === w.startLine && w.endLine >= prev.endLine
      && head(prev.content).join("\n") === head(w.content).join("\n")) {
    return;
  }
  const held = await setBodyInPieces(bridge, w.content);
  const lines = held.split("\n").length;
  shownWindow.set(bridge, { startLine: w.startLine, endLine: Math.min(w.endLine, w.startLine + lines), content: held });
}

/**
 * Put a window that may be longer than one upload into the body: the first piece replaces it,
 * the rest are appended (contentOffset = characters held, contentLength 0 = insert), so the
 * wearer can scroll the whole reply natively. Returns the text the glasses hold; if an append
 * is refused it stops there and scrolling goes on from what is held.
 */
async function setBodyInPieces(bridge: EvenAppBridge, content: string): Promise<string> {
  const pieces = splitForUpload(content);
  await setText(bridge, IDS.body, pieces[0]);
  let held = pieces[0];
  for (const piece of pieces.slice(1)) {
    let ok = false;
    try {
      ok = await bridge.textContainerUpgrade(new TextContainerUpgrade({
        containerID: IDS.body,
        containerName: NAMES[IDS.body],
        contentOffset: Array.from(held).length,
        contentLength: 0,
        content: "\n" + piece,
      }));
    } catch { /* treated as refused */ }
    if (!ok) break;
    held += "\n" + piece;
  }
  shownText.get(bridge)?.set(IDS.body, held);
  return held;
}

/** The body shows something other than the thread (loading, empty, offline). */
export async function setBodyText(bridge: EvenAppBridge, content: string): Promise<void> {
  shownWindow.delete(bridge);
  await setText(bridge, IDS.body, content);
}

export async function setText(bridge: EvenAppBridge, id: number, content: string): Promise<void> {
  let shown = shownText.get(bridge);
  if (!shown) shownText.set(bridge, shown = new Map());
  if (shown.get(id) === content) return;
  shown.set(id, content);
  await bridge.textContainerUpgrade(new TextContainerUpgrade({
    containerID: id,
    containerName: NAMES[id],
    contentOffset: 0,
    contentLength: 0,   // full replacement (glasses-ui requirement)
    content,
  }));
}
