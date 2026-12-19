#!/usr/bin/env python3
"""Build bundled global + Chinese aviation datasets for FogRemover.

Generates:
  - backend/data/airports.csv
  - backend/data/airlines.csv

Sources:
  - OurAirports airports.csv (public domain)
  - OpenFlights airlines.dat (ODbL / public database)
  - Wikidata SPARQL Chinese labels (CC0)
"""

from __future__ import annotations

import csv
import io
from pathlib import Path
import sys
import time
import httpx

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
AIRPORTS_CSV = DATA_DIR / "airports.csv"
AIRLINES_CSV = DATA_DIR / "airlines.csv"

OURAIRPORTS_URL = "https://davidmegginson.github.io/ourairports-data/airports.csv"
OPENFLIGHTS_AIRLINES_URL = (
    "https://raw.githubusercontent.com/jpatokal/openflights/master/data/airlines.dat"
)
WIKIDATA_SPARQL_URL = "https://query.wikidata.org/sparql"

HEADERS = {"User-Agent": "FogRemover/0.2 (https://github.com/OKjustthisone/fogremover)"}

TYPE_PRIORITY = {
    "large_airport": 4,
    "medium_airport": 3,
    "small_airport": 2,
    "seaplane_base": 1,
    "heliport": 0,
    "balloonport": 0,
}

