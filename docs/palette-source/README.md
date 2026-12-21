# MARD 221 参考色卡：来源与复现

本目录保存 2026-12-21 从公开来源获取的只读资料，用于离线复现和核对应用内置的色卡数据。**应用运行时不会读取本目录，也不会联网抓取色卡。**

应用内的唯一数据源是 `shared/palette-data.ts`。`scripts/build-palette.mjs` 可从本目录的副本重新生成它，色卡测试则逐条独立核对内置数据与来源。

| 文件 | 来源 URL | SHA-256 | 大小 |
| --- | --- | --- | --- |
| `beadsheet-mard-color-chart.html` | https://beadsheet.com/zh/mard-color-chart/ | `ED6F9CDE4727040683CC8DF39D610FFFA91317F294843913E6546462FCCF47B9` | 100,689 B |
| `makebead-mard-291.csv` | https://raw.githubusercontent.com/makebead/craft-color-codes/main/data/csv/mard-291.csv | `BAE13AE79AADEE21DAE770BF0E88327EFA6B8F7AE00434E5B29D024960D39A6B` | 11,269 B |
| `beadsheet-about.html` | https://beadsheet.com/zh/about/ | `7A822979CB63782B9C8522B51229A42B3EA9657BFCCA7B5AB03E09DE6AE66966` | 11,793 B |

## 数据来源与署名

- [BeadSheet 的 MARD 色号表](https://beadsheet.com/zh/mard-color-chart/) 说明：**MARD 参考色值**主列来自 [makebead/craft-color-codes 的 mard-291.csv](https://github.com/makebead/craft-color-codes/blob/main/data/csv/mard-291.csv)，依 **CC BY 4.0** 使用。
- MARD 没有公开官方 RGB。这些是公开来源整合后的屏幕参考值，**不是官方测色**；同页并列的「优肯 M 同号官方色值」是另一品牌的数据，本项目没有采用。
- 上游数据是对多个公开来源的整合；完整出处与说明见上游 CSV 和 BeadSheet 页面。
- 本项目仅使用 MARD 221 常用色，即 **A–H、M 系列共 221 条**，并按页面和系列顺序固化色号与参考 HEX。
- 许可全文见 [CC BY 4.0](../licenses/CC-BY-4.0.txt)。第三方色卡数据适用其自身许可，不是本项目的 MIT 许可。

## 内置版本

- 系列和数量：A 26、B 32、C 29、D 26、E 24、F 25、G 21、H 23、M 15，共 221 个互不重复的色号。
- 220 个非透明实色参与自动配色和手工换色；**H1 是透明豆**，在参考来源中也明确不参与配色。内置清单保留其条目和禁用标记，不把它当作可放豆的颜色。
- 内容版本：`mard-221@c8a22daac585`；完整内容哈希 `c8a22daac58529a194699ebd29bf07a7fea4e69219d2d6d026e560caacb1f0aa`。
- HEX 按大写 `#RRGGBB` 保存；规范色号不补前导零，例如 `A1`、`H7`、`M15`。
- 221 条实色参考 HEX 与上游 CSV 逐条一致。H1 在 CSV 中的 `discontinued` 字段不影响其透明、不可用的语义。

## 应用内署名

> 色卡：MARD 221 常用色参考值，取自 [BeadSheet MARD 色号表](https://beadsheet.com/zh/mard-color-chart/) 的「MARD 参考色值」列；上游为 [makebead/craft-color-codes mard-291.csv](https://github.com/makebead/craft-color-codes/blob/main/data/csv/mard-291.csv)，依 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可使用，仅截取 A–H、M 系列 221 条并统一为大写 HEX 与稳定顺序。MARD 未公开官方 RGB，屏幕颜色只供参考，实际豆色以实物色卡为准。

## 复现

```sh
node scripts/build-palette.mjs
```

脚本读取已保存的参考副本，解析表格、筛选系列、与上游 CSV 对照、校验唯一性和 H1 标记、计算内容哈希，然后重写 `shared/palette-data.ts`。`tests/unit/01-palette.test.ts` 会独立解析来源副本，并逐条验证内置数据。
