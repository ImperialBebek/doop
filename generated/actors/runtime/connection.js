import { ActorInvocationError, ActorSessionRejectedError, errorMessage } from "./errors.js";
import { isRecord, parseActorHostReply } from "./http.js";
import { validateActorComponent, validateOrigin } from "./settings.js";
const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;
/**
 * One WebSocket to one actor, opened with a session from your backend. It carries method calls
 * and actor messages, which the actor handles in the order they are sent. The session is renewed
 * on the open socket 30 seconds before it expires.
 *
 * Each socket close emits `close`. After a drop it reconnects, with `readyState` back at 0, unless
 * the gateway closed it with a code from 4000 to 4099, which leaves it at 3. Calls in flight
 * when the socket closes fail with `outcome_unknown` and are not resent; calls made while disconnected are
 * sent once it reconnects.
 */
export class SessionConnection {
    options;
    readyState = CONNECTING;
    socket;
    outbox = [];
    calls = new Map();
    listeners = new Map();
    nextCall = 0;
    attempts = 0;
    cancelTimer;
    WebSocket;
    now;
    schedule;
    random;
    constructor(options, dependencies = {}) {
        this.options = options;
        validateActorComponent("actor name", options.actorName);
        validateActorComponent("actor ID", options.actorId);
        this.WebSocket = dependencies.WebSocket ?? globalThis.WebSocket;
        this.now = dependencies.now ?? Date.now;
        this.schedule =
            dependencies.schedule ??
                ((callback, delayMs) => {
                    const timer = setTimeout(callback, delayMs);
                    return () => clearTimeout(timer);
                });
        this.random = dependencies.random ?? Math.random;
        void this.connect();
    }
    addEventListener(type, listener) {
        const listeners = this.listeners.get(type) ?? new Set();
        listeners.add(listener);
        this.listeners.set(type, listeners);
    }
    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }
    send(data) {
        if (this.stopped)
            throw new Error("Actor connection is closed");
        const frame = JSON.stringify(data);
        if (tooLarge(frame))
            throw new Error("Actor connection messages are limited to 32 MiB");
        this.write({ frame });
    }
    invoke(actorName, actorId, method, args) {
        if (actorName !== this.options.actorName || actorId !== this.options.actorId)
            throw new Error(`This connection is for ${this.options.actorName}/${this.options.actorId}`);
        if (this.stopped)
            return Promise.reject(new Error("Actor connection is closed"));
        const call = ++this.nextCall;
        let frame;
        try {
            frame = JSON.stringify({ $call: call, method, args });
        }
        catch (error) {
            return Promise.reject(error);
        }
        if (tooLarge(frame))
            return Promise.reject(new ActorInvocationError("payload_too_large", String(call), "the call exceeds 32 MiB"));
        return new Promise((resolve, reject) => {
            const frame = JSON.stringify({ $call: call, method, args });
            this.calls.set(call, { resolve, reject, sent: false });
            this.write({ frame, call });
        });
    }
    close(code = 1000, reason = "closed by client") {
        this.stop(code, reason);
        this.socket?.close(code, reason);
    }
    get stopped() {
        return this.readyState === CLOSED;
    }
    async connect() {
        this.readyState = CONNECTING;
        let session;
        try {
            session = await this.options.getSession();
        }
        catch (error) {
            if (this.stopped)
                return;
            if (error instanceof ActorSessionRejectedError)
                this.stop(4001, errorMessage(error));
            else
                this.retry();
            return;
        }
        if (this.stopped)
            return;
        let socket;
        try {
            socket = new this.WebSocket(socketUrl(session, this.options), ["durable-actors", session.token]);
        }
        catch (error) {
            this.stop(4000, errorMessage(error));
            return;
        }
        this.socket = socket;
        socket.onopen = () => this.opened(session);
        socket.onmessage = event => this.receive(String(event.data));
        socket.onerror = () => this.emit("error", { type: "error" });
        socket.onclose = event => this.dropped(socket, event.code, event.reason, event.wasClean);
    }
    opened(session) {
        this.readyState = OPEN;
        this.attempts = 0;
        for (const item of this.outbox.splice(0))
            this.write(item);
        this.scheduleRenewal(session.expiresAtMs);
        this.emit("open", { type: "open" });
    }
    write(item) {
        if (this.readyState !== OPEN || !this.socket) {
            this.outbox.push(item);
            return;
        }
        if (item.call !== undefined) {
            const call = this.calls.get(item.call);
            if (!call)
                return;
            call.sent = true;
        }
        this.socket.send(item.frame);
    }
    receive(data) {
        let message = data;
        try {
            message = JSON.parse(data);
        }
        catch { }
        if (isRecord(message) && Object.hasOwn(message, "$auth"))
            return;
        if (isRecord(message) && typeof message.$call === "number") {
            this.settle(message.$call, message.outcome);
            return;
        }
        this.emit("message", { type: "message", data: message });
    }
    settle(id, outcome) {
        const call = this.calls.get(id);
        if (!call)
            return;
        this.calls.delete(id);
        try {
            const reply = parseActorHostReply(outcome);
            if (reply.type === "completed")
                call.resolve(reply.result);
            else if (reply.type === "failed")
                call.reject(new ActorInvocationError(reply.code, String(id), reply.message));
            else
                call.reject(new ActorInvocationError("unavailable", String(id), "the actor did not run the call"));
        }
        catch (error) {
            call.reject(error);
        }
    }
    dropped(socket, code, reason, wasClean) {
        if (socket !== this.socket)
            return;
        this.socket = undefined;
        this.cancelTimer?.();
        for (const [id, call] of this.calls)
            if (call.sent) {
                this.calls.delete(id);
                call.reject(code === MESSAGE_TOO_BIG
                    ? new ActorInvocationError("payload_too_large", String(id), reason)
                    : new ActorInvocationError("outcome_unknown", String(id), "the connection closed before the call's outcome arrived"));
            }
        if (this.stopped)
            return;
        if (code >= 4000 && code < 4100)
            return this.stop(code, reason, wasClean);
        this.readyState = CONNECTING;
        this.emit("close", { type: "close", code, reason, wasClean });
        if (this.stopped)
            return;
        if (code >= 4100 && code < 4200)
            void this.connect();
        else
            this.retry();
    }
    retry() {
        const delayMs = Math.min(10_000, 250 * 2 ** this.attempts++) * (0.8 + 0.4 * this.random());
        this.cancelTimer = this.schedule(() => void this.connect(), delayMs);
    }
    scheduleRenewal(expiresAtMs) {
        this.cancelTimer?.();
        const delayMs = Math.max(1_000, expiresAtMs - this.now() - 30_000);
        this.cancelTimer = this.schedule(() => void this.renew(expiresAtMs), delayMs);
    }
    async renew(expiresAtMs) {
        const socket = this.socket;
        let session;
        try {
            session = await this.options.getSession();
        }
        catch (error) {
            if (socket !== this.socket || this.stopped)
                return;
            if (error instanceof ActorSessionRejectedError)
                this.close();
            else if (expiresAtMs - this.now() > 5_000)
                this.cancelTimer = this.schedule(() => void this.renew(expiresAtMs), 5_000);
            return;
        }
        if (!socket || socket !== this.socket || this.stopped)
            return;
        socket.send(JSON.stringify({ $auth: session.token }));
        this.scheduleRenewal(session.expiresAtMs);
    }
    stop(code, reason, wasClean = true) {
        if (this.stopped)
            return;
        this.readyState = CLOSED;
        this.cancelTimer?.();
        for (const [id, call] of this.calls)
            call.reject(new ActorInvocationError(call.sent ? "outcome_unknown" : "unavailable", String(id), `the connection closed: ${reason}`));
        this.calls.clear();
        this.outbox.length = 0;
        this.emit("close", { type: "close", code, reason, wasClean });
    }
    emit(type, event) {
        for (const listener of this.listeners.get(type) ?? [])
            listener(event);
    }
}
/** Opens a connection to one actor for a browser or another untrusted client. */
export function connectActor(options) {
    return new SessionConnection(options);
}
function socketUrl(session, options) {
    const url = new URL("/v1/socket", validateOrigin(session.controlPlaneUrl));
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        throw new Error("Actor sessions require HTTPS outside localhost");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("project", session.projectId);
    url.searchParams.set("actorName", options.actorName);
    url.searchParams.set("actorId", options.actorId);
    return url.toString();
}
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MESSAGE_TOO_BIG = 1009;
function tooLarge(frame) {
    if (frame.length * 3 <= MAX_MESSAGE_BYTES)
        return false;
    return frame.length > MAX_MESSAGE_BYTES || new TextEncoder().encode(frame).byteLength > MAX_MESSAGE_BYTES;
}
