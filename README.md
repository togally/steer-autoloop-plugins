# Steer Autoloop 插件

本仓库维护 Autoloop 引擎和 Worker 与 Steer 之间的通信适配器，以及两个角色共用的安装入口。安装、接入、升级和验收步骤见[节点操作指南](节点操作指南.md)。

在 Mac 或 Ubuntu 的终端执行，按提示选择引擎或 Worker。

```sh
curl -fsSL https://raw.githubusercontent.com/togally/steer-autoloop-plugins/develop/install.sh | bash
```

| 组件 | 职责 |
| --- | --- |
| [steer.sh](steer.sh) | 选择角色，准备环境，安装或复用 Autoloop，接入后检查状态。 |
| [引擎管理插件](steer-engine-management/) | 经 MQTT 接收管理请求、应用规则、转发业务事件、上报真实运行回执，并承接远端 Worker 的原生操作。 |
| [Worker MQTT 接入](steer-engine-management/worker-enroll.mjs) | 以短期身份发现引擎、单选注册；正式身份的主题限于所选引擎与本 Worker。 |
| [邮箱分诊示例](examples/mail-triage-rule.json) | 邮件由 Steer Java 插件采集，Autoloop 匹配规则、调度 Agent，返回待办和回复草稿。 |
| [历史来源](steer-mq-source/)和[历史通道](steer-mq-channel/) | 保留既有版本使用的适配器，当前安装流程使用 MQTT。 |

发布 Codex Agent 前，默认引擎插件会要求目标 Worker 用当前登录身份试跑所选模型和推理级别。CLI 明确要求升级时，Worker 从官方 npm 仓库安装独立候选版本，只有模型试跑和沙箱检查都通过才启用候选。运行中的任务继续使用启动时的版本，接入身份沿用。账号不支持、Worker 未响应或升级失败时，Agent 配置不会写入引擎。引擎和 Worker 都需要安装支持这项检查的插件版本。

## MiniMax Code

用 MiniMax API Key 安装和配置独立 Worker、更新 CLI，并通过 Steer 邮件规则调用模型。详见 [MiniMax Code 操作手册](节点操作指南.md#minimax-code-worker)。

## 本地验证

使用 Node.js 24 或更新版本，在仓库根目录运行：

```sh
npm ci --prefix steer-engine-management --omit=dev
node --test tests/*.test.mjs
```

[原生集成测试](tests/integration/)覆盖规则发布、邮箱续办和 Worker 接单。[CI 工作流](.github/workflows/)记录 Autoloop 兼容基线和对应测试命令。
