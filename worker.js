/**
 * Regia Monitor Spia - Cloudflare Worker + In-Memory Durable Object
 *
 * Privacy & Security:
 * - Zero SQLite writes: all state lives strictly in RAM and is wiped when Control Room disconnects.
 * - Origin validation on WebSocket upgrades (blocks cross-site WebSocket hijacking).
 * - Single active Control Room lock per LAN room (prevents control hijacking on shared networks).
 * - Stage Monitor approval workflow: new LAN stage devices wait in 'pending' until approved
 *   by the Control Room (or auto-approved if the operator explicitly enables Auto-Approve).
 * - Role enforcement: only the active Control Room can publish state or WebRTC offers.
 */

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  const maxLen = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ba[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

export class RegiaRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.latestState = null;
    this.autoApprove = false;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/api/discover") {
      const controls = this._getClientsByRole("control");
      const stages = this._getStageClientsSummary();
      return new Response(
        JSON.stringify({
          hasControl: controls.length > 0,
          controlCount: controls.length,
          stageCount: stages.filter((s) => s.approved).length,
        }),
        {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...SECURITY_HEADERS,
          },
        }
      );
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426, headers: SECURITY_HEADERS });
    }

    // Origin check to prevent cross-site WebSocket hijacking
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) {
      return new Response("Forbidden Origin", { status: 403, headers: SECURITY_HEADERS });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      clientId: crypto.randomUUID(),
      role: "unknown",
      label: "",
      approved: false,
      controlToken: "",
      replaced: false,
    });

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  _send(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed/broken socket
    }
  }

  _getMeta(ws) {
    return (
      ws.deserializeAttachment() || {
        clientId: "",
        role: "unknown",
        label: "",
        approved: false,
      }
    );
  }

  _getClientsByRole(role) {
    const list = [];
    for (const ws of this.ctx.getWebSockets()) {
      const meta = this._getMeta(ws);
      if (meta.role === role) {
        list.push({ ws, meta });
      }
    }
    return list;
  }

  _getStageClientsSummary(excludeWs = null) {
    const list = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      const meta = this._getMeta(ws);
      if (meta.role === "stage") {
        list.push({
          clientId: meta.clientId,
          label: meta.label || "Dispositivo LAN",
          approved: Boolean(meta.approved),
          isLoopback: false,
        });
      }
    }
    return list;
  }

  _broadcastToRole(role, payload, excludeWs = null, approvedOnly = false) {
    const raw = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      const meta = this._getMeta(ws);
      if (meta.role !== role) continue;
      if (approvedOnly && !meta.approved) continue;
      try {
        ws.send(raw);
      } catch {
        // Ignore closed socket
      }
    }
  }

  _findClientById(targetId) {
    for (const ws of this.ctx.getWebSockets()) {
      const meta = this._getMeta(ws);
      if (meta.clientId === targetId) {
        return { ws, meta };
      }
    }
    return null;
  }

  _sendClientListToControl(excludeWs = null) {
    this._broadcastToRole("control", {
      type: "LAN_CLIENTS_UPDATE",
      stages: this._getStageClientsSummary(excludeWs),
      autoApprove: this.autoApprove,
    });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;

    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || !msg.type) return;

    const meta = this._getMeta(ws);

    if (msg.type === "CLIENT_HELLO") {
      const requestedRole = msg.role === "control" ? "control" : "stage";
      const label = String(msg.label || "Browser").slice(0, 80);

      if (requestedRole === "control") {
        // If REGIA_KEY secret is configured on Cloudflare, require it for Control Room access
        const requiredKey = typeof this.env?.REGIA_KEY === "string" ? this.env.REGIA_KEY : "";
        if (requiredKey.length > 0) {
          const providedKey = String(msg.regiaKey || "");
          if (!constantTimeEqual(providedKey, requiredKey)) {
            this._send(ws, {
              type: "CONTROL_AUTH_REQUIRED",
              invalid: providedKey.length > 0,
            });
            try {
              ws.close(4004, "Unauthorized Control");
            } catch { }
            return;
          }
        }

        const incomingToken = String(msg.controlToken || "").slice(0, 128);
        const forceTakeover = Boolean(msg.forceTakeover);
        const existingControls = this._getClientsByRole("control").filter((c) => c.ws !== ws);

        if (existingControls.length > 0) {
          const sameSession = existingControls.some(
            (c) => incomingToken && c.meta.controlToken === incomingToken
          );
          if (sameSession || forceTakeover) {
            // Reconnection from same session OR explicit takeover from a new PC
            for (const oldCtrl of existingControls) {
              oldCtrl.meta.replaced = true;
              oldCtrl.ws.serializeAttachment(oldCtrl.meta);
              if (forceTakeover && !sameSession) {
                this._send(oldCtrl.ws, { type: "CONTROL_TAKEN_OVER" });
              }
              try {
                oldCtrl.ws.close(
                  forceTakeover && !sameSession ? 4005 : 4002,
                  forceTakeover && !sameSession ? "Taken over by another Control Room" : "Replaced by Control Room reconnect"
                );
              } catch { }
            }
          } else {
            this._send(ws, {
              type: "CONTROL_ALREADY_ACTIVE",
            });
            try {
              ws.close(4001, "Control Room already active");
            } catch { }
            return;
          }
        }

        meta.role = "control";
        meta.label = label;
        meta.approved = true;
        meta.controlToken = incomingToken;
        meta.replaced = false;
        ws.serializeAttachment(meta);
        this._sendClientListToControl();
        return;
      }

      // Stage Monitor registration
      meta.role = "stage";
      meta.label = label;
      meta.approved = Boolean(this.autoApprove);
      ws.serializeAttachment(meta);

      if (meta.approved) {
        this._send(ws, { type: "STAGE_APPROVED" });
        if (this.latestState && this.latestState.state) {
          this._send(ws, {
            type: "SYNC_STATE",
            state: this.latestState.state,
            syncPrompterPos: true,
            senderId: "server",
          });
        } else {
          this._broadcastToRole("control", {
            type: "REQUEST_STATE",
            fromId: meta.clientId,
          });
        }
        this._broadcastToRole("control", {
          type: "STAGE_JOINED",
          clientId: meta.clientId,
        });
      } else {
        this._send(ws, { type: "STAGE_PENDING" });
      }

      this._sendClientListToControl();
      return;
    }

    // Only Control Room can approve, reject, or toggle auto-approve
    if (meta.role === "control") {
      if (msg.type === "SET_AUTO_APPROVE") {
        this.autoApprove = Boolean(msg.enabled);
        this._sendClientListToControl();
        return;
      }

      if (msg.type === "APPROVE_STAGE" && msg.targetId) {
        const target = this._findClientById(msg.targetId);
        if (target && target.meta.role === "stage") {
          target.meta.approved = true;
          target.ws.serializeAttachment(target.meta);
          this._send(target.ws, { type: "STAGE_APPROVED" });
          if (this.latestState && this.latestState.state) {
            this._send(target.ws, {
              type: "SYNC_STATE",
              state: this.latestState.state,
              syncPrompterPos: true,
              senderId: "server",
            });
          } else {
            this._send(ws, { type: "REQUEST_STATE", fromId: target.meta.clientId });
          }
          this._send(ws, { type: "STAGE_JOINED", clientId: target.meta.clientId });
          this._sendClientListToControl();
        }
        return;
      }

      if (msg.type === "REJECT_STAGE" && msg.targetId) {
        const target = this._findClientById(msg.targetId);
        if (target && target.meta.role === "stage") {
          this._send(target.ws, { type: "STAGE_REJECTED" });
          try {
            target.ws.close(4003, "Rejected by Control Room");
          } catch { }
          this._broadcastToRole("control", {
            type: "STAGE_LEFT",
            clientId: target.meta.clientId,
          });
          this._sendClientListToControl(target.ws);
        }
        return;
      }

      if (msg.type === "SYNC_STATE" && msg.state) {
        this.latestState = {
          state: msg.state,
          syncPrompterPos: Boolean(msg.syncPrompterPos),
        };
        this._broadcastToRole(
          "stage",
          {
            type: "SYNC_STATE",
            state: msg.state,
            syncPrompterPos: Boolean(msg.syncPrompterPos),
            senderId: msg.senderId || meta.clientId,
          },
          ws,
          true // approvedOnly
        );
        return;
      }

      if (msg.type === "WEBRTC_OFFER" && msg.targetId) {
        const target = this._findClientById(msg.targetId);
        if (target && target.meta.role === "stage" && target.meta.approved) {
          this._send(target.ws, { ...msg, fromId: meta.clientId });
        }
        return;
      }

      if (msg.type === "WEBRTC_ICE" && msg.targetId) {
        const target = this._findClientById(msg.targetId);
        if (target && target.meta.role === "stage" && target.meta.approved) {
          this._send(target.ws, { ...msg, fromId: meta.clientId });
        }
        return;
      }

      if (msg.type === "WEBRTC_STREAM_STOPPED") {
        this._broadcastToRole("stage", { ...msg, fromId: meta.clientId }, ws, true);
        return;
      }
    }

    // Approved Stage Monitors can request state/stream and send WebRTC answers/ICE back to Control
    if (meta.role === "stage" && meta.approved) {
      if (msg.type === "REQUEST_STATE") {
        if (this.latestState && this.latestState.state) {
          this._send(ws, {
            type: "SYNC_STATE",
            state: this.latestState.state,
            syncPrompterPos: true,
            senderId: "server",
          });
        } else {
          this._broadcastToRole("control", {
            type: "REQUEST_STATE",
            fromId: meta.clientId,
          });
        }
        return;
      }

      if (msg.type === "WEBRTC_REQUEST_STREAM") {
        this._broadcastToRole("control", { ...msg, fromId: meta.clientId });
        return;
      }

      if ((msg.type === "WEBRTC_ANSWER" || msg.type === "WEBRTC_ICE") && msg.targetId) {
        const target = this._findClientById(msg.targetId);
        if (target && target.meta.role === "control") {
          this._send(target.ws, { ...msg, fromId: meta.clientId });
        }
        return;
      }
    }
  }

  async webSocketClose(ws) {
    const meta = this._getMeta(ws);
    if (meta.role === "control") {
      if (meta.replaced) {
        return;
      }
      // Wipe in-memory state immediately when Control Room disconnects for privacy
      this.latestState = null;
      this._broadcastToRole("stage", { type: "CONTROL_DISCONNECTED" }, ws, false);
      return;
    }
    if (meta.role === "stage") {
      this._broadcastToRole("control", { type: "STAGE_LEFT", clientId: meta.clientId }, ws);
      this._sendClientListToControl(ws);
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

function getRoomKey(request, url) {
  const explicitRoom = url.searchParams.get("room");
  if (explicitRoom) {
    return `room:${explicitRoom.slice(0, 64)}`;
  }
  const clientIp =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "local-lan";
  return `lan:${clientIp}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws" || url.pathname === "/api/discover") {
      const roomKey = getRoomKey(request, url);
      const id = env.REGIA_ROOM.idFromName(roomKey);
      const stub = env.REGIA_ROOM.get(id);
      return stub.fetch(request);
    }

    if (url.pathname === "/api/network-info") {
      const explicitRoom = url.searchParams.get("room");
      const stageUrl = explicitRoom
        ? `${url.origin}/stage/${encodeURIComponent(explicitRoom)}`
        : `${url.origin}/stage`;
      return new Response(
        JSON.stringify({
          mode: "cloudflare",
          origin: url.origin,
          autoLan: !explicitRoom,
          stageUrls: [stageUrl],
          ips: [],
        }),
        {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...SECURITY_HEADERS,
          },
        }
      );
    }

    // Serve index.html directly for /stage and /stage/{room}
    const isStageRoute = /^\/stage(?:\/[^/]+)?\/?$/i.test(url.pathname);
    const assetRequest = isStageRoute
      ? new Request(new URL("/", url).toString(), request)
      : request;

    const assetRes = await env.ASSETS.fetch(assetRequest);
    const headers = new Headers(assetRes.headers);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      headers.set(k, v);
    }
    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  },
};
