'use strict';
// 官网页脚静态联系方式渲染通道（2026-11-26 / 2026-12-01 扩地址与电话）
//
// 背景：官网询价/留资表单已整体下线（GET /contact、POST /contact/submit、
// POST /api/open/v1/leads 全部移除）。用户仍需要一个展示真实联系方式的位置，
// 因此这里只做「内置默认值 + 环境变量覆盖 → 输出静态文本」，不提供任何提交入口。
//
// 边界：
//   · 公司地址与总机是**代码内置默认值**（用户 2026-12-01 给定），保证任何部署环境
//     的页脚都能显示，不依赖运维记得配 env；env 有值时按 env 覆盖（换号/搬家只改 env）。
//   · 邮箱 / 微信仍只认 env，有值才显示。
//   · 电话仅在「纯数字 + 常见分隔符」时生成 tel: 链接，其余一律按纯文本输出，避免死链；
//     邮箱同理不生成 mailto:（env 配错时不留可点击死链）。
//   · 所有值都转义并限长；env 由运维配置，但仍按不可信输入处理。

const COMPANY_OFFICE = {
  address: '上海市青浦区佳驰路1128弄',
  phone: '15000103029'
};

const CONTACT_FIELDS = [
  ['PUBLIC_CONTACT_ADDRESS', '地址', COMPANY_OFFICE.address],
  ['PUBLIC_CONTACT_PHONE', '电话', COMPANY_OFFICE.phone],
  ['PUBLIC_CONTACT_EMAIL', '邮箱', ''],
  ['PUBLIC_CONTACT_WECHAT', '微信', '']
];

const FALLBACK_TEXT = '联系与业务对接：请通过站内注册 / 登录与货代对接。';
const SLOT_MARKER = '<!--PUBLIC_CONTACT_SLOT-->';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 电话转 tel: 目标：只保留数字与开头的 +，长度不合理则返回空（不出死链）。 */
function telTarget(v) {
  const s = String(v || '').trim();
  if (!/^[+0-9][0-9+\-() ]{4,24}$/.test(s)) return '';
  const digits = s.replace(/[^0-9+]/g, '');
  return digits.length >= 6 ? digits : '';
}

/** 返回当前生效的联系方式项（env 有值覆盖内置默认值，仅测试/诊断用）。 */
function publicContactItems(env) {
  const e = env || process.env;
  return CONTACT_FIELDS
    .map(([key, label, dft]) => {
      const raw = e[key] == null ? '' : String(e[key]).trim();
      const v = (raw || dft || '').slice(0, 120);
      return v ? { key, label, value: v } : null;
    })
    .filter(Boolean);
}

/** 页脚静态联系方式片段：地址 + 电话（可点击） + 可选邮箱/微信。 */
function publicContactHtml(env) {
  const items = publicContactItems(env);
  if (!items.length) return '<div class="public-contact" style="margin-top:6px">' + esc(FALLBACK_TEXT) + '</div>';
  const line = items.map(i => {
    if (i.key === 'PUBLIC_CONTACT_PHONE') {
      const tel = telTarget(i.value);
      const body = tel ? '<a href="tel:' + esc(tel) + '">' + esc(i.value) + '</a>' : esc(i.value);
      return i.label + '：' + body;
    }
    return i.label + '：' + esc(i.value);
  });
  return '<div class="public-contact" style="margin-top:8px;line-height:1.9">' +
    line.map(t => '<div>' + t + '</div>').join('') + '</div>';
}

/** 把静态 HTML 里的占位注释替换为当前联系方式片段；无占位则原样返回。 */
function injectPublicContact(html, env) {
  const src = String(html == null ? '' : html);
  if (src.indexOf(SLOT_MARKER) < 0) return src;
  return src.split(SLOT_MARKER).join(publicContactHtml(env));
}

module.exports = {
  publicContactItems, publicContactHtml, injectPublicContact,
  SLOT_MARKER, FALLBACK_TEXT, COMPANY_OFFICE, telTarget
};
