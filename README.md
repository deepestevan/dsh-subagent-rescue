# dsh-subagent-rescue

给已经中断的子代理换 provider/model 继续跑，并在子代理会话里提供与主会话一致的模型选择器。

## 它做什么

- **抢救**：子代理因为额度耗尽、上游不可达、429 或超时结束后，用另一个 provider/model 在它自己的会话里接着做。已经读过的文件、已经推出的结论、上下文都留着，父子注册也留着（`send_message` 照常可用）。
- **模型选择**：子代理会话输入框右侧的模型控件。选中只记录路由，不发送、也不激活，下一次运行时才生效。
- **切换提醒**：子代理下一次请求会在历史里看到一行 `[model changed: …]`，知道上面的内容出自另一个模型。

## 兼容性

在 dsh 0.2.2-rc.5 上验证。依赖四处宿主行为：`subagents.requireManager().materialize`、`manager.submitMaterialized`、`agent.model.select`、`model/selection` 事件。升级 rc 之后先跑 `node test/run-all.mjs`，再用 `/subagent-rescue <id> --dry-run` 自检。

## 安装

```shell
dsh plugin --profile web add file:<path-to>/dsh-subagent-rescue-1.0.1.tgz
```

装完重启 `dsh web`：宿主半体在启动时加载，客户端 bundle 也在启动时读进内存，刷新页面不会换版本。

## 用法

```text
工具  subagent_rescue { session_id, provider, model, reasoning_effort?, prompt?, wait?, dry_run? }
命令  /subagent-rescue <sessionId> <provider> <model> [effort] [--dry-run] [--nowait] [--prompt-file <path>]
命令  /subagent-model <sessionId> <provider> <model> [effort]
```

`subagent_rescue` 需要审批；`dry_run` 只读，不恢复也不投递。`/subagent-model` 与输入框旁的控件只写路由。

## 适用场景

| 故障 | 症状 | 之后怎么做 |
| --- | --- | --- |
| 套餐额度耗尽 | 429、`usage limit`、`GoUsageLimitError` | 换到还有额度的 provider/model 续跑 |
| 上游不可达 | 连接被重置、长时间无响应 | 换 provider 续跑 |
| 流被掐断 | 回合以 error 或 aborted 收尾，工作只做了一半 | 换或留原模型续跑 |
| 模型下线 | 目录里查不到该模型 | 换到仍可用的模型 |

## 边界

| 不适用 | 原因 |
| --- | --- |
| 一次性子代理（`mode=one-shot`） | 没有续存描述，无法恢复 |
| 普通会话 | 请用官方模型选择器 |
| 没有 `parentSession` 的子代理会话 | 无法重建父子注册 |
| 目录里不存在的 provider/model | 写入前会被拒绝 |
| 会话写锁被其它实例占用 | 宿主拒绝，需先退出那个实例 |
| 父会话不存在且 `resumeParent: false` | 没有可挂载的树根 |

## 工作机制

- 路由的唯一记录点是会话里的 `model/selection` 事件：`model.select()` 写它，下一步与任何一次冷恢复都读它。resume 时传 `agentOptions` 不足以换模型——只要会话跑过请求，记录下来的旧路由优先。
- 复活走 `manager.materialize` 加 `submitMaterialized`，与官方冷恢复同一条路：`agents.resume`、父子注册、结算观察都在里面完成。
- 子代理的切换提醒由本插件补装 `agent/pre-step`；上游只给 web 会话创建的 agent 装这个钩子，子代理此前没有。

## 与同类插件的分工

| 插件 | 负责 | 与本插件 |
| --- | --- | --- |
| `dsh-subagent-model-picker` | 本会话之后新建子代理的默认模型 | 互补；控件会与本插件的相邻出现 |
| `dsh-model-dispatch` | 子代理路由锁，锁定后不可改 | 互斥，不要同装 |
| `dsh-subagent-model-badge`、`dsh-plugin-subagent-model-route` | 只读显示子代理实际使用的模型 | 显示重复，装一个即可 |
| `dsh-subagent-hub`、`dsh-subagent-model-scope` | 子代理模型白名单闸门 | 正交，可同装 |
| `@jayyuen66/dsh-session-rescue` | 根会话的回合补救 | 目标不同：它不处理子代理 |

## 安全

- 端点只写路由：不发送消息、不启动回合、不改新会话的默认模型。
- 只接受 `origin=subagent` 且 `mode=continuable` 的会话；普通会话一律拒绝。
- 模型在写入前经 `llm.resolveCallConfig` 校验，不可用不会落盘。
- 工具调用走 `tools/pre-execute` 审批门，未经批准不会执行。

## 测试

```shell
node test/run-all.mjs
```

六层：纯函数、上游契约、运行期形状、模型切换端点、客户端半体、真实包装载。需要已装宿主的两层在找不到宿主时自动跳过。

## 许可

MIT。
