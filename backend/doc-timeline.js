'use strict';
// doc-timeline.js — 出口货代各环节的真实单证时序（2026-12-09 修正）
//
// 背景：曾错误地在「询价」阶段让用户上传装箱单——但装箱单是货物装箱后才产生的，
// 询价时货主不可能有。本模块记录每个环节【真实会出现】的单证，作为 OCR 预填的权威依据。
//
// 铁律：只在单证真实存在的环节提供 OCR 入口；早于该环节的单证不提，避免逻辑错误误导用户。

const TIMELINE = [
  {
    step: 'trade', label: '成交/信用证', stage: '货主与海外买家签约（货代介入前）',
    // 用户指正：外贸/工厂找货代前，已和买家完成交易，可能有信用证 L/C、合同/PI。
    // 这些单证决定了装运期、港口、交单要求，是货代操作的源头依据。
    docs: [
      { name: '信用证 L/C', note: '信用证结算方式下，买家开立的信用证——决定最迟装运日、有效期、港口、需提交的单据', fields: ['信用证号', '开证行', '受益人', '申请人', '最迟装运日', '有效期', '起运港', '目的港', '是否允许分批/转运', '所需单据'] },
      { name: '销售合同 / 形式发票 PI', note: '买卖双方成交依据，含品名、数量、价格、贸易条款', fields: ['品名', '数量', '货值', '贸易条款', '交货期'] },
      { name: '买家询盘/订单 PO', note: '海外买家订单，确认交货要求', fields: ['品名', '数量', '目的港', '交货期'] }
    ],
    notYet: ['订舱确认SO（尚未订舱）', '装箱单（尚未装箱）', '提单（尚未装船）']
  },
  {
    step: 'inquiry', label: '询价', stage: '货主联系货代问价',
    // 询价阶段货主手上有的：货物意向信息，不是正式单证
    docs: [
      { name: '信用证 L/C', note: '若信用证结算，这是最重要的源头单证——装运期/港口/交单要求都以此为准', fields: ['目的港', '最迟装运日', '贸易条款', '所需单据'] },
      { name: '销售合同 / 形式发票 PI', note: '已成交的买卖依据，含品名数量货值', fields: ['品名', '数量', '货值', '贸易条款', '交货期'] },
      { name: '询价邮件/微信截图', note: '货主发给多家货代比价的原始信息', fields: ['货品描述', '数量', '起运港', '目的港', '大概重量体积'] }
    ],
    notYet: ['装箱单（装箱后才产生）', '报关单（报关时才产生）', '提单（装船后才有）']
  },
  {
    step: 'booking', label: '订舱', stage: '向船公司订舱，拿 SO',
    docs: [
      { name: '订舱委托书 / 托运单', note: '货主填写交给货代订舱的单据，是订舱阶段的核心输入', fields: ['发货人', '收货人', '品名', '件数', '毛重', '体积', '起运港', '目的港', '箱型箱量'] },
      { name: '订舱确认书 SO', note: '船公司/货代确认订舱后返回，含船名航次提单号', fields: ['船名', '航次', '提单号', '截关时间', '箱型', '目的港'] }
    ],
    notYet: ['报关单', '提单']
  },
  {
    step: 'packing', label: '做箱/装箱', stage: '提空箱、装货、进港',
    docs: [
      { name: '装箱单 Packing List', note: '货物装好后才产生，记录实际箱号、件数、毛重、体积', fields: ['箱号', '封条号', '件数', '毛重', '体积', '箱型'] },
      { name: '设备交接单 EIR', note: '提箱/还箱时码头出具', fields: ['箱号', '提箱时间', '还箱时间'] }
    ],
    notYet: ['报关单（报关在装箱后）', '提单']
  },
  {
    step: 'customs', label: '报关', stage: '向海关申报',
    docs: [
      { name: '报关单', note: '正式报关申报单据', fields: ['HS编码', '品名', '数量', '货值', '起运港', '目的港', '贸易条款'] },
      { name: '商业发票 Commercial Invoice', note: '报关/清关用的正式发票', fields: ['品名', '数量', '单价', '货值', '贸易条款'] },
      { name: '装箱单 Packing List', note: '报关随附单据', fields: ['件数', '毛重', '体积', '箱号'] },
      { name: '报关委托书', note: '货主委托货代报关', fields: ['委托方', '受托方'] }
    ],
    notYet: ['提单（装船后才有）']
  },
  {
    step: 'shipping', label: '装船/提单', stage: '货物装船，船公司签单',
    docs: [
      { name: '提单 Bill of Lading', note: '装船后船公司签发，物权凭证', fields: ['提单号', '船名', '航次', '发货人', '收货人', '通知方', '品名', '件数', '毛重', '体积', '装货港', '卸货港', '开航日期'] },
      { name: '舱单 Manifest', note: '船公司向海关申报的载货清单', fields: ['提单号', '品名', '件数', '重量'] }
    ],
    notYet: []
  },
  {
    step: 'settlement', label: '结算/交单', stage: '费用结算、单据交付',
    docs: [
      { name: '费用账单', note: '货代向货主结算的运费/杂费账单', fields: ['金额', '费用项', '币种'] },
      { name: '提单/电放保函', note: '放单凭证', fields: ['提单号', '收货人'] }
    ],
    notYet: []
  }
];

/** 某环节可用的单证清单 */
function docsForStep(step) {
  const s = TIMELINE.find(x => x.step === step);
  return s ? s.docs : [];
}
/** 某环节"还没有"的单证（防止用户误传） */
function notYetForStep(step) {
  const s = TIMELINE.find(x => x.step === step);
  return s ? s.notYet : [];
}
/** 全部环节（供前端展示流程时序） */
function allSteps() { return TIMELINE.map(x => ({ step: x.step, label: x.label, stage: x.stage })); }

module.exports = { TIMELINE, docsForStep, notYetForStep, allSteps };
