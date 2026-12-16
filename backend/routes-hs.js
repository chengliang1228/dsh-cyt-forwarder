// 端点组：报关 HS 编码归类助手（demo-first，real 适配器可插拔）
// 由 server.js 末尾 require 注入：require("./routes-hs")(app);
//
// 设计对齐 integrations.js 适配器框架：
//   - HS_PROVIDERS 注册表：demo（内置样例库）/ real（真实 HS 查询 API）
//   - classifyHs() 统一调度，返回 { source:'demo'|'live', degraded, data, provider, mode }
//   - real 未配置或调用失败 → 自动降级 demo（degraded=true），前端据此提示「仅供参考」
// 零新增 npm 依赖：real 用 Node 内置 fetch。

const { data, persist } = require('./store');
const auth = require('./auth');
const { authUser, requireMain, requireAdmin, adminOnly } = auth;
const notify = require('./notify');
const { wrapAsync } = notify; // async handler 的 rejected Promise 转发给全局错误中间件（否则进程崩溃）
const { httpError, logOp } = notify;
const aiClient = require('./ai-client'); // HS AI 增强（demo 命中不足时补候选，2026-12-15）

// ---------- 本地鉴权（与其他 routes-* 一致：含 user.deleted 校验） ----------

// ---------- demo 样例库（货代常见货物 HS 编码，覆盖主要品类） ----------
// 字段：code 编码 / cn 中文品名 / en 英文品名 / keywords 匹配关键词（含长词以提权）
//        elements 申报要素（模板）/ supervision 监管条件 / unit 法定计量单位 / mfn 最惠国税率%
const HS_DEMO_DATA = [
  { code: '8471300000', cn: '便携式自动数据处理设备（笔记本电脑/平板）', en: 'Portable computers', keywords: ['笔记本电脑', '笔记本', '平板', '电脑', '计算机', 'notebook', 'laptop', 'tablet'], elements: ['品名', '品牌', '型号', '配置（CPU/内存/硬盘）', '用途'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '8471499900', cn: '其他自动数据处理设备（台式机/服务器）', en: 'Other computers', keywords: ['台式机', '服务器', '计算机', '电脑', '主机', 'server', 'desktop'], elements: ['品名', '品牌', '型号', '用途'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '8517629990', cn: '无线通信设备/路由器/交换机', en: 'Communication apparatus', keywords: ['路由器', '交换机', '通信设备', '无线', '网卡', 'router', 'switch'], elements: ['品名', '品牌', '型号', '用途（通信）'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '8517130000', cn: '智能手机/电话机', en: 'Smartphones / telephones', keywords: ['手机', '智能手机', '电话机', 'smartphone', 'phone'], elements: ['品名', '品牌', '型号', '网络制式'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '8528721100', cn: '彩色电视接收装置', en: 'TV receivers', keywords: ['电视', '电视机', '显示屏', 'tv', 'television'], elements: ['品名', '品牌', '型号', '屏幕尺寸'], supervision: '无', unit: '台/千克', mfn: '15' },
  { code: '8542319099', cn: '集成电路/芯片', en: 'Integrated circuits', keywords: ['芯片', '集成电路', 'ic', 'cpu', 'gpu', '半导体'], elements: ['品名', '品牌', '型号', '用途（工业/民用）', '封装'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '8542399000', cn: '其他半导体器件（二极管/晶体管）', en: 'Other semiconductors', keywords: ['二极管', '晶体管', '半导体', '二极管', 'triode'], elements: ['品名', '品牌', '型号', '用途'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '9018390000', cn: '其他医疗器械及仪器', en: 'Medical instruments', keywords: ['医疗器械', '仪器', '听诊器', '注射器', 'medical'], elements: ['品名', '品牌', '型号', '用途（医疗）', '是否无菌'], supervision: '无', unit: '台/千克', mfn: '4' },
  { code: '9004909000', cn: '眼镜（太阳镜/防护镜）', en: 'Spectacles', keywords: ['眼镜', '太阳镜', '防护镜', 'glasses', 'sunglasses'], elements: ['品名', '品牌', '材质（镜片/镜架）', '用途'], supervision: '无', unit: '副/千克', mfn: '7' },
  { code: '9401619090', cn: '带软垫的木框架坐具（沙发/座椅）', en: 'Upholstered seats', keywords: ['沙发', '座椅', '椅子', '坐具', 'chair', 'sofa'], elements: ['品名', '品牌', '框架材质（木/金属）', '面料', '规格'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '9403609990', cn: '其他木家具', en: 'Other wooden furniture', keywords: ['木家具', '木桌', '木柜', '家具', 'furniture', 'wood'], elements: ['品名', '材质（木种）', '用途', '规格'], supervision: '无', unit: '件/千克', mfn: '0' },
  { code: '9403200000', cn: '其他金属家具', en: 'Other metal furniture', keywords: ['金属家具', '铁架', '钢柜', 'metal furniture'], elements: ['品名', '材质（金属）', '用途', '规格'], supervision: '无', unit: '件/千克', mfn: '0' },
  { code: '6109100000', cn: '棉制针织男/女T恤衫', en: 'Cotton T-shirts', keywords: ['t恤', 't恤衫', '针织衫', '棉t恤', 'tshirt', 't-shirt'], elements: ['品名', '织造方法（针织）', '材质（棉）', '品牌', '规格'], supervision: '无', unit: '件/千克', mfn: '6' },
  { code: '6203429090', cn: '棉制男式长裤/工装裤', en: "Men's cotton trousers", keywords: ['男裤', '长裤', '工装裤', '裤子', 'trousers'], elements: ['品名', '织造方法（机织）', '材质（棉）', '品牌', '规格'], supervision: '无', unit: '条/千克', mfn: '16' },
  { code: '6204620000', cn: '棉制女式长裤/短裤', en: "Women's cotton trousers", keywords: ['女裤', '女装', '长裤', '短裤', 'skirt'], elements: ['品名', '织造方法（机织）', '材质（棉）', '品牌', '规格'], supervision: '无', unit: '条/千克', mfn: '16' },
  { code: '6110200090', cn: '棉制针织毛衣/套头衫', en: 'Cotton sweaters', keywords: ['毛衣', '针织衫', '套头衫', 'sweater', 'jumper'], elements: ['品名', '织造方法（针织）', '材质（棉）', '品牌', '规格'], supervision: '无', unit: '件/千克', mfn: '6' },
  { code: '6302211000', cn: '棉制印花床单/床上用品', en: 'Cotton bed linen', keywords: ['床单', '床上用品', '被套', 'bed', 'linen'], elements: ['品名', '材质（棉）', '织造方法', '规格'], supervision: '无', unit: '件/千克', mfn: '10' },
  { code: '3923900000', cn: '塑料制盒/箱/容器', en: 'Plastic boxes/containers', keywords: ['塑料盒', '塑料箱', '塑料容器', '收纳', 'plastic box'], elements: ['品名', '材质（塑料）', '用途', '规格'], supervision: '无', unit: '千克', mfn: '6.5' },
  { code: '3926909090', cn: '其他塑料制品', en: 'Other plastic articles', keywords: ['塑料制品', '塑料件', '塑料配件', 'plastic'], elements: ['品名', '材质（塑料）', '用途', '规格'], supervision: '无', unit: '千克', mfn: '10' },
  { code: '3901100000', cn: '初级形状聚乙烯（PE）', en: 'Polyethylene', keywords: ['聚乙烯', 'pe', '塑料原料', 'polyethylene'], elements: ['品名', '外观（粒子）', '成分含量', '单体单元', '级别'], supervision: '无', unit: '千克', mfn: '6.5' },
  { code: '3902100000', cn: '初级形状聚丙烯（PP）', en: 'Polypropylene', keywords: ['聚丙烯', 'pp', '塑料原料', 'polypropylene'], elements: ['品名', '外观', '成分含量', '单体单元', '级别'], supervision: '无', unit: '千克', mfn: '6.5' },
  { code: '3904109000', cn: '初级形状聚氯乙烯（PVC）', en: 'Polyvinyl chloride', keywords: ['聚氯乙烯', 'pvc', '塑料原料', 'pvc'], elements: ['品名', '外观', '成分含量', '单体单元', '级别'], supervision: '无', unit: '千克', mfn: '6.5' },
  { code: '7208390000', cn: '热轧卷材钢板（厚≥3mm）', en: 'Hot-rolled steel coils', keywords: ['热轧', '钢板', '钢卷', '卷材', 'steel coil'], elements: ['品名', '材质（钢牌号）', '规格（厚/宽）', '加工方法（热轧）'], supervision: '无', unit: '千克', mfn: '6' },
  { code: '7210490000', cn: '冷轧镀锌钢板', en: 'Cold-rolled galvanized steel', keywords: ['冷轧', '镀锌', '钢板', '镀锌板', 'galvanized'], elements: ['品名', '材质（钢牌号）', '规格', '加工方法（冷轧/镀锌）'], supervision: '无', unit: '千克', mfn: '6' },
  { code: '7306309000', cn: '其他焊缝管（钢管）', en: 'Welded steel pipes', keywords: ['钢管', '焊管', '管材', 'steel pipe'], elements: ['品名', '材质', '规格（外径/壁厚）', '加工方法（焊管）'], supervision: '无', unit: '千克', mfn: '6' },
  { code: '7318159090', cn: '其他螺钉及螺栓（钢铁制紧固件）', en: 'Screws & bolts', keywords: ['螺丝', '螺栓', '螺钉', '紧固件', 'screw', 'bolt'], elements: ['品名', '材质（不锈钢/碳钢）', '规格（直径/长度）', '强度等级'], supervision: '无', unit: '千克', mfn: '8' },
  { code: '7318160000', cn: '螺母', en: 'Nuts', keywords: ['螺母', '螺帽', 'nut'], elements: ['品名', '材质', '规格（螺纹）', '强度等级'], supervision: '无', unit: '千克', mfn: '8' },
  { code: '7326909000', cn: '其他钢铁制品（非紧固件）', en: 'Other iron/steel articles', keywords: ['钢铁制品', '金属件', '铁件', 'steel article'], elements: ['品名', '材质（钢/铁）', '加工方法', '用途'], supervision: '无', unit: '千克', mfn: '8' },
  { code: '7604299000', cn: '铝合金型材', en: 'Aluminium profiles', keywords: ['铝型材', '铝合金', '铝材', 'aluminium'], elements: ['品名', '材质（铝合金牌号）', '规格（截面）', '加工方法（挤压）'], supervision: '无', unit: '千克', mfn: '6' },
  { code: '8708299000', cn: '车身覆盖件及其他汽车零件', en: 'Motor vehicle parts', keywords: ['汽车零件', '汽车零部件', '车身件', 'auto parts', 'car part'], elements: ['品名', '适用车型', '材质', '品牌'], supervision: '无', unit: '千克', mfn: '6' },
  { code: '8703219000', cn: '排气量≤1.5L 的乘用车', en: 'Passenger cars ≤1500cc', keywords: ['乘用车', '小轿车', '汽车', 'car', 'vehicle'], elements: ['品名', '品牌', '排气量', '型号', '驱动方式'], supervision: '无', unit: '辆/千克', mfn: '15' },
  { code: '8712008090', cn: '其他自行车（包括电动自行车）', en: 'Bicycles', keywords: ['自行车', '单车', '电动车', 'bicycle', 'bike'], elements: ['品名', '品牌', '型号', '轮径'], supervision: '无', unit: '辆/千克', mfn: '4' },
  { code: '9503008900', cn: '其他玩具（含模型/玩偶）', en: 'Other toys', keywords: ['玩具', '玩偶', '模型', 'toy'], elements: ['品名', '材质', '品牌', '规格'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '4819100000', cn: '瓦楞纸箱/纸板箱', en: 'Corrugated boxes', keywords: ['纸箱', '纸板箱', '瓦楞', 'carton', 'box'], elements: ['品名', '材质（纸）', '规格'], supervision: '无', unit: '千克', mfn: '7.5' },
  { code: '4823700000', cn: '其他纸制品（纸袋/纸杯）', en: 'Other paper articles', keywords: ['纸袋', '纸杯', '纸制品', 'paper'], elements: ['品名', '材质（纸）', '规格', '用途'], supervision: '无', unit: '千克', mfn: '7.5' },
  { code: '2204210000', cn: '装入≤2L容器的葡萄酒', en: 'Wine in containers ≤2L', keywords: ['葡萄酒', '红酒', 'wine'], elements: ['品名', '产区', '酒精浓度', '年份', '规格'], supervision: 'A 入境货物通关单', unit: '升/千克', mfn: '14' },
  { code: '0901210000', cn: '已焙炒未浸除咖啡碱的咖啡', en: 'Roasted coffee', keywords: ['咖啡', 'coffee'], elements: ['品名', '烘焙程度', '规格'], supervision: '无', unit: '千克', mfn: '8' },
  { code: '0902109000', cn: '其他绿茶（未发酵）', en: 'Green tea', keywords: ['绿茶', '茶', 'tea'], elements: ['品名', '品类（绿/红/乌龙）', '规格'], supervision: '无', unit: '千克', mfn: '15' },
  { code: '3304990000', cn: '其他美容/化妆品', en: 'Cosmetics', keywords: ['化妆品', '护肤品', '美妆', 'cosmetic'], elements: ['品名', '用途（护肤/彩妆）', '成分', '规格', '品牌'], supervision: '无', unit: '千克', mfn: '1' },
  { code: '3402509000', cn: '其他洁肤/洗涤制剂', en: 'Washing preparations', keywords: ['洗涤剂', '洗衣液', '清洁剂', 'detergent'], elements: ['品名', '用途', '成分', '规格'], supervision: '无', unit: '千克', mfn: '6.5' },
  { code: '3808921000', cn: '消毒药剂', en: 'Disinfectants', keywords: ['消毒剂', '消毒', '消毒液', 'disinfectant'], elements: ['品名', '成分', '用途（医用/兽用/农用）', '规格'], supervision: '无', unit: '千克', mfn: '6.5' },
  { code: '2933399000', cn: '其他含氮杂环化合物（药物原料）', en: 'Nitrogen heterocyclic compounds', keywords: ['医药原料', '化合物', '原料药', 'pharma'], elements: ['品名', '成分含量', '用途（制药）', '规格'], supervision: '无', unit: '千克', mfn: '6.5' },
  { code: '3004909099', cn: '其他已配定剂量的成药', en: 'Medicaments (dosed)', keywords: ['成药', '药品', '药剂', 'medicine', 'pharma'], elements: ['品名', '成分含量', '用途（治疗）', '规格', '是否零售包装'], supervision: '无', unit: '千克', mfn: '0' },
  { code: '8431499900', cn: '起重/搬运机械零件', en: 'Lifting machinery parts', keywords: ['起重机', '起重机械', '搬运设备', 'crane'], elements: ['品名', '适用设备', '材质', '规格'], supervision: '无', unit: '千克', mfn: '5' },
  { code: '8467299000', cn: '其他手提式电动工具', en: 'Portable electric tools', keywords: ['电动工具', '电钻', '打磨机', 'power tool'], elements: ['品名', '品牌', '型号', '规格'], supervision: '无', unit: '台/千克', mfn: '8' },
  { code: '9603290090', cn: '其他牙刷/梳妆刷', en: 'Brushes', keywords: ['刷子', '牙刷', '毛刷', 'brush'], elements: ['品名', '材质（刷毛/柄）', '用途', '规格'], supervision: '无', unit: '个/千克', mfn: '6' },
  { code: '8302420000', cn: '家具用贱金属配件（铰链/滑轨）', en: 'Base-metal mountings', keywords: ['铰链', '滑轨', '五金', '配件', 'hinge'], elements: ['品名', '材质（不锈钢/锌合金）', '用途', '规格'], supervision: '无', unit: '千克', mfn: '9' },
  { code: '6911101900', cn: '瓷制餐具/厨房用具', en: 'Porcelain tableware', keywords: ['瓷器', '餐具', '瓷碗', 'porcelain'], elements: ['品名', '材质（瓷）', '用途（餐具）', '规格'], supervision: '无', unit: '千克', mfn: '12' },
  { code: '7013490000', cn: '其他玻璃器皿（非铅晶质）', en: 'Glassware', keywords: ['玻璃器皿', '玻璃杯', 'glass'], elements: ['品名', '材质（玻璃）', '用途', '规格'], supervision: '无', unit: '千克', mfn: '12' },
  { code: '6402992900', cn: '其他橡胶/塑料底鞋（运动鞋/休闲鞋）', en: 'Footwear (rubber/plastic soles)', keywords: ['鞋', '运动鞋', '休闲鞋', 'shoes', 'sneaker'], elements: ['品名', '材质（鞋面/鞋底）', '品牌', '规格'], supervision: '无', unit: '双/千克', mfn: '10' },
  { code: '6403990090', cn: '皮革制鞋面鞋（皮鞋）', en: 'Footwear (leather uppers)', keywords: ['皮鞋', '皮革鞋', 'leather shoes'], elements: ['品名', '材质（皮/底）', '品牌', '规格'], supervision: '无', unit: '双/千克', mfn: '10' },
  { code: '4202129000', cn: '其他箱包（手提包/背包）', en: 'Trunks & bags', keywords: ['箱包', '手提包', '背包', 'bags', 'backpack'], elements: ['品名', '材质（皮/布/塑）', '品牌', '规格'], supervision: '无', unit: '个/千克', mfn: '10' },
  { code: '9405110000', cn: '枝形吊灯及天花板灯具', en: 'Ceiling/chandelier lamps', keywords: ['灯具', '吊灯', '灯', 'lamp', 'light'], elements: ['品名', '材质', '用途', '规格'], supervision: '无', unit: '台/千克', mfn: '6' },
  { code: '7321110000', cn: '非电热家用炉（燃气灶/木炭炉）', en: 'Non-electric stoves', keywords: ['炉具', '燃气灶', '木炭炉', 'stove'], elements: ['品名', '材质（铸铁/钢）', '用途（家用）', '规格'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '8516799000', cn: '其他电热器具（电热水壶/电炉）', en: 'Electric heating appliances', keywords: ['电热水壶', '电热器', '电炉', 'heater'], elements: ['品名', '品牌', '型号', '规格'], supervision: '无', unit: '台/千克', mfn: '7' },
  // ---------- 扩充批次：覆盖货代常见大宗/机电/建材/轻工品类（P0 复审后补充） ----------
  { code: '8507600090', cn: '锂离子电池/蓄电组', en: 'Lithium-ion batteries', keywords: ['锂电池', '锂离子电池', '蓄电池', '电池', 'battery', 'lithium'], elements: ['品名', '品牌', '型号', '容量', '用途'], supervision: '无', unit: '个/千克', mfn: '10' },
  { code: '8541430000', cn: '太阳能电池板/光伏组件', en: 'Solar photovoltaic cells', keywords: ['太阳能', '光伏', '电池板', '太阳能电池', 'solar', 'photovoltaic'], elements: ['品名', '品牌', '功率', '转换效率'], supervision: '无', unit: '块/千克', mfn: '0' },
  { code: '8539501000', cn: '发光二极管（LED）模块/灯珠', en: 'LED modules', keywords: ['led', '灯珠', '发光二极管', '半导体照明'], elements: ['品名', '品牌', '型号', '规格'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '8544492100', cn: '额定电压≤80V 电缆/电线', en: 'Insulated electric cable', keywords: ['电缆', '电线', '线缆', 'cable', 'wire'], elements: ['品名', '材质（导体/绝缘）', '规格（芯数/截面）', '用途'], supervision: '无', unit: '千克/米', mfn: '10' },
  { code: '8504401400', cn: '充电器/电源适配器', en: 'Battery chargers / adapters', keywords: ['充电器', '电源适配器', '适配器', 'charger', 'adapter'], elements: ['品名', '品牌', '型号', '输入/输出规格'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '8205400000', cn: '手工工具（螺丝刀/扳手/钳）', en: 'Hand tools', keywords: ['螺丝刀', '扳手', '钳子', '手动工具', '工具', 'screwdriver', 'wrench'], elements: ['品名', '材质', '品牌', '规格'], supervision: '无', unit: '千克/套', mfn: '8' },
  { code: '8482109000', cn: '滚动轴承', en: 'Ball/roller bearings', keywords: ['轴承', '滚珠轴承', '滚轮', 'bearing'], elements: ['品名', '品牌', '型号', '规格'], supervision: '无', unit: '套/千克', mfn: '6' },
  { code: '8481804090', cn: '其他阀门', en: 'Valves', keywords: ['阀门', '阀', '水阀', '气阀', 'valve'], elements: ['品名', '材质', '规格', '用途'], supervision: '无', unit: '套/千克', mfn: '5' },
  { code: '8413709990', cn: '其他离心泵/水泵', en: 'Centrifugal pumps', keywords: ['水泵', '离心泵', '泵', 'pump'], elements: ['品名', '品牌', '型号', '流量/扬程'], supervision: '无', unit: '台/千克', mfn: '5' },
  { code: '8421399090', cn: '其他过滤器/滤清器', en: 'Filters / purifiers', keywords: ['过滤器', '滤清器', '滤芯', 'filter'], elements: ['品名', '材质', '用途', '规格'], supervision: '无', unit: '个/千克', mfn: '5' },
  { code: '7315112000', cn: '滚子链/传动链条', en: 'Roller chains', keywords: ['链条', '链', '滚子链', 'chain'], elements: ['品名', '材质', '规格（节距/长度）', '用途'], supervision: '无', unit: '千克', mfn: '8' },
  { code: '7323930000', cn: '不锈钢制餐桌/厨房器皿', en: 'Stainless steel tableware', keywords: ['不锈钢', '不锈钢制品', '不锈钢餐具', '厨具', 'stainless'], elements: ['品名', '材质（不锈钢）', '用途', '规格'], supervision: '无', unit: '千克', mfn: '12' },
  { code: '7616999000', cn: '其他铝制品', en: 'Other aluminium articles', keywords: ['铝制品', '铝件', '铝', 'aluminium product'], elements: ['品名', '材质（铝合金牌号）', '加工方法', '用途'], supervision: '无', unit: '千克', mfn: '6' },
  { code: '4011200000', cn: '机动小客车用橡胶轮胎', en: 'Rubber tyres for motor cars', keywords: ['轮胎', '橡胶轮胎', '车胎', 'tyre', 'tire'], elements: ['品名', '品牌', '规格（尺寸）', '用途（车用）'], supervision: '无', unit: '条/千克', mfn: '10' },
  { code: '4016999090', cn: '其他橡胶制品', en: 'Other rubber articles', keywords: ['橡胶制品', '橡胶件', '橡胶', 'rubber'], elements: ['品名', '材质（橡胶）', '用途', '规格'], supervision: '无', unit: '千克', mfn: '10' },
  { code: '6802919000', cn: '大理石/石灰华板材', en: 'Marble slabs', keywords: ['大理石', '石材', '板材', 'marble', 'stone'], elements: ['品名', '材质（大理石/花岗岩）', '规格（厚度）', '用途'], supervision: '无', unit: '千克/平方米', mfn: '4' },
  { code: '6907219000', cn: '上釉陶瓷砖', en: 'Glazed ceramic tiles', keywords: ['瓷砖', '陶瓷砖', '墙砖', 'ceramic tile'], elements: ['品名', '材质（陶瓷）', '规格（尺寸）', '用途'], supervision: '无', unit: '平方米/千克', mfn: '7' },
  { code: '6910900000', cn: '陶瓷卫生洁具（马桶/面盆）', en: 'Ceramic sanitary ware', keywords: ['马桶', '面盆', '洁具', '卫生陶瓷', 'ceramic sanitary'], elements: ['品名', '材质（陶瓷）', '规格', '用途'], supervision: '无', unit: '件/千克', mfn: '7' },
  { code: '4409291090', cn: '其他木地板', en: 'Other wood flooring', keywords: ['木地板', '地板', '实木地板', 'wood flooring'], elements: ['品名', '材质（木种）', '规格', '用途'], supervision: '无', unit: '平方米/千克', mfn: '4' },
  { code: '5407520000', cn: '染色其他合成纤维机织物', en: 'Dyed synthetic woven fabric', keywords: ['布料', '面料', '机织布', '合成纤维布', 'fabric', 'textile'], elements: ['品名', '材质（纤维成分）', '织造方法（机织）', '规格（克重）'], supervision: '无', unit: '米/千克', mfn: '10' },
  { code: '6006220000', cn: '染色棉针织物', en: 'Dyed cotton knit fabric', keywords: ['针织布', '棉布', '针织面料', '布料', 'knit fabric'], elements: ['品名', '材质（棉）', '织造方法（针织）', '规格'], supervision: '无', unit: '米/千克', mfn: '10' },
  { code: '4107199090', cn: '其他剖层牛皮革', en: 'Other bovine leather', keywords: ['皮革', '牛皮', '皮料', 'leather', 'hide'], elements: ['品名', '材质（皮种）', '加工方法', '厚度'], supervision: '无', unit: '千克', mfn: '5' },
  { code: '4203301090', cn: '皮制宠物项圈/牵引绳', en: 'Leather pet collars/leashes', keywords: ['宠物', '狗绳', '项圈', '宠物用品', 'pet'], elements: ['品名', '材质（皮/尼龙）', '规格'], supervision: '无', unit: '条/千克', mfn: '10' },
  { code: '9506911900', cn: '健身器材（跑步机/哑铃）', en: 'Fitness equipment', keywords: ['健身器材', '跑步机', '哑铃', 'fitness', 'gym'], elements: ['品名', '品牌', '型号', '规格'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '9506990000', cn: '其他运动/游乐器材', en: 'Other sports/recreation goods', keywords: ['运动器材', '球类', '游乐', '体育用品', 'sports'], elements: ['品名', '材质', '品牌', '规格'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '6704200000', cn: '合成纺织材料制假发', en: 'Wigs of synthetic textile', keywords: ['假发', '发制品', 'wig', 'hairpiece'], elements: ['品名', '材质（人造发）', '规格'], supervision: '无', unit: '个/千克', mfn: '8' },
  { code: '6504000000', cn: '其他帽类', en: 'Other headgear', keywords: ['帽子', '帽', 'hat', 'cap'], elements: ['品名', '材质', '规格'], supervision: '无', unit: '个/千克', mfn: '0' },
  { code: '6116100000', cn: '针织手套', en: 'Knitted gloves', keywords: ['手套', '针织手套', 'gloves'], elements: ['品名', '材质', '规格'], supervision: '无', unit: '双/千克', mfn: '6' },
  { code: '5703290000', cn: '其他化纤地毯', en: 'Other man-made fibre carpets', keywords: ['地毯', '地垫', 'carpet', 'rug'], elements: ['品名', '材质', '规格（尺寸）', '用途'], supervision: '无', unit: '平方米/千克', mfn: '10' },
  { code: '6601990000', cn: '其他雨伞/阳伞', en: 'Other umbrellas', keywords: ['雨伞', '伞', 'umbrella'], elements: ['品名', '材质（伞面/骨架）', '规格'], supervision: '无', unit: '把/千克', mfn: '6' },
  { code: '9609101000', cn: '铅笔', en: 'Pencils', keywords: ['铅笔', '笔', '文具', 'pencil'], elements: ['品名', '材质', '规格'], supervision: '无', unit: '支/千克', mfn: '0' },
  { code: '3406000090', cn: '其他蜡烛', en: 'Other candles', keywords: ['蜡烛', '蜡', 'candle'], elements: ['品名', '材质（蜡种）', '规格'], supervision: '无', unit: '千克', mfn: '0' },
  { code: '8714930000', cn: '自行车零件/车架', en: 'Bicycle parts', keywords: ['自行车零件', '车架', '轮组', '单车零件', 'bike parts'], elements: ['品名', '适用车型', '材质', '规格'], supervision: '无', unit: '千克', mfn: '4' },
  { code: '3922900000', cn: '塑料卫生洁具（马桶盖/皂盒）', en: 'Plastic sanitary ware', keywords: ['塑料洁具', '马桶盖', '皂盒', '卫浴', 'plastic sanitary'], elements: ['品名', '材质（塑料）', '用途', '规格'], supervision: '无', unit: '千克', mfn: '10' },
  { code: '9504508000', cn: '视频游戏机/掌机', en: 'Video game consoles', keywords: ['游戏机', '游戏手柄', '掌机', 'game console'], elements: ['品名', '品牌', '型号', '规格'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '8715000000', cn: '婴儿车/儿童手推车', en: 'Baby carriages', keywords: ['婴儿车', '童车', '手推车', 'baby carriage'], elements: ['品名', '材质', '规格'], supervision: '无', unit: '台/千克', mfn: '0' },
  { code: '5911900000', cn: '其他工业用纺织制品（传送带/胶布）', en: 'Textile for industrial use', keywords: ['传送带', '输送带', '胶布', '工业布', 'conveyor belt'], elements: ['品名', '材质', '用途', '规格'], supervision: '无', unit: '千克', mfn: '8' },
];

// ---------- 适配器：demo ----------
const demoProvider = {
  name: 'hs-demo',
  mode: 'demo',
  classify(input) {
    const text = buildSearchText(input);
    if (!text) return [];
    const scored = [];
    for (const e of HS_DEMO_DATA) {
      const reasons = [];
      let score = 0;
      for (const kw of e.keywords) {
        if (text.includes(kw.toLowerCase())) {
          // 长词匹配权重更高（更具体），避免被泛词淹没
          score += Math.max(1, Math.round(kw.length / 2));
          reasons.push(kw);
        }
      }
      if (score > 0) scored.push({ ...e, score, matched: reasons });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 8).map(({ score, matched, ...rest }) => ({
      ...rest, confidence: Math.min(0.95, 0.4 + score * 0.06), matched,
    }));
  },
};

// ---------- 适配器：real（真实 HS 查询 API，未配置则降级 demo） ----------
const realProvider = {
  name: 'hs-real',
  mode: 'real',
  async classify(input) {
    const url = process.env.HS_API_URL;
    const key = process.env.HS_API_KEY;
    if (!url || !key) {
      return { configured: false };
    }
    const q = buildSearchText(input);
    const t0 = Date.now();
    try {
      const r = await fetch(`${url.replace(/\/+$/, '')}?q=${encodeURIComponent(q)}`, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) throw new Error('HS API HTTP ' + r.status);
      const j = await r.json();
      const arr = Array.isArray(j) ? j : (j.data || []);
      return {
        configured: true, source: 'live', degraded: false, provider: 'hs-real',
        elapsedMs: Date.now() - t0,
        data: arr.slice(0, 8).map(normalizeReal),
      };
    } catch (e) {
      // 真实调用失败 → 降级 demo，前端据此提示「仅供参考」
      const fb = demoProvider.classify(input);
      return { configured: true, source: 'demo', degraded: true, provider: 'hs-demo(fallback)', elapsedMs: Date.now() - t0, data: fb, error: e.message };
    }
  },
};

function normalizeReal(x) {
  return {
    code: x.code || x.hsCode || '',
    cn: x.cn || x.name || x.goodsName || '',
    en: x.en || x.nameEn || '',
    keywords: x.keywords || [],
    elements: x.elements || [],
    supervision: x.supervision || x.condition || '',
    unit: x.unit || '',
    mfn: x.mfn || x.rate || '',
    confidence: typeof x.confidence === 'number' ? x.confidence : 0.9,
    matched: x.matched || [],
  };
}

// ---------- 统一调度（对齐 integrations.dispatch 返回结构） ----------
// 返回同时暴露 declaredMode（声明的期望模式）与 mode（实际生效模式），
// 二者不一致即说明发生了降级，前端据此明确提示「仅供参考」。
async function classifyHs(input, user) {
  const declared = process.env.HS_PROVIDER === 'real' ? 'real' : 'demo';
  const realReady = !!(process.env.HS_API_URL && process.env.HS_API_KEY);
  const effective = (declared === 'real' && realReady) ? 'real' : 'demo';
  if (effective === 'real') {
    const r = await realProvider.classify(input); // 内含调用失败→降级 demo（degraded=true）
    return { declaredMode: declared, mode: 'real', configured: true, ...r };
  }
  let fb = demoProvider.classify(input);
  let aiUsed = false;
  // AI 增强（2026-12-15）：demo 命中不足 3 条且 AI 已配置时补 AI 候选（只补候选不裁定，前端二次确认）。
  if ((!fb || fb.length < 3) && aiClient.configured()) {
    try {
      const extra = await aiEnhanceHs(input, user, fb);
      if (extra.length) { fb = (fb || []).concat(extra); aiUsed = true; }
    } catch (_) { /* AI 增强失败不影响主流程，保持 demo 结果 */ }
  }
  return {
    declaredMode: declared, mode: 'demo', source: 'demo', configured: realReady,
    degraded: declared === 'real' && !realReady, provider: aiUsed ? 'hs-demo+ai' : 'hs-demo', data: fb,
    aiUsed,
    note: (declared === 'real' && !realReady) ? 'HS_PROVIDER=real 但未配置 HS_API_URL/HS_API_KEY，已降级 demo' : undefined,
  };
}

async function aiEnhanceHs(input, user, existing) {
  // AI 增强：demo 库无命中/低命中时，AI 只补候选不裁定（置信度封顶 0.6、标 provider:'ai'，前端同样二次确认）。
  if (!aiClient.configured()) return [];
  const txt = String(
    (input && (input.cargoNameCn || input.q || '')) + ' ' +
    (input && input.cargoNameEn || '') + ' ' +
    (input && input.material || '') + ' ' +
    (input && input.usage || '')
  ).trim().slice(0, 200);
  if (!txt) return [];
  const already = new Set((existing || []).map(x => String(x.code || '')));
  const prompt = '你是海关 HS 归类助手。根据进出口货物描述，给出最可能的 1-3 个中国海关 HS 编码（10 位）候选；不确定就给最接近的品目级编码并标注。\n只输出 JSON 数组，不要其他文字：[{"code": "10位数字编码", "cn": "中文品名", "confidence": 0.0到1.0的数, "reason": "一句话归类理由"}]\n货物描述：' + txt;
  let companyId = '';
  if (user && user.companyId) companyId = String(user.companyId);
  else if (user && user.id && data.users && data.users[user.id]) companyId = String(data.users[user.id].companyId || '');
  const out = await aiClient.chat(prompt, {
    user, companyId, purpose: 'hs_ai', model: 'deepseek-flash',
    maxInputTokens: 800, maxOutputTokens: 600, timeoutMs: 30000
  });
  const content = (out && out.content) || '';
  const m = content.match(/\[[\s\S]*\]/);
  if (!m) return [];
  let arr;
  try { arr = JSON.parse(m[0]); } catch (_) { return []; }
  if (!Array.isArray(arr)) return [];
  const res = [];
  arr.slice(0, 5).forEach(x => {
    if (res.length >= 3) return; // 先滤重复/坏码再凑满 3 条，避免无效项占用候选名额
    const code = String((x && x.code) || '').replace(/[^0-9]/g, '');
    if (!code || code.length < 6 || already.has(code)) return;
    let conf = Number(x.confidence);
    if (!Number.isFinite(conf) || conf <= 0) conf = 0.4;
    if (conf > 0.6) conf = 0.6;
    res.push({
      code, cn: String(x.cn || '').slice(0, 80), en: '', keywords: [], elements: [],
      supervision: '', unit: '', mfn: '', confidence: conf,
      matched: x.reason ? ['AI理由：' + String(x.reason).slice(0, 80)] : [],
      provider: 'ai'
    });
  });
  return res;
}

function buildSearchText(input) {
  if (!input) return '';
  if (typeof input === 'string') return input.toLowerCase();
  const parts = [input.q, input.cargoNameCn, input.cargoNameEn, input.material, input.usage, input.keyword]
    .filter(Boolean).join(' ');
  return parts.toLowerCase();
}

// ---------- 路由注册 ----------
module.exports = function (app) {
  // 归类建议
  app.post('/api/hs/classify', authUser, wrapAsync(async (req, res) => {
    try {
      const input = req.body && (req.body.input || req.body);
      const result = await classifyHs(input, req.user);
      logOp(req.user, { action: 'HS_CLASSIFY', entity: 'HS', summary: 'HS 归类助手：' + (req.body && (req.body.input && (req.body.input.q || req.body.input.cargoNameCn) || JSON.stringify(req.body.input || {}))) });
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: 'hs_classify_failed', message: e.message });
    }
  }));

  // 健康/配置探测：前端据此展示「demo / real 已接入」及降级状态
  app.get('/api/hs/health', authUser, (req, res) => {
    const declared = process.env.HS_PROVIDER === 'real' ? 'real' : 'demo';
    const realReady = !!(process.env.HS_API_URL && process.env.HS_API_KEY);
    const effective = (declared === 'real' && realReady) ? 'real' : 'demo';
    res.json({
      declaredMode: declared,
      mode: effective,
      provider: effective === 'real' ? 'hs-real' : 'hs-demo',
      configured: realReady,
      datasetSize: HS_DEMO_DATA.length,
      aiEnhanced: aiClient.configured() && effective === 'demo',
      note: effective === 'real' ? '已接入真实 HS 查询 API'
        : (declared === 'real' ? 'HS_PROVIDER=real 但未配置 HS_API_URL/HS_API_KEY，实际以 demo 运行'
          : 'demo 模式（内置样例库，归类结果仅供参考，正式申报以海关裁定为准）'),
    });
  });

  console.log('[routes] HS 归类助手路由已注册（demo-first，real 适配器可插拔）');
};

// 离线可测纯逻辑导出（不改变路由注册；测试用假 AI 客户端验证解析/封顶/去重）
module.exports.__testables = { classifyHs, aiEnhanceHs, demoProvider, HS_DEMO_DATA };
