# FogRemover — 铁路与航班路线模拟及世界迷雾（Fog of World）轨迹导出

本地运行的 Web App：支持 **中国铁路列车（12306 + OpenStreetMap 铁轨）** 与 **国内/国际航班（大圆航线 / 平滑航路 / 实飞航迹导入）**，在纯 **WGS-84 卫星地图** 上模拟路线、交互微调节点、动画回放运行轨迹，并可将多趟火车与多程航班混合打包，导出严格兼容 iOS **Fog of World（世界迷雾）** 的 `.gpx` 或 `.kml` 文件。

架构预留了轮船（避陆海运路由）的扩展入口。

## 快速启动

### 一键单进程运行（推荐）
```bash
chmod +x start.sh dev.sh
./start.sh
```
浏览器打开 **http://127.0.0.1:8787**。

### 开发模式（前后端热重载）
```bash
./dev.sh
```
- 前端：`http://127.0.0.1:5173`
- 后端：`http://127.0.0.1:8787`

## 功能亮点

### 铁路模式
- **12306 实时班次与经停站查询**：自动解析跨日时刻表，历史日期自动回退现行时刻表（保留你输入的日期用于导出文件名与 GPX 时间戳），支持选定实际乘坐的出发地与目的地区间。
- **批量导入多车次**：支持每行输入一趟车次（如 `G1317 合肥南 苏州南`、`Z21 北京西 拉萨 2024-07-12`），2 路并发自动查询与防折返优化。
- **内置 5,287 个中国铁路车站 WGS-84 坐标**（源自 `wensimehrp/chinese-railway-gtfs` / OSM），缺省新站与海外站点自动回退 Photon OSM 搜索并本地缓存。
- **真实铁轨寻路 + 寻路后多尺度防折返巡检**：接入 Geofabrik **OpenRailRouting**（高铁/动车默认 `all_tracks_1435`，带绕行/异常时速自动护栏及站场股道垂直轴微调优化，消除合肥南、芜湖、杭州东、曲阜东等枢纽的站内 180° 折返）。

### 飞机模式（国内 + 国际）
- **离线全球 + 中文机场与航司数据**：内置 **9,052 个活跃 IATA 机场**（其中 **4,762 个**带简体中文名，覆盖北京大兴 `PKX`、成都天府 `TFU` 及全球主要国际枢纽）与 **797 家航司**（含 IATA↔ICAO 映射与中文名）。
- **4 种创建方式**：
  - **航班号查询**：免 Key 并发查询 **ADSBDB** 与 **HexDB**，自动完成 IATA→ICAO 呼号转换（如 `9C→CQH`、`QF→QFA`），修正春秋航空 `9S→9C` 误标，并支持经停航线拼接（如 `QF1 SYD→SIN→LHR`）。
  - **起降机场**：中文名、城市名、三字码/四字码实时检索，支持多段经停/中转机场排序与截取实际航段。
  - **批量导入**：支持航班号、三字码、中文机场名/城市名混排及可选日期（如 `CA981 PEK JFK`、`PVG→NRT`、`PEK→DXB→LHR`、`北京大兴 成都天府`），2 路并发解析。
  - **导入实飞航迹**：兼容 **FlightRadar24 KML (`<gx:Track><gx:coord>`)**、标准 **KML (`<LineString>`)**、**GPX (`<trkpt>`/`<rtept>`)** 及 **FR24 CSV (`Position` / `lat`/`lon`)**，自动识别起降机场与跨洋断档。
- **3D 球面几何与交互微调**：支持精确球面大圆航线（SLERP）与 3D 球面向心 Catmull-Rom（$\alpha = 0.5$）平滑航路曲线（点选添加航路点后平滑过弯，跨极地与 ±180° 无奇异点）；跨国际日期变更线（±180°）航线在地图上连续展开并绘制 `±360°` 副本，切换至飞机模式且无可见火车时自动隐藏铁路网叠层，支持飞机 SVG 图标最高 3000x 回放。

### 通用地图与世界迷雾导出
- **纯 WGS-84 卫星图与混合总行程列表**：Esri World Imagery 卫星底图 + **OpenFreeMap 中文矢量地名** + OpenRailwayMap 铁路网图层；火车与飞机行程可共存于同一总行程列表（`localStorage` 自动保存，支持导出/导入草稿 JSON），点击任意路线切换编辑，支持插入/拖拽节点、右键删除及撤销/重做。
- **Fog of World 严格兼容导出（支持单文件多轨迹与跨日界线切片）**：
  - 每程独立做球面大圆插值保证任意相邻点间距 `< 2 km`（支持 `100m–1500m`，包含 > 3,000 km 长途航班时自动默认 `1000m` 兼顾精度与体积）。
  - 合并导出为单文件多 `<trk>` **GPX 1.1**（标注 `<type>train</type>` / `<type>flight</type>`）或多 `<Placemark>` **KML 2.2**，各行程间绝不误连直线。
  - 跨越国际日期变更线（±180°）的航线会在 `±179.9999°` 处自动拆分为多段 `<trkseg>`（GPX）或 `<MultiGeometry><LineString>`（KML），防止世界迷雾反向绕地球连线。

## 导入至 iOS Fog of World（世界迷雾）

1. **导入前先备份**：在世界迷雾「设置 → 同步」中同步当前地图数据（建议 Dropbox / OneDrive）。
2. **传输文件**：通过 **AirDrop** 发送 `.gpx` / `.kml` 至 iPhone「文件」，或放入 `iCloud Drive/Fog of World/Import/`。
3. **一次导入全部行程**：打开世界迷雾 → 设置 → 导入 → 选择该文件。多行程合并文件包含独立的多个 `<trk>`（火车与航班可混排），跨 ±180° 航班已自动切片保护，不会跨行程或绕地球连线。
4. **切勿重命名添加 `@GCJ02`**：本工具全程使用标准 **WGS-84** 坐标系，直接保留原文件名即可避免偏移。

## 数据来源与致谢

- 地图底图：[Esri World Imagery](https://www.arcgis.com/) & World Boundaries and Places (WGS-84)
- 中文矢量地名：[OpenFreeMap](https://openfreemap.org/) / © [OpenStreetMap](https://www.openstreetmap.org/) contributors
- 铁路网图层：[OpenRailwayMap](https://www.openrailwaymap.org/) / © [OpenStreetMap](https://www.openstreetmap.org/) contributors
- 铁路寻路：[Geofabrik OpenRailRouting](https://routing.openrailrouting.org/)
- 中国铁路站坐标：[wensimehrp/chinese-railway-gtfs](https://github.com/wensimehrp/chinese-railway-gtfs)（CC BY 4.0）
- 站点补全：[Photon by Komoot](https://photon.komoot.io/)
- 时刻表与电报码：中国铁路 12306 公开接口
- 全球机场与航司数据：[OurAirports](https://ourairports.com/)（Public Domain）、[OpenFlights](https://openflights.org/)、[Wikidata](https://www.wikidata.org/)（CC0）
- 免费航班航路查询：[ADSBDB](https://www.adsbdb.com/)、[HexDB](https://hexdb.io/)
