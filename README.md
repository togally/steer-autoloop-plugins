# Steer Autoloop 插件

在同一个仓库维护两个可独立加载的 Autoloop 插件，与 Autoloop v1.9.2 配套。

| 插件目录 | 用途 |
| --- | --- |
| [steer-mq-source](steer-mq-source/source.ts) | 验证由 Steer 转发的 RocketMQ 信封，翻译成 Hub 可以匹配的标准事件。 |
| [steer-mq-channel](steer-mq-channel/channel.ts) | 从 Hub 领取通知或提问，通过本机 Unix 套接字交给 Steer，等待保存回执，并将用户回答送回 Hub。 |

## 测试

从本仓库根目录使用 Node.js 24 或更新版本运行 `node --test tests/*.test.mjs`。两个入口仅使用 Node 内置模块。完整 RocketMQ、Hub 和 Java 适配器联调见 [Steer 测试说明](https://github.com/togally/axis-service/blob/develop/axis-modules/steer/README.md)。

## 安装到指定引擎

先检出与 Steer 兼容的版本（当前为 `v1.0.0`）。每个插件目录须分别位于引擎的 `plugins/` 下。Autoloop v1.9.2 的 `add` 按仓库名选择目录，直接对本合集运行该命令不能安装这两个独立入口。

以下命令供 Ubuntu 的引擎运行用户从本仓库根目录执行。它只做首次安装，发现任一目标已存在即停止。完整配置、密钥、通道权限和 Java 适配器的启动方式见 [Steer 对接说明](https://github.com/togally/axis-service/blob/develop/axis-modules/steer/docs/mq-plugins.md)。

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

## 引擎管理插件的 Worker 观测

在引擎主机以具备只读权限的服务身份运行 `node steer-engine-management/workers.mjs /path/to/hub.db`，输出 OSD 的 workers 数组。采样依据 Autoloop v1.9.2 的真实报到记录，未配置 Agent 的 Worker 也可出现。lastSeenAt 是引擎记录的最近报到时间。capacity 暂无来源时返回 null。数据库不可读或结构不兼容会报错退出，调用方应记录采样失败并保留前次成功观测。
