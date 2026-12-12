// The network whitelist pack.mjs writes into app.local.json. Kept apart so it can be tested.

/**
 * Origins for the bridge URL (its ws(s) and http(s) forms) and, only when given, for the
 * optional Gatekeeper URL (https:// and wss://). Without a Gatekeeper URL the list is exactly
 * the bridge's two origins, as before. Throws with a message to print on a bad URL.
 */
export function networkWhitelist(bridgeRaw, gatekeeperRaw = "") {
  let url;
  try {
    url = new URL(bridgeRaw);
  } catch {
    throw new Error("Give your bridge URL, e.g. npm run pack -- wss://<machine>.<tailnet>.ts.net:8443");
  }
  if (!["wss:", "ws:"].includes(url.protocol)) {
    throw new Error(`The bridge URL must start with wss:// (got ${url.protocol}//).`);
  }
  const secure = url.protocol === "wss:";
  const whitelist = [`${url.protocol}//${url.host}`, `${secure ? "https" : "http"}://${url.host}`];
  const warnings = secure ? [] : [`Warning: ${url.host} is not wss://. Even Hub only allows plain ws/http for local development.`];

  if (gatekeeperRaw) {
    let gk;
    try {
      gk = new URL(gatekeeperRaw);
    } catch {
      throw new Error("GATEKEEPER_URL is not a URL, e.g. https://<machine>.<tailnet>.ts.net:8444");
    }
    if (!["https:", "http:"].includes(gk.protocol)) {
      throw new Error(`GATEKEEPER_URL must start with https:// (got ${gk.protocol}//).`);
    }
    const gkSecure = gk.protocol === "https:";
    if (!gkSecure) warnings.push(`Warning: ${gk.host} is not https://. Even Hub only allows plain ws/http for local development.`);
    for (const o of [`${gkSecure ? "https" : "http"}://${gk.host}`, `${gkSecure ? "wss" : "ws"}://${gk.host}`]) {
      if (!whitelist.includes(o)) whitelist.push(o);
    }
  }
  return { whitelist, warnings };
}
