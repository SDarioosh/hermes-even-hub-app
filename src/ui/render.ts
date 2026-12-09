import {
  CreateStartUpPageContainer, RebuildPageContainer,
  ListContainerProperty, ListItemContainerProperty,
  TextContainerProperty, TextContainerUpgrade,
} from "@evenrealities/even_hub_sdk";
import type { EvenAppBridge } from "@evenrealities/even_hub_sdk";

export const IDS = { header: 1, body: 2, status: 3, list: 4, dot: 5 } as const;
export const NAMES: Record<number, string> = {
  [IDS.header]: "header", [IDS.body]: "body", [IDS.status]: "status",
  [IDS.list]: "list", [IDS.dot]: "dot",
};

// The 4 chat text containers (header, dot, body, status), shared by showSessionPage.
// createStartUpPageContainer is one-shot, so the startup page is the list;
// re-entering a session uses rebuildPageContainer with these 4 text containers.
function chatTextObjects(): TextContainerProperty[] {
  return [
    new TextContainerProperty({ containerID: IDS.header, containerName: "header", xPosition: 0,   yPosition: 0,   width: 540, height: 40,  paddingLength: 4, content: "Hermes" }),
    new TextContainerProperty({ containerID: IDS.dot,    containerName: "dot",    xPosition: 540, yPosition: 0,   width: 36,  height: 40,  paddingLength: 4, content: "◌" }),
    new TextContainerProperty({ containerID: IDS.body,   containerName: "body",   xPosition: 0,   yPosition: 44,  width: 576, height: 200, paddingLength: 4, content: "", isEventCapture: 1 }),
    new TextContainerProperty({ containerID: IDS.status, containerName: "status", xPosition: 0,   yPosition: 248, width: 576, height: 36,  paddingLength: 4, content: "connecting…" }),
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
export async function showSessionPage(bridge: EvenAppBridge): Promise<void> {
  forgetShownText(bridge);
  await bridge.rebuildPageContainer(new RebuildPageContainer({
    containerTotalNum: 4,
    textObject: chatTextObjects(),
  }));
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
  await setText(bridge, IDS.body, w.content);
  shownWindow.set(bridge, { startLine: w.startLine, endLine: w.endLine, content: w.content });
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
