# Web + Server 附件上传桥接（乐观路径 + 服务端注册表）

## 背景

Web 自托管（`entry-http` + `web`）下浏览器没有文件系统路径，渲染器对拖入/选择的文件是**同步**取路径的
（`platform.getPathForFile(file)` 无 await）。桌面端靠 Electron preload 直接返回 `File.path`；Web 端
`packages/web/src/webUpload.ts` 先返回一个**预测落盘路径**，再异步把字节传到服务器：

```
<serverWorkspace>/.uploads/<token>__<safeName>
```

服务端 `packages/server/src/uploadRegistry.ts` 负责 `/upload-register`（写占位）、`/upload-dedupe`
（SHA-256 秒传）、`/upload`（流式落盘）。`sendText` 前 `resolveAttachmentRefs` 把注册路径替换为真实路径。

`<serverWorkspace>` 由**服务端** `ZCODE_SERVER_WORKSPACE` 固定，`.uploads` 落盘根 = `<serverWorkspace>/.uploads`，
与当前打开的是哪个项目目录无关。客户端 `configureWebUpload({ workspaceRoot })` 用 `/api/server-info`
返回的 `workspaces[0].path` 注入同一根，二者同源，预测路径与落盘路径一致。

## 平台契约（`packages/web/src/platform/index.ts`）

- `getPathForFile(file)`：**无条件**返回 `getPathForFileOptimistic(file)`（乐观路径）。
  附件按绝对路径被 Agent 读取，因此不按活动工作区门控：即使当前任务挂在 `/root/studynote` 之类的
  其他本地项目下，`/root/ws/.uploads/...` 仍然可被读取，且与 `configureWebUpload` 注入的落盘根一致。
  `workspaceRoot` 未配置时（如未拿到 server-info）`getPathForFileOptimistic` 内部返回 `null`。
- `createTempTextAttachment(payload)`（长文本粘贴，规则见 `docs/ui/chat-long-paste-text-attachment.md`）：
  - 手机远控（有 platformProxy）：仍转发给桌面宿主，不走上传桥。
  - 普通 Web：调用方本来就 await，因此不用乐观路径；文本包成 `text/plain` File 后走 `uploadFileSmart`，
    **落盘成功后**返回服务端给出的路径，失败则 reject，由输入框展示错误，不生成附件。
  - 未配置 `workspaceRoot`：不提供该方法，输入框展示“当前平台不支持”。

```text
粘贴 → UI await createTempTextAttachment → /upload-register → /upload → 落盘 → 返回 path → 生成附件
```

- `selectFile` / `selectFiles` 保持 Web 空实现：附件选择一律走 UI 内置 `<input type=file>`，
  不把服务器路径回灌输入框。

## 类型判定（`useComposerAttachments`）

- `target.workspaceIdentity` 为空（Web+Server 本地托管工作区）→ 有 `localPath` 即 `localZeroCopy`，
  `uploadStatus = "ready"`，序列化只带 `localPath`，走注册表闸门，无大小/Base64 上限。
- identity 非空的远程工作区才需要 stage 到远端；Web+Server 不应出现此分支。

## 历史回归

`ed21ac2d` 删除 main.tsx 内联 `createWebPlatform`（曾挂 `getPathForFileOptimistic`）后，
`packages/web/src/platform/index.ts` 的共享实现漏补 `getPathForFile`（返回 `null`），导致 Web 端
所有附件都没有 `localPath`：普通二进制序列化成空内容（“无内容可读”），大图/大文件也因内联 base64
超上限被拒绝。现已在共享实现恢复 `getPathForFile: (file) => getPathForFileOptimistic(file)`。

## 回归

- 小图片/文本：服务端路径直传，正常。
- 普通二进制（任意大小 ≤ 上限）：不再出现 "has no readable content"。
- 超大图片/video/pdf：走路径引用，不再受内联 Base64 上限拒绝。
- 侧栏打开 `/root/ws` 之外的本地项目（如 `/root/studynote`）：同样走乐观路径上传，字节落到
  服务端 `.uploads` 根，Agent 按绝对路径读取。
- 粘贴达到阈值的长文本：出现“粘贴文本”附件，服务端文件与原文逐字节一致，发送后 Agent 能读到该路径。
- 上传接口失败时粘贴长文本：展示错误，不生成附件，也不写入正文。