# Traditional -> Simplified Chinese normalization map for common aviation/city characters
TRAD_TO_SIMP = str.maketrans(
    {
        "國": "国",
        "際": "际",
        "機": "机",
        "場": "场",
        "東": "东",
        "廣": "广",
        "漢": "汉",
        "蘇": "苏",
        "奧": "奥",
        "蘭": "兰",
        "溫": "温",
        "紐": "纽",
        "倫": "伦",
        "關": "关",
        "臺": "台",
        "灣": "湾",
        "鐵": "铁",
        "華": "华",
        "麗": "丽",
        "達": "达",
        "亞": "亚",
        "馬": "马",
        "賓": "宾",
        "爾": "尔",
        "聖": "圣",
        "羅": "罗",
        "維": "维",
        "薩": "萨",
        "飛": "飞",
        "門": "门",
        "島": "岛",
        "濟": "济",
        "寧": "宁",
        "瀋": "沈",
        "陽": "阳",
        "鄭": "郑",
        "慶": "庆",
        "廈": "厦",
        "貴": "贵",
        "烏": "乌",
        "魯": "鲁",
        "齊": "齐",
        "濱": "滨",
        "義": "义",
        "蕪": "芜",
        "揚": "扬",
        "無": "无",
        "錫": "锡",
        "鹽": "盐",
        "連": "连",
        "雲": "云",
        "贛": "赣",
        "瓊": "琼",
        "濰": "潍",
        "臨": "临",
        "煙": "烟",
        "銀": "银",
        "瀘": "泸",
        "綿": "绵",
        "樂": "乐",
        "閬": "阆",
        "庫": "库",
        "磯": "矶",
        "歐": "欧",
        "澤": "泽",
        "內": "内",
        "裡": "里",
        "陸": "陆",
        "圖": "图",
        "邁": "迈",
        "舊": "旧",
        "約": "约",
        "頓": "顿",
        "萬": "万",
        "買": "买",
        "開": "开",
        "諾": "诺",
        "歲": "岁",
        "岡": "冈",
        "邊": "边",
        "區": "区",
        "縣": "县",
        "鎮": "镇",
        "號": "号",
        "驛": "驿",
        "萬": "万",
        "豐": "丰",
        "寶": "宝",
        "龍": "龙",
        "鳳": "凤",
        "長": "长",
        "張": "张",
        "黃": "黄",
        "紅": "红",
        "藍": "蓝",
        "綠": "绿",
        "愛": "爱",
        "傑": "杰",
        "約": "约",
        "萊": "莱",
        "盧": "卢",
        "喬": "乔",
        "瑪": "玛",
        "伊": "伊",
        "凱": "凯",
        "威": "威",
        "聯": "联",
        "邦": "邦",
        "總": "总",
        "團": "团",
        "氣": "气",
        "環": "环",
        "經": "经",
        "貿": "贸",
        "運": "运",
        "輸": "输",
        "空": "空",
        "軍": "军",
        "民": "民",
        "用": "用",
        "專": "专",
        "線": "线",
        "驛": "驿",
        "發": "发",
        "達": "达",
        "處": "处",
        "進": "进",
        "出": "出",
        "園": "园",
        "館": "馆",
        "橋": "桥",
        "樓": "楼",
        "莊": "庄",
        "嶺": "岭",
        "峯": "峰",
        "峽": "峡",
        "溝": "沟",
        "溪": "溪",
        "灣": "湾",
        "浦": "浦",
        "澤": "泽",
        "濱": "滨",
        "灘": "滩",
        "瀨": "濑",
        "戶": "户",
        "條": "条",
        "鶴": "鹤",
        "鷺": "鹭",
        "鷗": "鸥",
        "鴨": "鸭",
        "鶚": "鹗",
        "鹿": "鹿",
        "麥": "麦",
        "齊": "齐",
        "齒": "齿",
        "齡": "龄",
        "龐": "庞",
        "薩": "萨",
        "蒙": "蒙",
        "韓": "韩",
        "鮮": "鲜",
        "越": "越",
        "緬": "缅",
        "甸": "甸",
        "柬": "柬",
        "埔": "埔",
        "寨": "寨",
        "尼": "尼",
        "印": "印",
        "敘": "叙",
        "利": "利",
        "埃": "埃",
        "及": "及",
        "摩": "摩",
        "洛": "洛",
        "突": "突",
        "阿": "阿",
        "爾": "尔",
        "瑞": "瑞",
        "典": "典",
        "芬": "芬",
        "挪": "挪",
        "葡": "葡",
        "牙": "牙",
        "西": "西",
        "班": "班",
        "義": "义",
        "希": "希",
        "臘": "腊",
        "捷": "捷",
        "匈": "匈",
        "奧": "奥",
        "地": "地",
        "烏": "乌",
        "白": "白",
        "俄": "俄",
        "愛": "爱",
        "沙": "沙",
        "拉": "拉",
        "脫": "脱",
        "立": "立",
        "陶": "陶",
        "宛": "宛",
        "塞": "塞",
        "浦": "浦",
        "路": "路",
        "馬": "马",
        "耳": "耳",
        "他": "他",
        "盧": "卢",
        "森": "森",
        "堡": "堡",
        "荷": "荷",
        "比": "比",
        "英": "英",
        "法": "法",
        "德": "德",
        "美": "美",
        "加": "加",
        "墨": "墨",
        "巴": "巴",
        "智": "智",
        "秘": "秘",
        "魯": "鲁",
        "哥": "哥",
        "倫": "伦",
        "委": "委",
        "內": "内",
        "玻": "玻",
        "烏": "乌",
        "拉": "拉",
        "圭": "圭",
        "澳": "澳",
        "新": "新",
        "鮮": "鲜",
        "臺": "台",
        "港": "港",
        "澳": "澳",
        "粵": "粤",
        "桂": "桂",
        "蜀": "蜀",
        "滇": "滇",
        "黔": "黔",
        "陝": "陕",
        "甘": "甘",
        "青": "青",
        "藏": "藏",
        "冀": "冀",
        "晉": "晋",
        "豫": "豫",
        "鄂": "鄂",
        "湘": "湘",
        "皖": "皖",
        "閩": "闽",
        "滬": "沪",
        "渝": "渝",
        "遼": "辽",
        "吉": "吉",
        "黑": "黑",
        "龍": "龙",
        "江": "江",
        "浙": "浙",
        "蘇": "苏",
        "魯": "鲁",
        "贛": "赣",
        "瓊": "琼",
        "廣": "广",
        "東": "东",
        "鄭": "郑",
        "州": "州",
        "溫": "温",
        "州": "州",
        "揚": "扬",
        "州": "州",
        "蘇": "苏",
        "州": "州",
        "杭": "杭",
        "福": "福",
        "廈": "厦",
        "泉": "泉",
        "汕": "汕",
        "頭": "头",
        "珠": "珠",
        "深": "深",
        "圳": "圳",
        "佛": "佛",
        "惠": "惠",
        "湛": "湛",
        "海": "海",
        "三": "三",
        "南": "南",
        "桂": "桂",
        "柳": "柳",
        "北": "北",
        "天": "天",
        "津": "津",
        "石": "石",
        "家": "家",
        "太": "太",
        "原": "原",
        "呼": "呼",
        "和": "和",
        "浩": "浩",
        "特": "特",
        "包": "包",
        "赤": "赤",
        "峰": "峰",
        "瀋": "沈",
        "大": "大",
        "長": "长",
        "春": "春",
        "哈": "哈",
        "爾": "尔",
        "濟": "济",
        "青": "青",
        "煙": "烟",
        "威": "威",
        "臨": "临",
        "沂": "沂",
        "合": "合",
        "肥": "肥",
        "武": "武",
        "宜": "宜",
        "昌": "昌",
        "襄": "襄",
        "恩": "恩",
        "施": "施",
        "長": "长",
        "沙": "沙",
        "張": "张",
        "界": "界",
        "成": "成",
        "都": "都",
        "重": "重",
        "慶": "庆",
        "昆": "昆",
        "明": "明",
        "麗": "丽",
        "江": "江",
        "版": "版",
        "納": "纳",
        "大": "大",
        "理": "理",
        "貴": "贵",
        "遵": "遵",
        "安": "安",
        "蘭": "兰",
        "敦": "敦",
        "煌": "煌",
        "西": "西",
        "銀": "银",
        "川": "川",
        "烏": "乌",
        "喀": "喀",
        "什": "什",
        "伊": "伊",
        "拉": "拉",
        "薩": "萨",
        "林": "林",
        "芝": "芝",
        "鱺": "鲡",
        "鱲": "鱲",
        "裡": "里",
        "驛": "驿",
        "館": "馆",
        "頭": "头",
        "業": "业",
        "體": "体",
        "與": "与",
        "爲": "为",
        "為": "为",
        "說": "说",
        "話": "话",
        "語": "语",
        "書": "书",
        "畫": "画",
        "圖": "图",
        "開": "开",
        "關": "关",
        "閉": "闭",
        "靜": "静",
        "岡": "冈",
        "廣": "广",
        "島": "岛",
        "鹿": "鹿",
        "兒": "儿",
        "島": "岛",
        "宮": "宫",
        "崎": "崎",
        "熊": "熊",
        "本": "本",
        "潟": "泻",
        "仙": "仙",
        "臺": "台",
        "札": "札",
        "幌": "幌",
        "旭": "旭",
        "函": "函",
        "館": "馆",
        "靜": "静",
        "愛": "爱",
        "知": "知",
        "岐": "岐",
        "阜": "阜",
        "滋": "滋",
        "賀": "贺",
        "京": "京",
        "阪": "阪",
        "兵": "兵",
        "庫": "库",
        "奈": "奈",
        "良": "良",
        "歌": "歌",
        "岡": "冈",
        "鳥": "鸟",
        "取": "取",
        "島": "岛",
        "根": "根",
        "徳": "德",
        "愛": "爱",
        "媛": "媛",
        "高": "高",
        "知": "知",
        "佐": "佐",
        "沖": "冲",
        "繩": "绳",
        "釜": "釜",
        "慶": "庆",
        "蔚": "蔚",
        "光": "光",
        "清": "清",
        "裏": "里",
        "雙": "双",
        "廈": "厦",
        "莊": "庄",
        "漢": "汉",
        "寧": "宁",
        "晉": "晋",
        "齊": "齐",
        "遼": "辽",
        "陝": "陕",
        "贛": "赣",
        "粵": "粤",
        "華": "华",
        "榮": "荣",
        "萊": "莱",
        "葉": "叶",
        "藍": "蓝",
        "藝": "艺",
        "藥": "药",
        "補": "补",
        "裝": "装",
        "製": "制",
        "複": "复",
        "見": "见",
        "規": "规",
        "觀": "观",
        "覺": "觉",
        "計": "计",
        "記": "记",
        "許": "许",
        "設": "设",
        "證": "证",
        "試": "试",
        "詳": "详",
        "貝": "贝",
        "財": "财",
        "貨": "货",
        "費": "费",
        "資": "资",
        "賣": "卖",
        "質": "质",
        "賞": "赏",
        "車": "车",
        "軌": "轨",
        "轉": "转",
        "輸": "输",
        "轄": "辖",
        "邊": "边",
        "郵": "邮",
        "鄉": "乡",
        "銀": "银",
        "銅": "铜",
        "錦": "锦",
        "鎮": "镇",
        "門": "门",
        "閃": "闪",
        "閉": "闭",
        "防": "防",
        "隊": "队",
        "際": "际",
        "陸": "陆",
        "陳": "陈",
        "電": "电",
        "風": "风",
        "飛": "飞",
        "飲": "饮",
        "駐": "驻",
        "驗": "验",
        "鮮": "鲜",
        "鳥": "鸟",
        "鶴": "鹤",
        "麥": "麦",
        "點": "点",
        "黨": "党",
        "齊": "齐",
        "齒": "齿",
        "龍": "龙",
        "龜": "龟",
    }
)


