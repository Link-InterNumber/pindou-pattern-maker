# 拼豆图纸生成器（Pindou Pattern Maker）v{{VERSION}} — Windows 离线版

本目录是可直接运行的成品：**不需要安装 Node.js、npm、数据库或任何客户端**，运行时不需要外网。
主机双击启动器或执行一条命令即可启动本地 Web 服务；同一 Wi-Fi／局域网的手机、平板、电脑用浏览器打开显示的地址，免登录使用。

## 启动（主机）

- **双击** `启动拼豆图纸生成器.bat`（或 `Start Pindou Pattern Maker.bat`）。
- **一条命令**（在本目录的终端里）：`pindou.cmd`。
- 也可指定端口／数据目录：`pindou.cmd --port 3300 --data-dir "D:\PindouData"`（等价环境变量见下）。
- 启动成功后窗口会打印 `本机访问：http://localhost:3210` 和 `局域网访问：http://<本机局域网IP>:3210`；保持此窗口开启。
- 停止：在这个终端按 `Ctrl+C`（会先落稳数据库再退出）。

> 首次启动时 Windows 可能弹出“Windows 安全中心警报 / Windows Defender 防火墙已阻止 Node.js 的某些功能”，请勾选“专用网络”并允许访问；否则其他设备打不开。未签名脚本首次运行可能被 SmartScreen 提示，选择“仍要运行”即可（本工具不修改系统设置、不弹 UAC、不安装服务）。

## 成员怎么打开

- 与主机在同一局域网（同一 Wi‑Fi/路由器）的手机、平板或电脑：浏览器打开主机窗口显示的 `http://<局域网IP>:3210`。
- 不需要账号、安装 App 或改浏览器安全策略；局域网内能访问该地址的人都能查看全部项目。
- 同一项目同时只允许一位编辑者：其他人打开为只读，可查看和导出；原编辑者“结束编辑”、关闭页面或异常断线约 60 秒后可“取得编辑权”。
- 若其他设备打不开：确认使用的是主机的局域网 IPv4 地址（不是 localhost/127.0.0.1）；在主机首次允许 Node.js 的入站连接；确认网络未被路由器“AP 隔离”；公司/公共网络可能需要放行 TCP 3210（或你用 `--port` 指定的端口）。

## 数据保存在哪里

- 默认数据目录：`%LOCALAPPDATA%\PindouPatternMaker\data`（例如 `C:\Users\<你>\AppData\Local\PindouPatternMaker\data`）；SQLite 文件为其中的 `pindou.sqlite`（WAL 模式，连同 `-wal`/`-shm`）。
- 数据在用户目录、**不在分发包目录里**：移动、重命名、升级分发包不会丢数据；把整个包复制到另一台电脑不会带走原来的项目数据。
- 覆盖/解压新版分发包到同一位置即可升级（数据目录不变）；旧版本已有项目/草稿会自动兼容打开（含旧 schema 迁移）。
- 这是主机本地数据，不是云备份；不承诺磁盘损坏可恢复，也没有自动备份/版本历史功能。

## 环境变量与参数

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `--port N` / `PINDOU_PORT` | `3210` | 监听端口（0 表示由系统分配，仅测试/临时用）。端口被占用会明确报错退出，不会自动换端口、不会删数据。 |
| `--host H` / `PINDOU_HOST` | `0.0.0.0` | 监听地址；默认所有网卡（局域网可达）。设 `127.0.0.1` 则仅本机。 |
| `--data-dir DIR` / `PINDOU_DATA_DIR` | `%LOCALAPPDATA%\PindouPatternMaker\data` | 数据目录。 |
| `--no-pause` / `PINDOU_NO_PAUSE=1` | 未设置 | 仅供自动化/脚本：出错时不等待按键（默认双击/运行失败时会 `pause` 让窗口保留以便查看错误）。 |

启动横幅末尾会输出机器可读就绪行 `PINDOU_READY {"port":...,"host":...,"dataDir":...,"editLeaseMs":60000}`；编辑租约默认 60000 ms（可用 `PINDOU_EDIT_LEASE_MS` 仅测试/配置时改短）。

## 功能与边界（与规格一致）

