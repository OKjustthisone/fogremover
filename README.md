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

- **12306 实时班次与经停站查询**：自动解析跨日时刻表，支持停运/历史车次切换至「手动选站建线」。
- **内置 5,287 个中国铁路车站 WGS-84 坐标**（源自 `wensimehrp/chinese-railway-gtfs` / OSM），缺省新站与海外站点自动回退 Photon OSM 搜索并本地缓存。
- **真实铁轨寻路**：接入 Geofabrik **OpenRailRouting**（支持高铁优先 `tgv_all`、全准轨 `all_tracks_1435`、普速优先 `non_tgv`、全铁路 `all_tracks` 与自由折线 `manual` 模式），区间自动回退容错。
- **纯 WGS-84 卫星图与微调**：Esri World Imagery 卫星底图 + 可叠加地名标注与 OpenRailwayMap 铁路网图层；支持点击路线插入途经点、拖拽途经点/车站微调、右键删除、撤销/重做、列车模拟回放。
- **Fog of World 严格兼容导出**：球面大圆插值保证任意相邻点间距 `< 2 km`（默认 300 m，可选 100 m / 300 m / 500 m / 1000 m），生成单调递增 UTC 时间戳，支持 GPX 1.1 与 KML 2.2，导出前实时体检。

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