def to_simplified(text: str) -> str:
    if not text:
        return ""
    s = text.strip().translate(TRAD_TO_SIMP)
    # Clean occasional Japanese kanji variants for Tokyo/Osaka/etc.
    s = s.replace("東京", "东京").replace("關西", "关西").replace("關", "关")
    s = s.replace("國際", "国际").replace("機場", "机场").replace("空港", "机场")
    s = s.replace("臺灣", "台湾").replace("台灣", "台湾").replace("臺北", "台北")
    s = s.replace("長榮", "长荣").replace("中華", "中华").replace("國泰", "国泰")
    s = s.replace("全日空", "全日空").replace("漢莎", "汉莎").replace("法航", "法航")
    s = s.replace("長崎", "长崎").replace("廣島", "广岛").replace("鹿児島", "鹿儿岛")
    s = s.replace("蘇黎世", "苏黎世").replace("奧克蘭", "奥克兰").replace("洛杉磯", "洛杉矶")
    return s


# Curated overrides: IATA -> (name_zh, city_zh)
CURATED_AIRPORTS: dict[str, tuple[str, str]] = {
    # Mainland China
    "PEK": ("北京首都国际机场", "北京"),
    "PKX": ("北京大兴国际机场", "北京"),
    "PVG": ("上海浦东国际机场", "上海"),
    "SHA": ("上海虹桥国际机场", "上海"),
    "CAN": ("广州白云国际机场", "广州"),
    "SZX": ("深圳宝安国际机场", "深圳"),
    "TFU": ("成都天府国际机场", "成都"),
    "CTU": ("成都双流国际机场", "成都"),
    "CKG": ("重庆江北国际机场", "重庆"),
    "XIY": ("西安咸阳国际机场", "西安"),
    "HGH": ("杭州萧山国际机场", "杭州"),
    "NKG": ("南京禄口国际机场", "南京"),
    "WUH": ("武汉天河国际机场", "武汉"),
    "CSX": ("长沙黄花国际机场", "长沙"),
    "KMG": ("昆明长水国际机场", "昆明"),
    "CGO": ("郑州新郑国际机场", "郑州"),
    "TAO": ("青岛胶东国际机场", "青岛"),
    "TSN": ("天津滨海国际机场", "天津"),
    "DLC": ("大连周水子国际机场", "大连"),
    "SHE": ("沈阳桃仙国际机场", "沈阳"),
    "HRB": ("哈尔滨太平国际机场", "哈尔滨"),
    "CGQ": ("长春龙嘉国际机场", "长春"),
    "FOC": ("福州长乐国际机场", "福州"),
    "XMN": ("厦门高崎国际机场", "厦门"),
    "HAK": ("海口美兰国际机场", "海口"),
    "SYX": ("三亚凤凰国际机场", "三亚"),
    "URC": ("乌鲁木齐地窝堡国际机场", "乌鲁木齐"),
    "LXA": ("拉萨贡嘎国际机场", "拉萨"),
    "NNG": ("南宁吴圩国际机场", "南宁"),
    "KWE": ("贵阳龙洞堡国际机场", "贵阳"),
    "TYN": ("太原武宿国际机场", "太原"),
    "SJW": ("石家庄正定国际机场", "石家庄"),
    "HFE": ("合肥新桥国际机场", "合肥"),
    "KHN": ("南昌昌北国际机场", "南昌"),
    "NGB": ("宁波栎社国际机场", "宁波"),
    "WNZ": ("温州龙湾国际机场", "温州"),
    "YNT": ("烟台蓬莱国际机场", "烟台"),
    "TNA": ("济南遥墙国际机场", "济南"),
    "EHU": ("鄂州花湖国际机场", "鄂州"),
    "WHA": ("芜湖宣州机场", "芜湖"),
    "ZUH": ("珠海金湾机场", "珠海"),
    "SWA": ("揭阳潮汕国际机场", "揭阳"),
    "JJN": ("泉州晋江国际机场", "泉州"),
    "WUX": ("无锡硕放机场", "无锡"),
    "LHW": ("兰州中川国际机场", "兰州"),
    "XNN": ("西宁曹家堡国际机场", "西宁"),
    "INC": ("银川河东国际机场", "银川"),
    "HET": ("呼和浩特白塔国际机场", "呼和浩特"),
    "KWL": ("桂林两江国际机场", "桂林"),
    "LJG": ("丽江三义国际机场", "丽江"),
    "JHG": ("西双版纳嘎洒国际机场", "西双版纳"),
    "DLU": ("大理凤仪机场", "大理"),
    "DYG": ("张家界荷花国际机场", "张家界"),
    "YIH": ("宜昌三峡机场", "宜昌"),
    "DNH": ("敦煌莫高国际机场", "敦煌"),
    "KHG": ("喀什徕宁国际机场", "喀什"),
    "YIN": ("伊宁机场", "伊宁"),
    "LZY": ("林芝米林机场", "林芝"),
    "WEH": ("威海大水泊国际机场", "威海"),
    "CZX": ("常州奔牛国际机场", "常州"),
    "NTG": ("南通兴东国际机场", "南通"),
    "YTY": ("扬州泰州国际机场", "扬州"),
    "XUZ": ("徐州观音国际机场", "徐州"),
    # HK / MO / TW
    "HKG": ("香港国际机场", "香港"),
    "MFM": ("澳门国际机场", "澳门"),
    "TPE": ("台北桃园国际机场", "台北"),
    "TSA": ("台北松山机场", "台北"),
    "KHH": ("高雄国际机场", "高雄"),
    "RMQ": ("台中清泉岗机场", "台中"),
    # Japan & Korea
    "NRT": ("东京成田国际机场", "东京"),
    "HND": ("东京羽田国际机场", "东京"),
    "KIX": ("大阪关西国际机场", "大阪"),
    "ITM": ("大阪伊丹机场", "大阪"),
    "NGO": ("名古屋中部国际机场", "名古屋"),
    "CTS": ("札幌新千岁机场", "札幌"),
    "FUK": ("福冈机场", "福冈"),
    "OKA": ("冲绳那霸机场", "冲绳"),
    "SDJ": ("仙台机场", "仙台"),
    "HIJ": ("广岛机场", "广岛"),
    "KOJ": ("鹿儿岛机场", "鹿儿岛"),
    "ICN": ("首尔仁川国际机场", "首尔"),
    "GMP": ("首尔金浦国际机场", "首尔"),
    "PUS": ("釜山金海国际机场", "釜山"),
    "CJU": ("济州国际机场", "济州"),
    # Southeast & South Asia
    "SIN": ("新加坡樟宜机场", "新加坡"),
    "BKK": ("曼谷素万那普机场", "曼谷"),
    "DMK": ("曼谷廊曼国际机场", "曼谷"),
    "HKT": ("普吉国际机场", "普吉"),
    "CNX": ("清迈国际机场", "清迈"),
    "KUL": ("吉隆坡国际机场", "吉隆坡"),
    "PEN": ("槟城国际机场", "槟城"),
    "BKI": ("亚庇国际机场", "亚庇"),
    "SGN": ("胡志明市新山一国际机场", "胡志明市"),
    "HAN": ("河内内排国际机场", "河内"),
    "DAD": ("岘港国际机场", "岘港"),
    "MNL": ("马尼拉尼诺伊·阿基诺国际机场", "马尼拉"),
    "CGK": ("雅加达苏加诺-哈达国际机场", "雅加达"),
    "DPS": ("巴厘岛伍拉·赖国际机场", "巴厘岛"),
    "PNH": ("金边国际机场", "金边"),
    "RGN": ("仰光国际机场", "仰光"),
    "DEL": ("新德里英迪拉·甘地国际机场", "新德里"),
    "BOM": ("孟买贾特拉帕蒂·希瓦吉国际机场", "孟买"),
    "CMB": ("科伦坡班达拉奈克国际机场", "科伦坡"),
    "MLE": ("马累维拉纳国际机场", "马累"),
    "KTM": ("加德满都特里布万国际机场", "加德满都"),
    # Oceania
    "SYD": ("悉尼金斯福德·史密斯国际机场", "悉尼"),
    "MEL": ("墨尔本图拉马莱恩机场", "墨尔本"),
    "BNE": ("布里斯班机场", "布里斯班"),
    "PER": ("珀斯机场", "珀斯"),
    "AKL": ("奥克兰国际机场", "奥克兰"),
    "CHC": ("基督城国际机场", "基督城"),
    "ZQN": ("皇后镇机场", "皇后镇"),
    # Middle East & Africa
    "DXB": ("迪拜国际机场", "迪拜"),
    "AUH": ("阿布扎比扎耶德国际机场", "阿布扎比"),
    "DOH": ("多哈哈马德国际机场", "多哈"),
    "RUH": ("利雅得哈立德国王国际机场", "利雅得"),
    "JED": ("吉达阿卜杜勒-阿齐兹国王国际机场", "吉达"),
    "IST": ("伊斯坦布尔机场", "伊斯坦布尔"),
    "SAW": ("伊斯坦布尔萨比哈·格克琴国际机场", "伊斯坦布尔"),
    "CAI": ("开罗国际机场", "开罗"),
    "JNB": ("约翰内斯堡奥利弗·坦博国际机场", "约翰内斯堡"),
    "ADD": ("亚的斯亚贝巴博莱国际机场", "亚的斯亚贝巴"),
    "CMN": ("卡萨布兰卡穆罕默德五世国际机场", "卡萨布兰卡"),
    # Europe
    "LHR": ("伦敦希思罗机场", "伦敦"),
    "LGW": ("伦敦盖特威克机场", "伦敦"),
    "STN": ("伦敦斯坦斯特德机场", "伦敦"),
    "MAN": ("曼彻斯特机场", "曼彻斯特"),
    "EDI": ("爱丁堡机场", "爱丁堡"),
    "CDG": ("巴黎戴高乐机场", "巴黎"),
    "ORY": ("巴黎奥利机场", "巴黎"),
    "FRA": ("法兰克福机场", "法兰克福"),
    "MUC": ("慕尼黑机场", "慕尼黑"),
    "BER": ("柏林勃兰登堡机场", "柏林"),
    "AMS": ("阿姆斯特丹史基浦机场", "阿姆斯特丹"),
    "ZRH": ("苏黎世机场", "苏黎世"),
    "GVA": ("日内瓦国际机场", "日内瓦"),
    "MAD": ("马德里巴拉哈斯机场", "马德里"),
    "BCN": ("巴塞罗那埃尔普拉特机场", "巴塞罗那"),
    "FCO": ("罗马菲乌米奇诺机场", "罗马"),
    "MXP": ("米兰马尔彭萨机场", "米兰"),
    "VCE": ("威尼斯马可·波罗机场", "威尼斯"),
    "VIE": ("维也纳国际机场", "维也纳"),
    "PRG": ("布拉格瓦茨拉夫·哈维尔机场", "布拉格"),
    "WAW": ("华沙肖邦机场", "华沙"),
    "BUD": ("布达佩斯李斯特·费伦茨国际机场", "布达佩斯"),
    "CPH": ("哥本哈根凯斯楚普机场", "哥本哈根"),
    "ARN": ("斯德哥尔摩阿兰达机场", "斯德哥尔摩"),
    "OSL": ("奥斯陆加勒穆恩机场", "奥斯陆"),
    "HEL": ("赫尔辛基-万塔机场", "赫尔辛基"),
    "KEF": ("雷克雅未克凯夫拉维克机场", "雷克雅未克"),
    "LIS": ("里斯本波尔特拉机场", "里斯本"),
    "ATH": ("雅典埃莱夫塞里奥斯·韦尼泽洛斯国际机场", "雅典"),
    "DUB": ("都柏林机场", "都柏林"),
    "BRU": ("布鲁塞尔机场", "布鲁塞尔"),
    "SVO": ("莫斯科谢列梅捷沃国际机场", "莫斯科"),
    "DME": ("莫斯科多莫杰多沃国际机场", "莫斯科"),
    # North America
    "JFK": ("纽约肯尼迪国际机场", "纽约"),
    "EWR": ("纽瓦克自由国际机场", "纽约"),
    "LGA": ("纽约拉瓜迪亚机场", "纽约"),
    "LAX": ("洛杉矶国际机场", "洛杉矶"),
    "SFO": ("旧金山国际机场", "旧金山"),
    "ORD": ("芝加哥奥黑尔国际机场", "芝加哥"),
    "SEA": ("西雅图-塔科马国际机场", "西雅图"),
    "DFW": ("达拉斯-沃斯堡国际机场", "达拉斯"),
    "IAH": ("休斯敦乔治·布什洲际机场", "休斯敦"),
    "ATL": ("亚特兰大哈茨菲尔德-杰克逊国际机场", "亚特兰大"),
    "BOS": ("波士顿洛根国际机场", "波士顿"),
    "IAD": ("华盛顿杜勒斯国际机场", "华盛顿"),
    "DCA": ("华盛顿里根国家机场", "华盛顿"),
    "MIA": ("迈阿密国际机场", "迈阿密"),
    "LAS": ("拉斯维加斯哈里·里德国际机场", "拉斯维加斯"),
    "HNL": ("檀香山丹尼尔·井上国际机场", "檀香山"),
    "DEN": ("丹佛国际机场", "丹佛"),
    "PHX": ("菲尼克斯天港国际机场", "菲尼克斯"),
    "DTW": ("底特律大都会机场", "底特律"),
    "SAN": ("圣迭戈国际机场", "圣迭戈"),
    "SJC": ("圣何塞国际机场", "圣何塞"),
    "YYZ": ("多伦多皮尔逊国际机场", "多伦多"),
    "YVR": ("温哥华国际机场", "温哥华"),
    "YUL": ("蒙特利尔特鲁多国际机场", "蒙特利尔"),
    "YYC": ("卡尔加里国际机场", "卡尔加里"),
    "MEX": ("墨西哥城贝尼托·华雷斯国际机场", "墨西哥城"),
    "CUN": ("坎昆国际机场", "坎昆"),
    # South America
    "GRU": ("圣保罗瓜鲁柳斯国际机场", "圣保罗"),
    "EZE": ("布宜诺斯艾利斯埃塞萨国际机场", "布宜诺斯艾利斯"),
    "SCL": ("圣地亚哥阿图罗·梅里诺·贝尼特斯国际机场", "圣地亚哥"),
    "BOG": ("波哥大埃尔多拉多国际机场", "波哥大"),
    "LIM": ("利马豪尔赫·查韦斯国际机场", "利马"),
}

