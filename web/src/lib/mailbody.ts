/**
 * 邮件正文展示辅助。
 *
 * 修的是「点开邮件一片空白」：不少营销/验证邮件会带一份**空壳 HTML**
 * （<html><body></body></html> 或只有 style / 追踪像素），同时 text_body
 * 里其实有正文。前端只要判断 `v-if="detail.html_body"` 就会渲染一个白框，
 * 把真正有内容的纯文本藏起来。
 */

/** 去掉标签与脚本/样式后，HTML 里还剩多少可见文字 */
export function visibleHtmlText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 有没有值得展示的 HTML 正文（空壳不算） */
export function hasVisibleHtml(html: string | null | undefined): boolean {
  if (!html) return false;
  // 有 img / table / a 等结构性内容时也算（纯图片邮件不一定有文字）
  const structural = /<(img|table|svg|iframe|a|video)\b/i.test(html);
  return visibleHtmlText(html).length > 0 || structural;
}

/**
 * 邮件 HTML 的轻量清洗：v-html 之前去掉脚本、事件属性与 javascript: 协议。
 * 不是完整 sanitizer，但足以挡住邮件里最常见的注入手法。
 */
export function sanitizeMailHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|src)\s*=\s*(?:"javascript:[^"]*"|'javascript:[^']*')/gi, '')
    .replace(/<meta\b[^>]*http-equiv[^>]*>/gi, '');
}

/** 详情区应该显示哪一段正文 */
export function pickBody(detail: { html_body?: string | null; text_body?: string | null }): {
  kind: 'html' | 'text' | 'empty';
  content: string;
} {
  if (hasVisibleHtml(detail.html_body)) {
    return { kind: 'html', content: sanitizeMailHtml(detail.html_body ?? '') };
  }
  const text = (detail.text_body ?? '').trim();
  if (text) return { kind: 'text', content: text };
  return { kind: 'empty', content: '' };
}
