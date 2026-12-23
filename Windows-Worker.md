# 在 Windows 上接入 Steer Worker

用平时登录 Windows 的账号打开 PowerShell。请准备 Git for Windows、带 npm 的 Node.js 24 或更新版本以及已登录的 Codex CLI。先用 `codex.cmd login status` 检查 npm 版，原生程序用 `codex.exe login status`。不在 PATH 中时，可把 `STEER_CODEX_BIN` 设为可信的 codex.exe 或 codex.cmd 绝对路径，非默认 Codex 目录可用 `STEER_CODEX_HOME` 指定。

此入口只安装独立的原生 Codex Worker，支持普通任务、实时对话和主 Agent 整单。引擎、MiniMax、GLM、GitHub 自动交付和依赖 Unix 的测试工具继续使用原有节点。Windows 上的 Codex CLI 由本机维护。

## 先检查，再登记

从 [Steer 插件仓库](https://github.com/togally/steer-autoloop-plugins/blob/develop/install.ps1) 核对入口。在 PowerShell 中将仓库检出到临时目录，运行不登记的检查。

```powershell
$src = Join-Path $env:TEMP ("steer-source-" + [guid]::NewGuid().ToString("N"))
git.exe clone --depth 1 --branch develop https://github.com/togally/steer-autoloop-plugins.git $src
if ($LASTEXITCODE -ne 0) { throw "Steer download failed" }
& "$src\install.ps1" -Check
```

检查会在临时目录取回固定版本、安装锁定依赖、检查 Codex 版本和插件加载。它不登记设备、不启动后台任务，也不代表真实沙箱已通过。准备好后在同一个窗口运行安装。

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

## 主 Agent 整单

在 Steer 研发工作台选择主 Agent 和已升级的在线节点，发送任务。主 Agent 在节点内按需分工，用户可直接回复、补充复测结果、暂停、恢复和按版本审核。已有分步任务继续走原通道，不会导入或自动重启。旧版节点没有整单回执，需先升级。

平台用现有 MQTT 会话传递任务，启动时读取已同步的 Nacos 角色、提示词和手册并固定到本单。任务和本地 Git 候选按用户与节点保存在已确认工作根目录下的 `.steer-primary`，请保留该目录。更换节点或工作目录不能直接取回旧任务。节点异常重启后原单暂停，由本人恢复。正在运行时安装器会等待或停止升级。

该入口供新项目开发和本机候选审核。文件预览为只读文本。审核通过仅结束本轮，不会自动创建外部仓库、推送 PR、签名或发布。依赖本机没有的实测工具时会保留原单并明确失败。独立验证页仍隔离运行，不能提交正式单。
