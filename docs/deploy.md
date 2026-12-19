# APS-Copilot 0.6.0 单机部署和验收

适用于一台 Linux 服务器、单实例 Node 服务和本地 Docker 命名卷。镜像安装锁文件中的 dsh 核心依赖，运行时不依赖上游源码目录。构建上下文按白名单排除了本机配置、缓存、日志、工作目录和真实排程。

## 部署前配置 DeepSeek

**生产服务和 Ocean 演示都必须接入 DeepSeek 官方 API。** 两个 Compose 文件均要求在执行命令的环境中提供 `DEEPSEEK_API_KEY`。缺少或留空时，Compose 在解析配置时就会停止。Windows 本机通过 `npm run key` 保存的凭据不会自动传给 Docker。

生产环境请由部署系统从密钥管理服务注入变量。临时体验可在 Bash 中执行以下命令，按提示输入密钥，终端会隐藏输入。后续 Compose 命令在同一终端执行。

```bash
read -r -s -p 'DeepSeek API key  ' DEEPSEEK_API_KEY
printf '\n'
export DEEPSEEK_API_KEY
```

用 `docker compose config --quiet` 或 `docker compose -f compose.demo.yaml config --quiet` 检查配置，避免打印包含密钥的完整配置。不要把密钥放进源码、镜像、浏览器、命令参数或共享日志。操作完成后可用 `unset DEEPSEEK_API_KEY` 清除当前终端中的变量，后续管理容器时需再次提供。

请确认服务器可以通过 HTTPS 访问 `api.deepseek.com`。**每次正常提问和追问都会请求官方模型，按实际用量计费。** 演示、验收问答和[在线基准](memory.md)同样计费。仅启动服务、检查健康状态或推送计划不会触发问答。当前问句、工具定义和相关历史查询结构会发往模型，包括指标名、引用类型、行数和可用字段名。输入的业务编号也会随问句发出。整份排产快照、历史表格的字段值和厂区访问口令保留在服务端。接入公司数据前先核实外发权限。

## 8 个厂区的部署取舍

建议从一个 Copilot 容器起步。沿用 Ocean 登录和 K8s 业务服务，厂区通过内网访问，一次排产仍由原 AS 完成。Ocean 写库成功后按厂区和批次推送结果。Copilot 只读已提交的计划，查询不会调用 AS。厂区共用进程和数据库文件，每个厂区有独立凭据、批次索引和问答并发计数。Ocean 把已验证的用户身份与页面会话绑定。

单实例故障会影响全部厂区的问答。保留原排产、明细和历史页面的独立可用性。若厂区网络不互通、业务规则禁止跨厂集中存储，或要求某个厂区在中心故障期间继续使用问答，可把相应厂区放在单独的实例或网络分区。新增实例时重新分配总内存。若只是某个厂区高峰排队，先区分模型限流、排产数据过大和服务 CPU 繁忙，再决定是否拆分。

生产容器的内存上限为 3072 MiB，V8 老生代上限为 2048 MiB。可选演示容器分别为 1024 和 640 MiB。两个 Compose 文件各启动一个服务时，容器内存上限合计 4 GiB，交换空间不提供额外额度。该预算只覆盖这两个服务，Docker 引擎、其他容器、宿主系统与已有公司服务另计。只部署生产服务时无需启动演示容器。

## 先体验完整演示