# Curated airlines: (iata, icao, name_zh, name_en, country)
CURATED_AIRLINES: list[tuple[str, str, str, str, str]] = [
    ("CA", "CCA", "中国国际航空", "Air China", "CN"),
    ("MU", "CES", "中国东方航空", "China Eastern Airlines", "CN"),
    ("CZ", "CSN", "中国南方航空", "China Southern Airlines", "CN"),
    ("HU", "CHH", "海南航空", "Hainan Airlines", "CN"),
    ("3U", "CSC", "四川航空", "Sichuan Airlines", "CN"),
    ("HO", "DKH", "吉祥航空", "Juneyao Airlines", "CN"),
    ("9C", "CQH", "春秋航空", "Spring Airlines", "CN"),
    ("MF", "CXA", "厦门航空", "XiamenAir", "CN"),
    ("ZH", "CSZ", "深圳航空", "Shenzhen Airlines", "CN"),
    ("FM", "CSH", "上海航空", "Shanghai Airlines", "CN"),
    ("SC", "CDG", "山东航空", "Shandong Airlines", "CN"),
    ("KN", "CUA", "中国联合航空", "China United Airlines", "CN"),
    ("GS", "GCR", "天津航空", "Tianjin Airlines", "CN"),
    ("JD", "CBJ", "首都航空", "Beijing Capital Airlines", "CN"),
    ("TV", "TBA", "西藏航空", "Tibet Airlines", "CN"),
    ("EU", "UEA", "成都航空", "Chengdu Airlines", "CN"),
    ("GJ", "CDC", "长龙航空", "Loong Air", "CN"),
    ("PN", "CHB", "西部航空", "West Air", "CN"),
    ("BK", "OKA", "奥凯航空", "Okay Airways", "CN"),
    ("KY", "KNA", "昆明航空", "Kunming Airlines", "CN"),
    ("AQ", "JYH", "九元航空", "9 Air", "CN"),
    ("UQ", "CUH", "乌鲁木齐航空", "Urumqi Air", "CN"),
    ("DZ", "EPA", "东海航空", "Donghai Airlines", "CN"),
    ("NS", "HBH", "河北航空", "Hebei Airlines", "CN"),
    ("8L", "LKE", "祥鹏航空", "Lucky Air", "CN"),
    ("G5", "HXA", "华夏航空", "China Express Airlines", "CN"),
    ("GX", "CBG", "北部湾航空", "GX Airlines", "CN"),
    ("GT", "CGH", "桂林航空", "Air Guilin", "CN"),
    ("CX", "CPA", "国泰航空", "Cathay Pacific", "HK"),
    ("HX", "CRK", "香港航空", "Hong Kong Airlines", "HK"),
    ("UO", "HKE", "香港快运航空", "HK Express", "HK"),
    ("NX", "AMU", "澳门航空", "Air Macau", "MO"),
    ("CI", "CAL", "中华航空", "China Airlines", "TW"),
    ("BR", "EVA", "长荣航空", "EVA Air", "TW"),
    ("JX", "SJX", "星宇航空", "STARLUX Airlines", "TW"),
    ("IT", "TTW", "台湾虎航", "Tigerair Taiwan", "TW"),
    # Asia-Pacific
    ("NH", "ANA", "全日空", "All Nippon Airways", "JP"),
    ("JL", "JAL", "日本航空", "Japan Airlines", "JP"),
    ("MM", "APJ", "乐桃航空", "Peach Aviation", "JP"),
    ("NQ", "AJX", "日本航空快运", "Air Japan", "JP"),
    ("KE", "KAL", "大韩航空", "Korean Air", "KR"),
    ("OZ", "AAR", "韩亚航空", "Asiana Airlines", "KR"),
    ("7C", "JJA", "济州航空", "Jeju Air", "KR"),
    ("TW", "TWB", "德威航空", "T'way Air", "KR"),
    ("LJ", "JNA", "真航空", "Jin Air", "KR"),
    ("SQ", "SIA", "新加坡航空", "Singapore Airlines", "SG"),
    ("TR", "TGW", "酷航", "Scoot", "SG"),
    ("TG", "THA", "泰国国际航空", "Thai Airways", "TH"),
    ("FD", "AIQ", "泰国亚洲航空", "Thai AirAsia", "TH"),
    ("MH", "MAS", "马来西亚航空", "Malaysia Airlines", "MY"),
    ("AK", "AXM", "亚洲航空", "AirAsia", "MY"),
    ("D7", "XAX", "亚航长途", "AirAsia X", "MY"),
    ("VN", "HVN", "越南航空", "Vietnam Airlines", "VN"),
    ("VJ", "VJC", "越捷航空", "VietJet Air", "VN"),
    ("GA", "GIA", "印度尼西亚鹰航", "Garuda Indonesia", "ID"),
    ("PR", "PAL", "菲律宾航空", "Philippine Airlines", "PH"),
    ("5J", "CEB", "宿务太平洋航空", "Cebu Pacific", "PH"),
    ("AI", "AIC", "印度航空", "Air India", "IN"),
    ("6E", "IGO", "靛蓝航空", "IndiGo", "IN"),
    ("QF", "QFA", "澳洲航空", "Qantas", "AU"),
    ("JQ", "JST", "捷星航空", "Jetstar", "AU"),
    ("VA", "VOZ", "维珍澳大利亚航空", "Virgin Australia", "AU"),
    ("NZ", "ANZ", "新西兰航空", "Air New Zealand", "NZ"),
    # Middle East / Europe / Americas
    ("EK", "UAE", "阿联酋航空", "Emirates", "AE"),
    ("EY", "ETD", "阿提哈德航空", "Etihad Airways", "AE"),
    ("FZ", "FDB", "迪拜航空", "flydubai", "AE"),
    ("QR", "QTR", "卡塔尔航空", "Qatar Airways", "QA"),
    ("SV", "SVA", "沙特阿拉伯航空", "Saudia", "SA"),
    ("TK", "THY", "土耳其航空", "Turkish Airlines", "TR"),
    ("PC", "PGT", "飞马航空", "Pegasus Airlines", "TR"),
    ("ET", "ETH", "埃塞俄比亚航空", "Ethiopian Airlines", "ET"),
    ("MS", "MSR", "埃及航空", "EgyptAir", "EG"),
    ("LH", "DLH", "汉莎航空", "Lufthansa", "DE"),
    ("EW", "EWG", "欧洲之翼", "Eurowings", "DE"),
    ("AF", "AFR", "法国航空", "Air France", "FR"),
    ("KL", "KLM", "荷兰皇家航空", "KLM", "NL"),
    ("BA", "BAW", "英国航空", "British Airways", "GB"),
    ("VS", "VIR", "维珍航空", "Virgin Atlantic", "GB"),
    ("LX", "SWR", "瑞士国际航空", "SWISS", "CH"),
    ("OS", "AUA", "奥地利航空", "Austrian Airlines", "AT"),
    ("AY", "FIN", "芬兰航空", "Finnair", "FI"),
    ("IB", "IBE", "伊比利亚航空", "Iberia", "ES"),
    ("AZ", "ITY", "意大利航空", "ITA Airways", "IT"),
    ("SK", "SAS", "北欧航空", "Scandinavian Airlines", "SE"),
    ("SN", "BEL", "布鲁塞尔航空", "Brussels Airlines", "BE"),
    ("TP", "TAP", "葡萄牙航空", "TAP Air Portugal", "PT"),
    ("LO", "LOT", "波兰航空", "LOT Polish Airlines", "PL"),
    ("SU", "AFL", "俄罗斯航空", "Aeroflot", "RU"),
    ("FR", "RYR", "瑞安航空", "Ryanair", "IE"),
    ("U2", "EZY", "易捷航空", "easyJet", "GB"),
    ("EI", "EIN", "爱尔兰航空", "Aer Lingus", "IE"),
    ("UA", "UAL", "美国联合航空", "United Airlines", "US"),
    ("AA", "AAL", "美国航空", "American Airlines", "US"),
    ("DL", "DAL", "达美航空", "Delta Air Lines", "US"),
    ("WN", "SWA", "西南航空", "Southwest Airlines", "US"),
    ("AS", "ASA", "阿拉斯加航空", "Alaska Airlines", "US"),
    ("B6", "JBU", "捷蓝航空", "JetBlue", "US"),
    ("HA", "HAL", "夏威夷航空", "Hawaiian Airlines", "US"),
    ("AC", "ACA", "加拿大航空", "Air Canada", "CA"),
    ("WS", "WJA", "西捷航空", "WestJet", "CA"),
    ("AM", "AMX", "墨西哥航空", "Aeromexico", "MX"),
    ("LA", "LAN", "南美航空", "LATAM Airlines", "CL"),
    ("AV", "AVA", "哥伦比亚航空", "Avianca", "CO"),
    ("CM", "CMP", "巴拿马航空", "Copa Airlines", "PA"),
]


