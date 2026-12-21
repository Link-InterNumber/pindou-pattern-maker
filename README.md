# 拼豆图纸生成器 · Pindou Pattern Maker

在本地把图片转成可以照着拼的拼豆图纸。一个 Windows 主机在局域网内提供网页，手机、平板和电脑用浏览器上传图片、调整图纸、手工修豆，最后下载一张带完整标注的高清 PNG。

核心转换、项目存储和图片渲染都在自己的主机上完成：**免登录，不上传云端，不依赖外网，不调用云 AI。**

> 当前版本 v0.1.0，Windows x64 离线分发包面向 Windows 11 验证；其他系统可从源码运行开发/测试。

## 能做什么

- **整图转图纸**：接受静态 JPG、PNG、WebP，按 EXIF 方向正确取像素；完全透明的格子留空，其余背景正常参与配色。工具不提供原图编辑、裁剪或去背景。
- **真实色卡**：固定 MARD 221 常用色参考色卡，220 个非透明实色用于自动配色和手工换色，H1 透明豆不参与。图例按实际用色展示色块、色号和颗数。
- **尺寸与取整**：支持 5 mm、2.6 mm 及自定义每格毫米数；填成品厘米、行列数或换豆规格都可换算，显示取整后的真实尺寸。每边最多 300 格。
- **一条抖动滑杆**：“容易拼 ↔ 还原图片”0–100，默认居中。0 不抖动，越靠还原端越用固定有序混色换回明暗层次。不限制用色种数，也不自动清理孤立豆或背景。
- **可回退的调参**：尺寸、毫米数和抖动值会先存成待应用草稿，点“重新生成”才按保存的原图整图重算。有手改时会警告并要求确认丢弃。
- **手工修豆与自动保存**：单格点选、220 色换色、连续画笔、橡皮和触屏拖动。笔划进行中持续保存到主机，失败可重试；未确认的手改在刷新、关闭或站内离开前有提示。**没有撤销、重做或历史版本。**
- **局域网只读/编辑**：同一项目可多人同时查看，同一时间只允许一位浏览器会话编辑。主动结束或正常关页立即释放，异常掉线约 60 秒回收；在线但长时间不操作不会失去编辑权。
- **唯一导出物**：一张带标注的高清 PNG，包含色块、格线、完整行列坐标、高对比格内色号以及图例和每色颗数。空豆格保持透明。没有 PDF、分页、单独效果图或表格导出。

## 直接使用离线分发包（Windows）