在项目目录运行 `docker compose -f compose.demo.yaml up --build`，打开 [Ocean 模拟明细页](http://127.0.0.1:3090/ocean/)。使用本机 Node 时可改为 `npm ci --ignore-scripts` 后运行 `npm run demo`，需要 OpenSSL。两种演示方式占用同一个端口，任选一种即可。

演示用一个 Node 进程启动 Ocean、HTTPS AS 和 Copilot 三个独立监听端口，只向宿主机开放 Ocean 的 3090。使用模拟身份、临时证书和合成工单，Docker 演示数据存入 `demo_data` 卷。这是本机学习环境，未部署 K8s，请勿接入生产数据或对外开放。结束时执行 `docker compose -f compose.demo.yaml down`。

## 单独部署 Copilot 内网服务

将项目源码包解压，进入含 `compose.yaml` 的目录。以下例子生成 8 个模拟厂区，请在初始化前替换为自己的厂区。命令使用 Docker Compose v2。

```sh
docker compose config --quiet
docker compose build
docker compose run --rm --no-deps copilot node src/init.js p01=一厂 p02=二厂 p03=三厂 p04=四厂 p05=五厂 p06=六厂 p07=七厂 p08=八厂
docker compose up -d
docker compose ps
docker compose stats --no-stream
curl --fail http://127.0.0.1:3088/healthz
```

`src/init.js` 以独占创建模式写入口令文件。已有配置时不会覆盖，不要在每次升级时重新初始化。配置和 SQLite 数据都保存在 `aps_data` 命名卷下的 `/var/lib/aps-copilot`。容器以 `node` 用户运行，根文件系统只读。

由管理员通过密钥管理系统把各厂区的 `readToken`、`pushToken`、`historyToken` 配给 Ocean 后端，对应只读问答、推送和临时历史回查。旧配置仍可推送和查缓存。要开启回查，请在原配置为每个厂区单独增加 `historyToken`，使用 32 字节随机数的 base64url 编码，保存后重启。全部口令必须互不相同。浏览器沿用 Ocean 登录态，勿将服务口令放进 URL、前端代码或构建参数。

## 验收一次完整推送

在隔离的测试环境使用合成数据。命令中的 `p01` 对应上方的示例，请勿向正式厂区推送验证数据。最后一条命令预计调用一次 DeepSeek。

```sh
docker compose exec copilot node src/import.js examples/schedule.json p01 demo-01 demo "2026-12-18 08:00:00"
docker compose exec copilot node src/import.js examples/schedule.json p01 demo-01 demo "2026-12-18 08:00:00"
docker compose restart copilot
docker compose up -d --wait
docker compose exec copilot node src/ask.js p01 demo-01 "哪些订单预计延期？"
```

第一次应显示“已导入”，第二次应显示“批次已存在”。重启完成后，[验收脚本](../src/ask.js) 读取验证区的 `readToken`，通过 HTTP 请求刚刚写入的 `demo-01`，应显示 SO-1001，交期 17 点，计划齐套 18 点。真实接入的请求和幂等规则见[推送协议](push.md)。

此服务默认只提供 API，宿主机只发布 `127.0.0.1:3088`，根路径返回 404。业务入口为 [Ocean 页内浮窗](ocean.md)。当 Ocean 的 K8s 服务在另一台机器时，在 Copilot 同机反向代理提供内网 HTTPS 地址，限制来源到受信任的业务服务，保留 `Authorization` 请求头，允许足够大的 JSON 请求体和上传时间。不要在代理日志记录正文、口令和问题。应用使用按厂区区分的共享口令。用户身份、明细访问权限和审计由 Ocean 负责。

## 配置

| 环境变量 | 默认值和用途 |
| --- | --- |
| `APS_KEEP` | 每厂保留 5 批，可配置为 1 到 100。降低保留数会在下一次启动时清理超过限制的批次。 |
| `APS_MAX_MB` | 单次推送默认 32 MiB，历史回查最多接收两倍大小。推送和历史回查合计最多并行 1 个。 |
| `APS_CONCURRENCY` | 全局问答名额上限，默认 40，范围 1–128。历史回查也计入。 |
| `APS_SITE_CONCURRENCY` | 每厂问答名额上限，默认 5，范围 1–128。同一会话同时提问返回 409，超出并发或快照预算返回 429。 |
| `APS_CONFIG`、`APS_DATA_DIR` | Docker 内由镜像设置为卷中的配置路径和目录，本地默认使用 `config/sites.json`、`data`。 |
| `APS_HOST`、`PORT` | 本地默认 `127.0.0.1`、`3088`。容器内部监听所有接口，宿主机发布范围由 Compose 限制。 |
| `DEEPSEEK_API_KEY` | 必填。生产与演示容器都使用官方 `deepseek-flash` 模型。 |

问答名额控制服务的准入。0.6.0 尚未完成 40 人在线并发实测，实际延迟和吞吐量还受模型配额、网络、数据量和服务器资源影响。模型选择查询或组织解释，服务端负责鉴权、锁定厂区和批次、校验引用、计算业务数据及填入真实字段值。官方接口调用失败时问答返回 HTTP 502，不会自动切换到离线规则。

## 运维边界

- 一台服务器运行一个实例，SQLite 使用 WAL。内存用量随批次体积和并发数增长。多实例、共享网络盘和高并发需要重新评估存储与并发策略。
- 修改厂区配置文件后重启服务。编辑配置时先备份，保证每个厂区的读写、回查口令与全厂只读口令全部不同。配置文件含密钥，备份也需要限制权限。
- 轮换 DeepSeek 密钥后，向部署环境注入新值，按部署方式执行 `docker compose up -d --force-recreate` 或 `docker compose -f compose.demo.yaml up -d --force-recreate`。仅重启已有容器会沿用旧环境变量。
- 升级前先停止写入并备份命名卷，包括配置、SQLite 和关联日志文件。升级使用 `docker compose up -d --build`。普通 `docker compose down` 保留卷，避免附带 `-v` 删除它。
- `docker compose logs --tail 100 copilot` 查看启动错误。`/healthz` 只检查服务是否响应，正式验收还需要用目标厂区口令完成推送和查询。