def query_wikidata(client: httpx.Client, sparql: str, label: str) -> list[dict]:
    for attempt in range(2):
        try:
            resp = client.get(
                WIKIDATA_SPARQL_URL,
                params={"query": sparql, "format": "json"},
                headers=HEADERS,
                timeout=45.0,
            )
            resp.raise_for_status()
            rows = resp.json().get("results", {}).get("bindings", [])
            print(f"[wikidata] {label}: {len(rows)} rows")
            return rows
        except Exception as exc:
            print(f"[wikidata] {label} attempt {attempt + 1} failed: {exc}", file=sys.stderr)
            if attempt == 0:
                time.sleep(2.0)
    return []


def pick_zh(row: dict, *keys: str) -> str:
    for k in keys:
        val = (row.get(k) or {}).get("value", "").strip()
        if val:
            return to_simplified(val)
    return ""


def fetch_airport_zh_labels(client: httpx.Client) -> dict[str, str]:
    sparql = """
    SELECT ?iata ?zhCn ?zhHans ?zh WHERE {
      ?airport wdt:P238 ?iata .
      OPTIONAL { ?airport rdfs:label ?zhCn . FILTER(LANG(?zhCn) = "zh-cn") }
      OPTIONAL { ?airport rdfs:label ?zhHans . FILTER(LANG(?zhHans) = "zh-hans") }
      OPTIONAL { ?airport rdfs:label ?zh . FILTER(LANG(?zh) = "zh") }
      FILTER(BOUND(?zhCn) || BOUND(?zhHans) || BOUND(?zh))
    }
    """
    rows = query_wikidata(client, sparql, "airport_zh")
    result: dict[str, str] = {}
    for row in rows:
        iata = (row.get("iata") or {}).get("value", "").strip().upper()
        zh = pick_zh(row, "zhCn", "zhHans", "zh")
        if len(iata) == 3 and zh and iata not in result:
            result[iata] = zh
    return result


