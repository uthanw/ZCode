/* eslint-disable max-lines -- HTTP、WebSocket 与静态资源路由集中注册，保持同一鉴权顺序。 */
import {
  createServer as createHttpsServer,
  type ServerOptions as HttpsServerOptions,
} from "node:https";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { type ReadStream } from "node:fs";
import { basename, extname, resolve } from "node:path";
import * as nodePath from "node:path";
import { hostname } from "node:os";
import { resolveServerOsUser } from "@zcode/shared/node";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WebSocket } from "ws";
import {
  Emitter,
  VSBuffer,
  SocketProtocol,
  ChannelServer,
  ChannelClient,
  LoggingChannelServer,
  type ISocket,
} from "@zcode/rpc";
import type { TopicResourcePeers } from "@zcode/services/node";
import { TOPIC_RESOURCE_RELAY_CHANNEL } from "@zcode/shared";
import {
  ServiceCollection,
  IZCodeAgentService,
  createZCodeAgentConnectionScope,
  IBotsService,
  IProviderProvisioningTargetService,
} from "@zcode/services";
import {
  botProviders,
  formatLogPrefix,
  serverRemoteInfoOutputSchema,
  SERVER_REMOTE_PROTOCOL_VERSION,
  ZCODE_RPC_HOST_CAPABILITY_HEADER,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_VERSION,
  type BotProvider,
  type ServerRemoteInfo,
  type ServerRemoteWorkspaceInfo,
} from "@zcode/shared";
import {
  SourceServerWorkspaceIdentityChannelServer,
  type SourceServerWorkspaceIdentityMapper,
} from "@zcode/services/node";
import { createHostCapabilityStore } from "./hostCapability.js";
import type { TlsMaterial } from "./tls.js";
import { ResumableSession, resumableSessionAsSocket } from "./resumable.js";
import { UploadRegistry } from "./uploadRegistry.js";

function wrapWebSocket(ws: WebSocket): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    onData.fire(VSBuffer.wrap(new Uint8Array(buf)));
  });
  ws.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  ws.on("error", () => {
    onClose.fire();
    onEnd.fire();
  });

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === ws.OPEN) {
        ws.send(buffer.buffer);
      }
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("zcode-server:http", process.pid), ...args);

/** 解析 /ws 握手查询参数：cid（会话身份）、recv（客户端已收帧数）、ephemeral（短保活）。 */
function parseWsHandshake(url: string | URL): {
  cid: string | null;
  recv: number;
  ephemeral: boolean;
} {
  try {
    // @hono/node-ws 的 ctx.url 已经是绝对 URL；裸字符串则按相对路径解析。
    const { searchParams } = typeof url === "string" ? new URL(url, "http://localhost") : url;
    const cid = searchParams.get("cid");
    const recvRaw = searchParams.get("recv");
    const recv = Number.isFinite(Number(recvRaw)) ? Math.max(0, Number(recvRaw)) : 0;
    const ephemeral = searchParams.get("ephemeral") === "1";
    return { cid, recv, ephemeral };
  } catch {
    return { cid: null, recv: 0, ephemeral: false };
  }
}

/**
 * Web RPC 会话存储：cid → （ResumableSession + ChannelServer + 连接级资源）。
 *
 * 与桌面/trusted-host 路径不同：浏览器渲染器只在启动时收一次 ServicePort，
 * 之后 ChannelClient 永久绑定在该端口上，重连只能换底层 WebSocket 而不能换端口。
 * 因此把「WS 连接」与「RPC 会话」解耦：ChannelServer 存活在会话里，
 * 断线时 detach（宽限期继续缓冲出站帧），重连时 attach 并重放缺口。
 * 宽限期用尽时把 ChannelServer 与连接级 scope 一并释放。
 */
class WebRpcSessionStore {
  private readonly sessions = new Map<string, ResumableSession>();
  private readonly disposers = new Map<string, () => void>();
  private readonly graceMs: number;
  private readonly ephemeralGraceMs: number;

  constructor(opts?: { graceMs?: number; ephemeralGraceMs?: number }) {
    this.graceMs = opts?.graceMs ?? 10 * 60 * 1000;
    this.ephemeralGraceMs = opts?.ephemeralGraceMs ?? 15 * 1000;
  }

  get size(): number {
    return this.sessions.size;
  }

