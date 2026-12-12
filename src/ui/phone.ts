import type { BridgeDefaults } from "../config";
import type { ConnectionProfile } from "../storage/persist";

interface PhoneSetupState {
  profile: ConnectionProfile | null;
  defaults: BridgeDefaults;
  status: string;
  errors: string[];
  /** The optional Gatekeeper section. Left out, the page is exactly the bridge setup. */
  gatekeeper?: GatekeeperPhoneState;
}

interface PhoneSetupActions {
  onSaveConnect: (url: string, token: string) => void;
  onDisconnect: () => void;
  gatekeeper?: GatekeeperPhoneActions;
}

export interface GatekeeperPhoneState {
  /** The paired URL, or what the wearer has typed so far. */
  url: string;
  paired: boolean;
  /** "off", "connecting", "connected", "offline", "error: …", or "pairing". */
  status: string;
  /** While pairing: the six-digit code and key fingerprint to check on the server. */
  code?: string;
  fingerprint?: string;
  error?: string;
  open: boolean;
}

export interface GatekeeperPhoneActions {
  onUrlInput: (url: string) => void;
  onPair: (url: string) => void;
  onCancel: () => void;
  onForget: () => void;
  onToggle: (open: boolean) => void;
}

export function renderPhoneSetup(
  root: HTMLElement,
  state: PhoneSetupState,
  actions: PhoneSetupActions,
): void {
  const shell = el("main", "setup-shell");
  const panel = el("section", "setup-panel");
  const form = el("form", "setup-form");
  const url = input("url", "Bridge URL", state.profile?.url || state.defaults.url, "wss://node.tailnet.ts.net:8443");
  const token = input("password", "Bridge token", state.profile?.token || state.defaults.token, "Shared bridge token");
  const header = el("header", "setup-header");
  const status = el("p", `setup-status ${statusClass(state.status)}`, statusText(state.status));
  const title = el("h1", "", "Hermes");
  const intro = el("p", "setup-copy", "G2 bridge connection");
  const updated = state.profile?.updatedAt
    ? el("p", "setup-meta", `Last saved ${new Date(state.profile.updatedAt).toLocaleString()}`)
    : el("p", "setup-meta", "No saved bridge profile");
  const actionsRow = el("div", "setup-actions");
  const save = button("submit", "Save and connect");
  const disconnect = button("button", "Disconnect");
  disconnect.disabled = state.status === "not configured" || state.status === "disconnected";
  disconnect.addEventListener("click", actions.onDisconnect);
  actionsRow.append(save, disconnect);
  header.append(el("div", "setup-title", "", [title, intro]), status);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    actions.onSaveConnect(url.value, token.value);
  });

  form.append(label("Bridge URL", url), label("Token", token), actionsRow);
  panel.append(header, updated, errorList(state.errors), form, helpBlock());
  if (state.gatekeeper && actions.gatekeeper) panel.append(gatekeeperBlock(state.gatekeeper, actions.gatekeeper));
  shell.append(panel);
  root.replaceChildren(shell);
}

function helpBlock(): HTMLElement {
  const block = document.createElement("details");
  block.className = "setup-help";
  const summary = el("summary", "setup-help-summary");
  const action = el("span", "setup-toggle-action", "Show");
  summary.append(el("span", "", "Setup details"), action);
  const body = el("div", "setup-help-body");
  body.append(
    el("p", "", "Expose the local bridge with Tailscale Serve, then enter the WSS URL and token above."),
    code("tailscale serve --https=8443 --bg http://localhost:8765"),
    code("wss://<node>.<tailnet>.ts.net:8443"),
  );
  block.addEventListener("toggle", () => {
    action.textContent = block.open ? "Hide" : "Show";
  });
  block.append(
    summary,
    body,
  );
  return block;
}

/**
 * Gatekeeper (optional): pair once, and its permission cards show on the glasses beside
 * Hermes's own. Nothing here changes the bridge connection above.
 */