def fetch_airport_city_zh_labels(client: httpx.Client) -> dict[str, str]:
    sparql = """
    SELECT ?iata ?zhCn ?zhHans ?zh WHERE {
      ?airport wdt:P238 ?iata .
      ?airport wdt:P931 ?place .
      OPTIONAL { ?place rdfs:label ?zhCn . FILTER(LANG(?zhCn) = "zh-cn") }
      OPTIONAL { ?place rdfs:label ?zhHans . FILTER(LANG(?zhHans) = "zh-hans") }
      OPTIONAL { ?place rdfs:label ?zh . FILTER(LANG(?zh) = "zh") }
      FILTER(BOUND(?zhCn) || BOUND(?zhHans) || BOUND(?zh))
    }
    """
    rows = query_wikidata(client, sparql, "airport_city_zh")
    result: dict[str, str] = {}
    for row in rows:
        iata = (row.get("iata") or {}).get("value", "").strip().upper()
        zh = pick_zh(row, "zhCn", "zhHans", "zh")
        if len(iata) == 3 and zh and iata not in result:
            # Strip trailing administrative suffixes for cleaner display (e.g. 北京市 -> 北京)
            if len(zh) >= 3 and zh.endswith("市") and zh not in ("胡志明市",):
                zh = zh[:-1]
            result[iata] = zh
    return result