  attach(
    cid: string,
    ws: WebSocket,
    clientRecv: number,
    ephemeral: boolean,
    services: ServiceCollection,
    clientMode: "desktop-continuous" | "web-remote-replayable",
    attachmentResolver?: (attachments: unknown) => Promise<unknown>,
  ): { resumed: boolean; ok: boolean; reason?: string } {
    const existing = this.sessions.get(cid);
    const isNew = !existing;
    const session = isNew
      ? new ResumableSession({
          cid,
          logger: console,
          graceMs: ephemeral ? this.ephemeralGraceMs : this.graceMs,
          onExpire: (s) => this.expire(s.cid),
        })
      : existing;
    if (isNew) this.sessions.set(cid, session);
    const result = session.attach(ws, clientRecv, isNew);
    if (!result.ok) {
      // 不可恢复的会话直接回收，避免僵尸条目常驻。
      this.expire(cid);
      return result;
    }
    if (isNew) {
      // 首连时创建 ChannelServer 与连接级资源；重连时全部复用。
      const { rawServer, connectionScope } = this.createServer(
        session,
        services,
        clientMode,
        attachmentResolver,
      );
      this.disposers.set(cid, () => {
        void connectionScope?.dispose();
        rawServer.dispose();
      });
    }
    return result;
  }

  private createServer(
    session: ResumableSession,
    services: ServiceCollection,
    clientMode: "desktop-continuous" | "web-remote-replayable",
    attachmentResolver?: (attachments: unknown) => Promise<unknown>,
  ) {
    const socket = resumableSessionAsSocket(session);
    const protocol = new SocketProtocol(socket);
    const rawServer = new ChannelServer(protocol, "server");
    // 用日志中间件包装，统一记录所有 RPC 调用
    const server = new LoggingChannelServer(rawServer, log);
    const agentService = services.getOptional(IZCodeAgentService);
    const connectionScope = agentService
      ? createZCodeAgentConnectionScope(agentService, {
          connectionId: `server-ws-${randomUUID()}`,
          clientMode,
          role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
          resolveAttachmentRefs: attachmentResolver,
        })
      : undefined;
    const overrides = new Map<string, unknown>();
    if (connectionScope) {
      overrides.set(IZCodeAgentService.channelName, connectionScope.service);
    }
    // Provisioning 携带跨 Environment 凭据，只允许 Desktop trusted host 使用；普通 Web
    // remote/replayable 客户端即使知道频道名，也不能获得 target 写入接口。
    if (
      clientMode !== "desktop-continuous" &&
      services.getOptional(IProviderProvisioningTargetService)
    ) {
      overrides.set(IProviderProvisioningTargetService.channelName, {
        apply: async () => {
          throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
        },
      });
    }
    services.exposeOnChannelServer(server, overrides);
    return { rawServer, connectionScope };
  }

  private expire(cid: string): void {
    const session = this.sessions.get(cid);
    const dispose = this.disposers.get(cid);
    this.sessions.delete(cid);
    this.disposers.delete(cid);
    dispose?.();
    session?.dispose("grace-expired");
    log(`[rpc] RPC 会话已回收 cid=${cid}（宽限期结束），剩余 ${this.sessions.size} 个`);
  }

  disposeAll(reason = "shutdown"): void {
    for (const [cid, session] of this.sessions) {
      this.disposers.get(cid)?.();
      session.dispose(reason);
    }
    this.sessions.clear();
    this.disposers.clear();
  }
}

function setupChannelServer(
  ws: WebSocket,
  services: ServiceCollection,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  attachmentResolver?: (attachments: unknown) => Promise<unknown>,
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
) {
  const socket = wrapWebSocket(ws);
  const protocol = new SocketProtocol(socket);
  const rawServer = new ChannelServer(protocol, "server");
  // 用日志中间件包装，统一记录所有 RPC 调用
  const loggedServer = new LoggingChannelServer(rawServer, log);
  const server = workspaceIdentityMapper
    ? new SourceServerWorkspaceIdentityChannelServer(loggedServer, workspaceIdentityMapper)
    : loggedServer;
  const agentService = services.getOptional(IZCodeAgentService);
  const reverseClient =
    clientMode === "desktop-continuous" && resourcePeers ? new ChannelClient(protocol) : undefined;
  const peer = reverseClient
    ? resourcePeers?.attach(reverseClient.getChannel(TOPIC_RESOURCE_RELAY_CHANNEL))
    : undefined;
  const connectionScope = agentService
    ? createZCodeAgentConnectionScope(peer ? peer.wrapAgent(agentService) : agentService, {
        connectionId: `server-ws-${randomUUID()}`,
        clientMode,
        role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
        resolveAttachmentRefs: attachmentResolver,
      })
    : undefined;
  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    overrides.set(IZCodeAgentService.channelName, connectionScope.service);
  }
  // Provisioning 携带跨 Environment 凭据，只允许 Desktop trusted host 使用；普通 Web
  // remote/replayable 客户端即使知道频道名，也不能获得 target 写入接口。
  if (
    clientMode !== "desktop-continuous" &&
    services.getOptional(IProviderProvisioningTargetService)
  ) {
    overrides.set(IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
      },
    });
  }
  services.exposeOnChannelServer(server, overrides);
  socket.onClose(() => {
    peer?.dispose();
    reverseClient?.dispose();
    void connectionScope?.dispose();
    rawServer.dispose();
  });
}

