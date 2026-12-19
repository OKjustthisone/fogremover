# FogRemover — 列车路线模拟与世界迷雾（Fog of World）轨迹导出

本地运行的 Web App：输入中国铁路列车班次（12306）或手动选择车站，在 **WGS-84 卫星地图** 上沿真实 OpenStreetMap 铁轨模拟路线、交互微调节点、回放列车运行，最后导出严格兼容 iOS **Fog of World（世界迷雾）** 的 `.gpx` 或 `.kml` 轨迹文件。

架构预留了飞机（大圆航线 / ADS-B 航迹清洗）与轮船（避陆海运路由）的扩展入口。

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

- **12306 实时班次与经停站查询**：自动解析跨日时刻表，历史日期自动回退现行时刻表（保留你输入的日期用于导出文件名与 GPX 时间戳），支持选定实际乘坐的出发地与目的地区间。
- **批量导入多车次 & 总行程列表（行程篮）**：新增「批量导入」标签，每行输入一趟车次（如 `G1317 合肥南 苏州南`、`Z21 北京西 拉萨 2024-07-12`），2 路并发自动查询与防折返优化；所有行程自动保存在浏览器 `localStorage`（并支持导出/导入草稿 JSON）。
- **内置 5,287 个中国铁路车站 WGS-84 坐标**（源自 `wensimehrp/chinese-railway-gtfs` / OSM），缺省新站与海外站点自动回退 Photon OSM 搜索并本地缓存。
- **真实铁轨寻路 + 三阶段防折返优化**：接入 Geofabrik **OpenRailRouting**（高铁/动车默认 `all_tracks_1435`，带绕行/异常时速自动护栏及站场股道自动优化，消除合肥南、芜湖、曲阜东等枢纽的站内 180° 折返）。
- **纯 WGS-84 卫星图与多车次同屏微调**：Esri World Imagery 卫星底图 + **OpenFreeMap 中文矢量地名** + OpenRailwayMap 铁路网图层；支持同屏展示多趟不同配色行程、点击任意车次切换编辑、插入/拖拽途经点、右键删除、撤销/重做及列车模拟回放。
- **Fog of World 严格兼容导出（支持单文件多轨迹）**：每条车次独立做球面大圆插值保证任意相邻点间距 `< 2 km`（默认 300 m），合并导出为单文件多 `<trk>` **GPX 1.1** 或多 `<Placemark>` **KML 2.2**，各车次间不会误连直线，一次即可导入 iOS 世界迷雾。

## 导入至 iOS Fog of World（世界迷雾）

1. **导入前先备份**：在世界迷雾「设置 → 同步」中同步当前地图数据（建议 Dropbox / OneDrive）。
2. **传输文件**：通过 **AirDrop** 发送 `.gpx` / `.kml` 至 iPhone「文件」，或放入 `iCloud Drive/Fog of World/Import/`。
3. **导入**：打开世界迷雾 → 设置 → 导入 → 选择该文件。
4. **切勿重命名添加 `@GCJ02`**：本工具全程使用标准 **WGS-84** 坐标系，直接保留原文件名即可避免偏移。

## 数据来源与致谢

- 地图底图：[Esri World Imagery](https://www.arcgis.com/) & World Boundaries and Places (WGS-84)
- 铁路网图层：[OpenRailwayMap](https://www.openrailwaymap.org/) / © [OpenStreetMap](https://www.openstreetmap.org/) contributors
- 铁路寻路：[Geofabrik OpenRailRouting](https://routing.openrailrouting.org/)
- 中国铁路站坐标：[wensimehrp/chinese-railway-gtfs](https://github.com/wensimehrp/chinese-railway-gtfs)（CC BY 4.0）
- 站点补全：[Photon by Komoot](https://photon.komoot.io/)
- 时刻表与电报码：中国铁路 12306 公开接口