def fetch_airline_zh_labels(client: httpx.Client) -> tuple[dict[str, str], dict[str, str]]:
    sparql = """
    SELECT ?iata ?icao ?zhCn ?zhHans ?zh WHERE {
      { ?airline wdt:P229 ?iata . }
      UNION
      { ?airline wdt:P230 ?icao . }
      OPTIONAL { ?airline wdt:P229 ?iata . }
      OPTIONAL { ?airline wdt:P230 ?icao . }
      OPTIONAL { ?airline rdfs:label ?zhCn . FILTER(LANG(?zhCn) = "zh-cn") }
      OPTIONAL { ?airline rdfs:label ?zhHans . FILTER(LANG(?zhHans) = "zh-hans") }
      OPTIONAL { ?airline rdfs:label ?zh . FILTER(LANG(?zh) = "zh") }
      FILTER(BOUND(?zhCn) || BOUND(?zhHans) || BOUND(?zh))
    }
    """
    rows = query_wikidata(client, sparql, "airline_zh")
    by_iata: dict[str, str] = {}
    by_icao: dict[str, str] = {}
    for row in rows:
        zh = pick_zh(row, "zhCn", "zhHans", "zh")
        if not zh:
            continue
        iata = (row.get("iata") or {}).get("value", "").strip().upper()
        icao = (row.get("icao") or {}).get("value", "").strip().upper()
        if len(iata) == 2 and iata not in by_iata:
            by_iata[iata] = zh
        if len(icao) == 3 and icao not in by_icao:
            by_icao[icao] = zh
    return by_iata, by_icao


