# TestFlight 内部试用交付

受信 Mac 本地入口为 `release.mjs`，要求 Node 24、Xcode、已配置的签名和一份本端能重新导出的原单。只支持单个独立 iOS 应用、十进制递增构建号及指定内部组。Windows 向 Mac 远程转发和跨机同步尚未启用。模型、网页、MQTT 消息都不能传入授权或凭据。

## 预检

```sh
node release.mjs --home "$LAB_HOME" --id "$TASK_ID" --version "$TASK_VERSION" \
  --app "$APPLE_APP_ID" --group "$INTERNAL_GROUP_UUID" --team "$TEAM_ID" \
  --bundle "$BUNDLE_ID" --marketing "$MARKETING_VERSION" --build "$BUILD_NUMBER"
```

默认从原单重新导出已验证的提交，并检查适用的实拍、视觉对照、联调和源码回执。受审计的独立副本用 iPhoneOS Release 无签名构建，检查实际产物的版本号、应用标识、方向与图标。不会访问 Apple API。输出中的 spec 标识了交付范围，candidate 绑定原单、版本、提交和计划摘要。

## 经本人确认后

1. 由受信操作人把 spec 的字段原样放在 `$LAB_HOME/release-<任务编号>.json` 的顶层。另加 task（原单编号）、action（固定为 `upload-internal-testflight`）、expires（限定本次操作的 ISO 时间）。目录和文件分别只允许本人访问，macOS 权限为 0700 和 0600。不要让模型代写文件。
2. 受信操作人在 `$LAB_HOME/release-access.json` 提供 jwt 字段，仅保存外部授信进程颁发的临时令牌。工具不提取浏览器或个人密钥。参见 Apple 的[临时令牌](https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests)。签名上传走 Mac 已配置的 Xcode，禁止自动注册设备和更新描述文件。先解决过期账号、证书或授权，不要扩大分发范围。
3. 同一命令追加 `--submit`。先核对应用、内部组、是否有其他自动接收组以及远端[构建清单](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-builds)，再预检、归档、核验签名与重复检查授权。上传限制内部 TestFlight，固定构建号，不提交正式审核，不代答合规问卷。
4. 约每 15 秒读回一次，最多等待约五分钟。Apple 返回有效、未过期的同号 iOS 构建后才[分配](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-betagroups-_id_-relationships-builds)，仅在[指定组的构建清单](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-betagroups-_id_-builds)实际出现对应 ID 后返回 group-verified。它不能证明测试员已安装或设备可用。

回执保存在 `$LAB_HOME/releases/`，作用域为本端同一应用、营销版本和构建号。processing、awaiting-group-readback 可原样重入查询。上传或分组写请求发送前先落盘，收到异常不重复写。upload-uncertain、失败状态或长期未读回时需要在 Apple 核实，换新构建需重新确认范围。若进程被强制终止，先核实锁内进程已停止，仅由操作人清除对应 .lock，保留 JSON。不同机器之间不共享本地锁。临时构建目录在正常退出时清理。

## 独立验证

```sh
node --test ../../tests/lab-release.test.mjs ../../tests/lab-ios-build.test.mjs ../../tests/lab-distribution.test.mjs
STEER_TEST_XCODE=1 node --test ../../tests/lab-release-runtime.test.mjs
```

使用合成应用测试本机无签名构建。授权、上传、处理和分配均用隔离测试替身验证。仍需真实授权后在受信 Mac 验证签名归档、Apple 权限和分组。