/**
 * 注册 Web 端文件上传的 HTTP 端点（乐观路径）。
 *
 * 渲染器拖入文件时 getPathForFile 同步返回预测落盘路径，随后异步把字节发到这些端点；
 * sendText 转发前由 resolveAttachmentRefs 把注册路径替换为真实磁盘路径（见
 * uploadRegistry.ts）。端点设计保持与 zcode-web-next 垫片兼容：
 *   POST /upload-register?name=&size=&token=   预登记 + 写占位（防「路径不存在」空窗）
 *   POST /upload-dedupe?token=                 内容寻址秒传查询（命中则零字节结算）
 *   POST /upload?token=&name=&size=&sha256=    流式落地（边写边算哈希）
 *   POST /upload-failed?token=                 失败回写占位（幂等兜底）
 *   GET  /uploads/:token                       下载已落地文件（预览/重发用）
 */
function registerUploadRoutes(app: Hono, registry: UploadRegistry, _authToken?: string): void {
  app.post("/upload-register", async (c) => {
    const name = c.req.query("name") ?? undefined;
    const token = c.req.query("token") ?? undefined;
    const sizeRaw = c.req.query("size");
    const size = sizeRaw === undefined ? undefined : Number(sizeRaw);
    const result = await registry.registerEndpoint(name, token, size);
    return c.json(result, result.ok ? 200 : 400);
  });

  app.post("/upload-dedupe", async (c) => {
    const token = c.req.query("token") ?? undefined;
    const body = await c.req.json().catch(() => ({}));
    const result = await registry.dedupeCheck(token, {
      sha256: String(body.sha256 ?? ""),
      bytes: Number(body.bytes ?? 0),
      mime: body.mime,
      fileName: body.fileName,
    });
    // false = 未命中秒传，客户端继续正常上传
    return c.json(result === false ? { ok: false, deduped: false } : result);
  });

  app.post("/upload", async (c) => {
    const token = c.req.query("token") ?? undefined;
    const name = c.req.query("name") ?? undefined;
    const sizeRaw = c.req.query("size");
    const sha256 = c.req.query("sha256") ?? undefined;
    const mime = c.req.header("content-type") ?? undefined;
    const size = Number(sizeRaw ?? 0);
    if (!Number.isFinite(size) || size < 0) {
      return c.json({ ok: false, error: "bad_size" }, 400);
    }
    const rawBody = c.req.raw.body;
    if (!rawBody) {
      return c.json({ ok: false, error: "no_body" }, 400);
    }
    // Web ReadableStream → Node Readable：settle 内部用 data 事件与 pipe。
    // （settle 的入参类型按 fs.ReadStream 声明，此处只用到 data/error/pipe，
    // fromWeb 产物完全满足，用窄转换避免引入 fs 依赖。）
    const stream = Readable.fromWeb(rawBody as ReadableStream<Uint8Array>) as unknown as ReadStream;
    const result = await registry.settle(
      token,
      { stream, bytes: size, mime, fileName: name, sha256 },
      c.req.header("x-forwarded-for") ?? "local",
    );
    return c.json(result, result.error ? 400 : 200);
  });

  app.post("/upload-failed", async (c) => {
    const token = c.req.query("token") ?? "";
    const reason = c.req.query("reason") ?? "client-reported";
    await registry.markFailed(token, reason);
    return c.json({ ok: true });
  });

  app.get("/uploads/:token", async (c) => {
    const token = c.req.param("token");
    const path = registry.getSettledPath(token);
    if (!path) {
      return c.json({ error: "not_found" }, 404);
    }
    try {
      const data = await readFile(path);
      return new Response(data, {
        headers: { "content-type": "application/octet-stream" },
      });
    } catch {
      return c.json({ error: "read_failed" }, 500);
    }
  });
}