def airport_rank(row: dict[str, str]) -> tuple[int, int, int]:
    tp = TYPE_PRIORITY.get(row.get("type", ""), 0)
    sched = 1 if row.get("scheduled_service", "").lower() == "yes" else 0
    has_icao = 1 if row.get("icao_code", "").strip() else 0
    return (tp, sched, has_icao)


def build_airports(client: httpx.Client) -> None:
    print("[ourairports] downloading airports.csv ...")
    resp = client.get(OURAIRPORTS_URL, headers=HEADERS, timeout=45.0)
    resp.raise_for_status()
    reader = csv.DictReader(io.StringIO(resp.text))

    best_by_iata: dict[str, dict[str, str]] = {}
    for row in reader:
        if row.get("type", "") == "closed":
            continue
        iata = (row.get("iata_code") or "").strip().upper()
        if len(iata) != 3 or not iata.isalpha():
            continue
        try:
            lat = float(row["latitude_deg"])
            lon = float(row["longitude_deg"])
        except Exception:
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue

        existing = best_by_iata.get(iata)
        if existing is None or airport_rank(row) > airport_rank(existing):
            best_by_iata[iata] = row

    print(f"[ourairports] active unique IATA airports: {len(best_by_iata)}")

    name_zh_map = fetch_airport_zh_labels(client)
    city_zh_map = fetch_airport_city_zh_labels(client)

    records: list[dict[str, str]] = []
    for iata, row in sorted(best_by_iata.items()):
        icao = (row.get("icao_code") or row.get("gps_code") or "").strip().upper()
        if len(icao) != 4:
            icao = (row.get("gps_code") or "").strip().upper()
        name_en = (row.get("name") or "").strip()
        city_en = (row.get("municipality") or "").strip()
        country = (row.get("iso_country") or "").strip().upper()
        atype = (row.get("type") or "").strip()
        lat = f"{float(row['latitude_deg']):.6f}"
        lon = f"{float(row['longitude_deg']):.6f}"
        elev = (row.get("elevation_ft") or "").strip()
        keywords = (row.get("keywords") or "").strip()

        curated = CURATED_AIRPORTS.get(iata)
        if curated:
            name_zh, city_zh = curated
        else:
            name_zh = name_zh_map.get(iata, "")
            city_zh = city_zh_map.get(iata, "")

        # Keep keywords lean to reduce CSV size while retaining useful search aliases
        if len(keywords) > 120:
            keywords = keywords[:120].rsplit(",", 1)[0]

        records.append(
            {
                "iata": iata,
                "icao": icao,
                "name_zh": name_zh,
                "name_en": name_en,
                "city_zh": city_zh,
                "city_en": city_en,
                "country": country,
                "type": atype,
                "lat": lat,
                "lon": lon,
                "elevation_ft": elev,
                "keywords": keywords,
            }
        )

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    fieldnames = [
        "iata",
        "icao",
        "name_zh",
        "name_en",
        "city_zh",
        "city_en",
        "country",
        "type",
        "lat",
        "lon",
        "elevation_ft",
        "keywords",
    ]
    with AIRPORTS_CSV.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(records)

    with_zh = sum(1 for r in records if r["name_zh"])
    print(f"[done] wrote {len(records)} airports ({with_zh} with Chinese names) -> {AIRPORTS_CSV}")


def build_airlines(client: httpx.Client) -> None:
    print("[openflights] downloading airlines.dat ...")
    resp = client.get(OPENFLIGHTS_AIRLINES_URL, headers=HEADERS, timeout=30.0)
    resp.raise_for_status()

    zh_by_iata, zh_by_icao = fetch_airline_zh_labels(client)

    curated_by_iata: dict[str, tuple[str, str, str, str, str]] = {}
    curated_by_icao: dict[str, tuple[str, str, str, str, str]] = {}
    for entry in CURATED_AIRLINES:
        iata, icao = entry[0], entry[1]
        curated_by_iata[iata] = entry
        curated_by_icao[icao] = entry

    records_by_key: dict[tuple[str, str], dict[str, str]] = {}
    for entry in CURATED_AIRLINES:
        iata, icao, name_zh, name_en, country = entry
        records_by_key[(iata, icao)] = {
            "iata": iata,
            "icao": icao,
            "name_zh": name_zh,
            "name_en": name_en,
            "country": country,
        }

    reader = csv.reader(io.StringIO(resp.text))
    for parts in reader:
        if len(parts) < 8:
            continue
        name_en = parts[1].strip()
        iata = parts[3].strip().upper()
        icao = parts[4].strip().upper()
        country = parts[6].strip()
        active = parts[7].strip().upper()

        if active != "Y":
            continue
        if len(iata) != 2 or not iata.isalnum() or iata in ("--", "-"):
            continue
        if len(icao) != 3 or not icao.isalpha():
            continue
        if iata in curated_by_iata or icao in curated_by_icao:
            continue

        name_zh = zh_by_iata.get(iata) or zh_by_icao.get(icao) or ""
        key = (iata, icao)
        if key not in records_by_key:
            records_by_key[key] = {
                "iata": iata,
                "icao": icao,
                "name_zh": name_zh,
                "name_en": name_en if name_en != r"\N" else "",
                "country": country if country != r"\N" else "",
            }

    fieldnames = ["iata", "icao", "name_zh", "name_en", "country"]
    sorted_rows = sorted(records_by_key.values(), key=lambda r: (r["iata"], r["icao"]))
    with AIRLINES_CSV.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(sorted_rows)

    with_zh = sum(1 for r in sorted_rows if r["name_zh"])
    print(f"[done] wrote {len(sorted_rows)} airlines ({with_zh} with Chinese names) -> {AIRLINES_CSV}")


def main() -> None:
    with httpx.Client(follow_redirects=True) as client:
        build_airports(client)
        build_airlines(client)


if __name__ == "__main__":
    main()
