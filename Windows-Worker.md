# 在 Windows 上接入 Steer Worker

用平时登录 Windows 的账号打开 PowerShell。请准备 Git for Windows、带 npm 的 Node.js 24 或更新版本以及已登录的 Codex CLI。先用 `codex.cmd login status` 检查 npm 版，原生程序用 `codex.exe login status`。不在 PATH 中时，可把 `STEER_CODEX_BIN` 设为可信的 codex.exe 或 codex.cmd 绝对路径，非默认 Codex 目录可用 `STEER_CODEX_HOME` 指定。

此入口只安装独立的原生 Codex Worker，支持普通任务、实时对话和研发整单。引擎、MiniMax、GLM、GitHub 自动交付和依赖 Unix 的测试工具继续使用原有节点。Windows 上的 Codex CLI 由本机维护。

## 先检查，再登记

从 [Steer 插件仓库](https://github.com/togally/steer-autoloop-plugins/blob/develop/install.ps1) 核对入口。在 PowerShell 中将仓库检出到临时目录，运行不登记的检查。

```powershell
$src = Join-Path $env:TEMP ("steer-source-" + [guid]::NewGuid().ToString("N"))
git.exe clone --depth 1 --branch develop https://github.com/togally/steer-autoloop-plugins.git $src
if ($LASTEXITCODE -ne 0) { throw "Steer download failed" }
& "$src\install.ps1" -Check
```

检查会在临时目录取回固定版本、安装锁定依赖、检查 Codex 版本和插件加载，并启动隔离浏览器，验证点击、保存和重新载入。请先安装 Chrome 或 Edge。它不登记设备、不启动后台任务，也不代表 Codex 的读写隔离已通过。准备好后在同一个窗口运行安装。正式替换前还会在临时目录用整单审查的权限和命令环境验证能读取文件且不能写入。检查失败时保留旧版。

独立审查受阻时，Worker 只对当前完整的可预览文本清单尝试一次同版复审，最多 24 个文件、原文合计 96 KiB。材料大小、版本或敏感内容检查不通过就保留原件和回执。环境阻塞不占开发返工次数，独立审查和实测仍须分别通过。

```powershell
& "$src\install.ps1" -Name win-worker
```

安装会核对 Codex 登录，并用本机权限配置验证实际的读写隔离。默认方案是 MXC。已按 [Codex Windows 沙箱说明](https://learn.chatgpt.com/docs/windows/windows-sandbox) 配置好 elevated 的电脑可额外指定 `-Sandbox elevated`。验证失败会停止，不会降级到无隔离执行。

在 Steer 的 Worker 列表生成一次性接入码，等终端提示后粘贴，输入时不会显示。按序号选引擎，或预先传 `-Engine` 指定列表中的引擎 ID。请勿把接入码写入命令、文件或聊天。若已有同名节点，请先区分设备，避免复用其他机器的身份。

首次启动会在当前用户下创建登录任务。收到引擎的本轮在线确认后，到管理台确认 `~/steer-work`，对应当前用户的 `%USERPROFILE%\steer-work`。子目录用相对路径，例如 `rd/demo`。不填盘符、共享地址或目录联接。建议先在空白目录派一条普通 Codex 任务，核对结果，再重新登录 Windows 确认恢复在线。电脑休眠、关机或退出登录期间不接单。

## 查看、停止与升级

```powershell
node.exe "$env:USERPROFILE\.steer-worker\manage.mjs" status
node.exe "$env:USERPROFILE\.steer-worker\manage.mjs" stop
node.exe "$env:USERPROFILE\.steer-worker\manage.mjs" start
node.exe "$env:USERPROFILE\.steer-worker\manage.mjs" restart
```

每行是单独的操作。status 展示后台状态和近期认证结果，stop 会移除当前节点的登录任务，start 重新登记后台任务。排查时查看 `%USERPROFILE%\.steer-worker\logs\up.log`。不要公开日志全文或配置文件。

升级时重新获取最新版安装脚本并执行，已登记的机器复用原身份。存在运行中任务时请等本轮结束。新程序切换或上线确认失败会尝试恢复上一版。若提示恢复未完成，保留原目录和备份，先核实后台任务与网络。首次登记已完成但启动失败时，修复后重跑安装，沿用同一份配置即可。停用节点后，可在管理台撤销该设备的接入权限。

## 研发整单

打开 Steer 研发工作台，点「新建任务」并选择在线 Worker，也可以从项目或需求池发起。写下目标，由同一台 Worker 负责规划、分工、复测和提交审核。审核时可写明意见并「驳回修改」，在原单查看下一版。已归档的旧流程任务供查阅，升级不会重启它们。

平台用现有 MQTT 会话传递任务，启动时读取已同步的 Nacos 角色、提示词和手册并固定到本单。任务和本地 Git 候选按用户与节点保存在已确认工作根目录下的 `.steer-primary`，请保留该目录。更换节点或工作目录不能直接取回旧任务。节点异常重启后原单暂停，由本人恢复。正在运行时安装器会等待或停止升级。

该入口供新项目开发和本机候选审核。文件预览为只读文本。审核通过仅结束本轮，不会自动创建外部仓库、推送 PR、签名或发布。依赖本机没有的实测工具时会保留原单并明确失败。独立验证页仍隔离运行，不能提交正式单。

### 正式任务主 Agent 的本机权限

新装默认关闭。首次安装时在安装命令后加 `-FormalLeadAccess On` 即可开启。已登记的节点等任务空闲后重新运行安装入口，省略这个参数会沿用原设置，传 `Off` 可以关闭。以下两行分别用于检查和实际启用。

```powershell
& "$src\install.ps1" -Check -FormalLeadAccess On
& "$src\install.ps1" -FormalLeadAccess On
```

`-Check` 仅在临时目录预检，不读取原节点设置，也不改动运行中的节点。安装后可在本机 `%USERPROFILE%\.steer-worker\steer-node\worker-runtime.json` 查看 `formalLeadAccess`。本节点所有项目的新单和续办单都沿用这一设置。其他节点单独设置，任务消息和仓库内容不能打开开关。

开启后，正式主岗可以联网、运行命令、使用 Git，并读写本单的 `work` 目录。独立立项复核、审查、测试、子岗、演练和普通任务的权限不变。请只在信任接单来源的节点上开启。主岗能将工作区数据发送到网络，操作系统账号权限不变。

Windows MXC 在主岗会话期间给本单分配一个临时空闲盘符，结束后解除。Git for Windows 使用 `Program Files\Git\cmd`，在 PowerShell 中用 `Set-Location -LiteralPath $env:STEER_TASK_ROOT` 进入本单。源码参考副本放在 `work\.sources\<仓库短名>`，不进入交付清单。开关不注入个人 Git 登录凭据。私仓需要另行授权取源，交付候选仍由 Worker 管理。

## 网页交付中断后

安装检查失败时保留原服务。正式网页任务在准备仓库前会再次用接单账号自检。浏览器启动异常会尝试其他已安装的浏览器和独立临时目录，执行中断时会保留本单文件并自动复检一次。仍然不可用时，请查看具体提示。修复环境后在原任务点「继续」可以复测原场景，发送补充意见会交由 Worker 重新评估。

试用只展示同一版已核验的网页。预览与管理台隔离，关闭预览会清空试用数据。若版本或文件摘要发生变化，请重新读取最新送审版。