export interface HttpServerOptions {
  topicResourcePeers?: TopicResourcePeers;
  serverId?: string;
  virtualProjects?: boolean;
  migrationFailedPathCount?: number;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  name?: string;
  host?: string;
  authRequired?: boolean;
  authToken?: string;
  spaFallback?: boolean;
  staticRoot?: string;
  workspaces?: ServerRemoteWorkspaceInfo[];
  /** TLS 材料；提供时以 https 监听，cookie 增加 Secure 属性（见 spec/web-server-tls.md）。 */
  tls?: TlsMaterial;
}

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function resolveHttpServerId(options: HttpServerOptions = {}): string {
  return (
    options.serverId?.trim() || readTrimmedEnv("ZCODE_SERVER_ID") || hostname() || "zcode-server"
  );
}

function resolveServerWorkspaces(options: HttpServerOptions): ServerRemoteWorkspaceInfo[] {
  if (options.workspaces) {
    return options.workspaces;
  }
  const workspacePath = readTrimmedEnv("ZCODE_SERVER_WORKSPACE") || process.cwd();
  return [
    {
      path: workspacePath,
      label: basename(workspacePath) || workspacePath,
    },
  ];
}

function createServerInfo(options: HttpServerOptions): ServerRemoteInfo {
  return serverRemoteInfoOutputSchema.parse({
    serverId: resolveHttpServerId(options),
    ...(options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME")
      ? { name: options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME") }
      : {}),
    version: ZCODE_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    authRequired: options.authRequired ?? Boolean(readTrimmedEnv("ZCODE_SERVER_TOKEN")),
    workspaces: resolveServerWorkspaces(options),
    compatibility: ZCODE_COMPATIBILITY_MANIFEST,
    migration: { failedPathCount: options.migrationFailedPathCount ?? 0 },
    identity: { osUser: resolveServerOsUser(), hostname: hostname() },
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
      ...(options.virtualProjects ? { virtualProjects: true } : {}),
      processResourceTelemetry: true,
      remoteConversationTelemetry: true,
    },
  });
}

const zcodeLiteTokenCookieName = "zcode_lite_token";
// 登录 Cookie 有效期 30 天（POST /login 与 ?token= 兑换路径保持一致）。
const zcodeLiteTokenMaxAgeSeconds = 2592000;

