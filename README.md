# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 共同观测事件与双采集端项目

同一观测试段可由两个合成采集端（主采 `primary`、备采 `backup`）分别记录同一观测事件。每路来件仍按本路独立链路、独立序号与通信签章接收和回执，互不阻塞；中心在**项目**层把各端已确认帧按观测时刻归并为唯一共同事件，避免把同一次观测统计两次。

- 值班员用 `open-project` 建立项目（观测区、时间窗、`singleLane` 单路暂用政策），用 `attach-window` 把两个试段分别按职责纳入。原有时段、采集端及通信签章仍各自可核。
- 共同事件状态：`corroborated`（两端读数一致、相互佐证）、`disputed`（两端就同一事件提供的值不一致，**不按先到或后到擅自定夺**，须人工 `decide-event` 裁定）、`provisional`（仅一路且项目允许单路暂用，附带暂用依据）、`pending`（仅一路且须两路佐证，保留待证）、`settled`/`held`（已人工选定来源/确认单路/挂起）。
- 同一路重复送帧在 packets 层去重，只计为一份来源，**不能当作另一份独立佐证**；佐证度按不同采集端（来源）计数。
- 一条消息较晚补齐链路时，事件投影随之重算、预览 `checksum` 改变，旧 `expectChecksum` 不能再用于发布；发布修订报告可用 `compare-project-reports` 解释哪次迟补把哪个事件从 `provisional`/`pending` 改变为 `corroborated` 等。
- 已发布项目报告按发布截点从账本重放（`historical-project-report`），当时批准依据继续可核；`project-report-source` 说明每个事件采用了哪项来源及为何，`project-report-bundle` 保存其中每一份真正有用的来源证据及其可独立核验的单帧签章回执。普通单来源时段不纳入项目，照原方式接收和结算。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧及对应的有效观测量都实际接收，且时段已经封闭。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。
- 共同事件项目办理：`open-project` 接收 project、plot、starts、ends、singleLane；`attach-window` 接收 project、assignment、role（`primary`/`backup`，同一职责不可重复承担）；`cancel-project` 取消项目。 `decide-event` 接收 project、stamp、kind（`select-source` 须带 assignment，或 `confirm-lane`、`hold`）及不可变 note。查询用 `projects`、`project`、`project-events`（分页）、`project-preview`。
- 项目报告：`publish-project-report` 接收 project、expectChecksum，可选 prior 承接修订；`withdraw-project-report`、`project-reports`、`project-report`、`project-report-proof`/`verify-project-report`、`historical-project-report`、`compare-project-reports`、`project-report-source`、`project-report-bundle`（离线核验用 `verify-bundle`）。项目报告统计唯一事件，每个事件保留各来源帧及回执证据。
 
所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。
