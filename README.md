# Steer Autoloop 插件

Steer 节点使用 [引擎管理插件](steer-engine-management/channel.ts) 主动连接 MQTT，负责节点上报、自检、配置发布回执和业务事件转发。邮箱采集运行在 Steer Java 服务。操作入口为仓库根目录的 `./steer.sh`。首次安装、注册、切换与上线核对见[节点操作指南](节点操作指南.md)。

运行 Node.js 24 下的 `node --test tests/*.test.mjs` 可验证节点设置、领证、发布与观测。真实 MQTT 和 Autoloop 的集成场景位于 [tests/integration](tests/integration)。

<details>
<summary>历史 RocketMQ 回退组件与安装方式</summary>


| 插件目录 | 用途 |
| --- | --- |
| [steer-mq-source](steer-mq-source/source.ts) | 验证由 Steer 转发的 RocketMQ 信封，翻译成 Hub 可以匹配的标准事件。 |
| [steer-mq-channel](steer-mq-channel/channel.ts) | 从 Hub 领取通知或提问，通过本机 Unix 套接字交给 Steer，等待保存回执，并将用户回答送回 Hub。 |

## 测试

从本仓库根目录使用 Node.js 24 或更新版本运行 `node --test tests/*.test.mjs`。两个入口仅使用 Node 内置模块。完整 RocketMQ、Hub 和 Java 适配器联调见 [Steer 测试说明](https://github.com/togally/axis-service/blob/develop/axis-modules/steer/README.md)。

## 安装到指定引擎

先检出与 Steer 兼容的版本（当前为 `v1.0.0`）。每个插件目录须分别位于引擎的 `plugins/` 下。Autoloop v1.9.2 的 `add` 按仓库名选择目录，直接对本合集运行该命令不能安装这两个独立入口。

以下命令供 Ubuntu 的引擎运行用户从本仓库根目录执行。它只做首次安装，发现任一目标已存在即停止。完整配置、密钥、通道权限和 Java 适配器的启动方式见 [Steer 对接说明](https://github.com/togally/axis-service/blob/develop/axis-modules/steer/doc/技术文档/mq-plugins.md)。

```sh
(
  set -eu
  umask 077
  dest="${AGENT_AUTOLOOP_HOME:-$HOME/.agent-autoloop}/plugins"
  for name in steer-mq-source steer-mq-channel; do
    if [ -e "$dest/$name" ] || [ -L "$dest/$name" ]; then
      echo "目标已存在：$dest/$name" >&2
      exit 1
    fi
  done
  mkdir -p "$dest"
  mkdir "$dest/steer-mq-source" "$dest/steer-mq-channel"
  install -m 600 steer-mq-source/source.ts "$dest/steer-mq-source/source.ts"
  install -m 600 steer-mq-channel/channel.ts "$dest/steer-mq-channel/channel.ts"
)
```

</details>

## 引擎管理插件的 Worker 观测

在引擎主机以具备只读权限的服务身份运行 `node steer-engine-management/workers.mjs /path/to/hub.db`，输出 OSD 的 workers 数组。采样依据 Autoloop v1.9.2 的真实报到记录，未配置 Agent 的 Worker 也可出现。lastSeenAt 是引擎记录的最近报到时间。capacity 暂无来源时返回 null。数据库不可读或结构不兼容会报错退出，调用方应记录采样失败并保留前次成功观测。

### 通过 MQTT 上报到 Steer

将整个 `steer-engine-management` 目录放入目标引擎的 `plugins/`，在该目录执行 `npm ci --omit=dev`。Autoloop 通过原生 `channel.ts` 入口加载常驻上报程序。按本机通道配置流程为该通道配置已有通道密钥，再在该通道配置中指定以下选项。

| 选项 | 填写内容 |
| --- | --- |
| `use` | `steer-engine-management` |
| `engineId`、`engineEpoch`、`clientId` | 平台分配的引擎雪花 ID 字符串、节点身份代次、MQTT 客户端标识 |
| `brokerAddress` | 用户端可访问的 `mqtts://主机:端口` |
| `appHome` | 可选，Autoloop 实际运行的源码目录。默认在引擎主目录下的 app。 |

引擎进程从环境变量 `STEER_NODE_CA_FILE`、`STEER_NODE_CERT_FILE`、`STEER_NODE_KEY_FILE` 读取 CA、客户端证书和私钥文件。Broker 将证书身份限制到本引擎的 Client ID 和上报主题。只有本机回环测试允许明文 MQTT。若 Broker 还要求账号认证，通过 `STEER_NODE_MQTT_USERNAME` 和 `STEER_NODE_MQTT_PASSWORD` 注入。

连接成功立即读取引擎的 Worker 报到记录，之后每 30 秒重读一次并以 QoS 1 发布 OSD。读库失败保留上一次有效观测；服务端据此计算延迟和离线。开启规则发布后，管理通道也会上报本机 Agent 名称与所属 Worker。

### MQTT 客户端命名

Steer 使用 `{环境}-{客户端}-{服务}-{编号}`。例如，测试环境的第一个平台实例是 `test-steer-platform-001`，第一个 Autoloop 引擎节点是 `test-steer-autoloop-001`。按实例所属环境命名，同一实例重新连接时使用原 ID。两个同时在线的同类实例须使用不同编号。

使用 WSS 时，节点从 `STEER_NODE_MQTT_BROKER_URI`、`STEER_NODE_MQTT_USERNAME`、`STEER_NODE_MQTT_PASSWORD` 读取连接配置。已领证节点迁移至新 ID 时，用 `STEER_NODE_MQTT_CLIENT_ID` 指定平台为该节点分配的名称。Broker 的账号授权须同时匹配这个客户端 ID 和该引擎的消息主题。已登记的证书身份继续用于校验历史与新回执。

### 首次接入

1. 管理员在 Steer 的引擎列表新建引擎，并点击该行的「生成接入码」。有效期为十分钟，重新生成会立即废止旧码。刷新页面后需要重新生成才能再次看到明文。
2. 已安装管理插件的节点，用运行 Autoloop 的同一个系统账号执行下面的命令，在提示出现后粘贴接入码。命令依赖 Node 24 和 OpenSSL。平台使用私有 HTTPS CA 时，启动前通过 `NODE_EXTRA_CA_CERTS` 配置可信 CA 文件。
3. 命令把私钥保存在引擎主目录的 `steer-node/`，向平台发送公钥签名请求，领取该引擎专属证书。原生管理通道只需配置 `use: steer-engine-management` 和 Autoloop 通道自身的 key，默认读取该目录中的身份。对于尚未启用通道的引擎，按原生流程启用管理通道。已领证的节点优先使用本机保存的身份。
4. 首份有效上报到达后，管理台自动显示“在线”；对应的 Worker 在它首次向该引擎认证报到后出现。领证后长时间仍显示“尚未报到”时，查看节点插件日志、EMQX 对该证书的授权和 Java 订阅状态。

```sh
node steer-engine-management/enroll.mjs --server https://steer.example.test --broker-ca /etc/steer/broker-ca.pem
```

接入码仅在交互输入或标准输入中提供。若服务已经签发、节点在保存身份前失去响应，请保留节点的请求目录并核对平台签发记录，再由管理员撤销遗留身份后重新接入。

### 规则发布与虚构申请验证

在管理通道的本机配置中设置 `releaseEnabled: true`。目标引擎需要允许管理通道原子更新实际使用的 rules.json，并允许读取 hub.db。在 EMQX 中为该节点开通本引擎的 `down/command`、`down/event` 订阅以及 `up/receipt` 发布，使用 QoS 1。已有上报节点可通过相同插件升级接入发布功能。

绑定已有原生 Agent 后，Steer 发出带基线摘要的候选规则。管理插件保留本机其他规则和 Agent 的执行配置，使用原生规则解析器验证候选，再原子替换配置文件。读取引擎实际加载的配置并核对成功后才发送 LOADED。配置冲突或解析失败会给出原因。操作记录保存在引擎主目录下的 steer-node/release-state.json，正常重启会继续使用同一份记录。

验证申请需要在隔离环境登记来源 `steer-application`，给管理通道配置只属于这个来源的本机 `testSourceKey`。Steer 的验证入口投递 `application.progress`。管理插件用原生事件接口提交，以该事件关联的运行、完成结果及接单时的配置核对 Agent 与 Worker。建议选择一个使用本机测试脚本的 Agent，测试申请不涉及真实业务。

### 邮箱分诊与待办续办

邮箱账号由 Steer 的 Java 邮箱插件读取。Autoloop 节点复用引擎管理插件的 MQTT 连接，把这封信交给指定的原生 Agent。当用户在 Steer 待办选择「帮我起草回复」，同一 Agent 领取引擎根据卡片回答生成的下一轮任务。结果以草稿形式返回 Steer 供审阅。

1. 在目标引擎的规则配置中声明来源 `steer-mail`（收信）、`steer-mail-result`（草稿），以及通道 `steer-mail`（平台待办）。为收信来源和平台待办通道分别生成原生密钥，并以环境变量 `STEER_MAIL_SOURCE_KEY`、`STEER_MAIL_CHANNEL_KEY` 提供给管理插件进程。
2. 将[邮箱分诊规则](examples/mail-triage-rule.json)加入引擎规则。把 `to` 改为目标 Worker 已绑定的 Agent，把 `cwd` 改为该 Worker 有权访问的专用目录。保留规则名称、来源、通道和草稿事件类型，以便按同一封邮件核对两轮执行。
运行 `agent-autoloop rules explain` 核对配置能通过解析、邮箱来源与通道已登记，并为邮箱 Agent 选择本机 Codex 登录账号可用的模型。邮箱绑定会检查引擎实际加载的来源和通道。

3. 在引擎管理插件配置中启用 `mailEnabled: true`。沿用本引擎的 MQTT 主题与身份；本机 `config.json` 的 `url` 应指向该引擎的回环 HTTP 地址。插件用来源密钥调用原生事件接口，用通道密钥登记卡片送达、提交本人回答，并从本机数据库读取实际执行结果。
4. 平台在收到分诊卡片或无需回复回执前重投相同邮件；收到回答后重投相同回答，直到取得草稿或结束回执。邮件 UUID、卡片编号、答题人、所选选项和原生执行记录共同限定结果归属。实际投递使用每个引擎独立的 MQTT 主题，禁止日志记录邮件正文和密钥。

隔离集成测试用两轮原生 Worker 协议验证卡片追溯、重复提交和草稿回传。

```sh
node tests/integration/mail-reply.mjs /path/to/agent-autoloop/app
```

### 凭码接入和更换引擎

在安装好的插件目录运行 `bash configure.sh`。首次接入输入 Steer HTTPS 地址、Broker CA 和管理台的一次性接入码。平台自动分配独立 MQTT 身份，脚本配置原生管理通道并等待首次心跳得到 Broker 确认。在 Steer 引擎详情中核对客户端 ID 和实际上报的 Worker。使用私有 HTTPS CA 时先设置 `NODE_EXTRA_CA_CERTS`。

* **原引擎换电脑**：在该引擎行生成换机接入码，在新机器上输入。生成码时旧机仍可工作。新机认领后，平台按顺序回收旧节点权限、开通新节点。规则绑定保留，依赖特定 Worker 的任务需要在页面核对 Worker。
* **本机改接另一引擎**：运行同一脚本，选 2 并输入目标引擎的码。原服务停止后，在相同目录、端口和 Worker 上切换身份。新引擎上报成功后完成切换；认领或上报失败，脚本恢复原配置并等待原引擎的上报。脚本中断后重新运行可恢复。
* **已领证节点升级**：选 1 并输入该引擎的新码。节点以原私钥签署与本次接入码绑定的申请，保留原客户端 ID。后续重启直接复用受保护的身份文件。旧版手工配置的 Broker 账号由原管理员负责退役。