- 本地单进程 Web 应用：主机 Fastify + SQLite(`node:sqlite`, WAL)；前端 React 构建产物由主机同源提供；不使用开发服务器、不联网、无 CDN/远程字体/遥测/云 AI。
- 固定 MARD 221 参考色卡（220 非透明实色 + H1 透明禁用，H1 永不参与生成/手改/图例）；静态 JPEG/PNG/WebP 输入（含 EXIF 方向、透明/半透明 D-009 规则、坏图保护、首次失败可重试）；5 mm / 2.6 mm / 自定义；尺寸草稿与权威重新生成；唯一“容易拼 ↔ 还原图片”滑杆（0..100，默认 50，固定 Bayer 8×8 有序抖动）；单编辑者占用（默认 60 秒租约）；单格换色/连续画笔/橡皮/220 色盘/自动保存/丢弃确认；唯一导出：带色块、格线、行列坐标、格内色号、图例颗数的单张标注 PNG（含 1×1 与 300×300）。
- 不提供：账号/登录、库存排除、公网/HTTPS、云/遥测、PDF/分页、其他导出、撤销/重做/历史、原图编辑/去背景/裁剪、原图下载、多色卡、颜色数量上限或孤立豆清理。
- 浏览器：现代 Chrome / Edge（桌面与移动，需支持 WebSocket、Canvas、ES2022）；已在 Windows 11 26100 + Chrome 158 的桌面与移动视口/触屏模拟下实测，**未做实体手机/平板测试**；Windows 10 为目标平台但未在 Win10 实机实测（本包 Node 26 官方 win-x64 二进制，请优先在 Windows 11 使用）。
- 局域网地址显示在**启动窗口的横幅**里（`本机访问：……` 与 `局域网访问：http://<主机局域网IP>:<端口>`；多网卡会列出多个非回环 IPv4）；页面本身不显示主机 LAN 地址，浏览器地址栏即当前访问地址。

## 目录结构

```
启动拼豆图纸生成器.bat / Start Pindou Pattern Maker.bat   双击启动器（调用 pindou.cmd）
pindou.cmd                      一条生产启动命令（默认暂停逻辑、参数解析）
launcher-msgs/                  启动器的 UTF-8 中文提示（由 pindou.cmd 用 type 输出；批处理本身为纯 ASCII）
runtime/node.exe                内置 Node.js 运行时（唯一运行所需可执行文件）
app/dist/server/index.js        主机生产入口（esbuild 单文件，依赖外部包）
app/web/dist/                   前端构建产物（含界面字体子集）
app/node_modules/               生产运行时依赖（fastify/@fastify/*、sharp 及 win32-x64 原生库、ws、@napi-rs/canvas 及 win32-x64 原生库、@fontsource 导出字体）
app/package.json                生产依赖清单
app/package-lock.json           生成该包所用 lockfile（来源版本可追溯）
docs/licenses/                  许可原文（Node、OFL-1.1、CC-BY-4.0 等）
docs/Node-SHASUMS256.txt        Node 官方 v26.14.0 win-x64 校验和
THIRD-PARTY-NOTICES.md          第三方组件与许可说明
VERSION.txt / manifest.json / MANIFEST.sha256   版本、包清单与文件哈希
启动说明.txt                    简明启动说明（纯文本）
```

## 许可与署名

- 色卡：BeadSheet「MARD 色号表」的 “MARD 参考色值” 主列（上游 makebead/craft-color-codes `mard-291.csv`，CC BY 4.0）；只取 A–H、M 共 221 条；屏幕参考值，非 MARD 官方测色，实际豆色以实物色卡为准。
- 字体：Noto Sans SC（SIL OFL 1.1）。Node.js（MIT 及随附第三方许可）；sharp（Apache-2.0，含 LGPL-3.0 libvips 未修改 DLL）；@napi-rs/canvas（MIT，含 Skia）；其余 npm 依赖许可见 `THIRD-PARTY-NOTICES.md`。

## 重新打包（给维护者）

分发包由仓库脚本 `scripts/package-offline.mjs` 从源码生成；包内不含源码、测试、开发依赖或开发服务器。重新打包步骤与环境变量见仓库 README 的「生成 Windows 离线包」章节。
