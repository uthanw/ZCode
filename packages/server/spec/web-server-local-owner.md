# Web 工作台的持库身份

`packages/server/src/entry-http.ts` 默认是**工作台**：浏览器直接使用这台机器，项目与会话行为和 Electron 桌面版的本机一致。

## 产品规则

- 未选项目也能新建会话；草稿目录由 Host 分配，会话显示在“未归类”。
- 项目允许 0..n 个目录，可增删目录、可删除后恢复；会话可移入或移出项目。
- 不出现 `project.remote-*` 限制。浏览器与服务端是否在同一台电脑，不改变以上规则。

## 状态所有者

组织库（`tasks-index.sqlite`）的 `ownerHostId` 决定全部规则，UI 与服务只读取它，不另设开关：

| `ZCODE_SERVER_ROLE`     | ownerHostId             | 用途                                       |
| ----------------------- | ----------------------- | ------------------------------------------ |
| 未设置 / `workbench`    | `local`                 | 浏览器工作台（默认）                       |
| `source-server`         | `remote:server:<id>`    | 供桌面版按 URL 连接，保留远程单目录规则    |

其他取值拒绝启动。`workbench` 不声明 `virtualProjects` 能力，因为桌面版会把声明该能力的服务当作远端持库宿主。Source Server Core（`packages/zcode-server-cli`）不受影响，始终是远端宿主。

## 旧数据接管

旧版 Web 入口把数据记在 `remote:server:<id>` 下。工作台在开放 RPC 前，用一个写事务把**本机同一 id** 的项目、会话、定时与闲时任务改为 `local`：

```text
migrateApplicationStorage(local) -> adoptHostOwnership(旧 id -> local) -> createLocalServices -> 开放 /ws
```

- 幂等，每次启动执行；没有旧行时不写。
- 项目重名时追加序号；`local` 已有相同 task ID 的会话保持原样。
- 以远程 workspace identity 为键的行属于桌面远程连接，不接管。
- 接管不可逆：之后改用 `source-server` 不会移回数据。

## 验收

1. 空数据目录启动，浏览器不选项目新建会话：`prepareSession` 返回目录且 `projectId` 为 null。
2. 创建两个目录的项目成功，`hostId` 为 `local`。
3. 旧身份的数据在重启后出现在 `local` 项目树；再次重启结果不变。
4. `ZCODE_SERVER_ROLE=source-server` 时，无项目新建仍报 `project.remote-project-required`。