// 令牌比较先做 SHA-256 再恒时比较，避免逐字节比较提前返回泄露前缀匹配信息。
function tokensEqual(candidate: string, expected: string): boolean {
  const left = createHash("sha256").update(candidate, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

// 登录失败限流：同一来源 IP 10 分钟内最多 10 次失败，避免公网暴露的访问令牌被暴力枚举。
const loginFailureWindowMs = 10 * 60 * 1000;
const loginFailureLimit = 10;
const loginFailures = new Map<string, { count: number; firstAt: number }>();

function loginClientAddress(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

function pruneLoginFailures(now: number): void {
  if (loginFailures.size < 256) return;
  for (const [key, entry] of loginFailures) {
    if (now - entry.firstAt > loginFailureWindowMs) loginFailures.delete(key);
  }
}

function loginRetryAfterMs(c: Context, now: number): number {
  const key = loginClientAddress(c);
  const entry = loginFailures.get(key);
  if (!entry) return 0;
  if (now - entry.firstAt > loginFailureWindowMs) {
    loginFailures.delete(key);
    return 0;
  }
  return entry.count >= loginFailureLimit
    ? Math.max(0, entry.firstAt + loginFailureWindowMs - now)
    : 0;
}

function recordLoginFailure(c: Context, now: number): void {
  const key = loginClientAddress(c);
  pruneLoginFailures(now);
  const entry = loginFailures.get(key);
  if (!entry || now - entry.firstAt > loginFailureWindowMs) {
    loginFailures.set(key, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}

function clearLoginFailures(c: Context): void {
  loginFailures.delete(loginClientAddress(c));
}

// 登录门户的响应头：禁止被 iframe 嵌入、禁止 Referer 外泄（?token= 曾出现在 URL 中）。
const loginPageHeaders = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

// 只允许跳回本站路径，防止登录页被构造开放重定向。
function safeNextPath(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) {
    return "/";
  }
  if (next === "/login" || next.startsWith("/login?") || next === "/logout") return "/";
  if (/[\u0000-\u001f]/.test(next)) return "/";
  return next;
}

// 登录门户页：与旧垫片（zcode-web-next）等价的入口，未认证浏览器请求 302 到此。
// 页面零依赖，POST /login 校验 token 后种 HttpOnly cookie。
// ESM bundle 里没有 __dirname（tsup 不注入），用 import.meta.url 定位包根。
const loginHtmlPath = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "inject",
  "login.html",
);
let loginHtmlCache: string | null = null;
async function renderLoginPage(): Promise<string> {
  // inject 目录随 npm 包发布；dist 里运行时上一级才是包根。
  if (loginHtmlCache === null) {
    loginHtmlCache = await readFile(loginHtmlPath, "utf8");
  }
  return loginHtmlCache;
}

/** 浏览器导航请求（非 fetch/XHR）→ 跳登录页；其余保持 401 JSON 语义。 */
function wantsLoginPage(c: Context): boolean {
  const pathname = new URL(c.req.url).pathname;
  // API/WS/上传端点永远保持 JSON 401，客户端代码依赖状态码而非跳转。
  if (pathname.startsWith("/api/") || pathname.startsWith("/ws") || isUploadPath(pathname)) {
    return false;
  }
  if (c.req.header("accept")?.includes("text/html")) return true;
  return (
    pathname === "/" ||
    pathname === "/index.html" ||
    (!extname(pathname) && !c.req.header("authorization"))
  );
}

/** 门户页提交的 token：JSON 与 urlencoded 两种格式都取。 */
async function readLoginBody(c: Context): Promise<Record<string, unknown>> {
  const contentType = c.req.header("content-type") ?? "";
  try {
    if (contentType.includes("application/json")) {
      const parsed = (await c.req.json()) as unknown;
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : {};
    }
    const form = await c.req.parseBody();
    if (form instanceof FormData) {
      const out: Record<string, unknown> = {};
      for (const [key, value] of form.entries()) out[key] = value;
      return out;
    }
    return form as Record<string, unknown>;
  } catch {
    return {};
  }
}

const staticMimeTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

function hasValidLiteToken(c: Context, token: string, secure: boolean): boolean {
  const authorization = c.req.header("authorization");
  if (
    authorization?.startsWith("Bearer ") &&
    tokensEqual(authorization.slice("Bearer ".length).trim(), token)
  ) {
    return true;
  }
  const url = new URL(c.req.url);
  // 上传路由的 ?token= 是上传注册表的内容寻址 token，与鉴权 token 同名不同义：
  // 这些路径只认 cookie，避免把上传 token 误当作鉴权通过。
  const queryToken = url.searchParams.get("token");
  if (!isUploadPath(url.pathname) && queryToken !== null && tokensEqual(queryToken, token)) {
    // TLS 监听时 cookie 必须带 Secure，避免令牌在非加密链路回传（见 spec/web-server-tls.md）。
    const secureAttribute = secure ? "; Secure" : "";
    c.header(
      "Set-Cookie",
      `${zcodeLiteTokenCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secureAttribute}; Max-Age=${zcodeLiteTokenMaxAgeSeconds}`,
    );
    return true;
  }
  const cookieToken = parseCookieHeader(c.req.header("cookie")).get(zcodeLiteTokenCookieName);
  return cookieToken !== undefined && tokensEqual(cookieToken, token);
}

// /upload、/upload-register、/upload-dedupe、/upload-failed、/uploads/:token
// 统一以 /upload 开头；静态产物都在 /assets 下，不会误伤。
function isUploadPath(pathname: string): boolean {
  return pathname.startsWith("/upload");
}

// 分享页（/share/*、/cn/share/*）走独立的分享码鉴权，不占用访问令牌，
// 否则公开分享链接也会被挡在登录门户外。
function isSharePath(pathname: string): boolean {
  return (
    pathname === "/share" ||
    pathname.startsWith("/share/") ||
    pathname === "/cn/share" ||
    pathname.startsWith("/cn/share/")
  );
}

function isTokenProtectedPath(pathname: string): boolean {
  if (pathname === "/ws" || pathname.startsWith("/ws/") || pathname.startsWith("/api/")) {
    return true;
  }
  // 上传端点能往工作区写文件，公网暴露时必须鉴权（垫片时代也是如此）。
  if (isUploadPath(pathname)) return true;
  // 工作台入口本身也保护：否则未认证用户拿到 index.html，JS 启动后 /api 才 401，
  // 页面停在 bootstrap 错误屏而不是登录门户。分享页不在此列（见 isSharePath）。
  if (isSharePath(pathname)) return false;
  return pathname === "/" || pathname === "/index.html";
}

// SPA fallback 只对页面路径开放：API/WS/上传端点有自己的 404 语义，
// 不能回退到 index.html（会把 JSON 调用变成 HTML 响应）。
function isStaticFallbackAllowed(pathname: string): boolean {
  return !pathname.startsWith("/api/") && !pathname.startsWith("/ws") && !isUploadPath(pathname);
}

// 盘符路径（"Z:/x"、"Z:\x"、"Z:x"）在 Windows 的 path.resolve 下会被当作绝对/盘符相对
// 路径解析到另一块盘（含 subst 虚拟盘与映射的网络盘），一律拒绝，不做静态资源解析。
const DRIVE_QUALIFIED_PATH_PATTERN = /^[a-zA-Z]:/;

export function isPathDriveQualified(pathname: string): boolean {
  return DRIVE_QUALIFIED_PATH_PATTERN.test(pathname);
}

// pathApi 可注入便于跨平台测试。Windows 跨盘时 path.relative 返回的是绝对路径（如
// "Z:\marker.txt"），不以 ".." 开头，曾因此被误判为「在静态根内」导致越盘读取；
// relative 结果为绝对路径的一律视为越界，posix 语义不受影响。
export function isInsideDirectory(
  root: string,
  candidate: string,
  pathApi: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
): boolean {
  const diff = pathApi.relative(root, candidate);
  if (pathApi.isAbsolute(diff)) return false;
  return diff === "" || (!diff.startsWith("..") && !diff.includes(`..${pathApi.sep}`));
}

async function resolveStaticFile(
  staticRoot: string,
  pathname: string,
  spaFallback: boolean,
): Promise<string | null> {
  const root = resolve(staticRoot);
  const normalizedPathname = pathname === "/" ? "/index.html" : pathname;
  const relativePath = decodeURIComponent(normalizedPathname).replace(/^\/+/, "");
  // 盘符路径必须在 resolve 之前拦截（含 %3A 解码后的形式），否则 Windows 上会解析到
  // 静态根所在盘之外的路径；直接 404，也不进入 SPA fallback。
  if (isPathDriveQualified(relativePath)) {
    return null;
  }
  let candidate = resolve(root, relativePath);
  if (!isInsideDirectory(root, candidate)) {
    return null;
  }

  try {
    const candidateStat = await stat(candidate);
    if (candidateStat.isDirectory()) {
      candidate = resolve(candidate, "index.html");
      if (!isInsideDirectory(root, candidate)) {
        return null;
      }
      const indexStat = await stat(candidate);
      return indexStat.isFile() ? candidate : null;
    }
    if (candidateStat.isFile()) {
      return candidate;
    }
  } catch {
    // 静态资源未命中时再进入 SPA fallback，保留真实文件错误的 404 语义。
  }

  if (!spaFallback || !isStaticFallbackAllowed(pathname)) {
    return null;
  }
  const indexFile = resolve(root, "index.html");
  try {
    const indexStat = await stat(indexFile);
    return indexStat.isFile() ? indexFile : null;
  } catch {
    return null;
  }
}

function staticContentType(filePath: string): string {
  return staticMimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function createHttpServer(
  services: ServiceCollection,
  port = 3030,
  options: HttpServerOptions = {},
) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const hostCapabilities = createHostCapabilityStore();

  const authToken = options.authToken?.trim();
  const tlsEnabled = Boolean(options.tls);
  if (authToken) {
    // 登录门户（/login GET 渲染页面、POST 提交 token 换 cookie）与登出本身必须免鉴权，
    // 否则未认证用户连门户页都看不到，形成死循环。
    app.get("/login", async (c) => {
      const next = safeNextPath(new URL(c.req.url).searchParams.get("next"));
      if (hasValidLiteToken(c, authToken, tlsEnabled)) return c.redirect(next, 302);
      return c.html(await renderLoginPage(), 200, loginPageHeaders);
    });
    app.post("/login", async (c) => {
      const now = Date.now();
      const retryAfterMs = loginRetryAfterMs(c, now);
      if (retryAfterMs > 0) {
        const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
        return c.json(
          {
            ok: false,
            error: `尝试次数过多，请在 ${Math.ceil(retryAfterSeconds / 60)} 分钟后重试`,
          },
          429,
          { "cache-control": "no-store", "retry-after": String(retryAfterSeconds) },
        );
      }
      const contentLength = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > 8192) {
        recordLoginFailure(c, now);
        return c.json({ ok: false, error: "请求内容过大" }, 413, { "cache-control": "no-store" });
      }
      // Hono 的 parseBody 只吃 form-data / urlencoded，门户页前端发的是 JSON，
      // 这里统一从原始 body 里取 token 字段（两种格式都支持，无 JS 降级表单也能用）。
      const body = await readLoginBody(c);
      const token = String(body.token ?? "").trim();
      if (token.length > 0 && token.length <= 4096 && tokensEqual(token, authToken)) {
        clearLoginFailures(c);
        // TLS 监听时门户种 cookie 也要带 Secure，与 ?token= 兑换路径保持一致（spec/web-server-tls.md）。
        const secureAttribute = tlsEnabled ? "; Secure" : "";
        return c.json({ ok: true }, 200, {
          "set-cookie": `${zcodeLiteTokenCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secureAttribute}; Max-Age=${zcodeLiteTokenMaxAgeSeconds}`,
          "cache-control": "no-store",
        });
      }
      recordLoginFailure(c, now);
      return c.json({ ok: false, error: "令牌无效，请检查后重试" }, 401, {
        "cache-control": "no-store",
      });
    });
    app.get("/logout", (c) => {
      // 清除 cookie 时带上与种植时一致的 Secure，保证在严格模式下也能精确匹配删除。
      const secureAttribute = tlsEnabled ? "; Secure" : "";
      c.header(
        "set-cookie",
        `${zcodeLiteTokenCookieName}=; Path=/; HttpOnly; SameSite=Lax${secureAttribute}; Max-Age=0`,
      );
      return c.redirect("/login", 302);
    });

    app.use("*", async (c, next) => {
      const url = new URL(c.req.url);
      const pathname = url.pathname;
      const validToken = hasValidLiteToken(c, authToken, tlsEnabled);
      if (!isTokenProtectedPath(pathname) || validToken) {
        // 首次用 ?token= 兑换 Cookie 后重定向去掉地址栏中的令牌，避免留在历史记录/Referer 里。
        if (
          validToken &&
          c.req.method === "GET" &&
          !isUploadPath(pathname) &&
          url.searchParams.has("token") &&
          wantsLoginPage(c)
        ) {
          url.searchParams.delete("token");
          return c.redirect(`${url.pathname}${url.search}`, 302);
        }
        await next();
        return;
      }
      // 浏览器导航请求（Accept: text/html 或无扩展名的页面路径）跳门户页；
      // fetch/XHR 与脚本保持 401 JSON 语义。保留原路径作为 next，登录后回到原页面。
      if (wantsLoginPage(c)) {
        url.searchParams.delete("token");
        const next = `${url.pathname}${url.search}`;
        const suffix = next && next !== "/" ? `?next=${encodeURIComponent(next)}` : "";
        return c.redirect(`/login${suffix}`, 302);
      }
      return c.json({ error: "Unauthorized" }, 401);
    });
  }

  app.get("/api/server-info", (c) => c.json(createServerInfo(options)));
  app.post("/api/rpc-host-capability", (c) => c.json(hostCapabilities.issue()));

  // Web 端可恢复 RPC 会话：渲染器只在启动时收一次 ServicePort，重连只能换底层
  // WebSocket。会话按 cid 常驻，ChannelServer 的订阅与进行中请求在重连后原样保留。
  const sessionStore = new WebRpcSessionStore();
  // 文件上传注册表（乐观路径 + 内容寻址秒传），落盘到主工作区下的 .uploads/。
  // 必须与 /api/server-info 报给客户端的 workspace 完全一致——客户端据此构造
  // getPathForFile 的预测路径，不一致会让乐观路径的占位与真实落盘路径对不上。
  const primaryWorkspacePath = resolveServerWorkspaces(options)[0]?.path;
  const uploadRegistry = new UploadRegistry({
    workspaceRoot: primaryWorkspacePath ?? process.cwd(),
    logger: console,
  });
  uploadRegistry.start();
  registerUploadRoutes(app, uploadRegistry, authToken);
  // sendText 转发前把注册引用替换为真实落盘路径（乐观路径闸门）。
  const attachmentResolver = (attachments: unknown) =>
    uploadRegistry.resolveAttachmentRefs(attachments);

  // 普通 `/ws` 永远是 terminal-client；浏览器/任意客户端设置旧 mode header
  // 都不能再把自己提升为 trusted host。
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(event, ws) {
        // 有 cid 查询参数 → 走可恢复会话；无 cid 的旧客户端退化为一次一会。
        // @hono/node-ws 的 onOpen(evt, ctx)：第一个参数是裸 Event，带 URL 的
        // WSContext 是第二个参数（即这里的 ws）。
        const handshake = parseWsHandshake(
          (ws as unknown as { url?: string | URL } | undefined)?.url ?? "",
        );
        if (handshake.cid) {
          const r = sessionStore.attach(
            handshake.cid,
            ws.raw as WebSocket,
            handshake.recv,
            handshake.ephemeral,
            services,
            "web-remote-replayable",
            attachmentResolver,
          );
          if (r.ok) {
            log(
              r.resumed
                ? `[rpc] RPC 客户端已重连 cid=${handshake.cid}`
                : `[rpc] RPC 客户端已连接 cid=${handshake.cid}`,
            );
          } else {
            log(`[rpc] 会话 ${handshake.cid} 无法恢复: ${r.reason ?? "unknown"}`);
          }
          return;
        }
        setupChannelServer(
          ws.raw as WebSocket,
          services,
          "web-remote-replayable",
          attachmentResolver,
          options.workspaceIdentityMapper,
        );
      },
    })),
  );

  const upgradeTrustedHostWebSocket = upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      setupChannelServer(
        ws.raw as WebSocket,
        services,
        "desktop-continuous",
        undefined,
        options.workspaceIdentityMapper,
        options.topicResourcePeers,
      );
    },
  }));
  app.use("/ws/host", async (c, next) => {
    const capability = c.req.header(ZCODE_RPC_HOST_CAPABILITY_HEADER);
    if (!hostCapabilities.consume(capability)) {
      return c.json({ error: "Invalid or expired host capability" }, 401);
    }
    await next();
  });
  app.get("/ws/host", upgradeTrustedHostWebSocket);

  const handleBotCallback = async (c: Context) => {
    const provider = c.req.param("provider") as BotProvider;
    if (!botProviders.includes(provider)) {
      return c.json({ error: `Unsupported provider: ${provider}` }, 400);
    }
    if (provider !== "webhook") {
      return c.json({ error: `Provider ${provider} does not support HTTP callbacks.` }, 400);
    }
    const botsService = services.getOptional(IBotsService);
    if (!botsService) {
      return c.json({ error: "Bots service is not available." }, 503);
    }
    const rawBodyText = await c.req.text().catch(() => "");
    let rawBody: unknown = {};
    if (rawBodyText) {
      try {
        rawBody = JSON.parse(rawBodyText) as unknown;
      } catch {
        rawBody = { payload: rawBodyText };
      }
    }
    const webhookSecret = c.req.header("x-zcode-bot-secret");
    const botId = c.req.param("botId");
    const result = await botsService.handleProviderCallbackResponse(provider, {
      ...(typeof rawBody === "object" && rawBody !== null ? rawBody : { payload: rawBody }),
      rawBody: rawBodyText,
      ...(botId ? { botId } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
    });
    const responseBody = result.responseBody ?? { ok: result.ok, replies: result.replies };
    if (result.status === 400) {
      return c.json(responseBody, 400);
    }
    if (result.status === 401) {
      return c.json(responseBody, 401);
    }
    if (result.status === 503) {
      // Bugfix：Bot 业务失败必须把可重试状态透传给 HTTP provider；返回 200 会让
      // webhook/网关误以为消息已消费，效果与提前提交 Telegram offset 相同。
      return c.json(responseBody, 503);
    }
    return c.json(responseBody, 200);
  };

  app.post("/api/bots/:provider", handleBotCallback);
  app.post("/api/bots/:provider/:botId", handleBotCallback);

  // Bug 原因：旧 `/api/connect-remote` + `/ws/remote/:id` 会在 Server 内另起临时 stdio
  // runtime，绕过 R3 的 Window Host → Source Server attachment 主链；两个入口必须一起不可达。

  if (options.staticRoot?.trim()) {
    const staticRoot = options.staticRoot.trim();
    app.get("*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const filePath = await resolveStaticFile(staticRoot, pathname, options.spaFallback ?? true);
      if (!filePath) {
        return c.notFound();
      }
      return c.body(await readFile(filePath), 200, {
        "Cache-Control": filePath.endsWith("index.html")
          ? "no-cache"
          : "public, max-age=31536000, immutable",
        "Content-Type": staticContentType(filePath),
      });
    });
  }

  // TLS 材料存在时走 node:https；@hono/node-server 通过 createServer 覆盖项创建
  // HTTPS 服务，@hono/node-ws 的 injectWebSocket 只挂 "upgrade" 事件，对 https.Server 同样生效。
  const server = serve(
    {
      fetch: app.fetch,
      hostname: options.host,
      port,
      ...(options.tls
        ? {
            createServer: createHttpsServer,
            serverOptions: {
              key: options.tls.key,
              cert: options.tls.cert,
            } satisfies HttpsServerOptions,
          }
        : {}),
    },
    () => {
      const address = server.address();
      const listenPort = typeof address === "object" && address ? address.port : port;
      const listenHost = options.host?.trim() || "localhost";
      const scheme = tlsEnabled ? "https" : "http";
      log(`${scheme}://${listenHost}:${listenPort}`);
    },
  );

  injectWebSocket(server);

  return server;
}
