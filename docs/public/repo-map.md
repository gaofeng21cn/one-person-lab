# OPL 仓库地图

本文只帮助读者找到 authority owner，不维护分支、版本、候选状态或发布进度。

## 产品 owners

| 仓库 | 角色 |
| --- | --- |
| [`one-person-lab`](https://github.com/gaofeng21cn/one-person-lab) | OPL Base / Framework |
| [`one-person-lab-app`](https://github.com/gaofeng21cn/one-person-lab-app) | One Person Lab App |
| [`one-person-lab-cloud`](https://github.com/gaofeng21cn/one-person-lab-cloud) | OPL Cloud |

GUI Shell 由 [App adapter contract](https://github.com/gaofeng21cn/one-person-lab-app/blob/main/contracts/app-shell-adapter.json) 选择。
当前 `opl-studio` 提供 Desktop、WebUI 和 Docker 的生产构建实现，并持有 DSH/Cordis
Application Host；产品与发布 truth 归 App，Framework runtime 与 Package projection
归 Framework。两个 Host 的范围见 [Host scope boundary](../architecture.md#host-scope-boundary)。

## Foundry Package owner 示例

- [`med-autoscience`](https://github.com/gaofeng21cn/med-autoscience)：医学研究与论文；
- [`med-autopractice`](https://github.com/gaofeng21cn/med-autopractice)：临床实践工作流；
- [`med-autocast`](https://github.com/gaofeng21cn/med-autocast)：医学科普视频制作；
- [`med-autogrant`](https://github.com/gaofeng21cn/med-autogrant)：基金申请；
- [`opl-slideforge`](https://github.com/gaofeng21cn/opl-slideforge)：演示与视觉交付；
- [`opl-meta-agent`](https://github.com/gaofeng21cn/opl-meta-agent)：Agent设计与诊断；
- [`opl-bookforge`](https://github.com/gaofeng21cn/opl-bookforge)：书籍与长文档。

以上只帮助读者找到专业 owner，并非完整成员目录。成员资格、installed 状态与可调用入口
由 owner descriptor、native carrier 和 Framework projection 动态提供；读取入口见
[动态真相入口](../status.md#动态真相入口)。

## 支撑 owners

- [`opl-flow`](https://github.com/gaofeng21cn/opl-flow)：工作方式、profile和开发协作能力；
- [`opl-catalog`](https://github.com/gaofeng21cn/opl-catalog)：官方 Package 投影、不可变 payload 与允许清单；
- [`opl-release`](https://github.com/gaofeng21cn/opl-release)：跨产品每日调度、状态观测与复用发布控制面；
- [`opl-fleet-bridge`](https://github.com/gaofeng21cn/opl-fleet-bridge)：多机 Fleet Bridge 与节点协作；
- [`opl-link-ios`](https://github.com/gaofeng21cn/opl-link-ios)：手机远控客户端、Web 工作台与连接中继服务；
- [`kvm-bridge`](https://github.com/gaofeng21cn/kvm-bridge)：远程 KVM 主机访问；
- [`homebrew-one-person-lab`](https://github.com/gaofeng21cn/homebrew-one-person-lab)：Homebrew分发；
- 其他专业Package、provider和integration：以各自owner descriptor为准。

## 选择入口

- 使用产品 -> App；
- 开发通用runtime/contract -> Framework；
- 开发专业能力 -> 对应Package owner；
- 远端资源与协作 -> Cloud；
- 处理安装或发布 -> 对应artifact/carrier owner。
