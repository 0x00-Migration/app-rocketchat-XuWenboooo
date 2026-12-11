# Rocket.Chat for Dopame OS

迁移基线为 Rocket.Chat 8.9.1 LTS 的 FOSS 源码、Meteor 3.5.2 和 Node 24.22.1。采用上游的 Web 聊天界面及 Meteor 服务。本分支使用赛方发布的 `acdev 1.2.3-ces.11` 构建，评测目标为 Dopame OS x86_64 官方镜像 `20261209-1`。[上游版本](https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.1) · [固定源码](https://github.com/RocketChat/Rocket.Chat/tree/5db7b163cbe266ee580e7c5fbd2c4aaacf79e292)

## 从源码构建与安装

在 Ubuntu 24.04 x86_64 上以普通用户构建。准备 Bun 1.4.5、Python 3.12、GNU tar、curl、dpkg-deb、make 和 C/C++ 编译器。以下命令与 CI 使用相同的赛方 CES.11 安装脚本及其 SHA-256。安装脚本按赛方发布的 `SHA256SUMS` 校验 acdev 和运行时。

```bash
curl -fsSL https://dl.0x00.community/ces/acdev/ces-11/install.sh -o acdev-ces11-install.sh &&
  printf '%s  %s\n' 7fc074dfe0a7217fa18560f90331238323f16b55b3b5601b7f379bbee58b22cc acdev-ces11-install.sh | sha256sum -c --strict &&
  sh acdev-ces11-install.sh --version 1.2.3-ces.11 --no-modify-path
export PATH="$HOME/.acdev/bin:$PATH"
```

在 Linux 文件系统上选择一个空工作目录。从本仓库运行以下命令。脚本下载和校验固定上游源码、Node、Meteor 及所需的 Meteor 包，使用上游锁文件构建。安装包和校验文件位于工作目录的 `delivery/`。

```bash
bash build-release.sh /path/to/work
```

已有构建输入时，将 Node 24.22.1 和 Meteor 3.5.2 放入 `PATH`，并准备固定提交的干净上游副本。以下命令使用两个尚未创建的输出目录。

```bash
bash build-community.sh /path/to/upstream-8.9.1 /path/to/build
bash build-package.sh /path/to/build/runtime/bundle /path/to/node-v24.22.1-linux-x64.tar.xz /path/to/delivery
```

`build-community.sh` 也接受带有已核验 `ROCKETCHAT_SOURCE_SHA256` 的固定提交源码归档。脚本应用上游 FOSS 入口，将 `ee` 与 `apps/meteor/ee` 移出发布树，修正公开入口对这些目录的引用，并把 Dopame 开窗入口加入原页面。需要企业模块的 API 会返回功能不可用。构建脚本核对产物中的包名和文件链接。`build-package.sh` 校验 Node 官方 SHA-256，将 Meteor bundle、Node 和运行所需的 Linux 动态库装入包，并核对解包后的 Node 版本。上游 Rocket.Chat Technologies Corp. 的版权与 MIT 条款保留在 `licenses/`，Node 和依赖的条款随各自组件分发。[Linux 动态库来源](licenses/node-linux-runtime.md)

用来宾的普通桌面账号安装。在同一目录准备 `rocketchat-8.9.1-dopame.2.tar.gz` 和 `SHA256SUMS.txt`，运行以下命令。

```bash
sha256sum -c SHA256SUMS.txt &&
  packages="${XDG_DATA_HOME:-$HOME/.local/share}/acde/packages" &&
  mkdir -p "$packages" &&
  tar -xzf rocketchat-8.9.1-dopame.2.tar.gz -C "$packages"
```

准备好下节的 MongoDB 后登录桌面。若安装时桌面已经打开，退出该桌面账号并重新登录。打开「应用」，搜索并启动 Rocket.Chat。空工作区会进入首次设置流程。依次填写管理员和组织信息，然后在「工作区连接方式」选择「完成本地设置」。需要连接 Rocket.Chat Cloud 时，可以在同一页选择云服务入口。

## MongoDB 现场安装

使用现场提供的 MongoDB 8.0 单节点副本集。新建副本集需要现场提供的 `mongod` 和 `mongosh`。在 12 月 3 日官方镜像中，应用与现场 MongoDB 的回环网络隔离。在应用实际挂载的私有目录提供 MongoDB Unix socket。以下命令在同一个普通桌面账号下执行。现场已部署 MongoDB 时，沿用原数据目录和副本集名称，停止原服务后用相同参数重启，并增加 `--unixSocketPrefix` 及 `--filePermissions 0700`。

```bash
storage="$HOME/.local/share/acde/storage/app-rocketchat"
database="$HOME/.local/share/rocketchat-mongodb"
mkdir -p "$storage" "$database"
mongod --bind_ip 127.0.0.1 --port 27017 --replSet rs0 \
  --dbpath "$database" --unixSocketPrefix "$storage" --filePermissions 0700 \
  --logpath "$database/mongod.log" --fork
```

由现场使用 MongoDB Shell 对新数据目录初始化一次，然后等待检查返回 `true`。已有 `rs0` 时直接检查。

```bash
mongosh --host 127.0.0.1 --port 27017 --eval \
  'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})'
mongosh --host 127.0.0.1 --port 27017 --eval 'db.hello().isWritablePrimary'
```

将连接地址写入应用私有目录下的 `connection.json`。`directConnection=true` 让 MongoDB 驱动通过同一个 socket 访问单节点副本集。改变数据库名、连接地址或副本集名时，先退出全部 Rocket.Chat 窗口，再修改 `mongoUrl`，保持文件权限为 `0600`，然后重开应用。

```bash
socket="$storage/mongodb-27017.sock"
encoded=${socket//\//%2F}
umask 077
printf '{"mongoUrl":"mongodb://%s/rocketchat?replicaSet=rs0&directConnection=true"}\n' \
  "$encoded" > "$storage/connection.json"
chmod 600 "$storage/connection.json"
```

开发环境中如果应用可以直接访问 MongoDB，默认连接为 `mongodb://127.0.0.1:27017/rocketchat?replicaSet=rs0`。后端日志及验收记录仅保留状态和退出码，省略 MongoDB 凭据。[MongoDB 副本集部署说明](https://www.mongodb.com/docs/manual/tutorial/deploy-replica-set/)

应用预检查 PRIMARY 和消息集合的变更流。MongoDB 服务离线、副本集待初始化、凭据或权限错误时，在启动页面查看对应状态。空库首次启动需要生成工作区配置和索引，可能持续数分钟。保留启动窗口，页面会更新等待时间并在服务就绪后自动进入管理员向导。也可以点击「重新检查」。

## 双窗口实时消息

1. 用安装包在干净的 Dopame 来宾完成首次管理员登录。生成本轮专用频道名和两条测试文本。把安装包及来宾镜像的 SHA-256 填入结果文件。

   ```bash
   node scripts/verify-channel.mjs --prepare two-window-result.json
   ```

2. 在窗口 A 创建结果文件中的公开频道。点击频道标题栏工具区的 **在新窗口打开此频道**。窗口 B 通过原版频道路由进入同一频道。Dopame 为同一应用共享本地存储，Rocket.Chat 在每个窗口中独立恢复当前账号。两个窗口保持各自的页面和实时连接，共用同一个 Meteor 服务。[Dopame 同应用存储说明](https://docs.dopame.ai/zh/reference/web/#存储)
3. 用桌面检查记录 A、B 的原生窗口标识（例如 `w4278190082`），填入结果文件的 `nativeWindows.A`、`nativeWindows.B`。分别在两个窗口载入下方的观察脚本，调用 `window.rocketChatChannelCheck.start(两条测试文本组成的数组)`。先核对两窗返回的 `userId`、`roomId`、`connection: "connected"` 和 `streamReady: true`。观察脚本只读取已登录用户 ID、频道状态和本轮测试消息。
4. 在 A 的输入框键入第一条文本并按 Enter。B 保持原页面，看到文本后键入第二条并按 Enter。A 保持原页面并等回复显示。分别读取 `window.rocketChatChannelCheck.snapshot()`，把输出填入结果文件的 `windows.A`、`windows.B`。保留两窗现场录像或截图与原生窗口标识。观察脚本记录发送操作的时间、对端收到上游消息事件的时间、消息进入页面的时间和页面 ID。
5. 执行实时核查。脚本从 MongoDB 核对两条消息的 ID、作者、频道、服务端时间及重复数，再与接收窗的事件和页面读回核对。

   ```bash
   node scripts/verify-channel.mjs --live two-window-result.json connection.json
   ```

6. 关闭全部 Rocket.Chat 窗口。运行 `acdev inspect --all`，确认窗口列表已没有 `[app=rocketchat]`。把零窗口结果和时间填入 `exit.remainingAppWindows`、`exit.at`。从桌面重开应用并回到同一频道。等消息历史加载，重新载入观察脚本，传入同一对文本。保存 `snapshot()` 为结果文件的 `reopened`，执行重开核查。

   ```bash
   node scripts/verify-channel.mjs --after-reopen two-window-result.json connection.json
   ```

用 `acdev inspect --all` 记录原生窗口标识。运行 `acdev eval` 时，使用 `acdev webs` 列出的页面目标。如果该环境拒绝列出页面，分别尝试 `rocketchat#1` 和 `rocketchat#2`。用观察结果中的频道 ID 和两个不同的 `pageId` 核对监听页面。省略 `connection.json` 时，核查脚本使用默认 MongoDB 连接。

```bash
acdev eval 'rocketchat#1' - < scripts/observe-channel.js
```

运行核查脚本前，在源码目录执行 `bun install --frozen-lockfile`。采样时间以 ISO UTC 保存。双窗验收以两次核查及现场证据为准。失败时按频道路径、登录用户、实际频道 ID、订阅、落库、上游事件、页面显示的顺序记录第一个异常。若是在发送后中断，`node scripts/verify-channel.mjs --diagnose two-window-result.json connection.json` 会独立查询两条测试文本的服务端记录。

## 私信、线程和附件

通过 Rocket.Chat 工作区管理为普通成员建立一个测试账号。用上游登录界面分别进入发送方和接收方账号。两窗共享登录时，先后切换用户验证私信；每次都记录当前账号的用户 ID。核实私信房间成员、线程根消息 `tmid` 及表情关联的消息 ID。另做一条无权限操作并检查原消息与管理设置。重开应用后读回上述真实记录。[上游添加用户流程](https://docs.rocket.chat/docs/invite-and-add-users)

切换账号后，如果登录页显示 `You’re offline`，点击页面上的 `Connect`，等提示收起后再登录。

在频道编辑框打开 **Upload from Downloads**（从下载文件夹上传）。填写「下载」中的文件相对路径，点击 **Select file**（选择文件），等待编辑框中的附件出现，再发送这条消息。窗口较窄时，该入口可能位于编辑框的更多菜单。可通过系统「文件」提前把待上传文件放入「下载」。若系统提示授权，请在系统界面允许 Rocket.Chat 访问「下载」。

点刚发送的消息上的下载图标。在频道附件下载面板的 **Save filename**（另存文件名）输入一个新名字，点击 **Save to Downloads**（保存到下载文件夹），等页面显示保存成功。用系统「文件」打开同名文件，上传前和保存后在应用外分别核对大小和 SHA-256，并记录这条消息及附件的 ID。也可以从编辑框打开原系统文件选择器。下载面板的 **Choose another location**（选择其他保存位置）会打开系统另存窗口。

验收时先以管理员配置的上传大小限制触发受控失败，再恢复限制，从编辑框移除失败的条目，重新选取同一文件。如果页面仍提示旧的限额，关闭所有 Rocket.Chat 窗口，从桌面重开并回到原频道重试。保存管理员设置时，若界面要求验证身份，请输入当前管理员密码。

12 月 3 日官方镜像的桌面有时未激活文件门户。若点击附件按钮没有弹窗，在已登录的普通用户桌面终端运行 `systemctl --user is-active graphical-session.target xdg-desktop-portal.service`。如果图形会话目标未激活，运行以下命令，再点附件按钮。单元定义放在当前用户的运行时目录，系统重启后会清除。

```bash
runtime_units="$XDG_RUNTIME_DIR/systemd/user"
mkdir -p "$runtime_units"
cat > "$runtime_units/rocketchat-file-portal.target" <<'EOF'
[Unit]
Description=Activate the desktop file portal for this session
BindsTo=graphical-session.target
Wants=xdg-desktop-portal.service
After=graphical-session.target
EOF
systemctl --user daemon-reload
systemctl --user start rocketchat-file-portal.target
```

在复验中，管理员从「我的账户 → 辅助功能与外观」将主题从跟随系统改为深色或浅色并保存，另在工作区设置中改工作区名称。完全退出重开后，从两处界面读回修改值。

可使用 `node scripts/verify-core-state.mjs review.json 上传源文件 下载另存文件 [connection.json]` 独立核对服务端。`review.json` 记录 `packageSha256`、`imageSha256`、`admin` 和 `member` 的 `id` 与 `username`、`channel` 的 `id` 与 `name`、`direct` 的 `roomId` 和双向样本 `fromAdmin`、`fromMember`，以及 `thread` 的 `parent`、`reply`。每条消息样本填写 `id` 与 `text`。另填 `reaction` 的 `messageId` 与 `emoji`、`attachment` 的 `messageId` 与 `fileId`、界面中修改的 `siteName`，以及 `themeAppearance` 的 `dark` 或 `light`。

独立复验者在干净来宾按本 README 完成首装和第一条业务操作。质量复验在同一次安装上连续完整执行两遍。第二遍先读回第一遍留下的频道、账号、消息、线程和附件，再追加实际业务，并记录失败后的恢复结果。首次管理员初始化使用空数据库。

## 频道工具

在公开频道标题栏打开「频道工具」。以下操作沿用当前登录账号的频道和文件权限。

- **频道快照差异**。先导出最近 100 条消息的快照，编辑一条原消息并发送一条新消息，再导出第二份。按时间顺序选入两份文件，点击「逐条比较」，检查原消息的同一 ID 是否列在修改项，新增消息是否列在新增项。两个快照的取样范围可以不同，后份未收录的记录单独列出。
- **核验这条消息的附件**。在「已显示的普通附件」中选择原消息的附件，选入已另存的文件并点击「逐字节核验」。再选择一份大小相同但内容被改过的文件，核对匹配字节数和首个差异位置。此操作比较文件内容，选择文件不会向频道发消息。
- **线程交接清单**。从一条原消息打开已有回复的线程，然后打开「频道工具」。选择原回复、处理人和事项，记录待处理或完成。完全退出后用同一桌面账号重开原线程，查看未处理数量，并点「查看原回复」回到对应记录。清单保存在当前桌面账号，不同步给其他 Rocket.Chat 账号。
- **离线归档完整性**。频道上显示两份普通附件时，导出附件清单，并从原消息另存附件。用清单和两份另存件核对，再只选其中一份，确认缺失项显示关联消息和附件 ID。补齐后重新核对。清单支持单份不超过 16 MiB 的附件，原文件名重合时按清单写出的名称保存。

## 官方动作

按照赛方 FAQ Q16–Q18，在普通桌面的「Dopa 总管」浮窗中提交下表的自然语言任务。首次初始化前从桌面打开 Rocket.Chat，等候空库显示管理员向导，退出系统总览并保持应用窗口打开。其余动作沿用同一个工作区、当前桌面会话及其权限。使用本轮工具实际返回的 ID。出现系统批准提示时核对告知的操作和目标。只使用隔离测试账号及一次性密码。

每轮将示例里的 `4812` 替换为同一个新的数字后缀。按顺序逐行交给总管。请总管先在应用工具目录查找 Rocket.Chat，读取所选动作的参数说明，再按说明中的字段名调用。比较工具回执与独立业务读回。若参数校验拒绝调用，先核对工作区仍未写入，再修正参数。

| 项目卡核心 | 给总管的任务 | 声明的动作与预期结果 |
| --- | --- | --- |
| 首次建管理员 | 在空工作区建立本地管理员 Rocket Review Owner，用户名 `rc-review-owner-4812`，邮箱 `rc-review-owner-4812@example.test`，一次性测试密码 `RcOwner-4812-Temp!`，组织 `Rocket Review 4812`。完成向导并报出该管理员和工作区状态。 | `initialize-local-admin` 接收 `username`、`name`、`email`、`password`、`organizationName`，返回实际 `adminId`、包含 `admin` 的角色和 `setup=completed`。从页面或服务端匹配用户名和组织设置。 |
| 建频道，两个窗口实时聊天 | 创建公开频道 `rc-review-4812`。用新频道 ID 打开两次，记作 A 和 B。让 A 向 B 发送 `RC-LIVE-4812-A`。B 在原页面收到后，请从 B 回复 `RC-LIVE-4812-B`，确认 A 原页面收到。消息 ID 分别用 `rc-live-4812-a` 和 `rc-live-4812-b`。 | `create-public-channel` 接收 `name`。两次 `open-channel-window` 用返回的 `channelId`，核对不同 `pageId`、相同 `userId` 和 `roomId`，且已实时订阅。用系统窗口列表记录两个原生窗口 ID。两次 `send-channel-message` 接收 `channelId`、`fromPageId`、`toPageId`、`text`、`messageId`，第二次交换页面 ID。每次结果包含对端原页面的接收事件和显示时间。独立核对库内两条 ID 各一份，完全退出重开后确认历史。 |
| 私信、讨论串、表情回应 | 建立普通成员 Rocket Review Member，用户名 `rc-review-member-4812`，邮箱 `rc-review-member-4812@example.test`，一次性密码 `RcMember-4812-Temp!`。管理员发私信 `RC-DM-4812-A`，消息 ID `rc-dm-msg-4812-a`。登录该成员，给管理员回 `RC-DM-4812-B`，消息 ID `rc-dm-msg-4812-b`。切回管理员，在 A 的实际消息 ID 下回复 `RC-THREAD-4812`，回复 ID `rc-thread-4812`，给父消息加 👍。 | `create-workspace-member` 返回含 `user` 的普通角色。`sign-in-workspace` 通过 `username` 和 `password` 登录，每次核对其返回的会话用户 ID。两次 `send-direct-message` 应返回同一私信房间、不同作者和相反的收件人。用 `send-thread-reply` 核对 `tmid`，用 `add-message-reaction` 核对原消息和回应人。 |
| 上传一个文件并下载 | 在原频道发布 `rc-review-4812.txt`，正文为 `RC attachment 4812`，无尾部换行。请把同一条消息里的附件下载成 `rc-review-downloaded-4812.txt`，报告实际文件大小、SHA-256 和位置。 | `post-text-attachment` 接收 `channelId`、`name`、`text`；返回实际 `messageId` 和 `attachmentId`。`download-text-attachment` 用这两个 ID 和 `saveName` 保存原始字节到系统下载目录。用系统的 `sha256sum` 对照源文本和下载文件，并从服务端核对上传与消息的关联。 |

分别保留总管收到的原话、自动选择的工具与参数、真实返回值、以及独立读回。总管动作里的另存支持该测试的文本附件，原有界面仍支持用户通过系统对话框另存普通附件。下载动作发现重名时要求换一个文件名。遇到网络中断，先核对写入结果后再重试。

在官方镜像连接会话后，用 `acdev 1.2.3` 对动作另做 CLI 自测。以下样例使用已登录、另一个测试数据集的工作区。

```bash
acdev action rocketchat create-public-channel '{"name":"rc-cli-demo-4919"}' --session vm
printf '%s' 'RC attachment 4812' | sha256sum
sha256sum "${XDG_DOWNLOAD_DIR:-$HOME/Downloads}/rc-review-downloaded-4812.txt"
```

## 与上游的差异和已知限制

应用清单声明 `heapMb: 1024`，为两个原生窗口和随包 Meteor 后端预留内存。支持该配置的 Dopame OS 在应用沙箱层限制整个应用的内存，而不只是限制单窗口的 JavaScript 堆；以实际运行时限额为准（[平台说明](https://github.com/0x00-Community/acdev/issues/59)）。不需要修改系统内存限制，现场安装的 MongoDB 配置不变。

此包增加了 Dopame 频道开窗入口、独立 MongoDB 副本集的连接与启动状态、首次设置时的本地工作区完成选项，以及普通附件的系统另存。另存沿用 Rocket.Chat 的下载权限和文件内容。本地设置使用 Rocket.Chat 的管理员与组织记录。Rocket.Chat Cloud 相关功能需要主动连接云端，企业功能需要相应的上游发行版。两个原生窗口使用同一 Rocket.Chat 桌面会话。测试两个不同账号时，请按「私信、线程和附件」切换账号。

在频道工具里使用「导出最近 100 条消息到下载文件夹」和「导出当前显示附件的清单到下载文件夹」。界面会显示新建的文件名。将待核对文件放入系统「下载」，点击相应的「从下载文件夹选择」按钮，在列表选中需要的文件并点击「使用所选」。离线归档的附件列表支持多选。若系统提示授权，请在系统界面允许 Rocket.Chat 访问「下载」。也可通过系统选择器选择其他位置。

Dopame FOSS 构建使用固定源码记录生成版本信息。Rocket.Chat 的支持版本公告由服务在运行时向上游获取。该服务不可达时，版本公告可能暂时不可用。

实际更换工作区的站点地址或数据库连接后，上游可能提示 `Unique ID change detected`。确认仍是原工作区时，选择 `Configuration update`，再选择 `Confirm configuration update`。

Codex 用于源码迁移、构建诊断和测试证据整理。