function gatekeeperBlock(state: GatekeeperPhoneState, actions: GatekeeperPhoneActions): HTMLElement {
  const block = document.createElement("details");
  block.className = "setup-help setup-gatekeeper";
  block.open = state.open;
  const summary = el("summary", "setup-help-summary");
  summary.append(el("span", "", "Gatekeeper (optional)"), el("span", `setup-status ${gatekeeperStatusClass(state.status)}`,
    gatekeeperStatusText(state.status)));
  const body = el("div", "setup-help-body");
  const form = el("form", "setup-form");
  const url = input("url", "Gatekeeper URL", state.url, "https://node.tailnet.ts.net:8444");
  url.disabled = state.paired || state.status === "pairing";
  url.addEventListener("input", () => actions.onUrlInput(url.value));
  const row = el("div", "setup-actions");
  if (state.status === "pairing") {
    const cancel = button("button", "Cancel");
    cancel.addEventListener("click", actions.onCancel);
    row.append(cancel);
  } else if (state.paired) {
    const forget = button("button", "Forget on this phone");
    forget.addEventListener("click", actions.onForget);
    row.append(forget);
  } else {
    row.append(button("submit", "Pair"));
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!state.paired && state.status !== "pairing") actions.onPair(url.value);
  });
  form.append(label("Gatekeeper URL", url), row);
  body.append(el("p", "", "Gatekeeper asks you before Hermes gets more access. Pairing is optional: without it the app works as before."));
  if (state.code) {
    body.append(
      el("p", "", "Approve this code in Gatekeeper's web app, or on the server:"),
      code(`sudo hermes-gatekeeper pair ${state.code}`),
      ...(state.fingerprint ? [el("p", "setup-meta", `Key fingerprint ${state.fingerprint}`)] : []),
    );
  }
  body.append(errorList(state.error ? [state.error] : []), form);
  block.addEventListener("toggle", () => actions.onToggle(block.open));
  block.append(summary, body);
  return block;
}

function gatekeeperStatusText(status: string): string {
  if (status === "off") return "Not paired";
  if (status === "pairing") return "Waiting for approval";
  if (status === "connected") return "Connected";
  if (status === "connecting") return "Connecting";
  if (status === "offline") return "Offline, retrying";
  if (status.startsWith("error:")) return "Error";
  return status;
}

function gatekeeperStatusClass(status: string): string {
  if (status === "connected") return "is-connected";
  if (status.startsWith("error:")) return "is-error";
  if (status === "off") return "is-muted";
  return "is-pending";
}

function errorList(errors: string[]): HTMLElement {
  const list = el("ul", "setup-errors");
  for (const error of errors) {
    const item = el("li", "", error);
    list.append(item);
  }
  list.hidden = errors.length === 0;
  return list;
}

function input(type: string, name: string, value: string, placeholder: string): HTMLInputElement {
  const element = document.createElement("input");
  element.type = type;
  element.name = name;
  element.value = value;
  element.placeholder = placeholder;
  element.autocomplete = "off";
  element.autocapitalize = "none";
  element.spellcheck = false;
  if (type === "url") element.inputMode = "url";
  return element;
}

function label(text: string, control: HTMLInputElement): HTMLLabelElement {
  const element = document.createElement("label");
  const span = el("span", "", text);
  element.append(span, control);
  return element;
}

function button(type: "button" | "submit", text: string): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = type;
  element.textContent = text;
  return element;
}

function code(text: string): HTMLElement {
  return el("code", "", text);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = "",
  children: HTMLElement[] = [],
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  if (children.length) element.append(...children);
  return element;
}

function statusText(status: string): string {
  if (status === "connected") return "Connected";
  if (status === "not configured") return "Not configured";
  if (status === "disconnected") return "Disconnected";
  if (status === "reconnecting") return "Reconnecting";
  if (status === "error: bridge token rejected") return "Token rejected";
  if (status.startsWith("connecting")) return "Connecting";
  if (status.startsWith("error:")) return "Error";
  return status;
}

function statusClass(status: string): string {
  if (status === "connected") return "is-connected";
  if (status.startsWith("error:")) return "is-error";
  if (status === "not configured" || status === "disconnected") return "is-muted";
  return "is-pending";
}
