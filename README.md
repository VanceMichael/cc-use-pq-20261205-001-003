# 裁衣门店工作台

给按件定制衣服的门店跟进量体、用料、预约、制作、收款和交付。以毫米存量体值和卷料长度，以分计金额，以 Unix 秒计预约和收款时间。示例员工均为虚构身份，订单数据使用本地数据库。

使用 Node.js 22.16 至 22.x。按锁文件准备依赖后运行：

```sh
npm run build
npm start
npm test
npm run acceptance
```

默认 `127.0.0.1:4000`，数据库在 `var/atelier.sqlite`。可用 `ATELIER_DB`、`ATELIER_STAFF`、`HOST`、`PORT` 指定存档、人员名录、地址及端口。值守通过 `ATELIER_KEYS` 配置每位员工独立的随机密钥，提交 `X-Atelier-Actor` 和 `Authorization: Bearer <密钥>`。只有健康与工作台修订查询无需身份。公网部署时由接入层提供 TLS。

## 办理路径

向 `POST /v1/commands` 发送 `{request,expected,action,body}`。从 `GET /health` 取当前修订作为 expected，使用同一人员和完全相同的请求重试可读回旧回执。修改请求后使用新编号。门店和岗位由服务端人员名录决定。

- `room-add`、`shift-add` 建立试身间和班次。 `visit-book` 提交订单、用途、房间、承办人、起止和是否要求无障碍。改期同时给出当前预约 revision。`visit-arrive` 和 `visit-close` 办理真实到店、结束和未到。
- `order-open` 受理顾客和交付方式。 `measure` 写独立量体版本，单位可为整数厘米或毫米。 `pattern-add` 配置版型系列、尺寸范围、面料部件和工费。 `roll-add` 登记布卷，可用 `roll-defect` 和 `roll-hold` 反映实物变化。
- `quote-offer` 引用量体和版型，预留指定期限内的连续布段。确认用 `quote-accept`，此后旧尺寸和定价留存。已过期的留料不会阻挡新报价，`quote-expire` 可正式关闭旧候选。报价可以引用乙店从甲店预计取得、尚未签收的布段，这类裁片先标为 `expected`：可写入承诺与定金，但到签收前不能落剪。
- `transfer-request` 把一卷上的指定连续布段交给另一门店保管，`transfer-dispatch` 由发出门店装车，`transfer-receive` 由接收门店按段登记接到（附到货证据）或拒领，`transfer-cancel` 只撤回尚未发运的请求。锁定段仍归甲店实物，但不能再被甲店报价挪用；乙店按在途段报价，签收后才可用。两店分别用 `GET /v1/stock/<门店>` 与 `GET /v1/transfers/<门店>` 查看本店实物、在途段、报价占用和拒领退回。
- `payment` 与 `refund` 记实际收付款，凭单代表现场已发生的账务。落剪用 `cut` 按衣件核对实物，随后使用 `ticket-start` 和 `ticket-done`。试穿结果可产生修整票。完成规定次数并通过后才能发收尾票，另岗质验可驳回特定部位。
- `intervention-open` 登记损坏、尺寸争议或制作中断，限制受影响衣件的相应操作。获授权的另一人用 `intervention-close` 解除。
- `release` 生成实体交付凭单，需要衣件全数通过质验且结清款项。门店取衣还须实际到店，配送则登记接手凭单。取消只用于未裁剪且已经退清的订单。

## 查询

- `GET /v1/orders/<订单>/summary|quotes|production|cloth|interventions|collection|money|history`
- `GET /v1/orders/<订单>/slots?type=measure&from=<秒>&until=<秒>&length=<分钟>&accessible=0`
- `GET /v1/stock/<门店>`、`GET /v1/transfers/<门店>?roll=<卷>` 与 `GET /v1/cloth-lots/<门店>?shade=<色批>`
- `GET /v1/measurements/<顾客>` 与 `GET /v1/patterns/<系列>`
- `GET /v1/desk/<门店>?until=<秒>` 与 `GET /v1/workroom/<门店>?until=<秒>`
- `GET /v1/turnover/<门店>?from=<秒>&until=<秒>` 与 `GET /v1/utilisation/<门店>?from=<秒>&until=<秒>`

订单历史采用递增游标，`after` 为上次结果的 cursor。实际交付逾期仍可办理，交付回执记录延误。更多完整请求可参见 `tests/acceptance.ts` 与其调用的辅助代码。