成品发布包不随源码仓库提交。可下载维护者另附的 GitHub Release，或在本地按[生成离线包](#生成-windows-离线包)自行构建。

解压到任意目录后：

1. 双击 `启动拼豆图纸生成器.bat`，或在终端运行 `pindou.cmd`。
2. 主机会打印默认地址 `http://localhost:3210` 和实际局域网地址。保持窗口开启；按 `Ctrl+C` 停止。
3. 同一 Wi-Fi/局域网内的设备用浏览器打开窗口显示的局域网地址。首次启动若 Windows 防火墙询问，请允许专用网络访问。

包内自带 Node.js 运行时、生产依赖、字体、界面和色卡，**不需要安装 Node.js、npm、数据库或任何客户端**。

常用参数：`pindou.cmd --port 3300 --data-dir "D:\PindouData"`；`pindou.cmd --help` 查看全部选项。默认监听 `0.0.0.0:3210`，数据默认保存在 `%LOCALAPPDATA%\PindouPatternMaker\data`（`pindou.sqlite`，WAL 模式）。移动或升级程序目录不会丢数据。

> **安全边界**：虽然免登录，但默认监听所有网卡。只在可信局域网使用，不要直接把端口暴露到公网；编辑权是防误覆盖的协作约定，不是账号权限或对抗恶意访问的安全控制。

## 从源码运行

环境：Node.js ≥ 22（开发验证 v26.14.0）、npm。完整产品界面不需要全局安装其他工具。

```sh
npm ci
npm run build
npm start
```

- 开发启动默认监听 `http://localhost:3210`（实际绑定 `0.0.0.0`）。
- `npm run build` 会做 TypeScript 严格检查、打包主机端 `dist/server/index.js` 并构建前端到 `web/dist`。
- `npm start` 启动构建后的生产入口，不使用 Vite 开发服务器。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PINDOU_PORT` | `3210` | 监听端口；`0` 由系统分配。被占用时明确报错，不自动换端口。 |
| `PINDOU_HOST` | `0.0.0.0` | 监听地址；只想本机使用时设为 `127.0.0.1`。 |
| `PINDOU_DATA_DIR` | `%LOCALAPPDATA%\PindouPatternMaker\data` | SQLite 和原图数据的保存目录；非 Windows 使用 `~/.local/share/pindou-pattern-maker/data`。 |
| `PINDOU_EDIT_LEASE_MS` | `60000` | 编辑权失联回收租约（毫秒，200–3600000）。仅异常掉线计时，不按用户空闲时长计时。 |
| `PINDOU_MAX_UPLOAD_BYTES` | `26214400` | 单张图片上传上限（25 MiB）。 |
| `PINDOU_MAX_SOURCE_PIXELS` | `25000000` | 源图总像素上限（25 MP）。 |
| `PINDOU_MAX_SOURCE_SIDE` | `16384` | 源图单边像素上限。 |
| `PINDOU_CHROME_PATH` | 本机 Chrome 路径 | 自动化 E2E 使用的浏览器可执行文件。 |

## 生成 Windows 离线包

在带有 Node.js 和 npm 的 Windows x64 制作机上，从仓库根目录运行：

```powershell
npm ci
npm run package:offline
```

脚本会重新构建，在临时目录按锁文件安装生产依赖，并组装 `release/pindou-pattern-maker-<版本>-win-x64/` 和同名 `.zip`；产物包含内置 Node 运行时、原生依赖、字体、启动器、说明、许可和哈希清单。`release/` 不入源码版本控制。

- 默认取本机 `C:\Program Files\nodejs\node.exe`，可用 `PINDOU_NODE_EXE` 或 `--node-exe` 指定相同版本的 Node。
- `--deps=repo` 可复用已安装的 `node_modules`；`--skip-build` 可复用已有构建产物；`--out=<目录>` 可改输出位置；`--help` 查看脚本帮助。
- 制作阶段首次安装依赖可能需要访问 npm registry；**运行生成的分发包不需要联网**。

## 测试与验证

```sh
npm test                 # vitest：色卡、取色、抖动、尺寸、SQLite 事务、HTTP/WS、编辑队列与导出渲染
npm run typecheck        # 类型检查
npm run test:e2e         # 构建后 Playwright + 本机 Chrome：真实浏览器与主机子进程端到端
npm run test:export      # 300×300 等导出渲染慢测
```

- E2E 会验证上传、整图/透明/方向、尺寸与草稿、重算、抖动、单编辑者与租约、手改与自动保存、丢弃确认、SPA 离开守卫、导出 PNG 的像素/坐标/对比度/图例、重启恢复等。首次运行需要已安装 Chrome 或通过 `PINDOU_CHROME_PATH` 指定 Chromium 系浏览器。
- 生产包专项测试位于 `tests/e2e-08/`，用 `playwright.prod.config.ts` 驱动 `release/` 解压后的产物；入口参数和环境变量见该配置文件及 `tests/e2e-08/08-prod-host.ts`。
- 部分真实浏览器测试会在被 `.gitignore` 忽略的目录写入本地截图和 JSON 结果，供调试使用，不进入源码提交。
- 测试与导出的多数临时 SQLite/图片在系统临时目录，测试结束会清理。测试专用故障注入变量（`PINDOU_TEST_FAULT`、`PINDOU_FAULT_INJECT`）默认关闭，不应在正常或生产运行中设置。

## 项目结构

```text
server/                Fastify 主机：HTTP/WS、导入解码、SQLite 存储、图纸编辑、占用租约、PNG 导出
  engine/              确定性纯计算：面积采样、OKLab 匹配、Bayer 8×8 有序抖动、颗数统计
  import/              JPEG/PNG/WebP 严格校验、EXIF 方向归一、拒绝矩阵
  export/              仅主机端的标注 PNG 渲染（Noto Sans SC 字体随依赖内置）
shared/                共享色卡、颜色数学、尺寸草稿、笔画路径和 API 类型
web/src/               React 界面：项目列表、预览、尺寸/抖动、手工修图、导出
tests/                 unit（vitest）、e2e（真实浏览器）、export-a（导出慢测）、e2e-08（生产包）
scripts/               色卡/夹具生成、离线打包
packaging/             离线包启动器、说明与第三方许可模板
docs/                  色卡来源快照与许可文本
release/               离线打包输出（忽略，不提交）
```

### 一些实现约定

- **取色**：每个目标格覆盖的源像素按面积权重采样，在线性光下求均值后转到 OKLab，在 220 个实色中取最近色。半透明像素按白底线性光合成并按覆盖度加权，整格无有效 alpha 才留空。
- **有序抖动**：固定 Bayer 8×8 阈值矩阵锚定整张图纸左上角；每格取最近实色及最优搭档，按滑杆强度确定混入比例。结果是确定的，不含随机数；已有项目保留自己的生成规则/色卡版本，不会被静默重算。
- **数据**：项目、原始上传字节、生效图纸和待应用草稿都持久化在主机 SQLite；原图只用于以后重算，不随成品导出。启动不读取仓库里的参考快照或在线色卡。
- **离线**：运行资源全部内置，无 CDN、远程字体、遥测或外部 AI。导出的 PNG 由主机独立渲染，不依赖浏览器截屏或系统字体。

## 已知边界

- 只支持静态 JPG/PNG/WebP；GIF、BMP、HEIC、AVIF、SVG、动态图片、文档等明确拒绝，不偷取首帧。超大源图会被拒绝，具体默认上限见上表。
- 不做账号、局域网权限角色、公网托管、自动备份/回收站或图纸版本管理；没有撤销、重做。
- 色卡固定为 MARD 221 常用色，不提供其他品牌、色卡切换、库存排除或颜色数量上限。参考 HEX 是屏幕近似参考值，不是 MARD 官方测色；购买与配色请以实物色卡为准。
- 300×300 极值导出会产生约 74 MB 的单张 PNG，主机渲染可能使用 GB 级内存、耗时数秒至十余秒；较低配置机器上处理大图可能较慢。
- 当前主要在 Windows 11 + Chromium 系浏览器验证。移动端实测为触屏视口模拟，不代表已在所有实体手机/平板上验证。
- 主机的局域网地址显示在启动窗口横幅，页面显示当前访问地址。

## 第三方素材与许可

本项目原创代码采用 **MIT License**，见 [LICENSE](LICENSE)。

- **MARD 221 常用色参考值**：取自 [BeadSheet 的 MARD 色号表](https://beadsheet.com/zh/mard-color-chart/) 中的「MARD 参考色值」列；上游数据为 [makebead/craft-color-codes 的 mard-291.csv](https://github.com/makebead/craft-color-codes/blob/main/data/csv/mard-291.csv)，依 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用，仅选取 A–H、M 共 221 条并固化在 `shared/palette-data.ts`。来源、署名与复现说明见 [色卡来源快照说明](docs/palette-source/README.md)，许可全文见 [CC-BY-4.0](docs/licenses/CC-BY-4.0.txt)。MARD 未公开官方 RGB，色值为参考而非官方测色。
- **Noto Sans SC**：界面与导出使用，SIL Open Font License 1.1，见 [OFL 许可](docs/licenses/OFL-1.1-NotoSansSC.txt)。字体文件通过 `@fontsource/noto-sans-sc` 随依赖获取。
- **离线分发包**：会包含 Node.js 官方二进制及其许可，以及 sharp/libvips、@napi-rs/canvas/Skia 等第三方运行依赖；完整组件清单由打包脚本生成在 `THIRD-PARTY-NOTICES.md` 和包内 `docs/licenses/`。这些第三方组件不适用本项目的 MIT 许可。
- MIT 许可仅覆盖本项目贡献者的原创作品，不改变第三方数据、字体和依赖各自的许可。
