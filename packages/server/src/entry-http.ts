import {
  getAppConfigDir,
  createServerHostServices,
  createTopicResourcePeers,
} from "@zcode/services/node";
import { resolveHttpServerId } from "./http.js";
import {
  materializeBundledZCodeBuiltinProviderConfig,
  readBundledZCodeBuiltinProviderConfig,
} from "./bundledZCodeBuiltinProviderConfig.js";
import {
  createHttpServer,
} from "./http.js";
import { resolveWebServerTlsMaterial } from "./tls.js";

/** 默认是浏览器工作台；取值写错时拒绝启动，不能静默切换持库身份。 */
function resolveServerRole(): "workbench" | "source-server" {
  const role = process.env["ZCODE_SERVER_ROLE"]?.trim() || "workbench";
  if (role === "workbench" || role === "source-server") return role;
  throw new Error(`ZCODE_SERVER_ROLE 只支持 workbench 或 source-server，当前为 ${role}`);
}

async function main(): Promise<void> {
  const role = resolveServerRole();
  const zcodeBuiltinProviderConfigFilePath = await materializeBundledZCodeBuiltinProviderConfig({
    environmentConfigRoot: getAppConfigDir(),
    content: readBundledZCodeBuiltinProviderConfig(),
  });
  const port = Number(process.env["PORT"]) || 3030;
  const host = process.env["ZCODE_SERVER_HOST"]?.trim() || process.env["HOST"]?.trim() || undefined;
  const staticRoot = process.env["ZCODE_WEB_STATIC_ROOT"]?.trim() || undefined;
  const authToken = process.env["ZCODE_SERVER_AUTH_TOKEN"]?.trim() || undefined;
  // TLS 配置不完整或不可读时 resolve 会抛错，服务 fail fast，绝不静默回退 HTTP。
  const tls = await resolveWebServerTlsMaterial({
    certPath: process.env["ZCODE_SERVER_TLS_CERT"]?.trim() || undefined,
    keyPath: process.env["ZCODE_SERVER_TLS_KEY"]?.trim() || undefined,
    selfSigned: process.env["ZCODE_SERVER_TLS_SELF_SIGNED"]?.trim() === "1",
  });
  const topicResourcePeers = createTopicResourcePeers();
  const serverId = resolveHttpServerId();
  const { services, workspaceIdentityMapper, migrationFailedPathCount } =
    await createServerHostServices({
      topicResourceRelayChannel: (request) => topicResourcePeers.getChannel(request),
      sourceServerId: serverId,
      // Bug 原因：Web 入口一直以远端宿主持库，浏览器因此受远程规则限制，不选项目新建会话会报
      // project.remote-project-required。工作台就是本机，与 Electron 一样使用 local。
      projectOwner: role === "workbench" ? "local" : "source-server",
      zcodeBuiltinProviderConfigFilePath,
      providerProvisioningTargetEnabled: Boolean(authToken),
    });

  createHttpServer(services, port, {
    serverId,
    workspaceIdentityMapper,
    migrationFailedPathCount,
    virtualProjects: role === "source-server",
    topicResourcePeers,
    ...(host ? { host } : {}),
    ...(staticRoot ? { staticRoot, spaFallback: true } : {}),
    ...(authToken ? { authToken, authRequired: true } : {}),
    ...(tls ? { tls } : {}),
  });
}

void main().catch((error: unknown) => {
  console.error("[zcode-server:http] startup failed", error);
  process.exitCode = 1;
});
